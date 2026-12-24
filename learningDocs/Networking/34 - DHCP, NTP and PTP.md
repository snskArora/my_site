#networking #l7 #l2

# DHCP, NTP and PTP

> [!abstract] What you will learn
> - How a host with no address gets one: the DHCPv4 exchange, message layout, options, and the lease timers.
> - How DHCP crosses routers through relay agents, and why renewals take a different path from the first request.
> - When IPv6 hosts use DHCPv6 instead of, or together with, SLAAC.
> - How NTP measures the difference between two clocks with four timestamps, and the one error it cannot remove.
> - How a client picks good servers, steers its clock, and authenticates time with NTS.
> - How PTP reaches much higher precision with hardware timestamps and help from switches.
> - Which clock a protocol should use for timeouts, ordering and replay windows, and how to define a timestamp field.

## Summary

Two services run before almost anything else on a host can work. The first gives the host its configuration: an address, a router, a DNS server. The second gives it the time. Both are small request and response protocols over UDP (User Datagram Protocol), and both had to solve a bootstrap problem.

**DHCP** (Dynamic Host Configuration Protocol) must talk to a host that has no address yet. It uses broadcast, a transaction ID, and a message format inherited from an older protocol. Its main idea is the **lease**: the server lends an address for a limited time, so a client that disappears never has to say goodbye. Leases are sent as durations, not as dates, so the two sides do not need to agree on the time.

**NTP** (Network Time Protocol) estimates the difference between two clocks across a network whose delay is unknown and changing. Four timestamps give the offset and the round-trip delay. The method assumes the two directions take equally long. If they do not, the offset is wrong by half the difference, and nothing in the exchange can reveal it. The rest of NTP is about choosing good samples and good servers, and turning the clock gently.

**PTP** (Precision Time Protocol, IEEE 1588) does the same arithmetic, but takes its timestamps in the network hardware and lets switches report how long they held each packet. That removes most of the noise NTP has to filter out, at the cost of needing support from the equipment on the path.

For a protocol designer the most useful lesson is what these protocols do **not** assume. Wall clocks can be wrong and can jump. Use a local clock that only moves forward for timeouts, send durations instead of dates where you can, and when you do depend on synchronized clocks, state how much error you tolerate.

## How a host gets its configuration

### The problem DHCP solves

A freshly booted host knows its own MAC address (the link-layer hardware address) and little else. It needs an IP address, a subnet mask, a default router and usually a DNS server. It cannot send a normal packet to a server, because it has no source address and does not know where the server is.

DHCP for IPv4 is specified in RFC 2131, with its options in RFC 2132. It extends an older protocol, BOOTP (Bootstrap Protocol, RFC 951), and keeps BOOTP's message format so that existing BOOTP relay agents would still forward its messages. That choice explains most of the odd parts of the format.

DHCP has two jobs (RFC 2131, sections 2.1 and 2.2). It stores configuration parameters for each client, and it hands out addresses for a limited time.

### The four-message exchange

```mermaid
sequenceDiagram
  participant S1 as "Server A"
  participant C as "Client (no address)"
  participant S2 as "Server B"
  C->>S1: "DHCPDISCOVER (broadcast)"
  C->>S2: "DHCPDISCOVER (same broadcast)"
  S1->>C: "DHCPOFFER 192.0.2.57"
  S2->>C: "DHCPOFFER 192.0.2.91"
  Note over C: "Chooses one offer"
  C->>S1: "DHCPREQUEST, server identifier = A (broadcast)"
  C->>S2: "Same broadcast: B sees it was not chosen"
  S1->>C: "DHCPACK, lease committed"
  Note over C: "Should check the address with ARP, then use it"
```

1. **DHCPDISCOVER.** The client broadcasts "is there a server?" from source address 0.0.0.0 to 255.255.255.255, from UDP port 68 to UDP port 67.
2. **DHCPOFFER.** Each server that is willing answers with an address and parameters. The offer is not a promise: a server need not reserve the address, although it works better if it does.
3. **DHCPREQUEST.** The client picks one offer and broadcasts its choice. The *server identifier* option names the chosen server. The other servers see the same broadcast and know they were declined.
4. **DHCPACK.** The chosen server writes the lease to persistent storage and confirms. If it can no longer honour the offer, it sends a **DHCPNAK**.

The request is broadcast on purpose. One message both accepts one offer and rejects all the others, without the client having to contact each server.

There are four more message types.

| Type value | Message | Sent by | Purpose |
|---|---|---|---|
| 1 | DHCPDISCOVER | Client | Find servers |
| 2 | DHCPOFFER | Server | Propose an address and parameters |
| 3 | DHCPREQUEST | Client | Accept an offer, confirm an old address, or extend a lease |
| 4 | DHCPDECLINE | Client | "This address is already in use by someone else" |
| 5 | DHCPACK | Server | Commit the lease |
| 6 | DHCPNAK | Server | "Your idea of your address is wrong", so start again |
| 7 | DHCPRELEASE | Client | Give the address back early |
| 8 | DHCPINFORM | Client | "I already have an address, send me only the other settings" |

**Rapid Commit** (RFC 4039) shortens the exchange to two messages. The client puts option 80 in the DISCOVER, and a server that agrees answers directly with an ACK. With several servers on the link, each may commit an address for every client, so RFC 4039 (section 3.2) allows it only with a single server or with enough addresses for all of them. It is a clean example of trading a round trip against wasted state.

### The message layout

| Field | Bytes | Meaning (RFC 2131, table 1) |
|---|---|---|
| `op` | 1 | 1 = request (client to server), 2 = reply |
| `htype`, `hlen` | 1 + 1 | Hardware address type and length. 1 and 6 for Ethernet |
| `hops` | 1 | Set to zero by the client, increased by relay agents |
| `xid` | 4 | Transaction ID, a random number chosen by the client to match replies |
| `secs` | 2 | Seconds since the client began trying |
| `flags` | 2 | The leftmost bit is the BROADCAST flag. The rest must be zero |
| `ciaddr` | 4 | Client address, filled in only when the client already has a valid one |
| `yiaddr` | 4 | "Your" address: what the server is giving the client |
| `siaddr` | 4 | Address of the server to use in the next boot step |
| `giaddr` | 4 | Relay agent address |
| `chaddr` | 16 | Client hardware address |
| `sname` | 64 | Optional server name |
| `file` | 128 | Boot file name |
| `options` | variable | Starts with the four-byte *magic cookie* 99.130.83.99 (`63 82 53 63`), then options |

The fixed part is 236 bytes, and 208 of them (`chaddr`, `sname` and `file`) are mostly zero in a normal exchange. This is the price of keeping the BOOTP format.

**How big can a message be?** A client must accept an options field of at least 312 bytes. Together with the fixed fields and the headers that is 236 + 312 + 8 (UDP) + 20 (IPv4) = 576 bytes, the smallest IPv4 datagram size every host must accept. A client that can take more says so with the *maximum DHCP message size* option.

**The BROADCAST flag** exists because some hosts cannot receive a unicast IP packet until their address is configured, which is exactly what the packet is meant to do. Such a client sets the flag and the server broadcasts its replies. Other clients leave it clear, and the server sends the reply directly to the client's MAC address and the new IP address (RFC 2131, section 4.1).

### Options

Each option is a **TLV** (type, length, value): one byte of code, one byte of length, then the data. Two codes have no length byte: 0 is padding and 255 marks the end. The length does not count the code and length bytes themselves (RFC 2132, section 2).

| Code | Option | Notes |
|---|---|---|
| 1 | Subnet mask | |
| 3 | Router | Default gateways, in order of preference |
| 6 | DNS servers | |
| 26 | Interface MTU | MTU is the largest packet the link carries, see [[11 - ICMP, Path MTU and Fragmentation]] |
| 42 | NTP servers | |
| 50 | Requested IP address | |
| 51 | Lease time | 32-bit seconds. `0xffffffff` means infinite |
| 53 | DHCP message type | Present in every DHCP message. It is what separates DHCP from BOOTP |
| 54 | Server identifier | |
| 55 | Parameter request list | The option codes the client wants |
| 57 | Maximum message size | Minimum legal value 576 |
| 58, 59 | T1 and T2 | Renewal and rebinding times |
| 61 | Client identifier | |
| 82 | Relay agent information | Added by relays, see below |
| 108 | IPv6-only preferred | RFC 8925 |
| 121 | Classless static routes | RFC 3442 |

