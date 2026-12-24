#networking #l3

# ICMP, Path MTU and Fragmentation

> [!abstract] What you will learn
> - What ICMP is for, which message types still matter in IPv4 and IPv6, and why an error quotes the packet that caused it.
> - Why every node limits its ICMP rate, what Linux does by default, and which messages a firewall must let through.
> - How ping and traceroute really work, and why equal-cost paths make a naive traceroute draw links that do not exist.
> - How classic path MTU discovery works, and the five ordinary ways it turns into a black hole.
> - How packetization-layer discovery (PLPMTUD and DPLPMTUD) finds the packet size without trusting the network to report errors.
> - What MSS clamping fixes, and what it cannot fix.
> - Why the IETF calls IP fragmentation fragile, with the arithmetic for loss and identifier wrap.
> - How to choose packet sizes, probes and fallbacks for a protocol of your own.

## Summary

IP delivers packets on a best-effort basis and says nothing when one is lost. The Internet Control Message Protocol (ICMP) is the companion protocol that lets a router or host report some of the reasons. It carries errors ("this packet was too big for the next link") and queries ("are you there?"). It is a hint channel, not a reliable one: messages are rate limited, filtered, misrouted and easy to forge.

The most important hint concerns size. Every link has a maximum transmission unit (MTU), the largest IP packet it carries in one piece. The path MTU is the smallest link MTU along a path. A sender knows only its own first link. If it sends something larger than the path MTU, one of three things happens: a router cuts the packet into fragments (IPv4 only, and only if the sender allowed it), a router drops the packet and reports it with ICMP, or a router drops the packet and the report never arrives.

The third case is the path MTU black hole. Small packets work, so the handshake succeeds and ping looks healthy. Large packets vanish, so the transfer hangs. It is one of the most confusing failures in networking, and tunnels make it common because each tunnel header makes the usable packet smaller.

There are two ways out of guessing. Classic path MTU discovery (PMTUD) sends large packets that must not be fragmented and waits for ICMP to complain. Packetization-layer path MTU discovery (PLPMTUD) sends probes of increasing size and waits for the peer to acknowledge them. The second needs only the two endpoints, so it survives networks that lose ICMP. Fragmentation is the older alternative to both, and RFC 8900 says plainly that new protocols should not rely on it.

A few names appear before their own files explain them. TCP is the reliable byte-stream transport, and UDP is the minimal transport that sends single datagrams. QUIC is an encrypted transport built on UDP, and SCTP (Stream Control Transmission Protocol) is a message-based transport. TLS (Transport Layer Security) encrypts application traffic. GRE (Generic Routing Encapsulation), VXLAN (Virtual Extensible LAN), WireGuard and PPPoE (PPP over Ethernet, used on some access lines) all wrap one packet inside another.

Header layouts for the IP packets themselves are in [[09 - IPv4]] and [[10 - IPv6]]. Tunnels get their own file, [[16 - Tunnels and Overlays]].

## What ICMP is and how it is carried

ICMP sits inside IP but belongs to the network layer. An ICMPv4 message is carried with IPv4 Protocol number 1. An ICMPv6 message follows an IPv6 or extension header whose Next Header value is 58. ICMP has no ports. A receiver uses the message type, and for errors the quoted packet, to decide who should hear about it.

