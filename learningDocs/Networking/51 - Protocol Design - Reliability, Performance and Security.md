#networking #design

# Protocol Design - Reliability, Performance and Security

> [!abstract] What you will learn
> - How to choose what your protocol runs on: TCP, QUIC, UDP, raw IP or Ethernet, and what each choice gives and costs.
> - How to build reliability: retransmission schemes, packet numbering, acknowledgements, timers and forward error correction, with the arithmetic that decides between them.
> - How ordering, flow control and packet size create waiting, and how to limit it.
> - What the IETF requires of any new protocol that sends traffic on shared networks, above all congestion control.
> - How to open a connection quickly, keep it alive through NATs, and move it to a new address.
> - How to avoid becoming an amplifier, exhausting your own server, or accepting replayed and downgraded handshakes.
> - How these choices depend on each other, so that you can check a design as a whole.

## Summary

A protocol is a set of choices, and most of them have been made before by someone who published the result. This file goes through the choices in the order in which they constrain each other. [[50 - Protocol Design - Principles]] covers the ideas behind good protocols, such as layering, versioning and extensibility. This file covers the engineering.

First write down the service you offer: what is delivered, in what order, by when, to whom, and against which attacker. Then choose a substrate, meaning the protocol you run on. RFC 8085, the IETF's guidance for anything built on UDP, says that an existing transport is the recommended choice and that custom mechanisms "will struggle to easily duplicate" what TCP has gained over decades (section 3). If you still need your own transport, UDP is the practical base on the internet.

Six results carry most of the weight:

1. **Give every transmission its own number, and number the data separately.** This one decision removes the ambiguity that made TCP loss detection hard (RFC 9002, section 4.2), and it also supplies the encryption nonce and the replay check.
2. **Use acknowledgements to detect loss, and a timer only as the last resort.** The timer needs a 1 second start value when the path is unknown, exponential backoff, and clean time samples (RFC 8961, section 4).
3. **Congestion control is not optional on shared networks.** Repair traffic, probes and keepalives count too.
4. **Do not send much to an address that has not proved itself.** The usual limit is three times the bytes received (RFC 9000, section 8).
5. **Identify a connection by something other than its addresses**, and be ready to change that identifier so that observers cannot follow a user.
6. **Every round trip you remove from the handshake removes a proof.** Data sent in the first packet can be replayed, and the receiver cannot know from the protocol alone.

> [!info] Terms used throughout
> ACK: acknowledgement, a message that says what arrived. RTT: round-trip time. BDP: bandwidth-delay product, the number of bytes that fit in one round trip at full rate. AEAD: authenticated encryption with associated data, a cipher that hides the payload and detects any change to payload or header. Nonce: a number that must never repeat under one AEAD key. NAT: network address translation, a device that rewrites addresses and ports. 5-tuple: protocol, two addresses and two ports.

Two topics introduced here have their own files: [[28 - Forward Error Correction and Network Coding]], and, if your protocol keeps state on more than one node, [[47 - State Replication, Consensus and Storage Protocols]].

## Write the contract first

Answer these questions before drawing a header. Each answer removes options later.

| Question | Why it matters | Decides |
|---|---|---|
| Is late data still useful? | Retransmission costs at least one RTT | Retransmit, protect in advance, or let it go |
| Must data arrive in order, and across what scope? | Order makes later data wait for earlier data | One stream, many streams, or independent messages |
| How large is a unit, and how often is it sent? | Small units are dominated by overhead, large ones span packets | Framing, segmentation, flow control |
| Who starts, and can the receiver say no? | A receiver without a brake can be flooded | Flow control, admission limits |
| Is one operation safe to perform twice? | Networks duplicate, clients retry, attackers replay | Early data, retry rules, operation identifiers |
| Shared network or a fabric you control? | The rules for congestion control and packet size differ | Congestion control, substrate |
| Can endpoints change address? | NATs and mobile hosts do this without notice | Connection identifiers, path validation |
| Which attackers: off the path, on the path, or the peer itself? | Each needs a different defence | Encryption, tokens, resource limits |

One question is easy to forget: **what does an acknowledgement mean?** A transport ACK says that the peer's transport processed the packet. RFC 9221 (section 5.2) warns that this does not guarantee that the application processed the data, so the signal "cannot replace application-layer signals that indicate successful processing". If your users need "the record is stored", define a separate message for it. No amount of transport reliability supplies it.

## Choose the substrate

The substrate decides where you can run, what you get for free and what you can never fix.

| Substrate | You get | You must build | Main limits | Choose it when |
|---|---|---|---|---|
| TCP, normally with TLS | Reliability, order, flow and congestion control, wide reach, mature offloads | Message framing, multiplexing | One ordered byte stream, so one loss delays everything behind it. The connection is tied to its addresses | Data is naturally one ordered stream, or reach matters most |
| QUIC, with streams or datagrams | All of the above per stream, encryption, migration, unreliable datagrams (RFC 9221) | The application mapping | Some networks block UDP. More CPU work in user space | You want a modern transport and your novelty is above it |
| UDP | Ports, a checksum, message boundaries | Everything else | You own congestion control, loss recovery, security and packet size | The transport itself is your novelty |
| Raw IP with a new protocol number | 8 more bytes, a clean start | Everything, including demultiplexing | Many middleboxes understand only TCP and UDP (RFC 8085, section 3) | Closed networks and experiments |
| Ethernet with an EtherType | The lowest overhead | Everything, including addressing beyond one link | Does not cross a router | One layer 2 domain, such as a storage or control network |

Points that the table cannot show:

- **UDP is not a performance penalty by nature, but it is a different cost profile.** The kernel does much less for you. Batching and segmentation offload narrow the gap, see [[19 - Sockets and IO Models]].
- **UDP is sometimes blocked.** RFC 9308 (section 2) reports studies in which 3% to 5% of networks blocked all UDP. A protocol on UDP must accept failure there or fall back to TCP. A fallback must not silently drop confidentiality or integrity.
- **A new IP protocol number can pass every laboratory test and fail with the second user behind a NAT**, because there are no ports to tell the two apart. [[15 - NAT, Firewalls and Middleboxes]] walks through this case. IANA reserves numbers 253 and 254 for experiments (RFC 3692; registry read 2026-12-24).
- **Raw IP also loses spreading.** Many routers and network cards choose a path or a CPU by hashing addresses and ports. Without ports, all traffic between two hosts tends to share one path and one queue, see [[12 - IP Forwarding and Route Lookup]] and [[18 - The Linux Packet Path]].
- **Raw sockets need privilege.** On Linux, creating one requires the `CAP_NET_RAW` capability (Linux v7.4 `net/ipv4/af_inet.c`). A user-space library on UDP needs none, which matters for adoption.

> [!tip] Rule of thumb
> Start with QUIC streams or QUIC datagrams and list what they cannot do for you. If the list is empty, your protocol belongs at layer 7. If it is not empty, that list is the justification for your transport. Test it by building the first prototype on an existing QUIC library and measuring the exact shortfall.

```mermaid
flowchart TD
    A["Is existing QUIC or TCP good enough?"] -->|"yes"| B["Design a layer 7 protocol on it"]
    A -->|"no, and you can say why"| C{"Must it cross networks you do not run?"}
    C -->|"yes"| D["UDP, plus a fallback for networks that block UDP"]
    C -->|"no"| E{"Must it cross a router?"}
    E -->|"yes"| F["UDP by default, raw IP only with full control of the path"]
    E -->|"no"| G["UDP by default, own EtherType if every byte or cycle counts"]
```

## Reliability

### Retransmission schemes

ARQ (automatic repeat request) means: detect a missing packet and send its content again. There are three classic forms. RFC 3366 describes them for links, and the same logic applies end to end.

| Scheme | Sender may have in flight | On one loss | Receiver keeps | Good for |
|---|---|---|---|---|
| Stop-and-wait | 1 packet | Resends that packet | Nothing | Tiny exchanges, constrained devices, handshakes |
| Go-back-N | N packets | Resends from the lost packet onward | Nothing out of order | Receivers without memory, on paths with almost no loss |
| Selective repeat | N packets | Resends only what is missing | Out-of-order data, up to the window | Everything else |