Codes 224 to 254 are for private use (IANA registry, read 2026-12-24).

Three details matter in practice.

- **Long options are split.** One length byte allows at most 255 bytes. RFC 3396 defines how to split a longer value over several options with the same code, and how the receiver must join them.
- **Option 121 replaces option 3.** If a client that supports classless routes receives both, it must ignore the Router option (RFC 3442). So a server that sends option 121 must include the default route in it.
- **Unknown options are ignored.** RFC 3046 (section 2.2) calls this the specified behaviour. It is why the format could keep growing without a version number.

> [!warning] Option 121 can redirect traffic
> A DHCP server can install routes on the client. The CVE-2024-3661 record (NVD, read 2026-12-24) describes how VPNs that rely only on routes to steer traffic can be made to leak it onto the local link, because a more specific route pushed by DHCP wins. **Rule of thumb:** a VPN should not depend on the routing table alone. Add firewall rules or a separate network namespace, and test by adding a more specific route by hand and watching which interface the traffic uses.

### Who is the client?

The server needs a key to find a client's lease. RFC 2131 uses the *client identifier* option if it is present, and otherwise the hardware address. A MAC address is a poor identity: it belongs to a network card that can be moved, and modern systems randomize it ([[03 - Ethernet Frames and MAC Addressing]]).

RFC 4361 therefore tells DHCPv4 clients to send a stable identifier in the DHCPv6 style. It has type byte 255, a 4-byte **IAID** (identity association identifier, which names the interface) and a **DUID** (DHCP unique identifier, which names the host). `systemd-networkd` v263 uses this form by default.

> [!warning] Cloned machines share an identity
> If two virtual machines are cloned from one image and the stored identity is copied with them, the server sees one client and gives both the same address. Clear the machine identity when you build the image.

A stable identifier is also a tracking identifier. RFC 7844 defines *anonymity profiles* that reduce what a client reveals. You cannot have both a permanent address and anonymity, and the RFC says this trade-off openly.

## Leases: state that cleans itself up

### The timers

A lease has three moments (RFC 2131, section 4.4.5).

| Moment | Default | What the client does |
|---|---|---|
| **T1** (renewal) | 50% of the lease | Sends a **unicast** DHCPREQUEST to the server that gave the lease |
| **T2** (rebinding) | 87.5% of the lease | **Broadcasts** a DHCPREQUEST, so that any server may answer |
| **Expiry** | 100% | Must stop using the address at once |

```mermaid
flowchart LR
  I["INIT"] -->|"send DISCOVER"| S["SELECTING"]
  S -->|"choose offer, send REQUEST"| Q["REQUESTING"]
  Q -->|"ACK"| B["BOUND"]
  Q -->|"NAK"| I
  B -->|"T1: unicast REQUEST"| N["RENEWING"]
  N -->|"ACK"| B
  N -->|"T2: broadcast REQUEST"| D["REBINDING"]
  D -->|"ACK"| B
  D -->|"NAK or lease expired"| I
  R["INIT-REBOOT"] -->|"REQUEST for the old address"| T["REBOOTING"]
  T -->|"ACK"| B
  T -->|"NAK"| I
```

The two-stage design separates two failures. Between T1 and T2 the client assumes its own server is briefly away. After T2 it assumes that server is gone and asks anyone.

A client that reboots and remembers its address skips discovery and broadcasts a request for the old address (the INIT-REBOOT state). A server that knows the address is wrong for this network answers NAK. A server with **no record** of the client must stay silent, because another server on the same link may own the lease (section 4.3.2).

### Durations, not dates

The lease time, T1 and T2 are all sent as a number of seconds, "to be interpreted with respect to the client's local clock" (section 3.3). The client starts counting from the moment it **sent** the request, not from when the answer arrived. That makes its own idea of the lease end slightly early, which is the safe direction.

The two clocks may still run at slightly different speeds. RFC 2131 suggests that the server give the client a slightly shorter lease than it records for itself. The rule behind both choices is the same: the borrower must always let go before the lender takes back.

### Retransmission

UDP does not retransmit, so DHCP makes one side responsible: the client. RFC 2131 (section 4.1) requires randomized exponential backoff. On a 10 Mb/s Ethernet the example is 4 seconds, then 8, doubling up to 64, each changed by a random amount between -1 and +1 second. A server never needs a timer for a client that is not answering, which keeps it simple.

The specification also says a client should wait a random 1 to 10 seconds before its first DISCOVER, so that a whole building does not ask at the same moment after a power failure.

### Checking the address

A server should probe an address before offering it, for example with an ICMP echo request (ping). The client should check it after the ACK, for example with ARP (Address Resolution Protocol). If another host answers, the client must send DHCPDECLINE and start again. RFC 5227 defines the ARP check in detail; see [[05 - ARP and Neighbor Discovery]].

If no DHCP server answers, a host may give itself an address in 169.254.0.0/16 (RFC 3927). A 169.254 address on a server normally means that DHCP failed.

## Relays: DHCP across routers

A broadcast stops at the router, so without help every link would need its own DHCP server. A **relay agent**, usually the router itself, solves this (RFC 1542, section 4).

```mermaid
sequenceDiagram
  participant C as "Client"
  participant R as "Relay 192.0.2.1"
  participant S as "Server 198.51.100.10"
  C->>R: "DISCOVER, broadcast, giaddr 0"
  R->>S: "DISCOVER, unicast, giaddr 192.0.2.1, hops 1"
  S->>R: "OFFER to 192.0.2.1 port 67"
  R->>C: "OFFER on the client's link"
  C->>R: "REQUEST, broadcast"
  R->>S: "REQUEST, unicast"
  S->>R: "ACK"
  R->>C: "ACK"
  Note over C,S: "At T1: client and server talk directly"
  C->>S: "REQUEST, unicast, giaddr 0"
  S->>C: "ACK, unicast"
```

The relay writes the address of the interface that received the request into `giaddr`, if that field is still zero. This one field does two jobs. It tells the server where to send the reply, and it tells the server **which subnet the client is on**, so that it can pick a suitable address.

The relay keeps no state. Everything needed to deliver the reply travels in the message and comes back in it.

> [!info] Renewals bypass the relay
> At T1 the client sends a unicast packet straight to the server. A firewall that permits only relay-to-server traffic will drop it. The first lease works, every T1 renewal fails, and the T2 broadcast then succeeds through the relay. RFC 5107 lets a relay ask the server to name the *relay* as server identifier, so that renewals pass through it too.

**Option 82** (RFC 3046) lets the relay add facts that the client cannot be trusted to give, such as the switch port (*circuit ID*) and the subscriber (*remote ID*). The server must echo the option, and the relay removes it before the reply reaches the client. A relay must discard a client packet that already contains option 82 with a zero `giaddr` if it comes from an untrusted port, otherwise clients could claim to be on another port.

> [!warning] DHCP has no protection of its own in common use
> RFC 2131 (section 7) calls DHCP "quite insecure". Any host on the link can answer as a server and hand out a false router or DNS server, and one client can request every address in the pool. RFC 3118 defined authentication, but it needs keys on the client before the client has any configuration. In practice the defence sits in the network: switches that accept server messages only from trusted ports, rate limits per port, and 802.1X (port-based access control). See [[05 - ARP and Neighbor Discovery]] for related defences.

## DHCPv6 and SLAAC in brief

In IPv6 a host can build its own address from a router advertisement. This is SLAAC (Stateless Address Autoconfiguration), and [[10 - IPv6]] covers it together with prefix delegation. This section only shows how DHCPv6 differs as a protocol design. DHCPv6 is RFC 9915, an Internet Standard since January 2026.