Every message starts with the same four bytes.

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|     Type      |     Code      |           Checksum            |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|          type-specific field (errors: often unused)           |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|      errors: the start of the packet that caused the error    |
```

| Field | Bits | Meaning |
|---|---|---|
| Type | 8 | What kind of message this is. |
| Code | 8 | A finer reason within the type. |
| Checksum | 16 | One's complement checksum. ICMPv4 covers the ICMP message only. ICMPv6 also covers a pseudo-header with the IPv6 addresses, so a corrupted address is noticed. |

ICMPv6 builds a useful rule into the number. Types 0 to 127 are errors, and types 128 to 255 are informational (RFC 4443, Section 2.1). A node that meets an unknown error type must still pass it to the upper layer if it can identify the owner. It must silently discard an unknown informational type (Section 2.4). ICMPv4 has no such split, and an unknown ICMPv4 type must be silently discarded (RFC 1122, Section 3.2.2).

### The message types that matter

| Purpose | ICMPv4 type, code | ICMPv6 type, code | What the sender should learn |
|---|---|---|---|
| No route | 3, code 0 (net), code 1 (host) | 1, code 0 (no route), code 3 (address unreachable) | Possibly temporary. RFC 1122 says to treat IPv4 codes 0, 1 and 5 as a hint, not proof. |
| Protocol not supported | 3, code 2 | 4, code 1 (unrecognized Next Header) | The host does not speak this transport. A new IP protocol number will meet this. |
| Port has no listener | 3, code 3 | 1, code 4 | The host is up but nothing is listening. Normal answer for a closed UDP port. |
| Blocked by policy | 3, codes 9, 10, 13 | 1, codes 1, 5, 6 | A filter refused the packet. |
| Packet too big | 3, code 4 (fragmentation needed and DF set) | 2, code 0 (Packet Too Big) | Send smaller packets on this path. |
| TTL or Hop Limit ran out | 11, code 0 | 3, code 0 | Routing loop, or a traceroute probe. |
| Reassembly timed out | 11, code 1 | 3, code 1 | At least one fragment never arrived. |
| Bad header field | 12 | 4, codes 0 and 2 | The Pointer field gives the byte offset of the problem. |
| Better first hop | 5 (Redirect) | 137 (Redirect) | Use another router on this link. Covered in [[05 - ARP and Neighbor Discovery]]. |
| Echo request, reply | 8, 0 | 128, 129 | Used by ping. |

This file uses "Packet Too Big" (PTB) for both the IPv4 and IPv6 form, as RFC 8900 and RFC 8899 do.

ICMPv6 also carries jobs that IPv4 gave to other protocols. Neighbor Discovery uses types 133 to 137, and multicast listener reports use types 130 to 132 and 143. Blocking "all ICMP" on IPv4 breaks diagnostics and PMTUD. Blocking it on IPv6 stops hosts from finding each other at all.

Several old types are dead. Source Quench (type 4) asked a sender to slow down. RFC 6633 deprecated it: a host must not send it, and transports must ignore it. RFC 1812 had already called it an ineffective and unfair answer to congestion. RFC 6918 deprecated Information Request, Address Mask Request, type 30 "Traceroute" and others.

### Why an error quotes the offending packet

A router has no idea which program sent a packet. So the error includes the start of the packet that failed, and the sending host uses it to find the socket. The IPv4 source and destination addresses and the first bytes of the transport header are enough to look up a TCP or UDP flow.

| Rule | IPv4 | IPv6 |
|---|---|---|
| Minimum quoted | IP header plus 8 bytes (RFC 792, RFC 1122) | As much as fits |
| Recommended | As much as possible without the ICMP packet exceeding 576 bytes (RFC 1812, Section 4.3.2.3) | As much as possible without exceeding 1280 bytes (RFC 4443, Section 2.4) |
| Largest quote with plain headers | 576 - 20 - 8 = 548 bytes | 1280 - 40 - 8 = 1232 bytes |

Eight bytes was a design decision with long consequences. It covers the ports and, for TCP, the sequence number. It does not cover a tunnel's inner header, which is why RFC 1812 asked for more. A protocol designer should assume that only the first 8 bytes of the transport header are certain to come back.

### When an error must not be sent

Errors about errors would loop forever, and an error reply to a broadcast would come from every host at once. So a node must not send an ICMP error in response to:

- another ICMP error message;
- a packet sent to a multicast or broadcast address, at the IP layer or the link layer;
- a packet whose source address does not identify a single host;
- a fragment other than the first (IPv4).

These rules are in RFC 1122, Section 3.2.2, RFC 1812, Section 4.3.2.7 and RFC 4443, Section 2.4. IPv6 makes two exceptions for multicast: Packet Too Big, so that path MTU discovery works for multicast, and one kind of Parameter Problem about unrecognized options.

### Adding data to old errors

RFC 4884 shows how to extend a format that had no room for it. The quoted packet ran to the end of the message and had no length field, so nothing could be placed after it. The RFC took one reserved byte and made it a length: the size of the quoted part in 32-bit words for ICMPv4, or 64-bit words for ICMPv6. The quoted part must then be padded to at least 128 bytes, and an extension structure with typed objects follows.

Routers can use this to report, for example, the interface a probe arrived on (RFC 5837). In Linux v7.4 the sysctls `icmp_errors_extension_mask` (IPv4) and `errors_extension_mask` (IPv6) turn that on. They are off by default. ICMPv6 Packet Too Big cannot be extended at all, because all 32 bits of its second word hold the MTU and no space is left for a length.

## Rate limiting

Each error costs the router processor time and uses bandwidth on the return path. A sender of bad packets could turn that into an attack. RFC 4443, Section 2.4 therefore says an IPv6 node must limit the rate of the errors it originates. RFC 1812, Section 4.3.2.8 says an IPv4 router should be able to.

The shape of the limiter matters. RFC 4443 recommends a token bucket: an average rate of N with bursts of up to B. It says a simple "one error every T milliseconds" timer is not reasonable, because tools such as traceroute send short bursts.

Linux applies two token buckets, one for the whole host and one per destination of the error. A message type must be in the mask to be limited.

| Setting | Default | Meaning |
|---|---|---|
| `icmp_ratelimit` | 1000 ms | Minimum average spacing of limited ICMPv4 messages to one target. |
| `icmp_ratemask` | 6168 | Limits types 3, 4, 11 and 12. Echo replies are not limited. |
| `icmp_msgs_per_sec`, `icmp_msgs_burst` | 10000, 10000 | Host-wide limit. The exact amount used is randomized for security. ICMPv6 shares this bucket. |
| `net.ipv6.icmp.ratelimit` | 100 ms | The same per-target idea for ICMPv6. |
| `net.ipv6.icmp.ratemask` | 0-1,3-127 | All ICMPv6 errors except Packet Too Big. |

The per-target bucket holds six messages (`XRLIM_BURST_FACTOR` in `net/ipv4/inetpeer.c`). A Linux router can therefore answer a burst of six expired probes from one source and then about one per second over IPv4. Linux never limits IPv4 "fragmentation needed" messages either, even though they are type 3, because losing one breaks a connection.

The consequence for debugging is simple: a hop that answers only some probes is often just a rate-limited router. Loss is real only if it continues at every later hop, up to the destination.

## What must not be filtered

"Block ICMP for security" is old advice that breaks networks. The current guidance is specific.

| Message | Through a firewall | Why |
|---|---|---|
| ICMPv6 Packet Too Big (type 2) | Must not be dropped | IPv6 routers do not fragment, so this is the only signal. RFC 8900, Section 6.5 repeats it as a rule for operators. |
| ICMPv6 Destination Unreachable (type 1, all codes) | Must not be dropped | Applications fail quickly instead of timing out. |
| ICMPv6 Time Exceeded code 0, Parameter Problem codes 1 and 2 | Must not be dropped | Loop detection, and reports about unknown headers. |
| ICMPv6 Echo Request and Reply | Must not be dropped | Connectivity checks. Scanning is a much smaller risk in IPv6. |
| ICMPv6 Neighbor Discovery (133 to 136) | Allow on the local link | Without it there is no local connectivity. Correct hosts reject copies that crossed a router. |
| ICMPv4 type 3 code 4 | **Rule of thumb**: always allow | Same role as Packet Too Big. RFC 8900 requires operators to ensure that PMTUD works. |
| ICMPv4 type 11, other type 3 codes, echo | **Rule of thumb**: allow, with a rate limit | Diagnostics. Test by running traceroute and ping through the firewall. |

**Documented:** the IPv6 rows come from RFC 4890, Sections 4.3.1 and 4.4.1. The RFC is informational, but RFC 8900 (a best current practice) builds on it.

A stateful firewall has a neat way to do this safely. It reads the quoted packet inside the error and checks whether that packet belongs to a flow it already tracks. Linux connection tracking does exactly this and marks the error as `related`. It also checks that the outer destination matches the flow, so an error cannot be aimed at an unrelated host. Accepting `established,related` covers the errors without opening the firewall to unsolicited ones. RFC 8900, Section 3.8.2 describes the common wrong version: a home router that drops the error because its source address, some router in the middle, is not part of any known flow.

Network address translation (NAT) has to do more. It must find the mapping from the quoted packet, translate the quoted headers back, and then forward the error to the internal host (RFC 5508, Section 4.2). See [[15 - NAT, Firewalls and Middleboxes]].

> [!warning] ICMP is easy to forge
> Nothing in an ICMP error is authenticated. A host should check that the quoted packet is one it really sent (RFC 8085, Section 5.2 and RFC 8201, Section 4). TCP can check that the quoted sequence number is inside the window of unacknowledged data, and Linux does. The UDP header has no such field, so addresses and ports are the most it offers for a check. An application on UDP must add its own. See the differences table under Debugging.

## Ping and traceroute

### Ping

Ping sends Echo Request messages. The receiver must return the same data in an Echo Reply. The request carries a 16-bit Identifier and a 16-bit Sequence Number, which the replier copies. The Identifier does the job a port would do: it separates two ping programs on one host.

What ping proves is narrow. It shows that small ICMP packets reach the host and come back. It does not show that TCP port 443 is open, or that 1500-byte packets pass. It measures the round trip including the time the far kernel takes to answer, and it cannot tell which direction was slow.

Two size details trip people up. On Linux, `ping -s` sets the ICMP data size, so an IPv4 packet is 28 bytes larger (20 for IP, 8 for ICMP). `ping -M do -s 1472 host` sends a 1500-byte packet with the Don't Fragment (DF) flag set. For IPv6 the headers are 48 bytes, so the number is 1452.

### Traceroute

Traceroute turns an error into a map. Each router reduces the Time to Live (TTL, called Hop Limit in IPv6) by one. A router that would reduce it to zero drops the packet and should report Time Exceeded. So a probe with TTL 1 reveals the first router, TTL 2 the second, and so on.

```mermaid
sequenceDiagram
    participant S as Source 192.0.2.10
    participant R1 as Router 1
    participant R2 as Router 2
    participant D as Destination 198.51.100.20
    S->>R1: UDP to port 33434, TTL 1
    R1-->>S: ICMP Time Exceeded (type 11, code 0)
    S->>R1: UDP to port 33437, TTL 2
    R1->>R2: TTL 1
    R2-->>S: ICMP Time Exceeded (type 11, code 0)
    S->>R1: UDP to port 33440, TTL 3
    R1->>R2: TTL 2
    R2->>D: TTL 1
    D-->>S: ICMP Port Unreachable (type 3, code 3)
