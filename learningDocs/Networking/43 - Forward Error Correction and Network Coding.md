#networking #l4 #design

# Forward Error Correction and Network Coding

> [!abstract] What you will learn
> - The difference between an error channel and an erasure channel, and why it decides which code you need.
> - How to count overhead, code rate, residual loss and added delay for any code before you build it.
> - What XOR parity, Reed-Solomon, RaptorQ and sliding-window codes guarantee, and what each one costs.
> - Why bursts defeat small codes, and what interleaving buys and charges.
> - Where redundancy can sit in the stack, and why it must never hide congestion.
> - What the IETF has standardised, what QUIC tried and removed, and which drafts are alive.
> - What network coding adds when routers may combine packets, and why it is rare.

## Summary

Forward error correction (FEC) sends extra data in advance, so that a receiver can rebuild what was lost without asking. Its opposite is automatic repeat request (ARQ): detect the loss, then send again. ARQ pays in time, one round trip or more, and only when something is lost. FEC pays in bandwidth, always, and in some delay.

[[38 - Protocol Design - Reliability, Performance and Security]] gives the basic choice between the two and the loss table for a small block code. This file goes one level deeper: which codes exist, how to size them, where to put them, and what has gone wrong.

Five results to remember:

1. **Above the link layer, you almost always repair erasures, not errors.** Damaged packets are dropped by checksums, so the receiver knows exactly which packets are missing. That makes repair twice as cheap.
2. **Large blocks are efficient and slow. Small blocks are fast and wasteful.** At the same 20% overhead, a longer block leaves far less loss, but the receiver waits longer for the repair data.
3. **Bursts, not the average loss rate, decide whether FEC works.** Measure them first.
4. **A repaired packet is still a lost packet to congestion control** (RFC 9265, section 6.3).
5. **FEC pays most when a retransmission would be too late, impossible, or multiplied by many receivers.** On an ordinary unicast path with a short round trip, retransmission usually wins.

> [!info] Terms
> *Symbol*: the unit a code works on, often one packet payload. *Source symbol*: original data. *Repair symbol*: computed redundancy. *k*: source symbols in a block. *n*: source plus repair symbols. *r* = n - k. *Systematic code*: one that sends the source symbols unchanged and adds repair symbols beside them, so a receiver with no loss does no decoding. *RTT*: round-trip time. *MTU*: maximum transmission unit, the largest packet a link carries.

## Errors and erasures

A code can face two kinds of channel, meaning two kinds of damage.

- On an **error channel**, some received bits or symbols are wrong and the receiver does not know which. The code must find the damage and then fix it. This is the world of cables, optics and radio.
- On an **erasure channel**, each unit either arrives intact or does not arrive. The receiver knows which ones are missing. RFC 6363 (section 2) defines the packet erasure channel this way: a received packet "is assumed" not to be corrupted.

Lower layers turn the first into the second. When a link code fails to repair a frame, the frame check sequence catches it and the frame is dropped. RFC 8406 (section 1) states the same assumption for all codes in this file.

Knowing the position halves the price. A Reed-Solomon code with r redundant symbols repairs up to r erasures, but only r/2 errors at unknown positions. The link-layer example in [[02 - Bits, Signals and the Physical Link]] has 30 redundant symbols and repairs 15 errors.

The IETF calls both "FEC". When a document says *Forward Erasure Correction* or *AL-FEC* (application-level FEC), it means codes for lost packets.

> [!warning] An erasure code multiplies corruption
> If a damaged or forged packet does get into the decoder, the damage spreads. RFC 6330 (section 6) warns that one corrupted packet "may result in the decoding of an object that is completely corrupted and unusable". Authenticate each packet before it reaches the decoder, and check the result.

## ARQ, FEC and hybrids

| Property | ARQ | FEC | Hybrid |
|---|---|---|---|
| Extra bandwidth | About the loss rate | Fixed, paid even with no loss | A little in advance, more on demand |
| Extra delay on a loss | Detection time plus one RTT | Wait for enough repair symbols | Usually the FEC delay, sometimes an RTT |
| Needs a return path | Yes | No | Yes |
| Many receivers | Each asks for its own losses | One repair symbol helps all | One repair symbol helps all who ask |
| Full reliability | Yes, by repeating | No, only a probability | Yes |

FEC alone never gives certainty. If the loss exceeds what the code can repair, the data is gone. A reliable protocol therefore always keeps ARQ underneath, and FEC only shortens the common case.

There are two useful ways to build the hybrid:

- **Repair in advance, retransmit the rest.** Send a small amount of FEC. Losses it cannot repair go through the normal retransmission path.
- **Send repair symbols instead of retransmissions.** The receiver reports *how many* symbols it lacks, not which ones. Any new repair symbol fills any hole. NORM, the reliable multicast protocol of RFC 5740, can work this way: a receiver's negative acknowledgement may carry a count of missing symbols, and "by default, redundant FEC symbols are sent only in response" to repair requests.

The second form is the stronger idea for multicast. The fourth worked example shows one repair flow of about 6 packets replacing about 100 retransmissions.

Radio links use a third form, hybrid ARQ, which combines damaged copies at the receiver. See [[06 - Wi-Fi and Cellular Links]].

## The arithmetic

**Code rate** is k/n: the share of what you send that is useful (RFC 8406, section 4.2). It lies above 0 and at most 1. A rate of 1 means no redundancy. **Overhead** is r/k: extra traffic relative to the data. People mix them up, so always say which one you mean.