| Topic | DHCPv4 (RFC 2131) | DHCPv6 (RFC 9915) |
|---|---|---|
| Client's first source address | 0.0.0.0 | Its link-local address, which every IPv6 interface has |
| Reaches servers by | Broadcast | Multicast to `ff02::1:2` |
| Ports | 68 client, 67 server | 546 client, 547 server |
| Fixed header | 236 bytes plus cookie | 4 bytes: 1-byte type and 24-bit transaction ID |
| Option header | 1-byte code, 1-byte length | 2-byte code, 2-byte length |
| Exchange | Discover, Offer, Request, Ack | Solicit, Advertise, Request, Reply |
| Relay | Rewrites `giaddr` in the message | Wraps the whole message in a Relay-forward message |
| Client identity | Client identifier or MAC | DUID, always |
| Recommended T1, T2 | 0.5 and 0.875 | 0.5 and 0.8 of the shortest preferred lifetime |
| First retransmission | About 4 s | About 1 s, doubling, capped at 3600 s for Solicit |
| Default route | Option 3 or 121 | None. It comes from router advertisements |

DHCPv6 is what the designers built when they did not have to stay compatible. The empty fields are gone, the option space is larger, and relays wrap instead of editing. RFC 9915 also **removed** features that were hardly used, among them unicast from client to server, because relays usually need to see the traffic.

**IPv6-only preferred** (option 108, RFC 8925) connects the two worlds. A client that can live without IPv4 asks for the option. If the server returns it, the client stops DHCPv4 for the stated number of seconds, and for at least 300.

## What time means on a computer

### Clock errors

A computer clock is a counter driven by a crystal. Three different things can be wrong with it.

| Term | Meaning | Unit |
|---|---|---|
| **Offset** | How far the clock is from the true time now | seconds |
| **Frequency error** (drift) | How much too fast or slow it runs | ppm, parts per million |
| **Jitter** | How much repeated measurements differ | seconds |

1 ppm is one microsecond of error per second, or 86.4 ms per day. NTP assumes that a disciplined clock that has lost its sources drifts by at most 15 ppm (RFC 5905, constant PHI). That is 15 x 10^-6 x 86,400 s = 1.3 seconds per day.

### Timescales

**TAI** (International Atomic Time) counts seconds without gaps. **UTC** (Coordinated Universal Time) runs at the same rate but has been shifted by whole *leap seconds* to stay near the Earth's rotation. Since 1 January 2017 UTC has been 37 seconds behind TAI (IERS Bulletin C 72, 6 July 2026).

NTP timestamps and Unix time follow UTC but do not count leap seconds. During an inserted leap second the same timestamp value covers two real seconds. Linux handles it by setting the clock back one second (`second_overflow()` in `kernel/time/ntp.c`). Some operators instead *smear* the second: they slow the clock over hours so that no step occurs. During a smear, a smeared server and a normal one disagree by up to a second. RFC 8633 (section 3.7.1) therefore says a client must not mix them.

> [!info] Leap seconds are being abolished
> In October 2026 the General Conference on Weights and Measures decided that continuous UTC takes effect on 20 May 2027, with the allowed difference between UTC and Earth rotation raised to one hour (28th CGPM, Resolution 5, read 2026-12-24). The IERS had already announced no leap second for the end of December 2026. The 37-second difference to TAI does not disappear, and old timestamps keep their ambiguity.

### The clocks Linux offers

| Clock | Jumps? | Rate steered by NTP? | Use it for |
|---|---|---|---|
| `CLOCK_REALTIME` | Yes: steps, leap seconds, an administrator | Yes | Dates, log lines, certificate checks |
| `CLOCK_MONOTONIC` | No | Yes | Timeouts, retransmission timers, RTT. Stops during suspend |
| `CLOCK_BOOTTIME` | No | Yes | Like monotonic, but keeps counting during suspend: leases, key lifetimes |
| `CLOCK_MONOTONIC_RAW` | No | No | Measuring the hardware clock itself |
| `CLOCK_TAI` | Not at leap seconds | Yes | Timestamps shared with PTP systems |

The kernel documentation says that `CLOCK_REALTIME` "can jump backwards" and should be avoided for internal uses (`Documentation/core-api/timekeeping.rst`). `systemd-networkd` runs its DHCP lease timers on `CLOCK_BOOTTIME`, which is right: the server does not stop counting while the laptop sleeps.

## NTP: measuring a clock across a network

### Four timestamps

NTP version 4 is specified in RFC 5905. In the common client and server mode the client sends a request and the server answers. Each side notes when a packet leaves and arrives.

```mermaid
sequenceDiagram
  participant C as "Client clock"
  participant S as "Server clock"
  Note over C: "T1: request leaves"
  C->>S: "mode 3, transmit timestamp T1"
  Note over S: "T2: request arrives"
  Note over S: "T3: reply leaves"
  S->>C: "mode 4, origin T1, receive T2, transmit T3"
  Note over C: "T4: reply arrives"
```

From these the client computes (RFC 5905, section 8):

```text
offset (theta) = ((T2 - T1) + (T3 - T4)) / 2     how far the server is ahead of the client
delay  (delta) = (T4 - T1) - (T3 - T2)           round trip without the server's own time
```

The delay formula never mixes the two clocks: T4 - T1 uses only the client's and T3 - T2 only the server's. That is why it is right even when the clocks disagree by years. The offset formula mixes them on purpose, and the unknown one-way delays cancel **only if they are equal**.

> [!warning] Asymmetry cannot be seen
> If the request takes *d1* and the reply *d2*, the computed offset is wrong by (d1 - d2) / 2. No calculation on these four numbers can detect it. The error is at most half the round-trip delay. Encryption does not help either: an attacker who only delays packets in one direction shifts the clock without changing a byte (RFC 8915, section 8.6).

The server keeps nothing between requests. The client's timestamp goes out and comes back in the same exchange, so the client can match reply to request.

### The packet

The header is 48 bytes, sent over UDP to port 123.

| Field | Bits | Meaning |
|---|---|---|
| LI (leap indicator) | 2 | 0 no warning, 1 and 2 leap second coming, 3 clock not synchronized |
| VN (version) | 3 | 4 |
| Mode | 3 | 3 client, 4 server. 1 and 2 symmetric peers, 5 broadcast, 6 control |
| Stratum | 8 | Distance from a reference clock |
| Poll | 8, signed | Interval between messages, as a power of two in seconds |
| Precision | 8, signed | Clock precision, as a power of two in seconds |
| Root delay | 32 | Round-trip delay all the way to the reference clock |
| Root dispersion | 32 | Accumulated maximum error |
| Reference ID | 32 | Which source this server follows |
| Reference timestamp | 64 | When the server's clock was last corrected |
| Origin timestamp | 64 | T1 in a reply |
| Receive timestamp | 64 | T2 in a reply |
| Transmit timestamp | 64 | T3 in a reply, T1 in a request |

Extension fields (type, length, value) and a message authentication code may follow.

A 64-bit NTP timestamp has 32 bits of seconds since 1 January 1900 and 32 bits of fraction, a step of about 0.23 nanoseconds. The seconds wrap every 136 years, and the first wrap is on 7 February 2036 at 06:28:16 UTC. The format survives it because receivers only **subtract** timestamps, and wrapping subtraction gives the right difference if the clocks already agree within 68 years (section 6). A program that turns a timestamp into a date must work out the era by other means.

> [!info] RFC 5905 contradicts itself on mode numbers
> The text of section 3 says that clients send mode 4 and servers reply with mode 3. Section 7.3 and the rest of the document have it the other way round, and that is what everyone implements: **3 is the client, 4 is the server**. Erratum 3126 records this.

### Stratum

A **stratum 1** server is attached to a reference clock such as a GPS receiver. A server that takes its time from stratum 1 is stratum 2, and so on up to 15. A value of 16 means unsynchronized, and is sent as 0 on the wire.

Stratum counts hops. It does not measure quality: a nearby stratum 3 can be better than a distant stratum 1. The honest measure is **root distance**, half the root delay plus the root dispersion, which bounds the total error back to the reference clock. RFC 5905 rejects a server whose root distance exceeds 1 second. Root distance grows while a server hears nothing, so stale time disqualifies itself without any explicit "I am broken" message.

### From samples to a steady clock