```

The default Linux traceroute sends three UDP probes per hop. The destination port starts at 33434 and rises by one with each probe, which lets the tool match each error to its probe using the quoted UDP header. The trace ends when the destination answers Port Unreachable, because nothing should be listening there. Option `-I` uses ICMP echo, and `-T` uses TCP SYN segments, normally to port 80, to pass firewalls.

Four things a traceroute does not tell you:

- **The return path.** Each reply finds its own way back. A slow hop may have a slow return route.
- **The forwarding speed of a router.** Producing an error is a side job for a router. A slow answer from hop 5 with fast answers from hop 6 is not a problem at hop 5.
- **Which interface was used.** By default the error's source address belongs to the interface that sends the error (RFC 1812, Section 4.3.2.4), which need not be the one where the probe arrived. In Linux, `icmp_errors_use_inbound_ifaddr` changes this.
- **Hidden hops.** A tunnel may appear as a single hop, and a router that sends no errors appears as `*`.

### Traceroute through equal-cost paths

Many networks have several equally good next hops and spread flows across them. This is equal-cost multipath (ECMP), explained in [[12 - IP Forwarding and Route Lookup]]. The router usually hashes the 5-tuple, so all packets of one flow take one path.

Classic traceroute changes the destination port with every probe, so every probe is a new flow. Probe 7 may go through router A and probe 8 through router B. The output then shows a link from A to a router that only B connects to. Augustin and others described this in 2006 as false loops, cycles and "diamonds". Classic ICMP traceroute has the same flaw: changing the sequence number changes the checksum, and they found routers that hash that too.

Their tool, Paris traceroute, keeps the hashed fields constant and hides the probe identity where routers do not look, for example in the UDP checksum. With the ordinary Linux tool you can get close: `-U` with a fixed destination port and `--sport` with a fixed source port keep the 5-tuple constant. To study every path, repeat the trace with different source ports, one port per trace.

The rule for any measurement: probe with the same 5-tuple as the traffic you care about, or you may be measuring another path.

## IP fragmentation in brief

If a packet is larger than the next link allows, IP can split it. The header fields are described in [[09 - IPv4]] and [[10 - IPv6]]. This section covers the behaviour that matters for protocol design.

| Aspect | IPv4 | IPv6 |
|---|---|---|
| Who may fragment | The source, and any router if the DF flag is 0 | The source only |
| Where the fields are | In every IPv4 header | In an 8-byte Fragment extension header, only when needed |
| Identification | 16 bits | 32 bits |
| Offset unit | 8 bytes | 8 bytes |
| Who reassembles | The destination | The destination |
| Minimum link MTU | 68 bytes | 1280 bytes |
| Packet every host must be able to reassemble | 576 bytes | 1500 bytes |
| Reassembly timeout in the standard | 60 to 120 s recommended (RFC 1122, Section 3.3.2) | 60 s (RFC 8200, Section 4.5) |

Two numbers are often confused. 576 is not the minimum IPv4 MTU. It is the size every IPv4 host must be able to receive after reassembly. The minimum link MTU is 68 bytes. RFC 8085 suggests 576 as a safe IPv4 size when nothing is known, on the assumption that current paths support it.

IPv6 removed fragmentation from routers for a reason. Fragmenting needs extra work, memory copies and state in the fast path. Moving it to the source keeps routers simple, but makes the ICMP error essential. IPv4 offers the same model if the sender sets DF, and most modern stacks do.

## Why fragmentation is considered fragile

RFC 8900 is titled "IP Fragmentation Considered Fragile". Its argument is that the mechanism is correct on paper and unreliable on the internet we have.

**One lost fragment loses everything.** IP does not retransmit fragments. If a packet travels as n fragments and each is lost independently with probability p, the packet is lost with probability 1 - (1 - p)^n. With 1% loss, three fragments give 3.0% loss. A 65,535-byte IPv4 packet over a 1500-byte MTU needs 45 fragments, which gives 36% loss.

**Only the first fragment has ports.** Later fragments carry the IP header but no TCP or UDP header. A stateless firewall cannot apply a port rule to them. A NAT cannot translate them without first collecting the pieces. An ECMP router that hashes ports has to fall back to addresses for fragments, so they may take a different path from the rest of the flow.

**Many networks drop them.** RFC 7872 measured IPv6 packets with a Fragment header to public servers. In one of its data sets, drop rates were 30.5% for web servers, 39.2% for mail servers and 38.6% for name servers. These are 2016 numbers for particular lists of servers, but the problem has not been designed away.

**The IPv4 Identification field wraps.** The receiver joins fragments with the same source, destination, protocol and Identification. The field has 65,536 values. If a value repeats while old fragments are still waiting, pieces of two different packets can be joined. The 16-bit transport checksum will miss some of these. RFC 4963 gives the arithmetic, repeated in the worked examples: with 1500-byte packets and a 30-second lifetime, the safe rate is only about 26 Mbit/s.

**Reassembly is an attack surface.** The receiver must store fragments for packets that may never complete. Overlapping fragments can make a firewall and the host see different contents. IPv6 therefore forbids overlap: the whole packet must be discarded (RFC 8200, Section 4.5).

RFC 6864 narrowed the damage for IPv4. A packet with DF set that is not itself a fragment is called atomic. Its Identification field has no meaning, so it no longer limits the packet rate. This is another reason to set DF.

The conclusion in RFC 8900, Section 6.1 is direct: developers should not develop new protocols or applications that rely on IP fragmentation. The alternative is not to give up large messages. It is to split them in your own protocol, where each piece can be identified, acknowledged and retransmitted separately.

## Classic path MTU discovery

Classic PMTUD is defined in RFC 1191 for IPv4 and RFC 8201 for IPv6. The sender assumes the path MTU equals its first link's MTU. It sends packets that routers may not fragment. If a router cannot forward one, the router drops it and returns Packet Too Big with the MTU of the next link. The sender lowers its estimate and tries again.

```mermaid
sequenceDiagram
    participant A as Host A, MTU 1500
    participant R as Router with a tunnel, MTU 1420
    participant B as Host B
    A->>R: TCP segment, 1500-byte packet, DF=1
    Note over R: 1500 > 1420, so drop
    R-->>A: ICMP type 3 code 4, Next-Hop MTU 1420
    Note over A: cache path MTU 1420 for B
    A->>R: Same data in packets of 1420 bytes or less
    R->>B: Forwarded
    B-->>A: ACK