Stop-and-wait delivers one packet per RTT, so its throughput falls as distance grows. Go-back-N wastes up to a full window for every loss. The first worked example puts numbers on this: at 100 Mbit/s, 50 ms and 1% loss, the three schemes reach about 0.2%, 17% and 99% of the link.

Selective repeat needs a larger number space. RFC 3366 (section 1.4.2) gives the rule: the sequence space must be larger than twice the window. Otherwise the receiver cannot tell an old retransmission from new data.

A fourth option is **no retransmission by the transport**. The transport detects loss, reacts to congestion and tells the application, which decides. QUIC datagrams work this way (RFC 9221, sections 5.2 to 5.4). This suits live data, where a newer value replaces the lost one.

### Number transmissions, not data

TCP uses one number for two purposes: the position of the data and the identity of the transmission. When a segment is sent twice and one ACK comes back, the sender cannot tell which copy it answers. RFC 9002 (section 4.2) calls this the retransmission ambiguity problem.

QUIC separates the two. A packet number identifies one transmission and is never reused. A stream offset inside the packet identifies the data. Lost data goes out again in a new packet with a new number. The gains are large for a small cost:

- Every ACK gives an unambiguous RTT sample.
- A higher number always means "sent later", so loss detection becomes a comparison.
- A late ACK for a packet already declared lost proves that the retransmission was unnecessary.
- The number can be the AEAD nonce and the replay counter, because it never repeats.

**Retransmit information, not packets.** A lost packet may have carried stream data, a window update and an ACK. By the time the loss is known, the last two are out of date. RFC 9000 (section 13.3) therefore sends the current value in a new frame. It also lets data be repacked if the path MTU has shrunk.

**Send a short number.** The header can carry only the low bits, and the receiver restores the rest from the largest number it has seen. The sender must use enough bits to cover more than twice the distance from the largest acknowledged packet (RFC 9000, section 17.1). The second worked example decodes one.

### Acknowledgement design

An ACK is the feedback channel for loss detection, RTT measurement, congestion control and sender memory. Four decisions define it.

**What it says.**

| Form | Cost | Weakness |
|---|---|---|
| Cumulative: "everything below N" | One number | Reveals one hole per round trip |
| Cumulative plus bitmap | Fixed size, fast to process | Covers a limited span |
| Ranges | Grows with the number of holes | Needs a cap on state and size |
| Negative (NACK): "I miss N" | Almost nothing without loss | Silence is ambiguous: all is well, or nothing arrives |

Ranges are the general answer. TCP has room for only three or four selective ranges in its options. QUIC allows many, which speeds recovery under high loss (RFC 9002, section 4.5). NACKs fit multicast, where thousands of positive ACKs would flood the sender. They need random backoff and suppression so that receivers do not all complain at once, as in NORM (NACK-Oriented Reliable Multicast, RFC 5740, section 5.3). A NACK protocol also needs another way to notice that the last packet of a transfer is missing, because no later packet reveals the gap.

**Whether it is final.** TCP allows a receiver to discard data it has already reported in a selective ACK (RFC 2018, section 8). The sender must therefore keep that data until the cumulative ACK covers it. QUIC forbids this, which simplifies both sides (RFC 9002, section 4.4). Make ACKs final unless you have a strong reason.

**How often it is sent.** Frequent ACKs give faster reaction. Sparse ACKs save CPU and return capacity.

- **Documented:** ACK at least every second packet that needs one (RFC 9000, section 13.2.2; RFC 9293, section 3.8.6.3 for TCP).
- **Documented:** ACK at once when a packet arrives out of order, leaves a gap, or carries a congestion mark (RFC 9000, section 13.2.1).
- **Documented:** bound the delay and tell the peer the bound. QUIC declares `max_ack_delay`, 25 ms if absent (RFC 9000, section 18.2). TCP only requires less than 500 ms, so a TCP sender has to guess.
- Fast paths want fewer ACKs. draft-ietf-quic-ack-frequency-14 lets a sender ask its peer for a different rate. It is an Internet-Draft, not a standard, and that version expired on 9 August 2026 (datatracker read 2026-12-24). The lesson is to make ACK policy adjustable by the sender from the start.

**What else it carries.** Include the time the receiver held the ACK, so that the sender can subtract it from the RTT. Include counts of ECN marks (explicit congestion notification, marks set by routers instead of dropping). Both are cheap now and hard to add later.

> [!warning] ACKs come from a party you may not trust
> A receiver can acknowledge packets it never received, to make the sender go faster. RFC 9000 (section 21.4) suggests skipping a packet number now and then: an ACK for the skipped number exposes the cheat. Also avoid ACK loops. A packet that contains only ACKs must not itself demand an ACK (RFC 9000, section 13.2.1).

### Detecting loss

There are two kinds of evidence.

**Later packets arrived.** If packet 10 is acknowledged and packet 7 is not, packet 7 is lost or late. QUIC declares it lost when either limit is passed (RFC 9002, section 6.1):

- packet threshold: a packet numbered at least 3 higher has been acknowledged;
- time threshold: it was sent more than 9/8 of an RTT ago, and a later packet has been acknowledged.

Low limits repair faster but mistake reordering for loss. The time rule tolerates more reordering on fast links, where many packets pass in a millisecond. Reordering tolerance is also a gift to the network: a protocol that survives reordering can be spread over several paths. If you count packets only, you force the network to keep your flow in order forever.

**Nothing arrived.** If the last packets of a message are lost, no later packet exists to reveal it. Only time can. RFC 8961 (section 4) sets the rules for this last-resort timer, for any protocol:

| Rule | Requirement |
|---|---|
| Start value | At least 1 second when nothing is known about the path |
| Basis | Several recent samples of the time until feedback, including the peer's processing delay |
| Sampling | At least once per RTT, or as often as data is exchanged |
| Clean samples | Never use a sample if you cannot tell which copy was acknowledged |
| Reaction | Treat the detected loss as congestion |
| Backoff | Increase the timer exponentially at each expiry. Any maximum must be at least 60 seconds |

QUIC refines this into a **probe timeout** (PTO). When it expires, the sender does not declare anything lost. It sends one or two probe packets to provoke an ACK, and the ACK then shows what is missing (RFC 9002, section 6.2). The formula is:

```text
PTO = smoothed_rtt + max(4 * rttvar, 1 ms) + max_ack_delay
```

The interval doubles at each consecutive expiry. Only when losses span about three PTOs does QUIC collapse its window (section 7.6). TCP's tail loss probe follows the same idea, see [[24 - TCP Reliability and Flow Control]].

### Forward error correction

FEC (forward error correction) sends extra repair packets in advance, so that the receiver can rebuild a loss without asking. With a good block code, any *k* packets out of *k + r* restore the *k* originals. Reed-Solomon codes have this property (RFC 5510).

FEC buys time with bandwidth. The trade depends on four things:

| Factor | Favours FEC | Favours retransmission |
|---|---|---|
| Deadline | Shorter than one RTT plus detection time | Longer |
| Loss pattern | Scattered single losses | Bursts longer than the repair count |
| Cause of loss | Radio noise | Congestion, where more traffic makes it worse |
| Audience | Multicast: one repair packet fixes different losses at different receivers | One receiver |

Two traps deserve attention. First, **the block adds delay**. The receiver may wait until the end of the block to repair the first packet. RFC 8681 (section 1.1) describes this conflict between robustness and latency, and specifies sliding-window codes to reduce it. Second, **FEC can hide congestion**. If repaired losses are not reported, the sender never slows down. RFC 9265 (section 1) warns against this. Count the losses before repair, and send repair packets inside the congestion window, not on top of it.

**Documented:** WebRTC implementations should prefer retransmission when the RTT fits the latency budget, and otherwise send only as much FEC as the observed loss needs (RFC 8854, section 8).

The most useful place for FEC in a general protocol is the **tail** of a message. There the sender has nothing more to send, and a loss costs a full probe timeout. RFC 9265 (section 4) names this case. The fifth worked example shows how much burst loss weakens FEC.