| k | r | n | Code rate k/n | Overhead r/k | Share of the link that is repair, r/n |
|---|---|---|---|---|---|
| 1 | 1 | 2 | 0.50 | 100% | 50% |
| 4 | 1 | 5 | 0.80 | 25% | 20% |
| 10 | 2 | 12 | 0.83 | 20% | 16.7% |
| 20 | 1 | 21 | 0.95 | 5% | 4.8% |

**Residual loss** is the share of source packets still missing after repair. For a single XOR repair packet and independent loss at rate p, a lost source packet stays lost if any of the other k packets in the group is lost too:

```text
residual = p x (1 - (1 - p)^k)

p = 1%, k = 4:   0.01 x (1 - 0.99^4)  = 0.01 x 0.0394 = 0.039%
p = 1%, k = 10:  0.01 x (1 - 0.99^10) = 0.01 x 0.0956 = 0.096%
p = 5%, k = 10:  0.05 x (1 - 0.95^10) = 0.05 x 0.4013 = 2.0%
```

For small p this is close to k x p². So the gain is large when loss is rare and shrinks fast as loss grows.

**Block size matters as much as overhead.** With 5% independent loss and the same 20% overhead, an ideal block code leaves:

| k | r | Residual loss |
|---|---|---|
| 5 | 1 | 1.1% |
| 10 | 2 | 0.51% |
| 20 | 4 | 0.13% |
| 50 | 10 | 0.0032% |
| 100 | 20 | 0.00001% |

Averages work in your favour in a large block: 120 packets rarely lose more than 20 when the mean is 6. The price is time. To repair the first packet, the receiver may wait for the whole block.

**You cannot beat the loss rate.** On a path that loses 5%, at most 95% of the packets sent can be useful, whatever the code. The code rate must be below 1 - p, and clearly below it for short blocks.

## Block codes

### XOR parity

The simplest code: XOR k packets together and send the result. Any single loss in the group is repaired by XORing everything that did arrive. It costs almost no processor time, and it fails as soon as two packets of a group are lost.

RFC 8627 (section 1.1) arranges packets in a grid of L columns and D rows and offers three layouts:

| Layout | Protects | Repairs | Overhead |
|---|---|---|---|
| Row (1-D non-interleaved) | L packets in sequence | One loss per row, so scattered loss | 1/L |
| Column (1-D interleaved) | Every L-th packet, D of them | One loss per column, so a burst up to L packets | 1/D |
| Row and column (2-D) | Both | Mixed loss, except some patterns such as four losses at the corners of a rectangle | 1/L + 1/D |

### Reed-Solomon

Reed-Solomon codes do arithmetic on symbols as elements of a *finite field*: a fixed set of values in which addition, multiplication and division always stay inside the set. GF(2^8) is the field whose 256 elements fit in one byte. Addition there is XOR.

The guarantee is the best possible: **any k of the n symbols restore the block**. Codes with this property are called *maximum distance separable* (MDS) (RFC 5510, abstract and section 8). There is no wasted reception and no probability involved.

There are two costs:

- **The block is small.** Over GF(2^8), RFC 6865 allows at most 2^8 - 1 = 255 encoding symbols per block. Larger fields allow more, at higher computing cost.
- **Work grows with redundancy.** With a prepared matrix, each repair symbol needs k operations per element (RFC 5510, section 8.2.2), and decoding inverts a k by k matrix. RFC 3453 (section 2.2) says that k and n must in practice stay small, "for example below 256".

A large object must be cut into many blocks, and then every block must survive on its own. The fifth worked example shows what that costs.

### Fountain codes: RaptorQ

A *fountain code* (also *rateless* or *expandable* code) has no fixed n. The sender can produce as many repair symbols as it wants. The receiver collects any symbols until it has slightly more than k. The name is the image: hold a cup under the fountain, and it does not matter which drops fall in.

RaptorQ (RFC 6330) is the standardised one. It is systematic, supports source blocks of 1 to 56,403 symbols, and identifies each symbol with a 24-bit number. Most repair work is XOR of a few intermediate symbols, so large blocks stay practical.

It is not quite MDS. Section 5.8 states the recovery a compliant decoder must reach, for symbols chosen at random:

| Symbols received | Decoding fails at most |
|---|---|
| k (as K' in the RFC, the padded block size) | 1 time in 100 |
| k + 1 | 1 time in 10,000 |
| k + 2 | 1 time in 1,000,000 |

Two extra symbols in a block of thousands is a tiny price. RaptorQ therefore fits large objects, many receivers and unknown loss. It fits badly when a block is a handful of packets and must be repaired in milliseconds: the two extra symbols are then a large share.

Independent senders can also serve the same object without coordination, as long as they pick different symbol numbers. This is useful for multi-source download, the subject of [[44 - Peer-to-Peer and Overlay Networks]].

## Sliding-window codes

A block code can send repair data only when the block is complete. A *sliding-window* code (also *convolutional*) removes the block. Each repair symbol covers the most recent symbols, and the next one covers a slightly later set.

```mermaid
flowchart LR
    subgraph B["Block code, k = 10"]
        direction LR
        b1["source 1 to 10"] --> b2["2 repair symbols"] --> b3["source 11 to 20"] --> b4["2 repair symbols"]
    end
    subgraph S["Sliding window, 1 repair per 5 source"]
        direction LR
        s1["source 1 to 5"] --> s2["repair over 1 to 5"] --> s3["source 6 to 10"] --> s4["repair over 1 to 10"]
    end
```

Both rows have 20% overhead. An isolated loss is repaired at the next repair symbol, which comes sooner in the second row. A burst can still use several repair symbols, because the windows overlap.

RFC 8681 defines the IETF version, *random linear codes* (RLC). Each repair symbol is a sum of the source symbols in the window, each multiplied by a pseudorandom coefficient. The receiver treats each repair symbol as one equation, and each missing packet as one unknown. It can solve as many unknowns as it has independent equations. The third worked example does this by hand.

The header is a good model of compact design. The coefficients are never sent. The repair packet carries a 16-bit key, and both sides run the same generator (TinyMT32, RFC 8682) to get the same coefficients. A repair header is 8 bytes whatever the window size:

| Field | Bits | Meaning |
|---|---|---|
| Repair_Key | 16 | Seed for the coefficient generator |
| DT | 4 | Density: a coefficient is nonzero with probability (DT + 1) / 16 |
| NSS | 12 | Number of source symbols in the window |
| FSS_ESI | 32 | Identifier of the first source symbol in the window |

Each source packet carries a 4-byte trailer with its own symbol identifier (section 4.1.2).

The cost is processor time that grows with the window. RFC 8681 (section 8.1) reports decoding at 745 Mbit/s to 2.8 Gbit/s on an ARM Cortex-A15 board with windows of 18 or 23 symbols, a measurement by its authors. A version over GF(2) uses only XOR and is faster, but protects much less.

A window can also be *elastic*: it holds everything not yet acknowledged and shrinks when feedback arrives. Tetrys (RFC 9407, Experimental, from a research group) works like this. It still needs a hard maximum for the case where all feedback is lost (section 4.1).

## Choosing between them

| Code | Guarantee | Block or window | Computing cost | Added delay | Fits |
|---|---|---|---|---|---|
| Duplicate packets | Survives any one loss of the pair | 1 | None | Very low | Tiny, critical messages |
| XOR parity | One loss per group | Up to about 20 | Very low | One group | Rare, scattered loss |
| Reed-Solomon | Any k of n | Up to 255 in GF(2^8) | Moderate, grows with r | One block | Short blocks, exact guarantee |
| RaptorQ | k + 2 of anything, failing at most 1 in 10^6 | Up to 56,403 | Low per symbol, more complex code | One block | Large objects, many receivers |
| Sliding RLC | Probable repair within the window | Tens of symbols typical | Moderate, grows with window | Next repair symbol | Real-time streams |

LDPC (low-density parity-check) staircase codes, RFC 5170 and RFC 6816, are another standardised large-block family. They trade a few extra received symbols for cheap XOR decoding.

## Bursts and interleaving

Codes are usually advertised with independent loss. Real loss comes in runs: a queue overflows, a radio fades, a route changes. A burst longer than r inside one block defeats the block, however good the average looks.

**Interleaving** spreads each block over time. With depth d, neighbouring packets belong to d different blocks, so a burst of d packets costs each block about one. No bandwidth is added. The price is delay: a block now takes d times as long to complete.

This table uses blocks of 10 source and 2 repair packets, 1% average loss, and bursts with a mean length of 3 packets.

| Interleaving depth | Residual loss | Packets spanned by one block |
|---|---|---|
| 1 (none) | 0.70% | 12 |
| 2 | 0.40% | 24 |
| 4 | 0.12% | 48 |
| 8 | 0.017% | 96 |
| Independent loss, for comparison | 0.005% | 12 |

At one packet every 10 ms, depth 8 means waiting almost a second. That is fine for a file and useless for a call. A sliding window faces the same limit in another form: it can only repair a burst if enough repair symbols arrive before the deadline.

**Rule of thumb:** size the code for the burst length, not the loss rate, then check that the span fits the delay budget. Test it with a burst-loss emulator, as described under Debugging.

> [!info] How the table was made
> Illustrative, computed exactly from a two-state (Gilbert) model: a good state with no loss and a bad state that loses everything, with a mean stay of 3 packets. Interleaving is modelled as looking at every d-th packet. Depth 1 matches the table in file 38.

## Where the redundancy sits

| Place | What it sees | Advantage | Danger |
|---|---|---|---|
| Physical and link layer | Bit errors on one hop | Repairs exactly where the damage is; hidden from everyone else | Adds delay to all traffic; has a cliff when errors pass its limit |
| Tunnel or network, below the transport | Whole packets, no meaning | Works for unmodified applications | Hides congestion losses from the transport |
| Inside the transport | Packets, RTT, loss, window | Can share one budget with congestion control and skip repair that is not needed | Needs protocol support at both ends |
| Application | Meaning of the data | Can protect only what matters | Blind to the path; useless above a reliable stream |

RFC 9265, an informational document from a research group, analyses the last three. Its main points:

- **Above the transport** (section 3), repair data obeys the congestion window automatically. But the transport must be unreliable or partly reliable, such as QUIC datagrams. FEC over TCP mostly reduces useful throughput, because TCP already retransmits everything.
- **Inside the transport** (section 4), the two mechanisms can be tuned together. This is also the most complex choice.
- **Below the transport** (section 5), repair packets may be sent on top of what congestion control allows, and losses disappear from its view.

Link-layer FEC is a different case. A link that loses packets to noise looks congested to loss-based senders, so repairing noise locally helps everyone. BCP 89 (RFC 3819, section 8) calls link FEC nearly universal in modems, satellite links and mobile phones. See [[45 - Constrained-Device Networking]] and [[47 - Carrier and WAN Networks]] for links where this matters.

## FEC and congestion control

Most packet loss on wired internet paths is a message: the queue is full. FEC can delete the message. Three rules keep it honest.

1. **Report losses before repair.** RFC 9265 (section 6.3) recommends that "a recovered packet must be considered as a lost packet", with an exception for paths known to be lossy.
2. **Pay for repair packets from the same budget.** They go inside the congestion window. When the allowed rate falls, repair data falls too: RFC 6363 (section 8.2) says that the repair rate "MUST be similarly adapted".
3. **Never answer rising loss by simply adding redundancy.** If the loss is congestion, that makes it worse. When the repair share rises, the source rate must fall (RFC 9265, section 4).

RFC 6363 adds a hard ceiling for its framework: repair bandwidth MUST NOT exceed the source bandwidth. That is a code rate of at least one half.

What does the budget cost? Suppose congestion control allows 10 Mbit/s and 1% of packets are lost. With ARQ, about 9.9 Mbit/s is useful. With 20% FEC overhead, the source gets 10 / 1.2 = 8.3 Mbit/s. A bulk transfer has just lost 16% of its speed to save round trips it did not notice.

One case is free. A sender probing for more bandwidth must send extra data anyway, and RFC 8854 (section 8) says that FEC data SHOULD be used for it.

More on the rules for any sender is in [[22 - Congestion Control]].

## What the IETF has standardised

### Frameworks and codes

FEC standards separate three things: the *code* (the mathematics), the *scheme* (the code plus its identifiers and headers) and the *framework* (how any scheme attaches to a protocol). A designer can reuse the last two ideas even with a private code.

| Document | What it gives | Status |
|---|---|---|
| RFC 5052 | FEC building block for delivering objects such as files | Proposed Standard |
| RFC 6363 (FECFRAME), updated by RFC 8680 | Framework for packet flows over UDP; RFC 8680 adds sliding windows | Proposed Standard |
| RFC 5510, RFC 6865 | Reed-Solomon for objects, and for flows | Proposed Standard |
| RFC 6330, RFC 6681 | RaptorQ for objects; Raptor and RaptorQ for flows | Proposed Standard |
| RFC 8681 | Sliding-window RLC for flows | Proposed Standard |
| RFC 5740 (NORM), RFC 6726 (FLUTE) | Reliable multicast and one-way file delivery that use these codes | Proposed Standard |

FECFRAME sits between the transport and the application. Three of its decisions are worth copying:

- **The configuration is separate from the packets.** Both ends must learn the scheme, symbol size and flow mapping from some signalling, which the framework leaves open (section 3).
- **The receiver must know how long to wait.** A protocol built on FECFRAME MUST define how a receiver finds the minimum time to wait for repair packets (section 4.1). Without this, "lost" is undefined.
- **Packet length is data too.** Packets differ in size, but symbols do not. RFC 8681 (section 3.2) puts a flow identifier and a 16-bit length in front of each packet before coding, and pads the end. These 3 bytes are never sent. They reappear only when a packet is rebuilt.

### Real-time media

RTP, the media transport described in [[31 - RPC, Messaging and Real-Time Protocols]], has three styles of redundancy. RFC 8854 says which to use in WebRTC:

| Style | How | WebRTC advice |
|---|---|---|
| Codec in-band FEC | The codec adds a low-quality copy of the previous audio frame to the next packet | Recommended for Opus. RFC 8854 gives an overhead of 20-30%, and it repairs one lost frame |
| Redundant encoding (RFC 2198) | Earlier frames ride inside the current packet | For audio, when more than one lost packet must be covered |
| Separate FEC stream (RFC 8627, FlexFEC) | XOR repair packets in their own stream | Recommended for video |

Audio favours piggybacking, because a frame is small and the headers dominate. Video favours separate repair packets, because a frame already spans many packets. RFC 5109 is the older generic XOR format, still a Proposed Standard.

The overall rule is adaptive: prefer retransmission when the RTT fits the delay budget, and otherwise send only as much FEC as the observed loss needs (section 8).

## FEC and QUIC

Google's early QUIC had XOR FEC and removed it in early 2016. The paper (Langley and others, SIGCOMM 2017, section 7.3) reports that retransmissions fell, search latency did not change significantly, and video got worse. The case is told in [[39 - Protocol Case Studies]]. Two details matter for a designer:

- Where FEC helped at the tail of a transfer, sending the last data again aggressively gave similar benefits.
- They measured losses per episode of about one RTT. A code that repairs one loss could help in fewer than 30% of episodes. The rest lost more than one packet.

QUIC version 1 (RFC 9000) has no FEC. The state of the proposals, read on 2026-12-24:

| Draft | Idea | Status |
|---|---|---|
| draft-swett-nwcrg-coding-for-quic-04 (March 2020) | Coding over the frames of QUIC packets, for one stream or several | Expired |
| draft-michel-quic-fec-01 (October 2023) | Whole frames as source symbols, separate acknowledgement of repaired symbols | Expired |
| draft-zheng-quic-fec-extension-04 (18 November 2026) | Negotiated extension with source identifiers, repair frames and an optional Repair ACK | Active individual draft, not adopted by a working group |
| draft-ramadan-moq-fec-core-01 and companions (20 November 2026) | FEC for Media over QUIC: repair data as separate tracks that a receiver may subscribe to | Active individual drafts |

These are drafts, not standards, and may change or vanish. The research group behind much of this work, NWCRG, has concluded.

Both QUIC extension drafts solve the same problem in the same way, and it is the most useful idea in them. A repaired packet needs *two* different messages. The normal ACK continues to say "this packet did not arrive", so congestion control reacts. A second message says "but I have its contents", so the sender does not retransmit. The November 2026 draft says that its Repair ACK MUST NOT update RTT estimates, the congestion window or loss detection (section 5.3.1).

```mermaid
sequenceDiagram
    participant S as Sender
    participant R as Receiver
    S->>R: Packet 42, source symbol 1
    Note over S,R: Packet 42 is lost
    S->>R: Packet 43, source symbol 2
    S->>R: Packet 44, repair over symbols 1 and 2
    Note over R: Rebuilds symbol 1 and delivers both
    R->>S: ACK for 43 and 44 only
    R->>S: Repair report, contents of 42 recovered
    Note over S: Loss of 42 still counts for congestion control
    Note over S: Data of 42 is not sent again
```

## Network coding

So far only the endpoints code. **Network coding** lets nodes in the middle combine packets as well. RFC 8406 (section 2) treats end-to-end coding as its special case.

**Combining flows.** Alice and Bob exchange packets through a relay. Normally that takes 4 transmissions. If the relay broadcasts A XOR B once, each side removes its own packet and has the other's: 3 transmissions. The COPE system (Katti and others, SIGCOMM 2006) built this for Wi-Fi meshes. Its authors report gains "from a few percent to several folds" depending on traffic. In their testbed, UDP gained 3-4 times under congestion, while TCP gained only 2-3% on average, because collisions from hidden stations kept TCP from filling the queues.

**Recoding one flow.** In *random linear network coding* (RLNC), every node sends random combinations of whatever it holds. The receiver needs any k independent combinations. Ho and others (IEEE Transactions on Information Theory, October 2006) show that random choices reach multicast capacity with a probability that approaches 1 exponentially with the code length.

Recoding helps most over several lossy hops. With two hops that each lose 10%, an end-to-end code gets at most 0.9 x 0.9 = 81% through. A relay that recodes can refill the second hop, so the limit is the weaker hop: 90%.

The costs explain why it stays rare:

- **Coefficients must travel.** With random coefficients chosen at each node, every packet carries k of them. For k = 32 over GF(2^8), that is 32 bytes, 2.7% of a 1200-byte payload.
- **A small field wastes packets.** For large k, k random combinations are enough with probability 0.29 over GF(2) and 0.996 over GF(2^8).
- **Security is harder.** A relay that changes payloads breaks end-to-end authentication of packets, and one bad packet pollutes everything mixed with it.
- **It relies on relays you control**, and often on hearing other stations.

Linux gives a real ending. The batman-adv mesh module gained inter-flow coding in 2013. A 2025 patch removed it, and the code is absent from v7.4. The stated reasons: modern Wi-Fi (several spatial streams, varying rates, beamforming, OFDMA) makes overhearing unreliable, and the feature was unmaintained.

RFC 8975 lists satellite uses, including the two-way relay above and hybrid access. It is a research group's survey, not evidence of wide deployment.

## When FEC pays

| Situation | Verdict | Reason |
|---|---|---|
| Interactive media, RTT above the delay budget | Yes | A retransmission arrives too late |
| Multicast or broadcast to many receivers | Yes | One repair symbol fixes different losses |
| One-way link, no return path | Yes | Nothing else is possible |
| Last packets of a short message on a long path | Often | No later packets reveal the loss; compare with sending the tail twice |
| Known noisy link | At that link | Repair on the hop costs least |
| Bulk transfer over a normal path | No | ARQ costs only the loss rate |
| Loss caused by your own congestion | No | Redundancy adds to the queue |
| Datacenter, RTT in microseconds | Rarely | Retransmission is almost free; see [[46 - Datacenter Transports]] |

## Worked examples

> [!info] Illustrative
> All bytes and numbers here were computed offline with small scripts, using the formulas and field layouts of the RFCs named in each example. Nothing was sent on a network. The TinyMT32 generator was checked against the first ten test values in RFC 8681, appendix A.

### 1. Residual loss by hand

A block has 10 source and 2 repair packets, loss is 1% and independent. The block fails when 3 or more of the 12 packets are lost. When it fails, the lost packets are spread evenly over all 12 positions.

```text
P(3 lost) = C(12,3) x 0.01^3 x 0.99^9 = 220 x 10^-6 x 0.91352 = 2.0097 x 10^-4
P(4 lost) = C(12,4) x 0.01^4 x 0.99^8 = 495 x 10^-8 x 0.92274 = 4.568  x 10^-6
P(5 lost) = C(12,5) x 0.01^5 x 0.99^7 = 792 x 10^-10 x 0.93207 = 7.38   x 10^-8

expected lost packets in failed blocks
  = 3 x 2.0097e-4 + 4 x 4.568e-6 + 5 x 7.38e-8 = 6.216 x 10^-4

residual loss = 6.216e-4 / 12 = 5.18 x 10^-5 = 0.005%
```

The loss falls from 1% to 0.005%, a factor of about 190, for 20% more traffic. With bursts of 3 packets, the same code only reaches 0.70%.

### 2. An XOR repair packet, byte by byte

Four RTP packets carry `Hello`, `FEC`, `world!` and `bye.`, with sequence numbers 1000 to 1003. The marker bit is set on the last one. RFC 8627 (section 6.2) XORs, for each packet, the first two header bytes, the length after the 12-byte header, the timestamp, and everything after that header.

```text
packet  first 2  length  timestamp     payload, padded to 6
1000    80 60    00 05   00 02 71 00   48 65 6c 6c 6f 00
1001    80 60    00 03   00 02 71 00   46 45 43 00 00 00
1002    80 60    00 06   00 02 71 00   77 6f 72 6c 64 21
1003    80 e0    00 04   00 02 71 00   62 79 65 2e 00 00
XOR     00 80    00 04   00 00 00 00   1b 36 38 2e 0b 21
```

The FEC header replaces the first two bits (the RTP version) with R=0 and F=1, then adds the first sequence number, L=4 and D=0 (one row):

```text
40 80 00 04   R=0 F=1, marker recovery bit set, length recovery 4
00 00 00 00   timestamp recovery
03 e8 04 00   SN base 1000, L=4, D=0
1b 36 38 2e 0b 21   repair payload
```

Packet 1002 is lost. XOR the other three rows with the repair data:

```text
length:   05 ^ 03 ^ 04 ^ 04 = 06
byte 1:   48 ^ 46 ^ 62 ^ 1b = 77  'w'
byte 6:   00 ^ 00 ^ 00 ^ 21 = 21  '!'
result:   80 60 00 06 00 02 71 00  77 6f 72 6c 64 21   "world!"
```

The version bits are set to 2 again, and the sequence number comes from the gap. Note the size. The repair packet has its own 12-byte RTP header, a 4-byte CSRC entry naming the protected stream, and the 12-byte FEC header. It is 16 bytes longer than the longest packet it protects. Leave room for that under the path MTU.

### 3. Two losses, two equations

Four 4-byte symbols `ABCD`, `EFGH`, `IJKL`, `MNOP` form a window. The sender makes two RLC repair symbols over GF(2^8) with keys 1 and 2 and full density (RFC 8681, sections 3.6 and 3.7). Coefficients and results in hexadecimal:

```text
key 1: coefficients 25 e1 b1 b0   repair symbol 83 d1 14 08
key 2: coefficients f9 8c 62 58   repair symbol df 0e 41 b6

repair header for key 1, first symbol number 100:
00 01   f0 04         00 00 00 64
key 1   DT=15 NSS=4   FSS_ESI=100
```

The second and third symbols are lost. The receiver generates the same coefficients from the keys and removes the two symbols it has:

```text
e1 * S2  +  b1 * S3  =  ab 5b 0b fd
8c * S2  +  62 * S3  =  b2 d6 f9 17        (+ is XOR, * is GF(2^8))

determinant = e1*62 + b1*8c = e5, not zero, so there is one solution
S2 = 45 46 47 48 = "EFGH"
S3 = 49 4a 4b 4c = "IJKL"
```

If the determinant were zero, the two repair symbols would carry the same information and a third would be needed. This is why RLC repair is probable and not certain.

### 4. One thousand receivers

A server multicasts 100 packets to 1000 receivers. Each loses 1% independently.

- **Retransmitting named packets.** A packet must be sent again if anyone lost it: 1 - 0.99^1000 = 0.99996. So about **100** packets go out again, the whole block.
- **Sending repair symbols.** With an ideal code, the number needed is the largest loss count at any single receiver. The average of that maximum is **5.5**. Six repair symbols satisfy every receiver with probability 0.93, seven with 0.99.

The calculation ignores loss of the repair packets, which adds a little to both. No unicast tuning comes near a factor of 18.

### 5. Many small blocks or one large one

A 10,000,000-byte object is sent as 1200-byte symbols: k = 8334. Independent loss is 5%, and there is no return path. How much repair is needed so that delivery fails less than about once in a million?

| | Reed-Solomon over GF(2^8) | RaptorQ |
|---|---|---|
| Blocks | 42 blocks of at most 199 source symbols | 1 block of 8334 |
| Condition | Every block loses at most r | Total received is at least k + 2 |
| Repair needed | 33 per block, 1386 in total | 547 in total |
| Overhead | 16.6% | 6.6% |

Replacing the expected losses alone needs 439 symbols (5.3%). The difference between 6.6% and 16.6% is the price of splitting, because the unluckiest of 42 blocks sets r. For RaptorQ, the decoder's own failure limit (1 in a million at k + 2) comes on top of the target.

### 6. FEC or retransmission, in milliseconds

A flow sends one packet every 10 ms. How much later than normal does a lost packet's data arrive?

| Method, all with 20% overhead except ARQ | Worst extra delay | Average |
|---|---|---|
| Block: 2 repair packets sent with the 10th source packet | 90 ms | 45 ms |
| Sliding: 1 repair packet sent with every 5th source packet | 40 ms | 20 ms |
| ARQ: loss declared after 3 later packets are acknowledged | 30 ms + RTT | 30 ms + RTT |

The figures assume one isolated loss and an immediate ACK. Against the worst case, the block code beats ARQ only when the RTT is above 60 ms. The sliding code wins above 10 ms. The packet rate matters as much as the path. At one packet per millisecond, every waiting time above falls by ten and only the RTT stays, so FEC gains most on fast flows over long paths.

### 7. Sizing a sliding window

RFC 8681 (appendix C.1) derives the window from the delay budget. Take 200 ms for FEC, a 2 Mbit/s source, and 1200-byte symbols:

```text
decoding window = 0.2 x 2,000,000 / (8 x 1200) = 41.7, use 41 symbols
encoding window = 41 x 191 / 255 = 30.7, use 30 symbols
linear system   = 2 x 41 = 82 symbols (appendix D suggestion)

largest packet in one symbol = 1200 - 3 = 1197 bytes
source packet, UDP payload   = 1197 + 4 = 1201 bytes
repair packet, UDP payload   = 1200 + 8 = 1208 bytes
```

The repair packet is the largest, so it sets the MTU need: 1208 + 8 (UDP) + 40 (IPv6) = 1256 bytes. That fits the IPv6 minimum MTU of 1280.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Collect loss-run statistics before choosing a code** | Costs a measurement phase; without it you may build a feature that helps nobody | Google QUIC built XOR FEC first and then found that it could help under 30% of loss episodes (Langley 2017, section 7.3) |
| **Keep ARQ underneath, and let FEC be optional to decode** | Two mechanisms to test; a receiver short of processor time can skip repair | draft-michel-quic-fec-01, section 4: a receiver MAY ignore every repair symbol |
| **Separate "lost on the path" from "contents known"** | One more message type | RFC 9265, section 6.3; both QUIC FEC drafts |
| **Charge repair packets to the congestion window** | Less room for source data | RFC 6363, section 8.2; RFC 9265, section 4 |
| **Give protected data its own contiguous numbering** | A few bytes per packet; packet numbers cannot do this job if gaps are allowed | draft-michel-quic-fec-01, section 5.2; RFC 8681 trailer |
| **Send a seed, not a list** | Both sides must run an identical generator, so test vectors are needed | RFC 8681, section 1.3 and appendix A |
| **Make the source packets readable without FEC** | None for systematic codes; old receivers keep working | RFC 8627, section 4.1: no change to source packets, for receivers without FEC |
| **Name the code with an identifier and negotiate it** | Handshake space; lets codes change | FEC Encoding IDs in RFC 5052. In QUIC an unknown frame type closes the connection (RFC 9000, section 12.4), so an extension must be negotiated |
| **State a waiting limit** | Late repair is wasted | RFC 6363, section 4.1; repair window in RFC 8627, section 1.1 |
| **Apply FEC first, then encryption, when only the endpoints code** | Every packet is authenticated before decoding; relays cannot repair | RFC 8854, section 9 |
| **Limit decoder work** | A strict limit loses some repairs | RFC 8681, section 7.2: forged window or density values raise the receiver's load |

> [!tip] A default for a new unicast protocol
> **Rule of thumb:** ship without FEC, but leave room for it: a separate data numbering, a negotiated extension point, and loss reports that count before repair. Then replay recorded loss traces against candidate codes. Add FEC only if it beats a duplicate of the tail at equal bandwidth.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| FEC is on, but quality barely improves | Loss comes in bursts longer than r | Measure run lengths; interleave, widen the window, or retransmit |
| Quality gets worse when FEC adapts upward | The loss is congestion, and the redundancy adds to it | Lower the source rate when the repair share rises |
| Other flows starve beside yours | Repaired losses are hidden, or repair is sent outside the window | Report losses before repair; one budget for all packets |
| Data is repaired but always too late | Block span exceeds the deadline | Smaller block or sliding window |
| Repair packets vanish, source packets pass | Repair packets are larger and exceed the path MTU | Reserve header space when choosing the symbol size |
| Rebuilt packets have rubbish at the end | Length was not covered by the code | Include the length in the coded data |
| Whole objects are corrupt after decoding | A damaged or forged symbol was accepted | Authenticate packets first; hash the object |
| Data arrives twice | The sender retransmits what the receiver repaired | Add a repair report |
| Processor load jumps during loss | Decoding cost grows with window and losses | Cap the window and the number of unknowns |
| Test shows perfect repair, production does not | The test used independent random loss | Emulate bursts |

## Debugging

First find out which layer's FEC you are looking at. Link FEC is invisible to applications and appears only in interface counters. Packet FEC is invisible to the kernel and appears only in application statistics. A search of `net/` in Linux v7.4 finds no code that repairs lost packets this way. The kernel's Reed-Solomon library (`lib/reed_solomon`) serves flash drivers and crash logs.

| Question | Where to look |
|---|---|
| Is link FEC working hard? | `ethtool -I --show-fec eth0`: corrected and uncorrectable blocks, if the driver reports them |
| What is the loss before repair? | Transport or RTCP receiver reports, not application gaps |
| How long are the bursts? | Runs of missing sequence numbers in a capture or a qlog |
| Is the redundancy used? | Count repair symbols that rebuilt something and those that did not |
| Is it in time? | Histogram of rebuild time minus deadline |

Export at least five counters from your own implementation: source packets lost, rebuilt in time, rebuilt late, not rebuilt, and repair packets never needed.

To test with bursts, netem has a two-state loss model. This line gives 1% loss in bursts with a mean of 3 packets, the model used in this file:

```text
tc qdisc add dev veth0 root netem loss gemodel 0.3367% 33.33% 100% 0%
```

The four values are the chance of entering the bad state, the chance of leaving it, and the loss rates in the bad and good states (tc-netem manual). Average loss is 0.3367 / (0.3367 + 33.33) = 1%. Turn off segmentation offload first, for the reason given in [[36 - Measuring and Debugging Networks]].

### Where standards and implementations differ

| Topic | What the standard says | What the other source does | What it means for you |
|---|---|---|---|
| Meaning of the rate | RFC 6363 (section 2) and RFC 8406 (section 4.2): code rate is k/n, at most 1, and 1 means no repair | RFC 9265 (section 2.2) defines coding rate as the useful share, but then calls "source symbols only" a rate of 0 | Use k/n as in RFC 6363. In your own specification, define the term once with an example |
| Largest RaptorQ object | RFC 6330 (section 3.3.2) prints 946270874880 bytes | Verified erratum 5548 corrects it to 942574504275, because an 8-bit count of blocks reaches 255, not 256 | Use the corrected limit |
| FlexFEC signalling examples | RFC 8627 (sections 7.1.1 and 7.1.2) puts a semicolon after the payload type in `a=fmtp` | Errata 6334 and 6335 call this invalid syntax. They are reported, not verified | Do not copy the examples unchanged |

## Checklist

- [ ] Loss rate and burst lengths have been measured on the real paths.
- [ ] The deadline is written down, and the block or window span fits it.
- [ ] Retransmission and tail duplication were compared at equal bandwidth.
- [ ] Code rate and overhead are defined, and each number says which it is.
- [ ] Losses are reported to congestion control before repair.
- [ ] Repair packets are inside the congestion window.
- [ ] Repaired data is reported separately, so that it is not sent again.
- [ ] Symbol size leaves room for the repair header under the path MTU.
- [ ] Packet lengths are covered by the code.
- [ ] Packets are authenticated before decoding.
- [ ] The receiver has limits on waiting time, window and decoding work.
- [ ] The code is negotiated by identifier and can be switched off.
- [ ] Tests include burst loss, reordering and loss of repair packets.

## Try it yourself

1. In two network namespaces, send numbered UDP datagrams through netem twice, once with 1% random loss and once with the burst model above. Compare the distribution of run lengths, not the averages.
2. Write a sender and receiver that add one XOR packet per group of k. Observe the residual loss for k = 4 and k = 20 under both loss models, and compare it with the formula.
3. Add interleaving to the same program. Observe how residual loss and the time to repair change together.
4. Send the last packet of each message twice instead of using FEC. Compare the message completion times at the same total bytes.

## Sources

**RFCs**

- RFC 6363, Forward Error Correction (FEC) Framework; RFC 8680, its extension to sliding window codes; RFC 5052, FEC Building Block.
- RFC 5510, Reed-Solomon FEC Schemes; RFC 6865, Simple Reed-Solomon FEC Scheme for FECFRAME.
- RFC 6330, RaptorQ FEC Scheme for Object Delivery, with verified erratum 5548; RFC 6681, Raptor FEC Schemes for FECFRAME.
- RFC 8681, Sliding Window Random Linear Code FEC Schemes for FECFRAME; RFC 8682, TinyMT32 Pseudorandom Number Generator.
- RFC 5170 and RFC 6816, LDPC-Staircase schemes (named only).
- RFC 2198, RTP Payload for Redundant Audio Data; RFC 5109, RTP Payload Format for Generic FEC; RFC 8627, RTP Payload Format for Flexible FEC, with reported errata 6334 and 6335; RFC 8854, WebRTC FEC Requirements.
- RFC 5740, NACK-Oriented Reliable Multicast; RFC 6726, FLUTE; RFC 3453, The Use of FEC in Reliable Multicast (2002, Informational).
- RFC 9000, QUIC; RFC 3819 (BCP 89), Advice for Internet Subnetwork Designers.
- Research group documents, not standards: RFC 8406, Taxonomy of Coding Techniques; RFC 8975, Network Coding for Satellite Systems; RFC 9265, FEC Coding and Congestion Control in Transport; RFC 9407, Tetrys (Experimental).

**Internet-Drafts (work in progress), status read on the IETF datatracker 2026-12-24**

- draft-zheng-quic-fec-extension-04, draft-michel-quic-fec-01, draft-swett-nwcrg-coding-for-quic-04.
- draft-ramadan-moq-fec-core-01, draft-ramadan-moq-fec-block-codes-01 and draft-ramadan-moq-fec-multicast-01 (abstracts only).

**Papers**

- A. Langley and others, "The QUIC Transport Protocol: Design and Internet-Scale Deployment", SIGCOMM 2017 (section 7.3 read).
- S. Katti and others, "XORs in the Air: Practical Wireless Network Coding", SIGCOMM 2006 (abstract, introduction and result summaries read).
- T. Ho and others, "A Random Linear Network Coding Approach to Multicast", IEEE Transactions on Information Theory, volume 52, number 10, October 2006 (abstract read).

**Linux**

- Linux v7.4 `lib/reed_solomon`, `net/batman-adv`, `net/sched/sch_netem.c`, `include/linux/ethtool.h`; iproute2 v7.4.0 `man/man8/tc-netem.8`.
- S. Eckelmann, "batman-adv: remove network coding support", patch posted to the netdev list 16 September 2025 (read 2026-12-24).

## Self-check questions

1. Why can a Reed-Solomon code repair twice as many lost packets as damaged symbols at unknown positions?
2. A code sends 20 source and 5 repair packets. What are its code rate and its overhead?
3. Two codes have 20% overhead, one with k = 5 and one with k = 50. Which leaves less loss, and why might you still choose the other?
4. Your path loses 1% of packets in bursts of about 5. You plan one XOR packet per 10. What will happen, and what are two remedies?
5. Why should a receiver not simply acknowledge a repaired packet like any other?
6. Why does FEC suit multicast so well?
7. Why does an RLC repair header stay at 8 bytes when the window grows?
8. Give two reasons why network coding inside the network is rare.

> [!success]- Answers
> 1. For a lost packet the position is known, so each redundant symbol supplies one missing value. For an unknown error the code must find both the position and the value, which costs two redundant symbols.
> 2. Code rate 20/25 = 0.8. Overhead 5/20 = 25%.
> 3. The one with k = 50, because loss counts vary less, relative to the block, in a large block. The small one repairs sooner, which matters when there is a deadline.
> 4. Most bursts take two or more packets from one group, so the XOR repairs little. Interleave the groups, or use a code with more repair symbols over a longer window. Both add delay. Retransmission is a third option if the RTT allows.
> 5. The sender would conclude that the path delivered it, and congestion control would miss a congestion signal. The arrival time would also distort RTT estimates. Report the loss and the repair separately.
> 6. Different receivers lose different packets, and one repair symbol can fill any of those holes. The sender needs to cover only the worst receiver, not the union of all losses. It also works without a return path.
> 7. It names the window by its first symbol and its length, and sends a seed from which both sides generate the coefficients.
> 8. Any two of: it needs relays that you control, coefficients take space in each packet, changed payloads break end-to-end packet authentication, one bad packet pollutes others, and modern Wi-Fi makes overhearing unreliable.

**Next:** [[44 - Peer-to-Peer and Overlay Networks]]