```

If a later link is smaller still, the process repeats. Each round costs about one round trip to the constricting router plus one lost packet.

The rules that make it safe:

- **Only lower the estimate from an error, never raise it.** A PTB claiming a larger MTU may be old, forged or from another path.
- **Respect the floor.** An IPv4 host never goes below 68 bytes. An IPv6 host must discard a PTB that reports less than 1280.
- **Probe upward rarely.** After a PTB, wait at least 5 minutes before trying a larger size. The recommended value is 10 minutes.
- **Retransmit at once, but do not treat it as congestion.** The packet was lost because of its size, not because a queue was full. RFC 1191, Section 6.4 says the congestion window should not change.

RFC 1191 is also a lesson in upgrading a deployed protocol. The original ICMP error said "too big" but not how big was allowed. The new MTU value went into 16 bits that had been defined as unused and zero. An old router therefore sends zero, which a new host can recognise as "MTU not given".

### Where the estimate lives in Linux

Linux keeps the path MTU per destination, as a route exception, and all sockets to that destination share it. It expires after `mtu_expires` seconds, 600 by default, and then the host tries the larger size again.

```properties
net.ipv4.ip_no_pmtu_disc = 0
net.ipv4.route.min_pmtu = 552
net.ipv4.route.mtu_expires = 600
net.ipv4.ip_forward_use_pmtu = 0
```

`ip_no_pmtu_disc = 0` means discovery is on. Value 3 is a hardened mode: the kernel accepts PTB messages only for protocols that can validate them, which means TCP and SCTP. The kernel documentation advises against enabling mode 3 globally. `ip_forward_use_pmtu = 0` means that a router does not apply learned values to packets it forwards, because such values can be forged.

`min_pmtu` creates a special case. If a PTB reports less than 552, Linux stores 552 and marks the value as locked. For sockets in the default mode it then stops setting DF, so routers may fragment.

Programs choose their behaviour per socket with `IP_MTU_DISCOVER` (or `IPV6_MTU_DISCOVER`).

| Mode | DF flag | A datagram larger than the known path MTU | Use |
|---|---|---|---|
| `IP_PMTUDISC_WANT` (default) | Set when the packet fits | Fragmented locally | Ordinary applications |
| `IP_PMTUDISC_DO` | Always set | Rejected with `EMSGSIZE` | Protocols that size their own packets |
| `IP_PMTUDISC_PROBE` | Always set | Sent anyway, up to the interface MTU | Protocols that probe for themselves |
| `IP_PMTUDISC_DONT` | Not set | Fragmented locally, and routers may fragment | Legacy behaviour |
| `IP_PMTUDISC_INTERFACE` | Not set | Rejected only if larger than the interface MTU; PTB messages are ignored | Servers exposed to forged ICMP |

`IP_MTU` returns the current estimate on a connected socket. `IP_RECVERR` queues each ICMP error for the application, including the reported MTU. Socket details are in [[19 - Sockets and IO Models]].

## Black holes

PMTUD depends on a message from a stranger. If that message is missing, the sender keeps sending packets that die. RFC 2923 named this the black hole problem in 2000.

```mermaid
sequenceDiagram
    participant A as Host A
    participant R as Router, next link MTU 1420
    participant B as Host B
    A->>B: SYN (60 bytes)
    B-->>A: SYN-ACK
    A->>B: ACK, small request
    B-->>A: ACK
    A-xR: 1500-byte packet, DF=1, dropped
    Note over R: PTB not sent, or lost on the way
    A-xR: Retransmission, still 1500 bytes
    A-xR: Retransmission after a longer wait
    Note over A: connection open, no progress
```

| Cause | What happens |
|---|---|
| ICMP is filtered | A firewall drops the PTB because its source is not part of a known flow, or drops all ICMP. |
| The drop is silent | The device that drops the packet is not an IP hop, for example a switch with a smaller MTU than the hosts, or a tunnel endpoint that sends no error. |
| The error is rate limited | Many flows cross the same small link, and the router's limit is reached. |
| The error reaches the wrong server | Behind anycast or ECMP load balancing, the PTB is addressed to the shared address and may hash to a different server. RFC 7690 describes this. |
| No return route | The router knows the way to the destination but not back to the source. |

The ECMP case deserves a closer look, because it hits large services. The PTB comes from a router's address and is an ICMP packet, so its outer header does not hash like the TCP flow it is about. The fix is to hash the quoted packet instead. Linux does this in its default layer 3 multipath hash (`fib_multipath_hash_policy = 0`): for ICMPv4 errors it uses the inner addresses, and it orders the addresses so that both directions hash the same. For ICMPv6 it uses the inner flow label too, and since each direction chooses its own label, a match is not certain. The layer 4 policy (value 1) uses the outer header, so an error can reach a different next hop from its flow. Load balancers are covered in [[41 - Load Balancing and Proxies]].

> [!tip] Recognise a black hole in one minute
> The connection opens, small exchanges work, and the first large transfer hangs. SSH stops after key exchange or on the first long listing. TLS stalls when the server sends its certificate chain. Ping works at the default size and fails with `-M do` at full size.

## Packetization-layer discovery

The packetization layer is whichever protocol decides how much data goes in one packet: TCP, QUIC, SCTP or an application on UDP. That layer already learns whether its packets arrive. PLPMTUD uses this knowledge and needs no help from routers.

The idea fits in one sentence: send one packet larger than the current size, and if the peer acknowledges it, use the larger size. Normal data continues at the proven size, so a failed probe costs little.

### PLPMTUD for TCP (RFC 4821)

The sender keeps a range. `search_low` is known to work, and `search_high` is the largest size worth trying. Each result narrows the range. The search stops when the remaining gain is not worth another probe, and restarts after a timer of at least 5 minutes, with 10 recommended.

| Result of a probe | Meaning | Reaction |
|---|---|---|
| Acknowledged | The path carries this size | Raise `search_low` and the packet size |
| Only the probe was lost | Probably too big | Lower `search_high`; do not reduce the congestion window |
| The probe and other packets were lost | Probably congestion | No conclusion; react to the congestion as usual; try again later |

The second row is the only place where a transport may ignore a loss, so RFC 4821 fences it in: failed probes must be rarer than ordinary congestion losses would be.

TCP has a special problem. It cannot mark padding, so a probe must carry real data. If the probe is lost, that data must be sent again. This makes failures costly, and it is a direct result of a wire format with no padding option.

RFC 4821 suggests 1024 bytes as a safe start for `search_low`. It also describes a mixed mode: use classic PMTUD, and start probing only when the connection stalls. Linux implements it.

```properties
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_base_mss = 1024
net.ipv4.tcp_probe_interval = 600
net.ipv4.tcp_probe_threshold = 8
```

Value 0 disables probing and is the kernel default. Value 1 enables it only after a suspected black hole. Value 2 always probes and starts from `tcp_base_mss`. The other three lines show the defaults. The settings apply to TCP over IPv6 as well, despite the name.

> [!warning] Linux does not protect TCP from black holes by default
> With `tcp_mtu_probing = 0`, a lost PTB means a hung connection until TCP gives up. **Rule of thumb:** set 1 on hosts that talk through tunnels or to the internet, because it changes nothing until a connection stalls. The cost is that an ordinary outage of several seconds also triggers it and lowers the MSS for a while. Test it with a network namespace that drops PTB messages. The details are in the differences table under Debugging.

### DPLPMTUD for datagram protocols (RFC 8899)

RFC 8899 turns the idea into a state machine for UDP-based and other datagram protocols. "PLPMTU" is the size currently in use.

```mermaid
stateDiagram-v2
    [*] --> DISABLED
    DISABLED --> BASE: peer is reachable
    BASE --> SEARCHING: BASE_PLPMTU probe acked
    BASE --> ERROR: MAX_PROBES lost, or PTB below base
    ERROR --> SEARCHING: BASE_PLPMTU probe acked
    SEARCHING --> SEARCH_COMPLETE: largest size acked, or MAX_PROBES lost
    SEARCH_COMPLETE --> SEARCHING: PMTU_RAISE_TIMER expires
    SEARCHING --> BASE: black hole detected
    SEARCH_COMPLETE --> BASE: black hole detected