## Ordering and head-of-line blocking

Head-of-line blocking means that data which has arrived must wait for data which has not. It appears wherever unrelated items share one ordered queue.

| Scope of order | Example | A loss delays |
|---|---|---|
| Whole connection | TCP | Everything after it |
| Per stream | QUIC, SCTP | Only that stream |
| None | UDP, QUIC datagrams | Nothing, but the application must cope |
| Partial | Messages with explicit dependencies | Only what depends on it |

Ordering per stream does not remove every wait. Four places bring it back:

- **Packing.** If one packet carries pieces of five streams, its loss delays all five. Filling packets from one stream at a time limits the damage.
- **Shared state above the transport.** A header compressor that updates one table across streams makes those streams depend on each other again. [[36 - HTTP 2 and HTTP 3]] explains how QPACK handles this.
- **Shared limits.** One stalled reader can hold the connection's buffer, and all other streams stop. See flow control below.
- **The layer below.** Streams inside one TCP connection share TCP's order, which is what happened to HTTP/2.

Give the application the smallest order it can live with, and make the choice per stream or per message, not per connection. Once applications depend on total order, you cannot take it away.

## Flow control

Flow control protects the receiver's memory. Congestion control protects the network. They are separate limits, and the sender obeys the lower one.

Three common forms:

| Form | How it works | Watch for |
|---|---|---|
| Relative window (TCP) | "You may send W bytes beyond the ACK" | The meaning changes with the ACK. Shrinking and zero-window probes need special rules |
| Absolute limit (QUIC) | "You may send up to byte offset L in total" | Limits only rise, so reordered or repeated updates are harmless |
| Message or request credit | "You may send K more messages" | Message size must be bounded, or credit does not bound memory |

The absolute form is the better default. RFC 9000 (section 4.1) makes a smaller limit have no effect, so losing or reordering an update cannot corrupt the state. The newest value replaces all older ones.

Design rules that follow from published experience:

- **Use two levels if you multiplex:** a limit for each stream and one for the connection (RFC 9000, section 4.1). Also limit the *number* of streams, because an empty stream still costs memory.
- **Send updates early.** If the receiver raises the limit after half the window is consumed, the window must be at least two BDPs to keep the sender busy. The sixth worked example derives this.
- **Never wait for the sender to say that it is blocked** before giving credit. That message may be lost. RFC 9000 (section 4.2) forbids it.
- **Tie the limit to real memory.** Promising more than you have is faster with honest peers. It also invites an attacker to send the end of a stream and never the beginning (RFC 9000, section 21.7).
- **Decide what happens to traffic outside flow control.** QUIC datagrams have none, so the receiver may drop them (RFC 9221, section 5.3). Control messages usually have none either, so limit their number and size.

## Congestion control obligations

If your packets can meet other people's packets, you owe the network a sending rate that reacts to congestion. RFC 2914 (section 3.1) explains why: without it, the early internet collapsed under its own retransmissions. The algorithms are in [[25 - Congestion Control]]. This section lists what a *protocol* must provide.

| Situation | What RFC 8085 asks for | Section |
|---|---|---|
| More than a few datagrams per RTT | TCP-like window control, TFRC (TCP-Friendly Rate Control), or a scheme that competes fairly with TCP within an order of magnitude | 3.1.2 |
| Only a few datagrams, RTT known | On average at most one datagram per RTT to a destination | 3.1.3 |
| No return traffic at all | At most one datagram every 3 seconds, less if possible | 3.1.3 |
| Several sockets or processes to one destination | Control the total, not each socket | 3.1 |
| Reserved or controlled capacity | May omit it, but not by default. Prevent leaks to the internet and add a circuit breaker | 3.1.9 |

A circuit breaker is a safety device that stops or sharply reduces a flow when loss stays excessive (RFC 8084).

**Do not design a new algorithm unless that is your project.** Define the signals and let algorithms change. RFC 9002 (section 7) takes this approach: the signals are generic, the sender may choose its controller, and no peer agreement is needed. The signals to provide are:

1. unique packet numbers and the sent size of each packet;
2. ACKs that allow loss, delivery rate and RTT to be computed;
3. ACK delay;
4. ECN counts, with a check that the path does not damage the marks (RFC 9000, section 13.4.2).

If you do design an algorithm, RFC 9743 lists what the IETF evaluates. It includes protection against congestion collapse and against excessive queues, behaviour under high loss, fairness, short flows, and coexistence with deployed algorithms (section 5). It replaced RFC 5033 in 2025. The same RFC records that the first version of BBR caused sustained loss when several flows shared a small buffer (section 5.1.3). Test against that case.

Three rules for the protocol around the algorithm:

- **Pace.** A sender must pace or limit bursts (RFC 9002, section 7.7). A burst at line rate fills shallow buffers even if the average rate is low.
- **Start small, or start from evidence.** QUIC starts with ten packets, bounded by 14,720 bytes or two packets, whichever is larger (RFC 9002, section 7.2). Careful Resume (RFC 9959) describes how to reuse remembered capacity safely: use it only if the path looks the same, and retreat if it proves wrong.
- **Reset on a new path.** Old measurements describe the old path (RFC 9000, section 9.4).

> [!warning] Two standards treat the timer differently
> RFC 8961 requires a loss found by the last-resort timer to reduce the sending rate. RFC 9002 does not count a single probe timeout as loss at all. The section "Where standards and implementations differ" below explains how to read them together.

## Packet size

Large packets spread header and CPU cost over more data. Packets larger than the path MTU (the smallest link limit on the path) are fragmented or dropped, often without any message to you. [[11 - ICMP, Path MTU and Fragmentation]] explains the mechanisms. The design strategy has four steps.

1. **Fix a base size that nearly every path carries.** QUIC requires 1200 bytes of UDP payload and does not run on paths that cannot carry it (RFC 9000, section 14). DPLPMTUD (Datagram Packetization Layer Path MTU Discovery, RFC 8899, section 5.1.2) recommends the same 1200 bytes as its base for IPv4.
2. **Prove that size during the handshake.** Pad the first packets to the base size. This tests the path in both directions and also limits amplification.
3. **Probe upward with packets you can afford to lose.** Send padding, not user data. Do not treat the loss of a probe as congestion (RFC 8899, section 3).
4. **Notice when the size stops working.** Paths change. If large packets vanish while small ones pass, fall back to the base size.

Never fragment at the IP layer. Set the Don't Fragment bit on IPv4. Validate ICMP "packet too big" messages against packets you sent before you believe them, and do not rely on receiving them.

The protocol itself needs three features for this: a padding element, an acknowledgement for probe packets, and a rule for splitting messages that exceed one packet. RFC 8085 (section 3.2) adds that each piece should be usable and retransmittable on its own.

> [!tip] Rule of thumb
> Define the maximum size of an unreliable message as "whatever fits now" and expose it through the API. The value changes with the path and with header growth. Test by lowering the MTU of a virtual link in the middle of a session.

In a datacenter you may control the MTU and raise it. Keep the probing anyway. RFC 8085 (section 3.6) notes that protocols built for one environment tend to spread to wider ones.

## Opening a connection

### What the round trips buy

A handshake proves things. Each proof needs a message to go out and come back.

| Proof | Why you want it | Earliest moment |
|---|---|---|
| The peer can receive at its claimed address | Stops spoofed floods and amplification | After one round trip |
| The peer is present now, not a recording | Stops replay | After the peer has answered a fresh random value |
| Both have fresh shared keys | Forward secrecy: a later key theft does not open old traffic | After both ephemeral keys have crossed |
| The peer is who it says | Authentication | With the first message signed over the fresh exchange |
| Both saw the same negotiation | Stops downgrade | When a check over the whole transcript arrives |

TLS 1.3 obtains them in one round trip by sending the client's key share in the first message and guessing which group the server accepts. A wrong guess costs one more round trip. This is the most useful trick in handshake design: **send your best guess together with the question**.

Time until the first response byte, in round trips, without loss or server delay:

| Setup | Request leaves after | Response arrives after |
|---|---|---|
| TCP, then TLS 1.3 | 2 RTT | 3 RTT |
| TCP, then TLS 1.3 with early data | 1 RTT | 2 RTT |
| QUIC, new connection | 1 RTT | 2 RTT |
| QUIC with 0-RTT | 0 | 1 RTT |
| QUIC, server asks for address validation with Retry | 2 RTT | 3 RTT |

Combining the transport and the cryptographic handshake is what saves the round trip between rows 1 and 3. The cost is that the two layers become one design. TLS details are in [[31 - TLS 1.3, Certificates and DTLS]], and QUIC in [[27 - QUIC]].

### Early data

Early data, also called 0-RTT, uses a key remembered from an earlier session. RFC 9846 (section 2.3) states two weaknesses plainly: it is not forward secret by itself, and there is no guarantee that it is not replayed between connections. If you offer it:

- make it opt-in for each message type, and list what is allowed (RFC 9001, section 9.2, requires this of applications on QUIC);
- allow only operations that are safe to repeat many times;
- give the server a way to refuse early data and make the client send it again after the handshake;
- keep the reply within the amplification limit until the address is proved.

Remember that safe operations can combine into an unsafe sequence (RFC 9308, section 3.1).

### Keep the server stateless until the client has paid

A server that allocates memory for the first packet can be filled by anyone who sends first packets. The standard answer is a **cookie**: the server puts what it would have remembered into a token, protects it with a key only it knows, and forgets the client. The client returns the token, which proves its address and restores the state.

A good cookie contains or covers the client's address and port, a timestamp, a hash of the first message, and an identifier of the secret key. IKEv2 (RFC 7296, section 2.6), DTLS 1.3 (RFC 9147, section 5.1) and QUIC Retry (RFC 9000, section 8.1.2) use variants of this pattern. The third worked example builds one.

Two policy choices exist. DTLS 1.3 recommends the cookie exchange by default. QUIC and WireGuard ask for it only when needed. In Linux v7.4, WireGuard starts to demand cookies when 512 handshakes are waiting (`drivers/net/wireguard/receive.c`: the queue limit of 4096 divided by 8). The second policy saves a round trip in normal times, and must then rely on a byte limit instead.

## Staying connected

### Identity

TCP identifies a connection by addresses and ports. If a phone moves from Wi-Fi to cellular, or a NAT assigns a new port, the connection is gone. A **connection identifier** chosen by the receiver solves this: the packet says which connection it belongs to, wherever it comes from.

Decisions for the identifier:

- **Who chooses it?** The side that will receive it. That side can then encode routing information for its own load balancers, see [[41 - Load Balancing and Proxies]].
- **How long?** Long enough to be unique across a server fleet, and to be hard to guess if you give a guess any power. QUIC accepts a returned identifier as proof of address only if it contains at least 64 bits of entropy (RFC 9000, section 8.1).
- **How many?** More than one. A single fixed identifier lets every observer follow the user from network to network.

### Migration

When a packet arrives from a new address, follow this order:

1. **Authenticate the packet.** An unauthenticated address change is a hijack.
2. **Check that it is the newest packet.** An old, reordered packet must not move the connection back (RFC 9000, section 9.3; RFC 9146, section 6).
3. **Challenge the new address.** Send an unpredictable value and wait for its echo. ACKs are not enough, because their content can be guessed (RFC 9000, section 8.2).
4. **Limit what you send there** until the echo arrives.
5. **Reset congestion and RTT state.** QUIC allows an exception if only the port changed, since that is usually a NAT (section 9.4).
6. **Keep the old address** and return to it if the challenge fails. QUIC recommends giving up after three times the larger PTO (section 8.2.4).

DTLS first shipped identifiers for version 1.2 without a mandated check (RFC 9146), and RFC 9853 later added a return routability check. Specify the check together with the identifier.

Using several paths at once is a larger step. It needs separate packet numbering and congestion state for each path, and a scheduler. RFC 10069 does this for QUIC and includes the path identifier in the nonce, because packet numbers now repeat across paths.

### Keepalives and NAT timeouts

A NAT forgets an idle mapping. When it does, the client can create a new one by sending, but the server cannot reach the client at all.

| Source | Value for UDP |
|---|---|
| RFC 4787, REQ-5 | A mapping must live at least 2 minutes, and 5 minutes or more is recommended |
| RFC 9308, section 3.2, citing a 2010 study | Assume state can expire after 30 seconds |
| RFC 8085, section 3.5 | Do not send keepalives more often than every 15 seconds, and use longer intervals when possible |
| Linux v7.4 connection tracking defaults | 30 seconds, rising to 120 seconds for a two-way flow that lasts longer than 2 seconds |

```properties
# Defaults in Linux v7.4, seconds
net.netfilter.nf_conntrack_udp_timeout = 30
net.netfilter.nf_conntrack_udp_timeout_stream = 120
net.netfilter.nf_conntrack_generic_timeout = 600
```

> [!warning] The standard value is not the deployed value
> Linux connection tracking, a common base for NATs and firewalls, forgets UDP flows well before the 2 minutes that RFC 4787 requires. A protocol that relies on 2 minutes loses its return path. See "Where standards and implementations differ" below.

Choose one of three strategies:

- **Let it die and reconnect cheaply.** Best when the client always speaks first. Fast resumption makes this attractive.
- **Keep it alive only while something is expected.** HTTP/3 does this: clients keep the connection open while responses are outstanding, and otherwise prefer to let it time out (RFC 9114, section 5.1).
- **Keep it alive always.** Needed when the server must be able to push at any time. Add random jitter so that clients do not synchronise. On a battery device, the keepalive interval can determine the power use (RFC 8085, section 3.5).

TCP mappings live far longer: RFC 5382 asks NATs for at least 2 hours 4 minutes. RFC 8085 notes that this difference alone can be a reason to prefer TCP.

### Liveness and closing

A keepalive holds a NAT mapping. A **liveness check** answers whether the peer is there, so it needs a reply. Do not declare a peer dead after one missed reply, because the check itself can be lost. QUIC makes the idle timeout at least three PTOs for this reason (RFC 9000, section 10.1).

Define the end of a connection as carefully as its start:

- an explicit close with an error code;
- a silent idle timeout, with a value both sides know;
- a period after closing during which late packets are absorbed. QUIC uses three PTOs (section 10.2);
- a signal for "I lost my state, stop sending". It must be unforgeable. QUIC uses a 16-byte secret token issued earlier (section 10.3).

WebRTC adds **consent**. A sender must stop within 30 seconds if the receiver stops confirming that it wants the traffic (RFC 7675, section 5.1). This is a good model for any protocol that sends at high rate with little return traffic.

## Resisting abuse

### Amplification

An attacker sends a small request with the victim's address as source, and your server sends a large answer to the victim. Defences, in order of strength:

1. **Prove the address first**, with a cookie or a completed handshake.
2. **Limit bytes before proof.** RFC 9000 (section 8) sets the limit at three times the bytes received. DTLS 1.3 recommends the same factor.
3. **Make the request large.** Padding the first message to 1200 bytes gives the server 3600 bytes to work with, and makes the attack cost bandwidth.
4. **Never answer an error with something larger than its cause.** QUIC's stateless reset must be less than three times the packet that caused it, and is shortened when replying to small packets, so that two hosts do not trade resets forever (section 10.3).

Count retransmissions too. A server that repeats its answer five times to a silent address multiplies the traffic by five. And give the client a timer: if the server is stuck at its limit and its last packet was lost, only a new client packet can release it (section 8.1).

### Resource exhaustion

Assume that the peer is hostile even after it authenticates. For every message type ask: what does it cost the sender, and what does it cost me?

| Resource | Attack | Limit to specify |
|---|---|---|
| Connection memory | Many opened, none completed | Cookies, limits per address |
| Public-key CPU | Garbage handshakes | A cheap check first, then the expensive one |
| Reassembly memory | Gaps never filled | Flow control tied to real memory, limit on fragments |
| ACK state | Holes everywhere | Maximum number of ranges |
| Stream state | Open and cancel quickly | Limit on streams, and on the rate of cancellation |
| Time | Trickle just enough to stay alive | Minimum progress, maximum duration |
| CPU for control messages | Millions of valid but useless messages | Count cost against progress (RFC 9000, section 21.9) |