```mermaid
flowchart LR
  P["Reply from each server"] --> F["Clock filter:<br/>of the last 8 samples,<br/>prefer the lowest delay"]
  F --> S["Selection:<br/>drop servers outside<br/>the majority"]
  S --> K["Cluster and combine:<br/>drop outliers,<br/>weighted average"]
  K --> D["Discipline:<br/>adjust frequency<br/>and phase"]
```

- **Clock filter.** Queues only ever add delay. The sample with the smallest round trip met the fewest queues, so its offset is the most trustworthy. The filter keeps eight samples and prefers the one with the lowest delay (section 10).
- **Selection.** Each server claims an interval, its offset plus or minus its root distance. The algorithm looks for the overlap that a majority shares and rejects the others as *falsetickers* (section 11.2.1). It is a vote, so it needs voters. With two servers that disagree, nothing can say which is right. RFC 8633 recommends at least four independent sources.
- **Discipline.** A feedback loop changes the **rate** of the clock, so the error shrinks smoothly. Changing the rate is called *slewing*. Setting a new value is a *step*. RFC 5905 steps only when the offset has stayed above 125 ms for 900 seconds, and expects the program to exit if it exceeds 1000 seconds.

Slewing is gentle but slow. At 500 ppm, the kernel's limit for the NTP frequency adjustment (`MAXFREQ` in `include/linux/timex.h`), removing 1 second takes 2000 seconds. `chronyd` can go faster by also changing the kernel tick, up to 83,333 ppm by default, which removes 1 second in 12.

**Polling.** Clients typically poll every 64 to 1024 seconds. A server that is asked too often may reply with a **Kiss-o'-Death** packet: stratum 0 and a four-letter code, such as `RATE` (slow down) or `DENY` (go away).

**SNTP** (Simple NTP) is the same packet format without the filtering and selection. It suits a client with one server and no dependents. `systemd-timesyncd` is an SNTP client. `chronyd` is a full NTP implementation.

### Better timestamps

The arithmetic is exact, so accuracy depends on where the timestamps are taken. RFC 9769 lists four places, from worst to best: in the program, in the kernel or driver, in the MAC chip, and at the physical layer.

There is a catch with the transmit timestamp. The exact departure time is known only after the packet has left, too late to write it into that packet. **Interleaved mode** (RFC 9769) solves this: each reply carries the precise transmit time of the *previous* reply. The packet format does not change. A client signals support by what it copies into the origin field.

### Security

Plain NTP has no authentication. The random part of the client's timestamp, echoed in the reply, stops only an attacker who cannot see the request. RFC 9109 adds a randomized client port for the same reason.

**Symmetric keys** authenticate packets with a shared key. RFC 8573 deprecates the original MD5 construction and requires AES-CMAC. Keys must be distributed by hand. Autokey, an older public-key scheme, should not be used (RFC 8633, section 4.2).

**NTS** (Network Time Security, RFC 8915) is the current answer. It splits the work in two.

```mermaid
sequenceDiagram
  participant C as "Client"
  participant K as "NTS-KE server, TCP 4460"
  participant N as "NTP server, UDP 123"
  C->>K: "TLS 1.3 handshake, ALPN ntske/1"
  K->>C: "Algorithm, NTP server address, 8 cookies"
  Note over C,K: "Both export keys from TLS. Connection closes"
  C->>N: "NTP request + unique ID + cookie + authenticator"
  Note over N: "Opens the cookie, recovers the keys"
  N->>C: "NTP reply + same ID + new encrypted cookie"
```

1. **Key establishment.** The client opens a TLS 1.3 connection ([[31 - TLS 1.3, Certificates and DTLS]]), receives a supply of cookies, and both sides derive keys from the TLS session.
2. **Time exchange.** Each NTP request carries one cookie. The cookie contains the session keys, encrypted with a key that only the servers know. The NTP server opens it, checks the packet, answers, and **forgets everything**.

The slow public-key work happens once and over TCP. The timing exchange stays one small UDP round trip, and the server stays stateless. Each cookie is meant to be used once, so an observer cannot use it to follow a client that moves between networks.

> [!warning] Time and certificates depend on each other
> A client with a badly wrong clock cannot tell whether a TLS certificate is valid, and it needs TLS to get secure time. RFC 8915 (section 8.5) lists mitigations: save the last known time to disk, never accept a certificate that expired before it, and use several sources. DNSSEC, whose signatures also expire, creates the same loop. Roughtime (RFC 10049, Experimental, October 2026) attacks the problem with long-lived server keys and signed coarse time.

NTS protects client and server mode only. It cannot prevent delay attacks, because the packets are genuine.

### Where NTP is going

NTPv5 is an Internet-Draft, not a standard (draft-ietf-ntp-ntpv5-10, 29 October 2026). Its list of changes reads like a review of forty years of experience: only client and server modes remain, the timestamp is no longer also the anti-spoofing cookie, the client no longer reveals its clock, the era number and the timescale are stated in the packet, and the algorithms are left out of the wire specification.

## PTP: moving the work into hardware

### What is different

The sources of error for NTP are software and queues. A packet may wait in the host before it leaves, wait in every switch, and wait again before the receiver's program runs. PTP removes both kinds.

> [!info] Source limits
> IEEE 1588 is not freely available and was not read for this file. The description uses RFC 9760 (the IETF Enterprise Profile), RFC 10030, the Linux kernel, and linuxptp v4.4, which implements the standard.

- **Hardware timestamps.** The network card records the time as the packet passes, using its own clock, the **PHC** (PTP hardware clock).
- **Help on the path.** Switches take part, as boundary clocks or transparent clocks. The table lists all four roles a device can have.

| Role | What it does |
|---|---|
| **Grandmaster** | The clock that everyone in the domain follows |
| **Ordinary clock** | An end device with one PTP port |
| **Boundary clock** | A switch that synchronizes itself on one port and serves time on the others |
| **Transparent clock** | A switch that measures how long it held each PTP packet and adds that time to a *correction field* in the message |

RFC 9760 uses the terms *timeTransmitter* and *timeReceiver* for the two sides of an exchange. Older texts and tools say master and slave.

### The exchange

```mermaid
sequenceDiagram
  participant M as "timeTransmitter"
  participant R as "timeReceiver"
  M->>R: "Sync (leaves at t1)"
  Note over R: "t2: hardware arrival time"
  M->>R: "Follow_Up (carries t1)"
  R->>M: "Delay_Req (leaves at t3)"
  Note over M: "t4: hardware arrival time"
  M->>R: "Delay_Resp (carries t4)"
```

```text
delay  = ((t2 - t1) + (t4 - t3)) / 2
offset = (t2 - t1) - delay               how far the receiver is ahead of the transmitter
```

This is the same mathematics as NTP, with the same blind spot. RFC 9760 (section 5) states that PTP, like NTP, assumes equal delay in both directions. PTP has only made the *variable* part small.

**Two-step and one-step.** A *two-step* clock sends Sync, reads the exact departure time from the hardware, and sends it in Follow_Up. A *one-step* clock has hardware that writes the time into the Sync packet as it leaves. This is the same problem that NTP's interleaved mode solves, with two other solutions.

**Choosing the leader.** Clocks send Announce messages that describe their quality. Every node runs the same *best clock algorithm* on them, and the result is a tree with the grandmaster at the root. If Announce messages stop, the election runs again.

**Transport.** PTP can run directly on Ethernet (EtherType `0x88F7`) or over UDP. Messages that need a timestamp use port 319 and all others use port 320, so simple hardware can recognise what to stamp. In the Enterprise Profile, Sync, Announce and Delay Request default to one message per second.

**Profiles.** The standard has many options, so industries define *profiles* that fix a consistent subset. Two devices that both "support PTP" may still not work together if their profiles differ.

### On Linux

The kernel exposes each hardware clock as `/dev/ptpN` and hands timestamps to programs through the `SO_TIMESTAMPING` socket option ([[19 - Sockets and IO Models]]). In linuxptp, `ptp4l` runs the protocol and steers the PHC, and `phc2sys` copies time from the PHC to the system clock. The PHC follows TAI and the system clock follows UTC, so `phc2sys` must know the 37-second difference.