```

| Name | Value in RFC 8899 | Role |
|---|---|---|
| BASE_PLPMTU | 1200 bytes recommended for IPv4; for most protocols larger than 1200 is suitable | A size expected to work almost everywhere |
| MAX_PROBES | 3 | Consecutive losses before a size is judged too big |
| PROBE_TIMER | At least 1 s, should be more than 15 s | How long to wait for an answer |
| PMTU_RAISE_TIMER | 600 s | When to look for a larger size again |
| CONFIRMATION_TIMER | Less than the raise timer | Re-checks the current size; only for protocols without acknowledgements |

What the protocol must provide to use it:

- A way to send a packet of a chosen size with DF set, above the current estimate.
- Padding that the receiver can recognise and discard.
- An acknowledgement that identifies the specific probe.
- A rule that a lost probe is not a congestion signal.
- Validation of any PTB before use. A valid PTB may steer the search, but must not set the size directly.

QUIC meets all of these: PING and PADDING frames make a probe that carries no user data, and every such packet is acknowledged. RFC 9000, Section 14 requires a path that carries 1200-byte UDP payloads, forbids IP fragmentation, and has clients pad their first datagrams to at least 1200 bytes. The padding proves the path early and also limits amplification attacks. See [[27 - QUIC]].

For plain UDP there is a newer option. RFC 9868 (October 2025) defines transport options for UDP, including request and response options and a fragmentation option that repeats the ports in every fragment. RFC 9869 builds DPLPMTUD on them. Both ends must support it.

There is also an experimental approach that asks routers for help. RFC 9268 defines an IPv6 Hop-by-Hop option in which each router lowers a "minimum MTU so far" value, so one round trip can find the answer. It works only where routers process the option, and many networks drop packets that carry Hop-by-Hop options.

### The two approaches compared

| | Classic PMTUD | PLPMTUD and DPLPMTUD |
|---|---|---|
| Signal | An ICMP error from a router | An acknowledgement from the peer |
| Trusts | Any node that can send ICMP | Only the peer |
| Speed when it works | One round trip per smaller link | Several probes |
| When the signal is lost | Black hole | Stays at the proven smaller size |
| Needs in the protocol | Nothing | Probes, acknowledgements, ideally padding |
| Shared between flows | Yes, in the IP layer | Usually per connection |

They combine well: PTB as a fast hint, probing as the proof.

## MSS clamping

TCP's Maximum Segment Size (MSS) option is sent in the SYN and tells the peer the largest segment this end can receive. It counts TCP payload only: MTU minus 40 for IPv4, or minus 60 for IPv6, ignoring options (RFC 9293, Section 3.7.1). Each direction has its own value.

An endpoint knows only its own link. A router with a tunnel knows about the small link in the middle. MSS clamping lets that router rewrite the MSS option in passing SYN packets, so neither end ever creates a segment too large for the tunnel.

```text
# nftables, in a forward chain
tcp flags syn tcp option maxseg size set rt mtu
```

Here `rt mtu` is the segment size derived from the route's MTU. Linux takes the smaller of the MTUs toward the destination and back toward the source, and never raises an existing MSS.

RFC 4459 calls the technique a hack, and its limits show why:

- It works only for TCP. UDP, QUIC and any new protocol get no help.
- The router must see the SYN packets in clear text and must be on the path in both directions.
- It fixes the size when the connection starts. A later route change is not covered.
- It changes a transport header in the network, which is one of the habits that makes TCP hard to evolve.

Clamping is still a good repair for a tunnel you operate. It is not a design to rely on.

## What tunnels cost

A tunnel puts a packet inside another packet, so the inner packet must be smaller. The inner MTU is the underlying MTU minus all added headers.

| Tunnel over a 1500-byte underlay | Added bytes | Inner MTU |
|---|---|---|
| IP-in-IP over IPv4 | 20 | 1480 |
| GRE over IPv4, no optional fields | 20 + 4 = 24 | 1476 |
| VXLAN over IPv4 | 20 + 8 + 8 + 14 = 50 | 1450 |
| VXLAN over IPv6 | 40 + 8 + 8 + 14 = 70 | 1430 |
| WireGuard over IPv4 | 20 + 8 + 32 = 60 | 1440 |
| WireGuard over IPv6 | 40 + 8 + 32 = 80 | 1420 |
| PPPoE access line (RFC 4638) | 8 | 1492 |

The VXLAN rows count the inner Ethernet header (14 bytes, no VLAN tag), because VXLAN carries whole frames. Linux gives a WireGuard interface an MTU of 1420, which is safe for both outer protocols.

RFC 4459 lists the choices when a packet does not fit: fragment the outer packet, signal the sender with PTB, make the underlay MTU larger, or fragment the inner packet. Each has a cost.

| Choice | Cost |
|---|---|
| Raise the underlay MTU | You must control every link. In a datacenter this is the best answer. |
| Lower the inner MTU on the hosts | Slightly less efficient, but simple and reliable. Container networks usually do this. |
| Send PTB to the inner sender | Depends on ICMP reaching it. |
| Fragment the outer packet | All the fragility described above, plus reassembly work at the tunnel exit. For VXLAN, RFC 7348 says the endpoints must not fragment. |

Nested tunnels add up, and default MTUs do not know about each other. The third worked example shows this. IPv6 sets a floor: every link must offer 1280 bytes, so if the inner MTU falls below 1280 the tunnel cannot carry IPv6 without fragmenting at a lower layer.

## Worked examples

### 1. Decoding a "fragmentation needed" message

> [!info] Illustrative
> Built offline with scapy 2.8.0 and never sent. Host 192.0.2.10 sent a 1500-byte TCP packet to 198.51.100.20. Router 203.0.113.1 cannot fit it into a link with MTU 1420. The router quotes the minimum of 28 bytes.

```text
0000  45 c0 00 38 12 34 00 00 40 01 69 c5 cb 00 71 01
0010  c0 00 02 0a 03 04 2a 94 00 00 05 8c 45 00 05 dc
0020  00 00 40 00 3e 06 4a ca c0 00 02 0a c6 33 64 14
0030  c7 38 01 bb 00 00 03 e8
```

| Offset | Bytes | Decoded |
|---|---|---|
| 0x00 | `45` | IPv4, header length 5 x 4 = 20 bytes |
| 0x02 | `00 38` | Total Length 56 = 20 (IP) + 8 (ICMP) + 28 (quote) |
| 0x09 | `01` | Protocol 1, ICMP |
| 0x0c | `cb 00 71 01` | Source 203.0.113.1, the router |
| 0x10 | `c0 00 02 0a` | Destination 192.0.2.10, the original sender |
| 0x14 | `03 04` | Type 3, code 4 |
| 0x16 | `2a 94` | ICMP checksum |
| 0x18 | `00 00` | Unused |
| 0x1a | `05 8c` | Next-Hop MTU 1420 |
| 0x1c | `45 00 05 dc` | Quoted IPv4 header, Total Length 1500 |
| 0x22 | `40 00` | Quoted flags: DF set, offset 0 |
| 0x24 | `3e 06` | Quoted TTL 62, protocol 6 (TCP) |
| 0x30 | `c7 38 01 bb` | Quoted ports 51000 and 443 |
| 0x34 | `00 00 03 e8` | Quoted sequence number 1000 |

The checksum: add the ICMP message as 16-bit words with the checksum field as zero. The sum is 0x3d568. Fold the carry: 0xd568 + 0x3 = 0xd56b. Invert: 0x2a94, which matches.

The host now has what it needs. The addresses and ports find the socket. Sequence number 1000 can be checked against unacknowledged data. The new segment size over IPv4 without options is 1420 - 40 = 1380 bytes.

### 2. Fragmenting a 4000-byte UDP payload

> [!info] Illustrative
> IPv4 fragments built offline with scapy. The IPv6 row values were calculated with the same rule. MTU 1500.

The IP payload is 8 + 4000 = 4008 bytes. Every fragment except the last must carry a multiple of 8 bytes.

IPv4: 1500 - 20 = 1480 bytes per fragment, and 1480 / 8 = 185 exactly.

| Fragment | Data bytes | Packet size | Offset field | More Fragments | Flags and offset bytes |
|---|---|---|---|---|---|
| 1 | 1480 | 1500 | 0 | 1 | `20 00` |
| 2 | 1480 | 1500 | 185 | 1 | `20 b9` |
| 3 | 1048 | 1068 | 370 | 0 | `01 72` |

Check: 370 x 8 + 1048 = 4008. Only fragment 1 contains the UDP header. Total sent: 4068 bytes in place of 4028.

IPv6: 1500 - 40 - 8 = 1452, rounded down to a multiple of 8 is 1448.

| Fragment | Data bytes | Packet size | Offset field | M flag |
|---|---|---|---|---|
| 1 | 1448 | 1496 | 0 | 1 |
| 2 | 1448 | 1496 | 181 | 1 |
| 3 | 1112 | 1160 | 362 | 0 |

Check: 362 x 8 + 1112 = 4008.

### 3. A pod network with an extra tunnel

> [!info] Illustrative
> Arithmetic from the header sizes in the tunnel table.

A cluster runs VXLAN over an IPv4 underlay with MTU 1500. Someone runs WireGuard inside a pod and leaves its default MTU of 1420.

1. The pod interface has MTU 1500 - 50 = 1450.
2. A full WireGuard packet over IPv4 is 1420 + 60 = 1480 bytes.
3. 1480 is larger than 1450. The pod must fragment it or drop it.
4. The correct WireGuard MTU is 1450 - 60 = 1390 over IPv4, or 1450 - 80 = 1370 over IPv6.
5. TCP inside should then use an MSS of 1390 - 40 = 1350 for IPv4, or 1390 - 60 = 1330 for IPv6.

Both values are above 1280, so IPv6 can still run inside.

### 4. A Linux TCP probe search

> [!info] Illustrative
> Calculated from the logic of `tcp_mtu_probe()` in Linux v7.4, assuming TCP over IPv4 without timestamps, a peer MSS of 1460, a true path MTU of 1420, and no other loss.

The start values are `search_low` = 1024 + 40 = 1064 and `search_high` = 1460 + 40 = 1500. Each probe takes the middle, rounded down. A failure sets `search_high` to the probe size minus 1.

| Probe | Range before | Size | Result | Range after |
|---|---|---|---|---|
| 1 | 1064 to 1500 | 1282 | Acknowledged | 1282 to 1500 |
| 2 | 1282 to 1500 | 1391 | Acknowledged | 1391 to 1500 |
| 3 | 1391 to 1500 | 1445 | Lost | 1391 to 1444 |
| 4 | 1391 to 1444 | 1417 | Acknowledged | 1417 to 1444 |
| 5 | 1417 to 1444 | 1430 | Lost | 1417 to 1429 |
| 6 | 1417 to 1429 | 1423 | Lost | 1417 to 1422 |

The range is now 5 bytes, below the threshold of 8, so the search stops at 1417. It is 3 bytes short of the truth, and nobody will notice. Trying common sizes first, such as 1500, 1492, 1450 and 1420, could finish sooner. RFC 4821 and RFC 8899 both allow that.

### 5. How long a stall lasts before Linux reacts

> [!info] Illustrative
> Calculated from `retransmits_timed_out()` in Linux v7.4 with `tcp_mtu_probing = 1`, `tcp_retries1 = 3`, and a retransmission timeout (RTO) of exactly 200 ms. Real connections have a larger RTO, and tail loss probes shift the times a little.

The model timeout is (2 x 2^3 - 1) x 200 ms = 15 x 200 ms = 3.0 s, counted from the first retransmission. The timer doubles each time, so it fires at 0.2, 0.6, 1.4, 3.0 and 6.2 s after the original packet. The first retransmission was at 0.2 s. At 3.0 s only 2.8 s have passed. At 6.2 s, 6.0 s have passed, so Linux enables probing and drops the MSS to 1024.

The user waits about six seconds, once per connection. That beats a hang, but a protocol that starts small and probes upward has no stall at all.

### 6. The IPv4 Identification limit

> [!info] Illustrative
> Arithmetic following RFC 4963.

With a 30-second maximum lifetime, a host may send 65,536 fragmentable packets per 30 s to one destination and protocol. At 1500 bytes that is 65,536 x 1500 x 8 / 30 = 26.2 Mbit/s. At 10 Gbit/s the same 65,536 packets take 65,536 x 12,000 / 10^10 = 79 ms. After that the values repeat, while a receiver may keep old fragments for 30 seconds or more.

### 7. What a larger packet buys

> [!info] Illustrative
> TCP over IPv4 without options. Each Ethernet frame adds 38 bytes: 14 header, 4 frame check, 8 preamble and start delimiter, 12 gap.

| IP packet size | Payload | Bytes on the wire | Efficiency | Packets per second at 10 Gbit/s |
|---|---|---|---|---|
| 576 | 536 | 614 | 87.3% | 2,035,831 |
| 1280 | 1240 | 1318 | 94.1% | 948,407 |
| 1500 | 1460 | 1538 | 94.9% | 812,744 |
| 9000 | 8960 | 9038 | 99.1% | 138,305 |

Going from 1280 to 1500 gains less than one point of efficiency and about 14% fewer packets. Going to 9000 cuts the packet count by a factor of almost six, which saves processor time. So discovery on the internet is a modest win, and jumbo frames in a datacenter are a large one.

## Design lessons

**1. Pick a base size that almost always works, and refuse to run below it.** QUIC requires paths that carry 1200-byte UDP payloads and does not support anything less (RFC 9000, Section 14). The trade-off is that a few odd paths are excluded, in return for a handshake that needs no size negotiation. For a new protocol on UDP, 1200 is a well-tested choice: 1200 + 8 + 40 = 1248 leaves 32 bytes spare under the IPv6 minimum of 1280.

**2. Prove the size in the handshake.** Pad the first packets to the base size, in both directions. If the path cannot carry them, the connection fails at once and visibly, and not later in the middle of a transfer. The cost is a few hundred bytes per connection. The padding also reduces amplification, because the initiator must spend bytes to get bytes (RFC 9000, Section 14.1).

**3. Treat network errors as hints and peer acknowledgements as proof.** RFC 8899 lets a validated PTB guide the search but forbids using it to set the size directly. RFC 8085, Section 5.2 says a UDP application should not depend on ICMP for correct and safe operation. The trade-off is slower convergence than one honest ICMP message would give.

**4. Put something unguessable in the first bytes of your header.** An ICMP error is certain to quote only 8 bytes past the IP header, which for UDP is just the UDP header. Modern routers quote more, so a connection identifier near the start of the payload lets you match an error to a session and reject forgeries. QUIC checks connection IDs in quoted packets where possible for this reason, and RFC 9000, Section 14.4.1 even describes adding a header to a probe just so that the quote contains the right ID.

**5. Include padding from version one.** TCP cannot pad, so its probes must carry user data and a failed probe forces a retransmission (RFC 4821, Section 10.1). A one-byte padding frame costs almost nothing in the format. It makes probing cheap and helps against traffic analysis.

**6. Separate "too big" from "congested".** A lost probe must not slow the sender. RFC 4821 allows this only if the probe is the single loss, and it limits how often probes may fail. Mark probes in the sender's own records, so loss detection can treat them differently.

**7. Fragment messages in your protocol, never in IP.** If a message is larger than a packet, cut it into units that each carry their own identity and can be acknowledged and resent alone. IP fragmentation multiplies loss, hides ports and is dropped by many networks (RFC 8900). RFC 8085, Section 3.2 gives the same rule for UDP applications.

**8. Leave a length and a reserved field in every message, including errors.** RFC 1191 could add the MTU only because 16 unused bits were defined as zero. RFC 4884 had to work around the missing length of the quoted packet, and ICMPv6 Packet Too Big can never be extended because no spare bits remain.

**9. Decide whether discovery is worth it.** On the internet, moving from 1280 to 1500 bytes gives under one point of efficiency. A small request and response protocol can stay at the base size forever and be simpler and more robust. A bulk protocol, or one meant for jumbo-frame datacenters, should implement DPLPMTUD.

**10. Expect a path to be several paths.** With ECMP, probes and data must share the same 5-tuple. If the protocol uses several paths, keep a size per path (RFC 8899, Section 5.2).

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| TCP connects, small requests work, large transfers hang | PMTU black hole: PTB filtered or never sent | Allow PTB. Correct the MTU at the tunnel. Clamp MSS as a repair. Set `tcp_mtu_probing = 1`. |
| Works in one direction only | A small link or filter on one direction's path; MTU applies per direction | Test full-size packets from both ends. |
| TCP works through the VPN, but QUIC or another UDP protocol fails | MSS clamping hides an MTU problem that UDP still has | Fix the interface MTU. |
| Hosts on one subnet lose only large packets, and no ICMP appears | Different MTU settings on one layer 2 network. No router is involved, so nobody sends an error. | Use one MTU for the whole layer 2 network. See [[03 - Ethernet Frames and MAC Addressing]]. |
| Large DNS answers time out | UDP response fragmented and the fragments dropped | Use smaller EDNS sizes and TCP fallback. See [[33 - DNS]]. |
| Random corrupted datagrams at high rate | IPv4 Identification wrap during reassembly | Avoid fragmentation, set DF, add a strong checksum. |
| `IpReasmFails` rises, throughput is poor | Lost fragments, or memory limit reached | Remove the source of fragmentation first. Raise `ipfrag_high_thresh` only as a stopgap. |
| Some connections behind a load balancer hang | PTB delivered to another server | Hash the quoted packet, lower the MSS, or enable probing on the servers. |
| Traceroute shows loss or delay at one middle hop only | Rate limiting of ICMP errors at that router | Ignore it unless it continues to the destination. |
| Traceroute shows loops or impossible links | ECMP with a changing 5-tuple | Keep ports constant. |
| IPv6 unusable after a firewall change | Neighbor Discovery or PTB blocked | Apply the RFC 4890 rules. |
| Throughput returns to a low level after a route change to a larger MTU | Cached path MTU has not expired | Wait for `mtu_expires`, or flush the route cache. |

## Debugging

Start by asking whether size matters. If small packets pass and large ones fail, find the largest size that passes and the hop where it changes.

```text
# full-size IPv4 packet: 1472 + 28 = 1500, DF set, subject to the cached path MTU
ping -M do -s 1472 198.51.100.20