WireGuard shows the cheap-check-first idea. Each handshake message ends with a MAC (message authentication code) keyed from the receiver's public key. The receiver verifies it before any public-key operation, so a scanner that does not know the public key gets no work done and no answer (Linux v7.4 `drivers/net/wireguard/cookie.c` and `receive.c`).

### Replay

Encryption does not stop an attacker from sending a recorded packet again. There are four places to defend.

**Within a connection: a sliding window.** The receiver keeps the highest number seen and a bitmap of recent ones. It rejects anything already marked or older than the window. The window must be larger than the reordering you expect, measured in packets. RFC 4303 (section 3.4.3) requires support for 32 and prefers 64 for IPsec, and says that fast links need more. WireGuard on 64-bit Linux uses 8128.

Move the window **only after** the packet has been authenticated. Otherwise a forged packet with a huge number makes the receiver reject all genuine ones.

**Across key changes: never repeat a nonce.** Change keys before the counter can wrap, and before the limits of the cipher. For AES-GCM, QUIC allows 2^23 packets per key (RFC 9001, section 6.6). The seventh worked example shows how soon that arrives.

**In the handshake: freshness.** Mix a random value from each side into the keys. A recorded handshake then produces keys that the attacker does not have. If only the initiator has spoken, use a timestamp that must increase, as WireGuard does for its first message (`drivers/net/wireguard/noise.c`).

**In the application: operation identifiers.** Transport defences end with the connection. A client that times out and retries on a new connection creates a legitimate duplicate. RFC 9846 (section 8) says that this kind cannot be prevented at the TLS layer. Give each operation with effects a unique identifier, and let the server remember it for as long as clients may retry.

### Downgrade

An attacker on the path edits the negotiation so that both sides choose the weakest option they share. The rules:

- **Authenticate the whole negotiation.** Both sides hash all handshake messages and include the hash in the authenticated finish. TLS 1.3 does this (RFC 9846, section 4.1).
- **Include what was offered, not only what was chosen.** The victim must be able to see that a better choice was removed.
- **Protect the version step too.** It happens before keys exist. RFC 9368 (section 4) lets QUIC endpoints repeat their version lists inside the encrypted handshake and compare. QUIC version 1 alone had no such protection (RFC 9000, section 21.12).
- **Mark the fallback.** TLS 1.3 servers that agree to TLS 1.2 write a fixed 8-byte pattern into their random value, `44 4F 57 4E 47 52 44 01`, which is "DOWNGRD" and the byte 1 (RFC 9846, section 4.2.3).
- **Offer less.** The best defence is to have no weak options. One suite per version leaves nothing to downgrade to, but replacing it needs a new version. RFC 7696 (section 2.1) requires some way to identify the algorithm in use and accepts the version number for this purpose.

Falling back to another protocol is also negotiation. If your client quietly uses an insecure path when UDP fails, an attacker only has to block UDP.

### Keys and AEAD

Do not design cryptography. Take a handshake that has been analysed, such as TLS 1.3 or a Noise pattern, and an AEAD. [[30 - Cryptography for Protocol Designers]] explains the building blocks. Your design still has to decide four things: how the nonce is formed, which header fields are covered as associated data, when keys change, and how many failed packets you tolerate. Cover the entire header, including fields you leave readable, so that the network can read them but not change them.

## Privacy and linkability

Encryption hides content. It does not hide that two flows belong to the same user. RFC 6973 (section 5.2.1) calls this correlation, and names persistent identifiers at any layer as a cause. Look for these in your design:

| Leak | Lets an observer | Defence | Cost |
|---|---|---|---|
| Fixed connection identifier | Follow a user across networks | Several identifiers, a new one for each path (RFC 9000, section 9.5) | A message to issue them, more state |
| Visible packet number | Link two paths by continuing numbers, estimate loss | Encrypt the number (RFC 9001, section 5.4) | One more cipher operation per packet |
| Reused resumption token | Link two sessions | Single-use tokens | More tokens to issue |
| Predictable identifiers | Guess values, estimate a server's volume | Random or keyed-hash generation. RFC 9416 (section 4) lists the common flaws | Little |
| Device keys sent in clear | Identify the device | Send identity only after encryption starts | Constrains the handshake |
| Size and timing | Guess the activity | Padding, batching | Bandwidth, delay |

The last row has no cheap answer. RFC 9000 (section 9.5) admits that size and timing can still link activity. Provide a padding element, so that applications can use it when it matters.

Hiding fields also takes information away from network operators. [[50 - Protocol Design - Principles]] discusses which signals to expose on purpose.

## How the choices depend on each other

Check a design as a whole, because each row below has broken someone's plan.

| If you choose | You also need |
|---|---|
| Unique packet numbers | A separate offset or message identifier for the data |
| Encrypted headers | A readable identifier for routing, since the network can no longer look inside |
| A connection identifier | Address validation, a way to rotate identifiers, and load balancers that understand them |
| Migration | Reset of congestion and RTT state, and a check that the base packet size works on the new path |
| Multiple paths | Numbering per path, and a nonce that includes the path |
| 0-RTT | A replay policy, and a byte limit for the reply |
| Long flows at high rate | Key updates without a pause |
| Sparse ACKs | ACK delay in the timer, and pacing, since ACKs no longer clock the sender |
| FEC | Loss reports that show losses before repair |
| Unreliable messages | A size limit visible to the application, and a rule for overload |
| Stateless reset | A secret token given in advance |

## Worked examples

> [!info] How these examples were built
> All examples are illustrative. The numbers come from the formulas shown, evaluated by a small offline script. The packet and the cookie were built offline with invented keys and documentation addresses. The cipher code was checked against the test vector in RFC 8439, section 2.8.2. Nothing was sent on a network. The "sketch" header is a teaching aid, not a protocol to deploy.

### 1. What each retransmission scheme achieves

Path: 100 Mbit/s, 50 ms RTT, packets of 1250 bytes, 1% independent loss.

- Time to send one packet: 1250 x 8 / 100,000,000 = 0.1 ms.
- BDP: 100,000,000 x 0.05 / 8 = 625,000 bytes = 500 packets. This is the window *W*.

**Stop-and-wait** sends one packet per 50.1 ms, which gives 0.2 Mbit/s, or 0.2% of the link, even without loss.

**Go-back-N** resends about a full window for every loss. With loss rate *p*, its efficiency is (1 - p) / (1 - p + pW). For p = 0.01: 0.99 / (0.99 + 5) = 16.5%.

**Selective repeat** resends only lost packets, so its efficiency is 1 - p = 99%.

| Loss | Go-back-N | Selective repeat |
|---|---|---|
| 0.01% | 95.2% | 99.99% |
| 0.1% | 66.6% | 99.9% |
| 1% | 16.5% | 99% |

The model counts only wasted transmissions. It assumes that the sender learns of a loss after one RTT and that no congestion controller is active. A real sender would also slow down after each loss. The point is the shape: go-back-N depends on loss multiplied by the window, so it gets worse as links get faster.

### 2. A minimal encrypted packet, byte by byte

The sketch header carries what the sections above call for and nothing more:

| Field | Bytes | Meaning |
|---|---|---|
| Flags | 1 | Low 2 bits: length of the packet number minus 1. Other bits 0 here |
| Connection identifier | 8 | Chosen by the receiver |
| Packet number | 2 | Low 16 bits of the full number |
| Ciphertext | variable | Encrypted frames |
| Tag | 16 | Authentication tag of ChaCha20-Poly1305 |

The full packet number is 0x12a4f1. The payload is one data frame of 13 bytes:

```text
01 05 00 00 10 00 00 05 68 65 6c 6c 6f
|  |  |           |     +-- "hello"
|  |  |           +-------- length 5
|  |  +-------------------- offset 0x1000 = 4096
|  +----------------------- stream 5
+-------------------------- frame type 1, data
```