### Choosing between them

| | NTP | PTP |
|---|---|---|
| Path | Any IP network, including the internet | A network you control, ideally with PTP-aware switches |
| Who drives it | Client asks when it wants | Server announces, often by multicast |
| Failure of a source | Client compares several and outvotes a bad one | One grandmaster per domain; use several domains for safety |
| Error estimate | Yes: root distance gives a maximum error | RFC 10030 lists this as something NTP has over PTP |
| Security | NTS, or shared keys | Shared keys in implementations that support it, such as linuxptp. NTS for PTP is only a draft (draft-ietf-ntp-nts-for-ptp-04) |
| Typical need | Logs, certificates, Kerberos, databases | Finance, telecom, industrial control, one-way latency measurement |

RFC 9760 (section 4) gives the demand from the financial industry as 100 microseconds down to 1 nanosecond.

The two are converging. RFC 10030 (August 2026) carries NTP messages inside PTP packets, so that NTP benefits from network cards and switches that only recognise PTP. It states that, with one-step end-to-end transparent clocks, this can match the accuracy of PTP clocks while keeping NTP's security and voting. chrony supports it fully since version 4.9.

**In AWS** (pages read 2026-12-24), every EC2 instance can reach the Amazon Time Sync Service over NTP at 169.254.169.123, or `fd00:ec2::123` on Nitro instances. Supported Linux instances in a *precision time* placement group also get a PTP hardware clock device. The NTP endpoints smear leap seconds and the hardware clock does not, so do not combine them around a leap second.

## Time in protocol design

### Which question are you asking?

| Need | Right tool | Why not the wall clock |
|---|---|---|
| "Has 200 ms passed?" | Local monotonic clock | The wall clock can step, making a timeout fire at once or never |
| "How long is the round trip?" | One host's clock, both readings | Two clocks add their offset to the result |
| "How long may you keep this?" | A duration in the message | An absolute expiry needs both clocks to agree |
| "Is this a repeat?" | A nonce or a sequence number | A timestamp needs synchronized clocks, and leaves a window |
| "Which came first?" | Sequence numbers from one source | Two events closer together than the clock error cannot be ordered by timestamp |
| "When did it happen, for people?" | Wall clock in UTC, with a stated error | This is what it is for |
| "What is the one-way delay?" | Synchronized clocks, PTP if the path is short | There is no way around it, and the clock error goes straight into the result |

### Replay windows

A **replay** is a genuine message, recorded and sent again. There are two simple defences.

- **Remember what you have seen.** The receiver stores identifiers and rejects repeats. This is exact, but the memory grows forever.
- **Reject what is old.** The sender adds a timestamp and the receiver drops messages outside a window. This needs no memory, but it needs agreeing clocks, and a replay inside the window succeeds.

Together they work: the timestamp limits how long identifiers must be remembered. The window must be at least the clock error plus the network delay. Kerberos uses 5 minutes as its usual allowance (RFC 4120).

TLS 1.3 does better for early data. The client does not send a date. It sends the **age** of its session ticket, measured on its own clock. The server knows when it issued the ticket, so it can work out when the message should arrive. Only the difference in clock *speed* over the ticket's life matters, not the offset. RFC 9846 (section 8.3) suggests a window of about ten seconds for internet clients, and adds that freshness alone does not prevent replay. See [[30 - Cryptography for Protocol Designers]] and [[51 - Protocol Design - Reliability, Performance and Security]].

### Defining a timestamp field

RFC 8877 gives a template for any protocol that carries a timestamp. The specification should state the size, the units, the epoch (the zero point), the wraparound period, the resolution, the effect of leap seconds, and the synchronization that is assumed.

| Format | Size | Resolution | Wraps after | Leap seconds |
|---|---|---|---|---|
| NTP 64-bit | 32 + 32 bits | About 0.23 ns | 136 years (2036) | Affected |
| NTP 32-bit | 16 + 16 bits | About 15 microseconds | About 18 hours | Affected |
| PTP truncated | 32 + 32 bits | 1 ns | 136 years (2106) | Not affected |

A counter or a random value belongs in its own field. NTPv4 uses one field both as a timestamp and as proof that the reply belongs to the request, and the NTPv5 draft separates them.

## Worked examples

### Decode a DHCPDISCOVER

> [!info] Illustrative
> Built offline with scapy from invented values (documentation MAC and IP addresses). Nothing was sent. The run of 202 zero bytes between the client address and the cookie is left out.

```text
0000  ff ff ff ff ff ff 00 00 5e 00 53 10 08 00 45 00
0010  01 48 00 00 40 00 40 11 39 a6 00 00 00 00 ff ff
0020  ff ff 00 44 00 43 01 34 0a a5 01 01 06 00 3d 1d
0030  7a 21 00 00 00 00 00 00 00 00 00 00 00 00 00 00
0040  00 00 00 00 00 00 00 00 5e 00 53 10 ...
0116  63 82 53 63 35 01 01 3d 07 01 00 00 5e 00 53 10
0126  37 08 01 79 03 06 2a 33 3a 3b 39 02 05 dc ff 00 ...
```

| Bytes | Field | Decoded |
|---|---|---|
| `ff ff ff ff ff ff` | Ethernet destination | Broadcast |
| `01 48` | IPv4 Total Length | 328 |
| `00 00 00 00`, `ff ff ff ff` | Source, destination | 0.0.0.0 to 255.255.255.255 |
| `00 44`, `00 43` | UDP ports | 68 to 67 |
| `01 34` | UDP Length | 308 |
| `01 01 06 00` | op, htype, hlen, hops | Request, Ethernet, 6-byte address, no relay |
| `3d 1d 7a 21` | xid | Transaction ID |
| `00 00`, `00 00` | secs, flags | Just started. BROADCAST flag clear |
| `63 82 53 63` | Magic cookie | Options follow |
| `35 01 01` | Option 53 | DHCPDISCOVER |
| `3d 07 01 00 00 5e 00 53 10` | Option 61 | Client identifier: hardware type 1 and the MAC address |
| `37 08 01 79 03 06 2a 33 3a 3b` | Option 55 | Wants 1, 121, 3, 6, 42, 51, 58, 59. RFC 3442 requires 121 before 3 |
| `39 02 05 dc` | Option 57 | Accepts messages up to 1500 bytes |
| `ff` | Option 255 | End. Zero bytes of padding follow |

The sizes add up:

```text
fixed fields              236
cookie                      4
options 3 + 9 + 10 + 4     26
end                         1
                          ---
                          267 bytes of BOOTP message
padding                    33   up to the 300-byte BOOTP minimum (RFC 1542, section 2.1)
                          ---
                          300
UDP length  300 + 8     = 308 = 0x0134
IPv4 length 308 + 20    = 328 = 0x0148
frame       328 + 14    = 342 bytes, without the FCS
```

Only 26 bytes of options say anything new. The rest is compatibility. This client puts its MAC address in option 61, the older style that RFC 4361 advises against.

### Decode classless routes

> [!info] Illustrative
> Encoded by hand from the rules in RFC 3442 and checked with a short script.

A server wants the client to use 192.0.2.254 for 198.51.100.128/25 and 192.0.2.1 for everything else.

```text
79 0e  19 c6 33 64 80  c0 00 02 fe   00  c0 00 02 01
```

- `79` is code 121 and `0e` is the length, 14.
- `19` is a prefix length of 25. Destination bytes needed: 25 / 8, rounded up, is 4. They are `c6 33 64 80`, 198.51.100.128.
- `c0 00 02 fe` is the router, 192.0.2.254.
- `00` is prefix length 0, the default route. It needs no destination bytes at all.
- `c0 00 02 01` is the router, 192.0.2.1.

First route 1 + 4 + 4 = 9 bytes, second 1 + 0 + 4 = 5, total 14. The encoding sends only the bytes that matter. Without the second route the client would have **no** default route, because it must ignore option 3.

### A one-hour lease when the server dies

> [!info] Illustrative
> Calculated from the rules in RFC 2131, section 4.4.5, without the random variation.