# the same, but ignoring the cached path MTU
ping -M probe -s 1472 198.51.100.20

# path MTU per hop, no root needed
tracepath -n 198.51.100.20

# path MTU with traceroute; keep the 5-tuple fixed in a normal trace
traceroute --mtu 198.51.100.20
traceroute -U -p 443 --sport=40000 198.51.100.20

# what this host has cached for one destination
ip route get 198.51.100.20

# per-connection view: look for pmtu, mss and retransmissions
ss -tin dst 198.51.100.20
```

`ping -M do` gives two different answers. "message too long" as a local error means the local kernel refused, because its interface or cached path MTU is too small. "Frag needed" with an address means a router replied. No answer at all, while small pings work, points to a black hole.

`tracepath` sends UDP probes with the kernel's probe mode and reads the errors back from the socket. It reports the path MTU as it shrinks. If it stops at the hop where the size should shrink, PTB messages are missing there.

To see the errors in a capture:

```text
tcpdump -ni eth0 'icmp[0] == 3 and icmp[1] == 4'
tcpdump -ni eth0 'icmp6 and ip6[40] == 2'
```

The second filter assumes no IPv6 extension headers, so the ICMPv6 type is at byte 40. A capture on the sending host may show packets larger than the MTU. That is segmentation offload, not an error. See [[46 - Measuring and Debugging Networks]].

| Counter (`nstat -az`) | Meaning |
|---|---|
| `IpFragFails`, `Ip6FragFails` | Packets that needed fragmentation but could not have it. On a router this counts oversized DF packets. |
| `Ip6InTooBigErrors` | IPv6 packets this router could not forward because of size |
| `Icmp6InPktTooBigs` | PTB messages received (IPv6) |
| `IcmpInDestUnreachs`, `IcmpMsgInType3` | Unreachable messages received. IPv4 PTB is included, without its own counter. |
| `IpReasmFails`, `IpReasmTimeout` | Reassembly failures, and those caused by a timeout |
| `IpExtReasmOverlaps` | IPv4 fragments dropped because of overlap |
| `IcmpOutRateLimitGlobal`, `IcmpOutRateLimitHost` | ICMP messages this host did not send because of a limit |
| `TcpExtTCPMTUPSuccess`, `TcpExtTCPMTUPFail` | TCP probes acknowledged and lost |
| `TcpExtOutOfWindowIcmps` | ICMP errors ignored because the quoted sequence number was not valid. A rising value can mean forged errors. |

### Where standards and implementations differ

The implementation is Linux v7.4 in every row.

| Topic | The standard | Linux | What it means for you |
|---|---|---|---|
| PLPMTUD in TCP | RFC 9293, Section 3.7.2 strongly recommends implementing PMTUD and PLPMTUD. | Implemented, but `tcp_mtu_probing` is 0 unless changed (`net/ipv4/tcp_timer.c`, `Documentation/networking/ip-sysctl.rst`). | A default host hangs in a black hole. Set 1 or 2. |
| Very small reported MTU, IPv4 | RFC 1191, Section 3: reduce the estimate based on the reported value, never below 68. | Values under `min_pmtu` (552) are stored as 552 and locked, and default-mode sockets stop setting DF (`__ip_rt_update_pmtu()`, `ip_dont_fragment()`). | RFC 1191 permits clearing DF. But a socket that always sets DF can send 552-byte packets that such a path drops. |
| PTB with MTU 0 (old routers) | RFC 1191, Section 5 suggests a table of common sizes. This part is advice, not a requirement. | Zero is below 552, so the same rule applies. | Throughput falls sharply on that path until the entry expires. |
| Rate limit of Packet Too Big | RFC 4443, Section 2.4 (f): a node must limit the ICMPv6 errors it originates. | Packet Too Big is exempt by default (`net.ipv6.icmp.ratemask`), as is IPv4 type 3 code 4. | Better PMTUD, but a Linux tunnel router can be made to send many errors. Add a limit in the firewall if that matters. |
| Reassembly timeout, IPv4 | RFC 1122, Section 3.3.2 recommends 60 to 120 s. | 30 s (`IP_FRAG_TIME`). IPv6 uses 60 s, as the standard says. | Less memory held, and a smaller window for Identification reuse. Very late fragments are lost. |
| Overlapping IPv4 fragments | RFC 791, Section 3.2 uses the most recently received copy. RFC 8900, Section 3.7 describes detecting overlap and discarding the packet. | The whole packet is dropped, as for IPv6 (`net/ipv4/inet_fragment.c`). Exact duplicates are ignored. | The newer advice is the safer one. Never depend on overlap. |
| Validating PTB for UDP | RFC 8085, Section 5.2: applications should validate the quoted packet. | By default the kernel also accepts PTB messages for UDP, which it cannot verify the way it verifies TCP. The documented hardened mode, `ip_no_pmtu_disc = 3`, accepts them only for TCP and SCTP. An `IP_PMTUDISC_INTERFACE` socket ignores them. | A forged PTB can shrink packets to a destination. Protect exposed UDP servers. |
| Lower bound when probing over IPv6 | RFC 4821, Section 7.7: halve no further than 1280 for IPv6, though lower limits may be permitted. | The same MSS settings serve both versions, so TCP over IPv6 can drop to an MSS of 1024 and then lower. | Harmless, only less efficient. |
| Type of Service of ICMPv4 errors | RFC 1122, Section 3.2.2: zero. RFC 1812, Section 4.3.2.5 (newer, for routers): copy the bits and set precedence 6 or 7. | Follows RFC 1812 with precedence 6 on hosts too (`__icmp_send()`). | Errors from Linux often show `tos 0xc0` in captures. This is normal. |

## Checklist

- [ ] ICMPv6 types 1, 2, 3 and 4 and ICMPv4 types 3 and 11 pass every firewall on the path, checked against the flow they quote.
- [ ] Neighbor Discovery is allowed on every IPv6 link.
- [ ] All interfaces on one layer 2 network have the same MTU.
- [ ] Each tunnel's MTU was calculated from the real underlay MTU, including nested tunnels.
- [ ] No link that carries IPv6 has an MTU below 1280.
- [ ] MSS clamping is in place at tunnels you operate, and UDP traffic was tested separately.
- [ ] Hosts that cross tunnels or the internet have `tcp_mtu_probing` set to 1 or higher.
- [ ] Load balancers and ECMP routers send ICMP errors to the server that owns the flow.
- [ ] Full-size packets with DF were tested in both directions.
- [ ] A new protocol sets DF, starts at a safe base size, probes with padding, and works with no ICMP at all.
- [ ] A new protocol never needs IP fragmentation, and its own message pieces can be resent alone.

## Try it yourself

1. Build three network namespaces in a line, with a smaller MTU on the second link. Send a large TCP transfer through the middle one. Observe the ICMP error, the change in segment size, and the cached route entry on the sender.
2. In the same setup, drop the ICMP error in the middle namespace. Compare the transfer with `tcp_mtu_probing` set to 0, 1 and 2 on the sender. Observe the stall time and the `TCPMTUP` counters.
3. Send UDP datagrams of increasing size with each `IP_MTU_DISCOVER` mode. Observe which are fragmented, which are rejected locally and which disappear.
4. Add random loss with netem and compare delivery of unfragmented datagrams with that of large fragmented ones. Check your result against the formula in this file.

## Sources

Standards, checked against the RFC index on 2026-12-24:

- RFC 791, Internet Protocol. RFC 792, Internet Control Message Protocol. RFC 1122, Requirements for Internet Hosts: Communication Layers. RFC 1812, Requirements for IP Version 4 Routers.
- RFC 1191, Path MTU discovery. RFC 8201, Path MTU Discovery for IP version 6 (replaces RFC 1981).
- RFC 4443, ICMPv6 for the IPv6 Specification. RFC 8200, IPv6 Specification.
- RFC 4821, Packetization Layer Path MTU Discovery. RFC 8899, Packetization Layer Path MTU Discovery for Datagram Transports (updates RFC 4821 and RFC 8085).
- RFC 8900, IP Fragmentation Considered Fragile (BCP 230). RFC 6864, Updated Specification of the IPv4 ID Field. RFC 4963, IPv4 Reassembly Errors at High Data Rates.
- RFC 8085, UDP Usage Guidelines (BCP 145). RFC 9293, Transmission Control Protocol. RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport.
- RFC 4884, Extended ICMP to Support Multi-Part Messages. RFC 5837, Extending ICMP for Interface and Next-Hop Identification. RFC 6633, Deprecation of ICMP Source Quench Messages. RFC 6918, Formally Deprecating Some ICMPv4 Message Types.
- RFC 5508, NAT Behavioral Requirements for ICMP (BCP 148).
- RFC 9868, Transport Options for UDP. RFC 9869, Datagram PLPMTUD for UDP Options. RFC 9268, IPv6 Minimum Path MTU Hop-by-Hop Option (experimental).
- Informational: RFC 2923, TCP Problems with Path MTU Discovery. RFC 4459, MTU and Fragmentation Issues with In-the-Network Tunneling. RFC 4638, on larger MTUs in PPPoE. RFC 4890, Recommendations for Filtering ICMPv6 Messages in Firewalls. RFC 7348, VXLAN. RFC 2784, Generic Routing Encapsulation (Standards Track). RFC 7690, on ICMP type 2 near misses with ECMP. RFC 7872, on dropped packets with IPv6 extension headers.

Registries, read 2026-12-24: IANA ICMP Parameters (last updated 2026-10-29) and IANA ICMPv6 Parameters (last updated 2026-10-30).

Implementations and documentation:

- Linux v7.4: `Documentation/networking/ip-sysctl.rst`, `net/ipv4/icmp.c`, `net/ipv4/inetpeer.c`, `net/ipv4/route.c`, `net/ipv4/ip_fragment.c`, `net/ipv4/inet_fragment.c`, `net/ipv4/ip_forward.c`, `net/ipv4/tcp_ipv4.c`, `net/ipv4/tcp_output.c`, `net/ipv4/tcp_timer.c`, `net/ipv4/udp.c`, `net/ipv6/icmp.c`, `net/ipv6/route.c`, `net/ipv6/af_inet6.c`, `net/netfilter/nf_conntrack_proto_icmp.c`, `net/netfilter/nft_rt.c`, `net/netfilter/nft_exthdr.c`, `drivers/net/wireguard/`.
- The GitHub repository `iputils/iputils` at tag 20250605 (ping and tracepath).
- Linux man-pages: `ip(7)`, `IP_MTU_DISCOVER(2const)`, `IP_RECVERR(2const)`, read 2026-12-24. Manual pages `traceroute(8)`, read 2026-12-24, and `nft(8)` from nftables 1.1.3.

Measurement: B. Augustin and others, "Avoiding traceroute anomalies with Paris traceroute", ACM Internet Measurement Conference, October 2006.

## Self-check questions

1. Why does an ICMP error contain part of the packet that caused it, and how much can a protocol designer count on?
2. A connection to a server opens, but the first large response never arrives. Ping works. What is the likely cause, and which test would confirm it?
3. Why can a host lower its path MTU estimate from an ICMP message but never raise it?
4. An IPv4 underlay has an MTU of 1500 and carries VXLAN. What is the inner MTU, and what TCP MSS fits for IPv6 inside?
5. Why does a lost PLPMTUD probe not reduce the congestion window, and when does that exception not apply?
6. Why does classic traceroute draw wrong links on ECMP networks?
7. MSS clamping fixed your VPN for web traffic. Why might QUIC still fail?
8. Your protocol must send 20 KB messages over UDP. Why not let IP fragment them?

> [!success]- Answers
> 1. The sending host needs it to find the socket that sent the packet and to check that the error is genuine. Only the IP header plus 8 bytes is certain in IPv4. Newer routers quote up to a total ICMP packet size of 576 bytes, and IPv6 nodes up to 1280.
> 2. A path MTU black hole. Send full-size packets with DF set, such as `ping -M do -s 1472`, in both directions, and compare them with small ones. `tracepath` helps to find the hop.
> 3. A smaller value at worst costs efficiency. A message claiming a larger value may be stale, forged or from another path, and believing it would cause loss. Increases are found by careful, infrequent probing.
> 4. 1500 - 50 = 1450. For IPv6 inside, 1450 - 60 = 1390.
> 5. If only the probe was lost, its size is the likely reason, not a full queue. If other packets were lost too, the result is inconclusive and normal congestion control applies.
> 6. It changes the destination port with every probe, so routers that hash the 5-tuple may send consecutive probes along different paths. The output joins hops from different paths.
> 7. Clamping rewrites a TCP option. QUIC runs over UDP and has no MSS option, so its packets must fit by themselves. The interface or tunnel MTU has to be right, or QUIC must stay at its base size.
> 8. At MTU 1500 the message would need 14 fragments, and losing any one loses all 20 KB. Later fragments have no ports, so firewalls, NATs and ECMP routers handle them badly, and many networks drop them. Splitting in the protocol lets each piece be acknowledged and resent alone.

**Next:** [[12 - IP Forwarding and Route Lookup]]