The nonce is the 12-byte connection secret (IV) combined by exclusive OR with the full packet number, as in TLS 1.3 and QUIC:

```text
IV     109bc3b40216787ba7ab0c59
number 00000000000000000012a4f1
nonce  109bc3b40216787ba7b9a8a8
```

The UDP payload is 40 bytes:

```text
01                                        flags: 2-byte packet number
c1 d0 a7 e3 5b 9f 22 84                   connection identifier
a4 f1                                     packet number, low 16 bits
47 c8 3c 91 81 b2 37 14 7f e3 2d 6d 93    13 bytes of ciphertext
50 c3 a5 1f eb c0 64 c0 b6 86 17 38 28 3f 78 61    16-byte tag
```

The tag also covers the first 11 bytes, so a change to the flags, the identifier or the number is detected.

**Recovering the packet number.** The largest number received so far is 0x12a4e8, so the next expected one is 0x12a4e9. The receiver looks for the value closest to it whose low 16 bits are a4f1. That is 0x12a4f1, 8 away. The other candidates, 0x11a4f1 and 0x13a4f1, are about 65,536 away. The method works across a wrap too: with 0x12fff0 received and 0003 in the header, the closest value is 0x130003, not 0x120003.

**Overhead.** Over IPv4: 20 (IP) + 8 (UDP) + 11 (header) + 16 (tag) = 55 bytes. A 1500-byte packet carries 1500 - 55 = 1445 bytes of frames. Over IPv6 at the minimum MTU: 1280 - 40 - 8 - 27 = 1205 bytes. For the 13-byte frame above, the packet is 68 bytes, so 81% is overhead. Small messages should share packets when the deadline allows.

**What is wrong with it.** The packet number and the identifier are readable. An observer can count losses and follow the connection to a new network. Fixing that means encrypting the number and issuing several identifiers. There is also no version field, so version changes must be handled in the handshake packets.

### 3. A stateless cookie

A client at 198.51.100.23, port 51820, sends a first message. The server stores nothing and returns 21 bytes:

```text
07                                                 identifier of the server's secret
00 0f 42 40                                        time 1,000,000 seconds on the server's clock
c6 95 73 84 c9 aa d5 91 ee 90 b3 70 7d e4 fd 68    authenticator
```

The authenticator is HMAC-SHA256 (a keyed hash) over: secret identifier (1 byte), time (4), client address (4), client port (2) and the SHA-256 hash of the first message (32). That is 43 bytes of input. The output is cut to 16 bytes.

When the client repeats its message with the cookie, the server recomputes the value from the packet it is holding. Each input stops one trick:

| Input | Without it |
|---|---|
| Client address and port | A cookie could be fetched once and used with spoofed addresses |
| Time | Old cookies would stay valid forever |
| Hash of the first message | The client could change its offer after validation |
| Secret identifier | Rotating the secret would break handshakes in progress |

Compare the authenticator in constant time. A cookie within its lifetime can still be used twice, so keep the lifetime to a few seconds.

### 4. The timer after a lost tail

A connection uses the QUIC formulas with `max_ack_delay` = 25 ms.

**First sample, 40 ms.** smoothed_rtt = 40, rttvar = 40 / 2 = 20. PTO = 40 + 4 x 20 + 25 = 145 ms.

**Second sample, 48 ms, and the peer reports that it held the ACK for 5 ms.** The adjusted sample is 48 - 5 = 43 ms. This is allowed because 43 is not below the minimum of 40.

- rttvar = 3/4 x 20 + 1/4 x |40 - 43| = 15 + 0.75 = 15.75
- smoothed_rtt = 7/8 x 40 + 1/8 x 43 = 40.375
- PTO = 40.375 + 63 + 25 = 128.375 ms

Now the last packet of a message is lost. No later packet reveals it. The probe goes out after about 128 ms. If it repeats the lost data, the receiver has the message after about 148 ms instead of 20, and the sender has its ACK after about 170 ms instead of 40. If the probe is lost too, the next waits 256.75 ms, and the third 513.5 ms. Together the three intervals are 898.6 ms. If the tail matters, one repair packet sent in advance is cheap in comparison.

The order of the two updates matters. rttvar uses the *old* smoothed_rtt. The text of RFC 9002, section 5.3, prints them in the wrong order, and verified erratum 7539 corrects it. With the printed order the result here would be 128.0 ms.

### 5. FEC against scattered and bursty loss

Take blocks of 10 data packets plus *r* repair packets, where any 10 of the 10 + r restore the block. The table shows the share of data packets still missing after repair, computed by adding up all loss patterns.

| Average loss | r | Overhead | Left if losses are independent | Left if losses come in bursts averaging 3 packets |
|---|---|---|---|---|
| 1% | 1 | 10% | 0.096% | 0.87% |
| 1% | 2 | 20% | 0.005% | 0.70% |
| 1% | 3 | 30% | 0.0002% | 0.54% |
| 5% | 1 | 10% | 2.0% | 4.4% |
| 5% | 2 | 20% | 0.51% | 3.7% |
| 5% | 3 | 30% | 0.098% | 2.9% |

The burst column uses a two-state model: a good state that loses nothing and a bad state that loses everything, with a mean stay of 3 packets in the bad state. With independent loss, one repair packet removes 90% of a 1% loss. With bursts it removes 13%, and three repair packets remove under half. **Measure the loss pattern before choosing FEC.** The usual cure is to spread a block over more time, which adds delay.

Delay is the other half. If packets leave every 20 ms, the last of 10 data packets leaves 180 ms after the first, and the repair packet at 200 ms. A loss of the first packet is repaired 200 ms after it was sent. On a 40 ms path, retransmission is faster and costs nothing when there is no loss.

### 6. How large must the receive window be?

The receiver raises an absolute limit each time the application has consumed half a window. Call the window *W*, and assume the application reads at once.

1. At consumed offset *c*, the receiver sends the new limit *c + W*.
2. The previous update was sent at offset *c - W/2*, so until the new one arrives the sender may go up to *c + W/2*.
3. While the update travels, the sender keeps sending. When it arrives, the sender is at about *c + BDP*. Half of that was in flight when the update left, and half was sent while it travelled.
4. The sender never stops if *c + BDP* is at most *c + W/2*. So **W must be at least 2 x BDP**.

For 1 Gbit/s and 80 ms: BDP = 1,000,000,000 x 0.08 / 8 = 10 MB, so W = 20 MB for each connection. With a fixed window of 1 MiB (1,048,576 bytes), the rate cannot exceed 1,048,576 x 8 / 0.08 = 105 Mbit/s, whatever the link offers. This is why windows must grow by themselves. Updating more often lowers the factor of 2 towards 1 and costs more messages.

### 7. Limits that arrive sooner than expected

**Key lifetime.** QUIC allows 2^23 = 8,388,608 packets per AES-GCM key. With 1250-byte packets that is 10.5 GB. At 100 Mbit/s it lasts 839 seconds. At 10 Gbit/s it lasts 8.4 seconds. Key updates on fast paths are routine traffic, so they must not cost a round trip of silence.

**Replay window.** At 10 Gbit/s and 1250 bytes, 1,000,000 packets arrive per second. If two paths differ by 5 ms, a packet can arrive 5000 numbers late. A window of 64 covers 64 microseconds and drops the packet as a replay. A window of 8128 covers 8.1 ms and accepts it.

**ACK traffic.** At 1 Gbit/s and 1250 bytes, 100,000 packets arrive per second. One ACK for every two packets makes 50,000 ACKs per second. If an ACK packet is 63 bytes at the IP layer (55 of overhead as above, plus an 8-byte frame), the return path needs 25.2 Mbit/s. On an access link with 1000 Mbit/s down and 20 Mbit/s up, the ACKs alone do not fit. One ACK for every ten packets needs 5 Mbit/s.