A lease of 3600 s gives T1 = 0.5 x 3600 = 1800 s and T2 = 0.875 x 3600 = 3150 s. The server stops at 1700 s. The client waits half the remaining time between attempts, but at least 60 s.

| Time (s) | State | Action | Next wait |
|---|---|---|---|
| 1800 | RENEWING | Unicast request | (3150 - 1800) / 2 = 675 |
| 2475 | RENEWING | Unicast request | 337.5 |
| 2812.5 | RENEWING | Unicast request | 168.8 |
| 2981.3 | RENEWING | Unicast request | 84.4 |
| 3065.6 | RENEWING | Unicast request | 42 is under the minimum, so 60 |
| 3125.6 | RENEWING | Unicast request | T2 comes first |
| 3150 | REBINDING | Broadcast request | (3600 - 3150) / 2 = 225 |
| 3375 | REBINDING | Broadcast request | 112.5 |
| 3487.5 | REBINDING | Broadcast request | 60 |
| 3547.5 | REBINDING | Broadcast request | Expiry comes first |
| 3600 | INIT | Address removed, DISCOVER starts | |

- **Outage tolerance.** A healthy client always holds at least half a lease. A server can be down for 1800 s here before the first client loses its address. New clients are affected at once.
- **Load.** With 10,000 clients, each renewing every 1800 s, the server handles 10,000 / 1800 = 5.6 renewals per second.

A longer lease buys tolerance and lowers the load. It also keeps addresses reserved for clients that have left, and delays every change in configuration.

### An NTP exchange with an uneven path

> [!info] Illustrative
> Invented clocks and delays. The timestamps were encoded with a script. The client is exactly 25 ms slow. The request takes 12 ms, the server 1 ms, and the reply 8 ms.

Readings as milliseconds after 2026-12-24 12:00:00 UTC, each on its own clock:

```text
T1 = 100   client
T2 = 137   server   100 + 25 (clock difference) + 12 (path)
T3 = 138   server
T4 = 121   client   138 - 25 + 8

delay  = (121 - 100) - (138 - 137)        = 21 - 1       = 20 ms   (true: 12 + 8 = 20)
offset = ((137 - 100) + (138 - 121)) / 2  = (37 + 17) / 2 = 27 ms   (true: 25)
error  = 27 - 25 = 2 ms                   = (12 - 8) / 2
```

The delay is exact. The offset is wrong by 2 ms, and nothing in the four numbers shows it. The client can only say that the truth lies within half the delay: 27 plus or minus 10 ms.

The server's reply in bytes:

```text
0000  24 02 06 e9 00 00 03 12 00 00 00 62 cb 00 71 7b
0010  ee d7 87 9b 00 00 00 00 ee d7 87 c0 19 99 99 99
0020  ee d7 87 c0 23 12 6e 97 ee d7 87 c0 23 53 f7 ce
```

- `24` is binary `00 100 100`: no leap warning, version 4, mode 4 (server). A request would start with `23`.
- `02` stratum 2. `06` poll 2^6 = 64 s. `e9` is -23 as a signed byte: 2^-23 s, about 0.12 microseconds.
- `00 00 03 12` root delay: 786 / 65,536 = 0.0120 s. `00 00 00 62` root dispersion: 98 / 65,536 = 0.0015 s. The server's own root distance is 0.0120 / 2 + 0.0015 = 7.5 ms.
- `cb 00 71 7b` reference ID: 203.0.113.123, the server's own source.
- `ee d7 87 c0` seconds: 4,007,102,400. Subtract 2,208,988,800 (the seconds from 1900 to 1970) to get Unix time 1,798,113,600, which is 2026-12-24 12:00:00 UTC.
- `19 99 99 99` fraction of T1: 429,496,729 / 2^32 = 0.100 s. The other two are 0.137 and 0.138 s.

The message is 48 bytes, so the IPv4 packet is 48 + 8 + 20 = 76 bytes.

### PTP with one transparent clock

> [!info] Illustrative
> Invented delays. The signs follow the arithmetic in linuxptp v4.4 (`tsproc.c` and `port.c`). The receiver is 1500 ns ahead. The cable takes 500 ns each way. A switch holds Sync for 1500 ns and Delay_Req for 300 ns.

```text
t1 = 0        transmitter
t2 = 3500     receiver     0 + 500 + 1500 + 1500 (clock difference)
t3 = 10000    receiver     the transmitter's clock shows 8500
t4 = 9300     transmitter  8500 + 500 + 300

Without the correction field:
delay  = ((3500 - 0) + (9300 - 10000)) / 2 = 2800 / 2 = 1400
offset = 3500 - 1400 = 2100                error 600 = (1500 - 300) / 2

With it, the queueing time is removed first:
t1' = 0 + 1500 = 1500       t4' = 9300 - 300 = 9000
delay  = ((3500 - 1500) + (9000 - 10000)) / 2 = 1000 / 2 = 500
offset = (3500 - 1500) - 500 = 1500        exact
```

The switch reported one number per packet, and the asymmetry was gone. The correction field is 64 bits in units of 2^-16 nanoseconds, so 1500 ns is sent as 1500 x 65,536 = 98,304,000, or `0x05dc0000`. It corrects time spent **inside** switches. If the cable itself were longer in one direction, the error would return.

## Design lessons

**1. Lend, do not give.**
- Decision: every DHCP address has a lifetime, and the client must keep renewing it.
- Trade-off: constant background traffic, and an outage once the leases run out. In return, state from vanished clients disappears by itself.
- Evidence: RFC 2131 (section 4.4.6) says that correct operation "does not depend on the transmission of DHCPRELEASE messages".

**2. Send durations, not dates.**
- Decision: lease times are relative seconds, measured by the client from the moment it sent its request.
- Trade-off: the receiver must account for the time in transit, and clock speeds can still differ slightly. In return, no clock synchronization is needed.
- Evidence: RFC 2131, sections 3.3 and 4.4.5. TLS 1.3 uses the same idea with ticket age (RFC 9846, section 8.3).

**3. Put the timers on one side.**
- Decision: only the DHCP client retransmits. The NTP server keeps nothing between requests.
- Trade-off: the server cannot push a change or notice a lost reply. In return, it is simple and scales with the number of requests, not the number of clients.
- Evidence: RFC 2131, section 4.1. RFC 5905 (section 8) says no flow control or retransmission is "provided or necessary".

**4. Make the client carry the server's state.**
- Decision: an NTS cookie holds the session keys, encrypted for the server. DHCP's `giaddr` and option 82 let the relay forget each request in the same way.
- Trade-off: more bytes in every packet, and server keys that must be rotated and shared between servers.
- Evidence: RFC 8915, sections 5.4 and 6; RFC 3046, section 2.2.

**5. Split slow trust from the fast path.**
- Decision: NTS does its public-key work once, over TCP and TLS, on a server that can be separate from the time server.
- Trade-off: two protocols and two ports, and a second thing that a firewall can block. In return, timing packets stay small, and a flood against key establishment does not stop existing clients.
- Evidence: RFC 8915, sections 1.3 and 8.3.

**6. Never answer with more than you received.**
- Decision: an NTS client that wants extra cookies must send placeholders of the same size.
- Trade-off: wasted bytes in the request. In return, a forged source address gains an attacker nothing, and equal sizes also keep the two path delays equal.
- Evidence: RFC 8915, sections 5.5 and 8.4. The opposite was NTP's `monlist` query, whose large replies were used in attacks from December 2013 (CVE-2013-5211). See [[22 - UDP and Datagram Transport]].

**7. Say how wrong you may be.**
- Decision: every NTP packet carries root delay and root dispersion, so each client can compute a bound on the error.
- Trade-off: 8 bytes and careful bookkeeping at every level. In return, clients can compare sources, and a stale source gets worse on its own.
- Evidence: RFC 5905, sections 4 and 10.

**8. Give each field one job.**
- Decision: the NTPv5 draft separates the anti-spoofing cookie from the timestamp, and the "unsynchronized" flag from the leap indicator.
- Trade-off: a new, incompatible header. The cost came from saving a few bytes at the start.
- Evidence: draft-ietf-ntp-ntpv5-10, section 3. RFC 9769 shows the effect in NTPv4: interleaved mode had to be signalled through special timestamp values, because some servers do not answer requests with unknown extension fields.

**9. Know what compatibility will cost you.**
- Decision: DHCPv4 kept the BOOTP format to use the relays that existed.
- Trade-off: 208 bytes of old fields in every message, one-byte option lengths, and later rules for splitting options. In return, it worked across routers from the first day.
- Evidence: RFC 2131, sections 1 and 2; RFC 3396. DHCPv6, without that constraint, has a 4-byte header.

**10. Put the measurement where the event happens.**
- Decision: PTP timestamps in the network hardware and lets switches report the delay they add.
- Trade-off: it needs hardware on the whole path, and the switches now modify packets, which conflicts with end-to-end encryption and authentication.
- Evidence: RFC 9769, section 1, on where timestamps are taken; RFC 9760, section 17, on transparent clocks that alter content.

**11. Randomize anything that many clients do together.**
- Decision: DHCP adds random delays to the first message, to retries and to T1 and T2.
- Trade-off: a little extra delay for each client. In return, a power cut does not produce a synchronized flood.
- Evidence: RFC 2131, sections 4.1, 4.4.1 and 4.4.5; RFC 9915, section 15.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Host has a 169.254.x.x address | No DHCP answer: no relay on this link, an empty pool, or a blocked port | Look for the DISCOVER at the relay and at the server. Check pool usage |
| First lease works, but every renewal waits until T2 | A firewall permits relay-to-server traffic only, and T1 renewals are direct unicast | Permit clients to the server on UDP 67, or use RFC 5107 on the relay |
| Some hosts get a wrong router or DNS server | A second DHCP server on the link, often a home router or a test VM | Find its MAC address in a capture. Accept server messages only from trusted switch ports |
| Two virtual machines fight over one address | Cloned images share the DUID and machine identity | Reset the identity in the image |
| Client loses its default route after routes were added on the server | Option 121 is sent without a default route, and the client must ignore option 3 | Add 0.0.0.0/0 to option 121 |
| A firewall rule on the host does not stop its DHCP client | Clients such as `systemd-networkd` send and receive the first messages on packet sockets (`AF_PACKET`), which see packets outside the IP layer's netfilter hooks. See [[18 - The Linux Packet Path]] | Filter on the switch, or in the nftables `netdev` hooks, which run closer to the device |
| A DHCP client in a virtual machine ignores valid replies | The reply came from the same physical host with its checksum left for hardware to finish, and an old client treats it as corrupt | Update the client. Current ones ask the kernel for the checksum status (`PACKET_AUXDATA`) |
| Clock is stable but wrong by a constant amount | Asymmetric path, for example different routes in each direction | Use a closer server, or several with different paths |
| Clock is wrong by exactly 37 s | TAI and UTC were confused between PTP and the system clock | Check the UTC offset used by `phc2sys` |
| Clock is wrong by up to 1 s around a leap second | Smeared and normal servers were mixed | Use one kind only |
| NTP client reports a source as a falseticker | It disagrees with the majority | Check that server. With only two sources, add more |
| New TLS connections or tokens fail on one host | Its clock is outside the validity window | Check the clock first, then the certificate |
| Timeouts fire early, late or never after a time change | The program measures intervals with the wall clock | Use `CLOCK_MONOTONIC` or `CLOCK_BOOTTIME` |

## Debugging

Work in the order in which the host needs things: link, address, route, name resolution, time.

**DHCP.** One capture on the client's link shows most problems. Filter on the ports and print the options:

```text
tcpdump -ni eth0 -vv -e 'udp port 67 or udp port 68'
```

| What you see | What it means |
|---|---|
| DISCOVER only | No server heard it, or the answer is lost. Capture at the relay next |
| DISCOVER and OFFER repeating | The client rejects the offer. Compare `xid` and the client identifier |
| REQUEST followed by NAK | The client asked for an address from another network |
| ACK followed by DECLINE | Another host already uses the address |
| Offers from two server identifiers | Two servers. Check that both are meant to be there |

With `systemd-networkd`, `networkctl dhcp-lease eth0` prints the lease with its options, and the journal names the state and the T1 and T2 timers when debug logging is on.

**NTP with chrony.**

| Command | Look at |
|---|---|
| `chronyc tracking` | System time offset, root delay, root dispersion, leap status |
| `chronyc sources -v` | Which source is selected (`*`), which is a falseticker (`x`), and reachability |
| `chronyc sourcestats` | Drift and jitter for each source |
| `chronyc ntpdata` | Each packet field, and whether timestamps came from hardware, kernel or daemon |
| `chronyc authdata` | NTS state and the number of cookies left |

The *Reach* value is an eight-bit history written in octal. `377` means that the last eight polls were all answered. An error estimate from `tracking` is system time offset + root dispersion + half the root delay.

**Hardware timestamps and PTP.** `ethtool -T eth0` lists what the network card can stamp and which PTP clock it uses. In `ptp4l` output, watch the offset and the path delay. A path delay that moves suggests a switch on the path that is not PTP-aware.

**Applications.** If only one program sees strange times, check which clock it reads before you blame the time service.

Capture tools and general method are in [[46 - Measuring and Debugging Networks]].

### Where standards and implementations differ

Versions: Linux v7.4, systemd v263, chrony 4.9. AWS pages read 2026-12-24.

| Topic | What the standard says | What the implementation does | What it means |
|---|---|---|---|
| Address check after ACK | Client SHOULD probe the address (RFC 2131, sections 2.2 and 3.1; RFC 5227) | `systemd-networkd` does not by default: `SendDecline=` is false (`man/systemd.network.xml`) | Duplicate addresses can go unnoticed. The full check takes 4 to 7 s, which explains the choice |
| Start-up delay | Client SHOULD wait 1 to 10 s before the first DISCOVER (RFC 2131, section 4.4.1) | `systemd-networkd` skips it, with a comment that says so (`sd-dhcp-client.c`) | Faster boot. Many hosts starting together hit the server at once |
| DHCP in the kernel at boot | First retry after about 4 s, doubling to 64 s. Renew at T1 (RFC 2131, sections 4.1 and 4.4.5) | First wait 2 to 3 s, growth 7/4, cap 30 s. Lease options are never read and nothing is renewed (`net/ipv4/ipconfig.c`) | Fine for a network boot. Something else must take over the lease |
| IPv6-only preferred after a reboot | Client in INIT-REBOOT SHOULD also stop DHCPv4 (RFC 8925, section 3.2) | `systemd-networkd` honours the option only before its first DHCPREQUEST (`sd-dhcp-client.c`) | A returning client may keep its IPv4 lease |
| Kiss codes DENY and RSTR | Client MUST stop sending to that server (RFC 5905, section 7.4) | `chronyd` acts on RATE and on the NTS code NTSN only (`ntp_core.c`, `nts_ntp_client.c`) | A server cannot rely on DENY. It must drop the traffic itself |
| Maximum root distance | 1 s (RFC 5905, section 7.2) | 3 s in `chronyd`, 5 s in `systemd-timesyncd` | Worse servers are accepted. Lower it if you depend on the bound |
| When to step the clock | Above 125 ms for 900 s (RFC 5905, section 11.3) | `chronyd` always slews unless `makestep` is set. `systemd-timesyncd` steps at once from 0.4 s | With timesyncd, the wall clock can jump at any time |
| Assumed drift | 15 ppm (RFC 5905, section 7.2) | 1 ppm in `chronyd` (`maxclockerror`) | Error bounds are tighter, and too optimistic for a poor crystal |
| Leap smearing on public servers | MUST NOT (RFC 8633, section 3.7.1) | AWS smears on its public service, `time.aws.com` | Do not mix it with other public servers around a leap second |

The standards also disagree with themselves or have been changed:

| Topic | Older or wrong text | Use instead |
|---|---|---|
| NTP mode numbers | RFC 5905, section 3: client sends mode 4 | Client is 3, server is 4 (section 7.3, erratum 3126) |
| Kiss code RATE | RFC 5905, section 7.4: "reduce its polling interval" | **Increase** the interval, that is, ask less often (verified erratum 3007) |
| Client identifier in replies | RFC 2131, table 3: server MUST NOT return it in OFFER and ACK | Server MUST return it if the client sent it (RFC 6842) |