### 8. A server flight that hits the amplification limit

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: First message, padded to 1200 bytes
    Note over S: Limit is now 3 x 1200 = 3600 bytes
    S->>C: First 3600 bytes of a 4200-byte answer
    Note over S: 600 bytes must wait
    C->>S: Next message, which raises the limit or proves the address
    S->>C: Remaining 600 bytes
    Note over C,S: One extra round trip, caused by 600 bytes
```

The server's answer contains its certificate chain, which it controls. Cutting the answer to 3600 bytes saves a whole round trip for every new connection. Raising the limit would instead raise the profit of an attacker. Post-quantum keys and signatures are larger, so plan for this limit.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Build on an existing transport unless you can name what it lacks** | Less freedom, far less to get wrong | RFC 8085 section 3 recommends an IETF transport and says custom mechanisms will struggle to match TCP |
| **Number every transmission, and number data separately** | A second number field | RFC 9002 section 4.2: accurate RTT, trivial detection of unneeded retransmissions, simpler loss detection than TCP |
| **Make acknowledgements final and rich**: ranges, delay, congestion marks | A few more bytes, more receiver state to cap | RFC 9002 sections 4.4 to 4.6 list each as a repair of a TCP limitation |
| **Separate "send a probe" from "declare a loss"** | An extra packet that may be unnecessary | RFC 9002 section 4.7: a lost tail does not prove persistent congestion, so the window is not collapsed |
| **Specify signals for congestion control, not one algorithm** | Behaviour varies between senders | RFC 9002 section 7 lets the sender choose alone. RFC 9743 section 1 notes that CUBIC and BBR were deployed long before their specifications were finished |
| **Use absolute limits for flow control** | Larger numbers on the wire | RFC 9000 section 4.1: smaller limits have no effect, so reordering is harmless |
| **Offer order per stream, and none where possible** | Applications must think about dependencies | RFC 9308 section 4: independent data sent on one stream suffers from head-of-line blocking |
| **Pad the first packet** | About 1 KB per connection attempt | RFC 9000 sections 8.1 and 14.1: it buys the server 3600 bytes and proves the packet size |
| **Require proof of address before large or expensive work, also after migration** | A round trip or a byte limit | RFC 9000 sections 8 and 9.3. RFC 9853 had to add the check to DTLS afterwards |
| **Treat early data as a different service** | A more complex API | RFC 9846 sections 2.3 and 8: weaker forward secrecy, possible replay |
| **Protect the negotiation, including the version step** | A repeated list in the handshake | RFC 9000 section 21.12 left it open for QUIC, and RFC 9368 filled the gap two years later |
| **Give connections several rotating identifiers** | State, and coordination with load balancers | RFC 9000 section 9.5 |
| **Put a limit on every resource a peer can consume** | Legitimate extremes are refused | RFC 9000 sections 21.6 to 21.9 list attacks that use only valid messages |

The pattern behind the table: the expensive mistakes were not wrong algorithms. They were **missing information on the wire**. Algorithms at the sender can be replaced in a software update. A field that both ends and every middlebox depend on cannot. When unsure, spend design time on what the peers tell each other, and leave what they do with it open.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Throughput equals one packet or one window per RTT, whatever the link speed | Stop-and-wait behaviour, or a window smaller than the BDP | Sliding window, window autotuning |
| Fast in the laboratory, collapses with 1% loss | Go-back-N recovery, or order enforced across unrelated data | Selective repeat, streams |
| Many retransmissions of packets that did arrive | Loss threshold too tight for the path's reordering, or ACK delay missing from the timer | Adapt the threshold, include the peer's maximum ACK delay |
| Rare very slow requests, typically small ones | Tail loss repaired by a timer | Probe timeout, a repair packet at the tail, or more data behind it |
| RTT estimate jumps after a loss | Samples taken from retransmitted packets | A unique number per transmission |
| Other traffic suffers when your protocol runs | No reaction to loss or ECN marks, or FEC hides the loss | Congestion control over all packets, report losses before repair |
| Session hangs after a pause, and works again when the client sends | NAT or firewall state expired | Client-side reconnect or keepalive, connection identifier |
| Session hangs when the first large message is sent | Packets above the path MTU are dropped silently | Base size, probing, black hole detection |
| Handshake stalls only for some clients after a loss | Server stuck at its amplification limit, and the client has no timer running | The client must send on timeout until the address is proved |
| Handshake takes one round trip more than designed | Server answer larger than three times the first message, or the key share guess was wrong | Shorter certificate chain, better default group |
| Genuine packets rejected as replays at high speed | Replay window too small for the reordering | Larger window |
| All packets rejected after one odd packet | Replay window moved before authentication | Update state only after the packet verifies |
| The same operation runs twice | Client retry on a new connection, or replayed early data | Operation identifiers, restrict early data |
| Server memory grows with half-finished handshakes | State created before the address is proved | Cookies, limits |

## Debugging

Build the measuring points into the protocol. An encrypted protocol cannot be debugged from a packet capture alone.

| Question | What to record or look at |
|---|---|
| Why was this packet sent again? | Log the trigger for each loss: packet threshold, time threshold or probe |
| Was the retransmission needed? | Count ACKs that arrive for packets already declared lost |
| What limits the rate now? | One state variable with the values application, flow control, congestion window, pacing, amplification limit |
| Is the timer sane? | smoothed_rtt, rttvar, reported ACK delay and PTO over time |
| Did the path change? | Every change of peer address and its validation result, every change of packet size |
| Is somebody abusing us? | Handshakes started and finished, cookies sent and returned, bytes sent to unproved addresses, replay rejects, authentication failures |
| Can I read the capture? | An option to export keys in test builds, and a structured event log such as qlog, see [[46 - Measuring and Debugging Networks]] |

A test order that finds most design errors: first with no loss, then loss of each single handshake packet in turn, then loss of only the last packet, then reordering, then duplication, then an address change in mid-transfer, then an MTU reduction in mid-transfer, then a pause longer than the NAT timeout. Testing methods are in [[53 - Specifying, Testing and Deploying a Protocol]].

Settings on a Linux host that affect such tests:

```properties
# Defaults in Linux v7.4. TCP values are for comparison with your own timers
net.ipv4.tcp_rto_min_us = 200000
net.ipv4.tcp_rto_max_ms = 120000
net.ipv4.tcp_reordering = 3
```

### Where standards and implementations differ

| Topic | What the standard says | What the implementation or other standard does | What it means for you |
|---|---|---|---|
| Reaction to the last-resort timer | RFC 8961 section 4, rule 3: loss detected by it MUST be treated as congestion | RFC 9002 section 6.2: a probe timeout does not indicate loss and MUST NOT mark packets as lost. The congestion window collapses only on persistent congestion (section 7.6) | The two fit together if a probe is not called a loss. QUIC still backs off the timer exponentially and still reacts once loss is established. If your timer *declares* loss, RFC 8961 applies |
| Minimum retransmission timeout | RFC 6298 section 2, rule 2.4: round up to 1 second (SHOULD). RFC 8961 sets no minimum after the first sample | Linux v7.4: 200 ms (`tcp_rto_min_us` in `Documentation/networking/ip-sysctl.rst`) | A 1 second floor is not today's practice for TCP. The 1 second *initial* value still is |
| NAT mapping lifetime for UDP | RFC 4787 REQ-5: at least 2 minutes | Linux v7.4 `net/netfilter/nf_conntrack_proto_udp.c`: 30 seconds, or 120 seconds once a two-way flow has lasted 2 seconds | Do not build on 2 minutes. Assume 30 seconds unless you control the path |
| Order of the RTT updates | RFC 9002 section 5.3 prints smoothed_rtt first | RFC 9002 appendix A.7, RFC 6298 section 2 and verified erratum 7539: rttvar first | Follow the erratum |
| When to check for replay | RFC 4303 section 3.4.3: check the number first, to save work, then again after authentication | RFC 9000 section 12.3: duplicates MUST be dropped only after decryption. RFC 9147 section 4.5.1: SHOULD | IPsec sends the number in clear. QUIC and DTLS 1.3 hide it, and an early check would reveal it through timing. If your number is hidden, check after |
| AES-GCM limit per key | RFC 9846 section 5.5: 2^24.5 full-size records | RFC 9001 section 6.6: 2^23 packets | Limits depend on the packet size and the margin assumed. Take the limit from the analysis for your own record size |

## Checklist

**Service**
- [ ] The contract is written: order, reliability, deadline, message size, meaning of an ACK.
- [ ] There is a stated reason for not using QUIC or TCP directly.
- [ ] The behaviour on networks that block UDP is defined, and it does not weaken security.

**Reliability and performance**
- [ ] Every transmission has a unique number. Data has its own position or identifier.
- [ ] ACKs are final, carry their delay and ECN counts, and have a bounded size.
- [ ] The initial timer is at least 1 second, it backs off exponentially, and uses only unambiguous samples.
- [ ] Loss of the last packet is handled without a collapse of the sending rate.
- [ ] Congestion control covers retransmissions, repair packets and keepalives.
- [ ] Flow control limits are absolute, and exist for streams, connection and number of streams.
- [ ] The base packet size is fixed, proved in the handshake, and checked again after a path change.

**Connection**
- [ ] Bytes sent to an unproved address are limited, including retransmissions and error replies.
- [ ] The server can refuse to hold state until a cookie comes back.
- [ ] The identifier of a connection does not depend on addresses, and can be changed.
- [ ] Address changes need an authenticated newest packet and a challenge.
- [ ] Keepalives are off by default, are never more frequent than every 15 seconds, and have jitter.
- [ ] Idle timeout, close, late packets and lost state are each specified.

**Security**
- [ ] The handshake and AEAD are existing, analysed designs.
- [ ] The whole negotiation, including versions, is authenticated.
- [ ] Nonces cannot repeat across packets, paths, directions, keys or restarts.
- [ ] The replay window is sized in packets for the fastest path and is moved only after authentication.
- [ ] Early data is opt-in for each operation.
- [ ] Every message type has a cost limit.
- [ ] No identifier stays the same across networks or sessions without a reason.

## Try it yourself

1. **Feel the tail.** Write a small UDP request-response program with a fixed 1 second timer and run it on loopback or between two network namespaces with 2% emulated loss. Goal: compare the median with the 99th percentile latency, then replace the timer with the probe timeout formula. Observe which of the two numbers changes.
2. **Break a replay window.** Write a sliding-window check with a bitmap of 64 entries and feed it numbers that are reordered by up to 200 positions. Observe how many genuine packets are rejected, and what happens if you move the window before a simulated authentication step.
3. **Move a connection.** Give your program a connection identifier and change the client's source port in mid-session. Observe what the server must check before it answers to the new port.
4. **Outlive a NAT.** Put a NAT between two namespaces, stay silent for different lengths of time, and let the server speak first. Observe the connection tracking entry and the moment when the server's packets stop arriving.

## Sources

RFCs, status checked against the RFC index on 2026-12-24. Not all are standards: RFC 8439, 9265, 9308 and 6973, for example, are informational.

- Building on UDP: RFC 8085 (UDP Usage Guidelines), RFC 8084 (Network Transport Circuit Breakers), RFC 3692 (Assigning Experimental and Testing Numbers Considered Useful).
- Loss detection and timers: RFC 8961 (Requirements for Time-Based Loss Detection), RFC 6298 (Computing TCP's Retransmission Timer), RFC 9002 (QUIC Loss Detection and Congestion Control) with errata 7539, RFC 9293 (Transmission Control Protocol), RFC 2018 (TCP Selective Acknowledgment Options), RFC 3366 (Advice to link designers on link Automatic Repeat reQuest), RFC 5740 (NACK-Oriented Reliable Multicast).
- Congestion control: RFC 2914 (Congestion Control Principles), RFC 9743 (Specifying New Congestion Control Algorithms, obsoletes RFC 5033), RFC 9959 (Careful Resume).
- Forward error correction: RFC 5510 (Reed-Solomon Forward Error Correction Schemes), RFC 8681 (Sliding Window Random Linear Code Schemes for FECFRAME), RFC 8854 (WebRTC Forward Error Correction Requirements), RFC 9265 (Forward Erasure Correction Coding and Congestion Control in Transport, a research group document).
- QUIC: RFC 9000, RFC 9001 (Using TLS to Secure QUIC), RFC 9221 (An Unreliable Datagram Extension to QUIC), RFC 9308 (Applicability of the QUIC Transport Protocol), RFC 9114 (HTTP/3), RFC 9368 (Compatible Version Negotiation), RFC 10069 (Managing Multiple Paths for a QUIC Connection).
- Packet size: RFC 8899 (Packetization Layer Path MTU Discovery for Datagram Transports).
- NAT and consent: RFC 4787 and RFC 5382 (NAT Behavioral Requirements for UDP and for TCP), RFC 7675 (STUN Usage for Consent Freshness).
- Security and privacy: RFC 9846 (TLS 1.3, obsoletes RFC 8446), RFC 9147 (DTLS 1.3), RFC 9146 (Connection Identifier for DTLS 1.2), RFC 9853 (Return Routability Check for DTLS 1.2 and 1.3), RFC 4303 (IP Encapsulating Security Payload), RFC 7296 (IKEv2), RFC 7696 (Cryptographic Algorithm Agility), RFC 8439 (ChaCha20 and Poly1305), RFC 6973 (Privacy Considerations for Internet Protocols), RFC 9416 (Security Considerations for Transient Numeric Identifiers).

Not a standard: draft-ietf-quic-ack-frequency-14 (Internet-Draft, expired 2026-08-09, datatracker read 2026-12-24).

Implementation and registries:

- Linux v7.4: `Documentation/networking/ip-sysctl.rst`, `Documentation/networking/nf_conntrack-sysctl.rst`, `net/netfilter/nf_conntrack_proto_udp.c`, `net/ipv4/af_inet.c`, and `messages.h`, `receive.c`, `cookie.c` and `noise.c` in `drivers/net/wireguard/`.
- IANA Protocol Numbers registry, last updated 2026-03-09, read 2026-12-24.
- RFC Editor errata for RFC 9002, read 2026-12-24.

## Self-check questions

1. Why does giving each transmission its own number improve RTT measurement?
2. A protocol has only NACKs. Which loss does it fail to notice, and why?
3. Your timer expires without any ACK. What is the difference between sending a probe and declaring a loss?
4. When does FEC beat retransmission, and which property of the loss can ruin it?
5. A receiver raises an absolute flow control limit after half the window is consumed. How large must the window be to keep a 1 Gbit/s, 80 ms path busy?
6. Why must a server count bytes sent to a new address after a migration, although the packet that announced the address was authenticated?
7. Why should the replay window move only after a packet has been authenticated?
8. Your client falls back to an older protocol when UDP is blocked. Which attack does this allow, and what limits the damage?

> [!success]- Answers
> 1. An ACK names exactly one transmission, so the time between sending and acknowledgement is unambiguous. With one number for original and retransmission, the sender cannot tell which copy was acknowledged and must discard the sample.
> 2. The loss of the last packets. The receiver sees a gap only when a later packet arrives, and here none does. The protocol needs a timer, a final marker that is repeated, or a positive ACK at the end.
> 3. A probe asks for evidence and leaves the congestion window alone. Declaring a loss starts repair and must reduce the sending rate. Both must back the timer off exponentially.
> 4. When the deadline is shorter than detection plus one RTT, when losses are scattered, or when many receivers lose different packets. Bursts longer than the number of repair packets ruin it, and congestion makes extra traffic harmful.
> 5. At least two BDPs: 2 x 10 MB = 20 MB.
> 6. Authentication proves who created the packet, not that the creator can receive at the source address. The address may have been forged by the peer itself or changed on the path. Until a challenge is echoed, the traffic might hit a victim.
> 7. A forged packet with a very high number would move the window forward, and all genuine packets would then look too old.
> 8. A downgrade: the attacker blocks UDP to force the weaker protocol. The fallback must give the same confidentiality and integrity, for example TLS 1.3 over TCP, or the connection must fail visibly.

**Next:** [[52 - Protocol Case Studies]]