> [!warning] The defaults that can hurt
> Skipped address checks can put two hosts on one address, and a stepping clock can break software that measures time with it. Both are in the table above.

## Checklist

**Running DHCP**
- [ ] Every client link has a server or a relay, and the server can see `giaddr`.
- [ ] Clients can reach the server directly on UDP 67 for renewals, or RFC 5107 is in use.
- [ ] The lease is at least twice as long as the longest server outage you want to survive.
- [ ] Option 121, if used, contains the default route.
- [ ] Switches accept server messages only from trusted ports.
- [ ] Images are built without a machine identity.

**Running time**
- [ ] At least four independent sources, or one trusted provider and a clear reason.
- [ ] No mix of smeared and normal servers.
- [ ] NTS where the server supports it, and no automatic fallback to plain NTP.
- [ ] Offset and root distance are monitored, not only "the daemon runs".
- [ ] The clock may step at boot only.
- [ ] For PTP: one profile everywhere, and known behaviour of every switch on the path.

**Designing a protocol**
- [ ] Timeouts and RTT use a monotonic clock.
- [ ] Lifetimes are sent as durations.
- [ ] Any dependence on synchronized clocks is written down, with the tolerated error.
- [ ] Timestamp fields state size, unit, epoch, wraparound and leap second behaviour (RFC 8877).
- [ ] Replay protection does not rest on timestamps alone.
- [ ] The protocol still works, perhaps with less, when the clock is wrong.
- [ ] Replies are never larger than requests from unverified senders.

## Try it yourself

1. In two network namespaces joined by a veth pair, run a small DHCP server on one side and a client on the other, with a lease of two minutes. Capture the traffic. Observe which messages are broadcast and which are unicast, and when T1 and T2 happen after you stop the server.
2. Add a third namespace as a router with a relay. Observe how `giaddr` and `hops` change, and which messages skip the relay.
3. Write a small program that computes NTP offset and delay between two processes on one machine, where the true offset is zero. Add delay in one direction only with `netem` on a veth pair. Compare the reported offset with the delay you added.
4. In the same program, take timestamps in user space and then with `SO_TIMESTAMPING` software timestamps. Observe how the spread of the results changes when the machine is busy.

## Sources

**RFCs** (status checked in the RFC index)
- RFC 2131, Dynamic Host Configuration Protocol, updated by RFC 3396, RFC 4361, RFC 5494 and RFC 6842
- RFC 2132, DHCP Options and BOOTP Vendor Extensions; RFC 951, Bootstrap Protocol; RFC 1542, Clarifications and Extensions for the Bootstrap Protocol
- RFC 3046, DHCP Relay Agent Information Option; RFC 5107, DHCP Server Identifier Override Suboption
- RFC 3118, Authentication for DHCP Messages; RFC 3396, Encoding Long Options in DHCPv4; RFC 3442, The Classless Static Route Option for DHCPv4
- RFC 3927, Dynamic Configuration of IPv4 Link-Local Addresses; RFC 5227, IPv4 Address Conflict Detection
- RFC 4039, Rapid Commit Option for DHCPv4; RFC 4361, Node-specific Client Identifiers for DHCPv4; RFC 6842, Client Identifier Option in DHCP Server Replies
- RFC 7844, Anonymity Profiles for DHCP Clients; RFC 8925, IPv6-Only Preferred Option for DHCPv4
- RFC 9915, Dynamic Host Configuration Protocol for IPv6 (STD 102, obsoletes RFC 8415)
- RFC 5905, Network Time Protocol Version 4, updated by RFC 7822, RFC 8573, RFC 9109, RFC 9748 and RFC 9769, with its errata page (read 2026-12-24)
- RFC 8573, Message Authentication Code for NTP; RFC 8633, NTP Best Current Practices; RFC 8915, Network Time Security for NTP; RFC 9109, NTPv4 Port Randomization; RFC 9769, NTP Interleaved Modes
- RFC 9760, Enterprise Profile for the Precision Time Protocol; RFC 10030, NTP over PTP; RFC 10049, Roughtime (Experimental)
- RFC 8877, Guidelines for Defining Packet Timestamps; RFC 9846, TLS 1.3, section 8.3; RFC 4120, Kerberos V5

**Internet-Drafts** (not standards)
- draft-ietf-ntp-ntpv5-10, Network Time Protocol Version 5, 29 October 2026
- draft-ietf-ntp-nts-for-ptp-04, NTS4PTP, 7 August 2026

**Project documentation and code**
- Linux v7.4: `Documentation/networking/timestamping.rst`, `Documentation/driver-api/ptp.rst`, `Documentation/core-api/timekeeping.rst`, `include/linux/ptp_classify.h`, `include/linux/timex.h`, `include/uapi/linux/if_ether.h`, `kernel/time/ntp.c`, `net/ipv4/ipconfig.c`
- The GitHub repository `systemd/systemd` at tag v263: `src/libsystemd-network/sd-dhcp-client.c`, `src/timesync/timesyncd-manager.c`, `man/systemd.network.xml`, `man/networkd.conf.xml`
- The chrony GitLab repository `chrony/chrony` at tag 4.9: `doc/chrony.conf.adoc`, `doc/chronyc.adoc`, `doc/faq.adoc`, `ntp_core.c`, `nts_ntp_client.c`
- The GitHub repository `nwtime/linuxptp` at tag v4.4: `README.org`, `ptp4l.8`, `phc2sys.8`, `tsproc.c`, `port.c`, `msg.h`

**Other official pages** (read 2026-12-24)
- IANA, BOOTP Vendor Extensions and DHCP Options registry
- BIPM, Resolution 5 of the 28th CGPM (2026), On the technical actions needed to ensure the continuity of UTC
- IERS, Bulletin C 72, 6 July 2026
- NVD, records for CVE-2024-3661 and CVE-2013-5211
- AWS, Amazon EC2 User Guide, pages on the Amazon Time Sync Service

**Not read:** IEEE 1588 (PTP) is not freely available. Statements about PTP come from the RFCs and code listed above.

## Self-check questions

1. Why does the client broadcast its DHCPREQUEST even though it already knows which server it chose?
2. A client gets its first lease through a relay, but renewals fail until T2. What is the likely cause?
3. Why does DHCP send lease times as durations, and why does the client count from when it sent the request?
4. An NTP client measures T1 = 0, T2 = 60, T3 = 62, T4 = 42 (milliseconds). What are the delay and the offset, and how large can the offset error be?
5. Why does NTP trust the sample with the lowest round-trip delay the most?
6. How does an NTS server authenticate packets without storing anything about its clients?
7. What does a PTP transparent clock correct, and what can it not correct?
8. Your protocol rejects messages older than 30 seconds. What does it assume, and what must you add to stop replays?

> [!success]- Answers
> 1. One broadcast accepts one offer and tells every other server that its offer was declined, so they can reuse the addresses.
> 2. T1 renewals are unicast from client to server and bypass the relay. A firewall or a missing route blocks that direct path. The T2 broadcast goes through the relay again.
> 3. The two clocks need not agree on the date. Counting from the send time makes the client's lease end no later than the server's, so the client lets go first.
> 4. Delay = (42 - 0) - (62 - 60) = 40 ms. Offset = ((60 - 0) + (62 - 42)) / 2 = 40 ms. The error is at most half the delay, 20 ms.
> 5. Queues only add delay. The fastest round trip met the least queueing, so its two directions are the closest to equal.
> 6. The client sends back a cookie that contains the session keys, encrypted with a key only the servers know. The server recovers the keys from it, answers, and forgets them.
> 7. It corrects the time a packet spends inside that switch. It cannot correct cables of unequal length, or delay in devices that do not support PTP.
> 8. It assumes that both clocks agree within 30 seconds minus the network delay. A replay within the window still succeeds, so store the identifiers seen during the window, or use a nonce or a sequence number.

**Next:** [[35 - HTTP Semantics and HTTP 1.1]]
