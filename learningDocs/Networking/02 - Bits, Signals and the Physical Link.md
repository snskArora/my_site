#networking #fundamentals #l2

# Bits, Signals and the Physical Link

> [!abstract] What you will learn
> - How a stream of bits becomes a signal, and why the signalling rate, the link speed and the throughput you see are three different numbers.
> - Why a receiver needs transitions, a preamble and an explicit way to find where each frame starts and ends.
> - What copper and fibre change for the layers above, and what autonegotiation really agrees on.
> - How to read a bit error rate, why error bursts matter more than the average, and what forward error correction hides from you.
> - How CRC-32 and the Internet checksum work, with the arithmetic done by hand, and which errors each one misses.
> - The difference between transmission, propagation, processing and queuing delay, and how to build a latency budget.
> - What all of this means when you choose a frame size, an integrity check and a retransmission strategy for a new protocol.

## Summary

A physical link moves a changing voltage, light level or radio wave from one place to another. Everything above it is an agreement about what those changes mean. This file covers only the parts of that agreement which leak upward into protocol design.

Four facts matter most.

1. **A link delivers a stream of symbols, not packets.** Finding the bits, and then finding where each frame begins and ends, is work that some layer has to do and pay for.
2. **Links make errors, and hide most of them.** Modern fast links correct errors in hardware and drop the frames they cannot correct. Upper layers therefore see loss, and very rarely see damage.
3. **A link check protects only that link.** A frame check is removed and rebuilt at each router, so damage inside a device is not covered. That is why transports carry their own check.
4. **Speed and distance are separate limits.** A faster link shortens the time to push a packet out. It does nothing to the time a signal needs to cross the distance.

The rest of the file explains each of these, then works the numbers. Ethernet's own frame layout is in [[03 - Ethernet Frames and MAC Addressing]]. Radio links behave differently enough to have their own file, [[06 - Wi-Fi and Cellular Links]].

## From bits to signals

### Symbols, baud and bits per second

A transmitter changes its signal at a fixed rate. Each distinct state it holds is a **symbol**. The number of symbols per second is the **symbol rate**, measured in baud (Bd).

A symbol can carry more than one bit. With two signal levels, each symbol carries one bit. This is usually called NRZ (non-return-to-zero, meaning the level simply stays high or low for the whole symbol). With four levels, each symbol carries two bits. This is PAM4 (pulse amplitude modulation with four levels).

```text
bits per second on the wire = symbols per second x log2(number of levels) x lanes
```

A **lane** is one independent signal path: a wire pair, a fibre, or one wavelength of light. Fast Ethernet links often use several. The Linux kernel's link mode table shows the same speed reached with different numbers of lanes: 100 Gb/s copper appears as `100000baseCR4` (four lanes), `100000baseCR2` (two) and `100000baseCR` (one).

There are three ways to go faster, and each has a price:

| Method | Price |
| --- | --- |
| Send symbols faster | The signal loses more strength over the same cable, so reach shrinks |
| Use more levels per symbol | Levels sit closer together, so the same noise causes more errors |
| Use more lanes | More wires, fibres or optics, and the receiver must realign the lanes |

The second price explains a design change visible in Ethernet's own history. As lanes moved to PAM4, error correction stopped being optional. A 2020 summary by IEEE 802.3db task force contributors lists error correction as "always on/required" for the 200 Gb/s and 400 Gb/s project (802.3bs).

### Line coding: giving the receiver something to lock on to

The receiver has no copy of the sender's clock. No clock wire runs beside the data on these links. Instead the receiver recovers the timing from the signal itself, by watching when it changes. This is called **clock recovery**.

This creates a problem. If the data holds a long run of identical bits, a simple two-level signal does not change, and the receiver has nothing to follow. Two independent clocks always drift apart. Suppose, as an illustration, that they differ by 200 parts per million. They slip by one bit every 5,000 bits, and a 1,518-byte frame is 12,144 bits long. Without corrections from the signal, the receiver would lose count within one frame.

A **line code** solves this by transforming the data so that changes always happen. It costs capacity:

| Line code | Where the kernel documentation shows it | Bits sent per data bit | Overhead |
| --- | --- | --- | --- |
| 4B/5B (4 data bits sent as 5) | 100BASE-X: 125 Mb/s on the wire for 100 Mb/s of data | 1.25 | 25% |
| 8B/10B | 1000BASE-X: 1.25 GBd for 1 Gb/s | 1.25 | 25% |
| 64B/66B | 25GBASE-R: 25.78125 GBd for 25 Gb/s | 1.03125 | 3.125% |

Codes with small tables, such as 8B/10B, choose symbols that guarantee frequent changes. A 64B/66B code adds only two bits to each 64, so it cannot do that by table. It depends on a **scrambler** as well.

### Scrambling, and an attack on the physical layer

A scrambler combines the data with a changing pattern, so that ordinary data looks random and has plenty of transitions. The receiver reverses it. Scrambling adds no bits, but it gives a statistical promise, not a guarantee.

RFC 2615, which carries PPP (the Point-to-Point Protocol) over SONET/SDH telecom links, records what happens when a designer omits it. The earlier version, RFC 1619, had no payload scrambler. RFC 2615 section 6 says this "was operationally found to permit malicious users to generate packets with bit patterns that could create SONET/SDH-layer low-transition-density synchronization problems". Users could disturb the physical layer by choosing the contents of their packets. The fix was a self-synchronising scrambler, x^43 + 1, with a random starting state.

The lesson applies at every layer: **anything the user controls will eventually hold the worst possible bytes.**

## Copper, fibre and optics

The medium decides reach, error behaviour and cost. For protocol design, only a few differences matter.

| Medium | Typical use | What upper layers notice |
| --- | --- | --- |
| Twisted-pair copper (the `T` modes, such as `1000baseT`) | Desks, server management ports, access points | Speed can fall back when a cable is poor; autonegotiation is normal |
| Twinaxial copper (`CR` modes) | Server to top-of-rack switch | Very short reach. The IEEE P802.3dj objectives ask for "at least 1.0 meter" at 200 Gb/s per lane |
| Multimode fibre (`SR` modes) | Within a room or a row | Short reach. The 802.3bs objectives asked for at least 100 m at 400 Gb/s |
| Single-mode fibre (`DR`, `FR`, `LR`, `ER` modes) | Between rooms, buildings and cities | Distance, and therefore propagation delay |

Two points are often misunderstood.

**Fibre is not faster because light is faster.** Corning's data sheet for its SMF-28 Ultra single-mode fibre gives an effective group index of 1.4682 at 1550 nm. The signal travels at the speed of light in vacuum divided by that number, about 204,000 km/s, or roughly 4.9 microseconds per kilometre. Electrical signals in copper cable also travel at a large fraction of the speed of light. Fibre wins on reach and capacity, not on speed of travel.

**An optical link fails gradually.** Dirt, bends and ageing lasers reduce the received power. Errors rise first, then frames are lost, and only later does the link go down. A link that is "up" can still be bad, which is why the counters in the debugging section matter.

## Duplex and autonegotiation

**Full duplex** means both ends can send at the same time. **Half duplex** means they take turns on a shared medium, and must detect and recover from collisions, when two ends send at once. Wired Ethernet left half duplex behind: in Linux v7.4, no speed above 1 Gb/s has a half-duplex mode, and the IEEE objectives for 200 Gb/s and faster say "support full-duplex operation only". Radio links still share the medium, so the idea remains alive in [[06 - Wi-Fi and Cellular Links]].

**Autonegotiation** is a short exchange that happens before the link carries frames. Each side advertises what it supports, and both choose the best mode in common. The Linux generic driver describes its half of this as "comparing what we advertise with what the link partner advertises", starting with the fastest modes.

Depending on the link type, the result covers:

- speed and duplex;
- pause frames, a form of flow control covered in [[03 - Ethernet Frames and MAC Addressing]];
- which end supplies the timing (master or slave) on some copper types;
- the error correction mode. A comment in the kernel's ethtool header (`include/uapi/linux/ethtool.h`) says FEC settings "are configured by link autonegotiation whenever it's enabled".

The classic failure comes from configuring only one side. If one end is forced to full duplex and stops negotiating, the other end can still detect the speed from the signal. This is called parallel detection. It cannot detect the duplex, so it assumes half. The link comes up, light traffic works, and heavy traffic suffers collisions and damaged frames. Intel's `e1000e` driver has a log message for exactly this case: "Autonegotiated half duplex but link partner cannot autoneg."

> [!warning]
> A duplex mismatch does not take the link down. Configure both ends the same way: both negotiating, or both forced to the same speed and duplex.

This is also a lesson about negotiation in general. Silence from the peer was treated as an answer, and the default chosen for that silence was wrong.

## Finding the frame: preambles and delimiting

IP needs the layer below to "mark the beginning and end of each variable-length, asynchronous IP packet" (RFC 3819 section 3). A raw bit stream has no such marks. Neither does TCP, which is why every protocol on top of TCP solves this same problem again.

| Method | How it works | Cost and weakness | Example |
| --- | --- | --- | --- |
| Idle gap and preamble | Silence or idle symbols, then a known pattern, then the frame | Fixed overhead per frame; needs a link that can signal "idle" | Ethernet |
| Flag and escape | A reserved byte marks the boundary; the same value inside the data is replaced | Expansion depends on the data | PPP (RFC 1662) |
| Length field | The header says how many bytes follow | One damaged length loses every later boundary | Common above TCP |
| Fixed-size cells | Every unit has the same size | Padding, plus a header on every cell | ATM: 5 header bytes per 48 of payload |
| Consistent-overhead stuffing | Removes the reserved byte by recording distances to it | At most one extra byte in 254 | COBS (Cheshire and Baker, 1999) |

### The preamble

An Ethernet frame is preceded by 8 bytes of known pattern and followed by a gap worth 12 bytes. RFC 5180 uses exactly these values when it computes maximum frame rates. The preamble comes from a time when a receiver had to lock on to a fresh signal for every frame. Fast links now send continuously, using idle symbols between frames, so the lock is never lost. The 8 bytes are still part of the cost of every frame.

### Flags and escaping

PPP marks frame boundaries with the byte `0x7e`. If `0x7e` or the escape byte `0x7d` appears in the data, the sender replaces it with `0x7d` followed by the original byte XORed with `0x20` (RFC 1662 section 4.2). Three bytes `41 7e 42` become `41 7d 5e 42`.

The strength is recovery. After any damage, the receiver skips to the next `0x7e` and is synchronised again. The weakness is that the user's data sets the overhead. RFC 2615 warns that a user can cause "up to a 100% increase in the bandwidth required" by filling packets with these bytes. COBS was designed to remove that worst case.

### Resynchronisation is the real test

Ask of any framing scheme: after one damaged byte, how much good data is lost before the receiver is certain where it is? With flags, the answer is one or two frames. With length fields on a raw stream, the answer can be "everything until reconnection". Length fields work over TCP because TCP already hides damage and loss. They are dangerous on anything that does not.

## Link speed versus throughput

RFC 5136 warns that capacity "is only meaningful when defined relative to a given protocol layer". Always say which layer you mean.

| Number | What it counts | 10 Gb/s Ethernet, 1,500-byte packets |
| --- | --- | --- |
| Rate on the wire | Everything, including the line code | 10.3125 Gb/s |
| Link speed | Frame bits, plus preamble and gap | 10 Gb/s |
| IP capacity | IP header and payload | 9.75 Gb/s |
| TCP goodput | Application bytes only (20-byte IP and 20-byte TCP headers) | 9.49 Gb/s |

The overhead per frame is fixed, so small packets are expensive. A 64-byte frame occupies 84 bytes of link time. At 10 Gb/s that allows 14,880,952 frames per second (RFC 5180), and 1,518-byte frames only 812,743. Devices usually struggle with the packet rate before the bit rate.

This is also why a link can be "full" while an application sees less than the advertised speed, with nothing wrong. Retransmission, congestion control and small receive windows lower the number further. See [[21 - TCP Reliability and Flow Control]] and [[22 - Congestion Control]].

## Errors: rates, bursts and correction

### Reading a bit error rate

The **bit error rate** (BER, also called bit error ratio) is the fraction of bits received wrongly. For errors that strike independently, the chance that a frame of `n` bits is damaged is:

```text
P(frame damaged) = 1 - (1 - BER)^n,  which is close to n x BER when that product is small
```

The IEEE objectives for 200 Gb/s and 400 Gb/s Ethernet asked for a BER of 10^-13 or better as seen by the MAC (the part that handles frames), "or the frame loss ratio equivalent". Earlier 40 Gb/s and 100 Gb/s projects asked for 10^-12.

These are design targets for a link at the edge of what is allowed. A healthy link is often far better, and a dirty connector far worse. RFC 3385 used 10^-10 to 10^-12 for wired channels, and warned that wireless "may be substantially higher".

### Errors come in bursts

The independent error model is easy to calculate and often wrong. Interference, a marginal connector or a receiver that loses lock damages many neighbouring bits at once. For the same average BER, bursts damage **fewer frames, more severely**.

Take an average BER of 10^-6 and 1,518-byte frames:

- Independent errors damage about 1.2% of frames, usually by one bit.
- If the same errors arrive in bursts of 100 bits, there are 100 times fewer events, and only about 0.012% of frames are hit.

The average is identical, and the loss seen by TCP differs by a factor of 100. A protocol that assumes independent loss, for example by adding one parity packet to each group, will be disappointed by bursts.

### Forward error correction

**Forward error correction** (FEC) sends extra, computed symbols so the receiver can repair damage without asking for a resend. Fast Ethernet uses Reed-Solomon codes, written RS(n, k): `k` data symbols become `n` sent symbols, and up to `(n - k) / 2` damaged symbols in a block can be repaired.

For RS(544, 514), which uses 10-bit symbols and is the code listed for 50 and 100 Gb/s lanes:

```text
repairable symbols per block = (544 - 514) / 2 = 15
redundancy                   = 544 / 514       = 1.058, about 5.8% more symbols
data per block               = 514 x 10        = 5,140 bits
```

The gain is large. The 802.3db summary gives a budget of 2.4 x 10^-4 raw errors for the optical part of the link. After correction, the matching frame loss ratio for 64-byte frames at 200 and 400 Gb/s is below 1.7 x 10^-12.

There are three consequences for upper layers:

- **Loss has a cliff.** While errors stay within the budget, upper layers see nothing. Slightly beyond it, whole blocks fail, and each block may hold several small packets. Loss arrives in groups.
- **It adds a small fixed delay.** The receiver must collect a block before it can finish the repair. At 400 Gb/s, 5,140 bits take 12.9 ns to arrive, and interleaving two blocks doubles that before any decoding time.
- **It works on symbols, so bursts are cheap.** Ten bad bits in one symbol cost the same as one. Interleaving spreads a longer burst over several blocks.

## Detecting errors: CRC and checksum

Both methods work the same way from outside. The sender computes a short value from the data and sends it along. The receiver recomputes it and compares. They differ in which errors slip through.

### CRC: the remainder of a division

A **cyclic redundancy check** (CRC) treats the message as one long binary number, or more precisely a polynomial whose coefficients are bits. It appends some zero bits, divides by a fixed **generator polynomial**, and sends the remainder. Subtraction is XOR, so there are no carries.

Ethernet uses the 32-bit generator commonly called CRC-32:

```text
x^32 + x^26 + x^23 + x^22 + x^16 + x^12 + x^11 + x^10 + x^8 + x^7 + x^5 + x^4 + x^2 + x + 1
```

In hexadecimal this is `0x04c11db7`, with the top bit left out. Software usually processes the lowest bit of each byte first, and then the same polynomial is written `0xedb88320`.

An error goes unnoticed only if the pattern of flipped bits is itself an exact multiple of the generator. That gives firm guarantees:

| Error pattern | 32-bit CRC |
| --- | --- |
| One burst, 32 bits or shorter | Always detected |
| One burst of 33 bits | Missed with probability 2^-31 (random contents) |
| One longer burst | Missed with probability 2^-32 (random contents) |
| A few scattered bits | Always detected, up to a number that depends on message length |

The burst figures are from RFC 3385 section 3. The last row needs more care. The smallest number of flipped bits that can fool a code is its **Hamming distance** (HD). It shrinks as messages get longer.

| Data length | CRC-32 (Ethernet) | CRC-32C (Castagnoli) |
| --- | --- | --- |
| Up to 2,974 bits (371 bytes) | HD at least 5: any 4 bit errors detected | HD at least 6: any 5 detected |
| Up to 5,243 bits (655 bytes) | HD 4: any 3 detected | HD at least 6: any 5 detected |
| Up to 91,607 bits (11,450 bytes) | HD 4: any 3 detected | HD 4: any 3 detected |
| Beyond that, to at least 199,968 bits | HD 3: any 2 detected | HD 4: any 3 detected |

> [!info] How the length limits were obtained
> I computed them for this file by searching for the shortest message in which 3 or 4 flipped bits cancel out. The search covered codewords of up to 200,000 bits. The results agree with the distances quoted in RFC 3385 section 3 for CRC-32 (5 at 2,048 bits, 4 from 4,096 bits) and for CRC-32C (6 up to 5,275 bits including the CRC).

This explains a practical limit. A 9,000-byte jumbo frame is 72,000 bits, still inside the HD 4 range of Ethernet's CRC. A frame much above 11 KB is not. "Just use bigger frames" has a cost in error detection.

**CRC-32C** uses a different generator, `0x1edc6f41`. SCTP (RFC 9260 appendix A) and iSCSI (RFC 7143) both specify it. The Linux source calls it "the recommended CRC variant to use in new applications that want a 32-bit CRC".

### The Internet checksum: a sum with the carry folded back

IPv4, TCP, UDP and ICMP share one 16-bit check, described in RFC 1071:

1. Set the checksum field to zero.
2. Add the data as 16-bit words in **ones' complement**: when a sum overflows 16 bits, add the carry back in at the bottom.
3. Invert all the bits, and store the result.

The receiver adds up everything, including the checksum. An undamaged packet gives `0xffff`.

The method suits cheap software. The sum can be done in any order, in larger words, in either byte order, and during a memory copy (RFC 1071 section 2). It can also be **updated** without reading the data: if a router changes one field, it adjusts the checksum by the difference.

The same properties create the blind spots:

| Error | Internet checksum | Why |
| --- | --- | --- |
| Any single flipped bit | Detected | The sum changes |
| Two 16-bit words swapped | **Missed** | Addition does not depend on order |
| One word increased, another decreased by the same amount | **Missed** | The changes cancel |
| A word of `0x0000` replaced by `0xffff` | **Missed** | Both mean zero in ones' complement |
| Random damage | Missed about once in 65,536 | Only 16 bits of check |

RFC 3819 section 8.3 sums it up: "not very strong from a coding theory standpoint, but it is easy to compute in software".

### Why have both?

They guard against different things. The link check covers the wire. The transport checksum covers the rest of the path, including the memory of every router in between.

```mermaid
flowchart LR
    A["Sending host"] -->|"link 1: FCS 1"| R1["Router: checks FCS 1, buffers packet, creates FCS 2"]
    R1 -->|"link 2: FCS 2"| B["Receiving host"]
    A -.->|"TCP or UDP checksum covers the whole path"| B
```

If the router's memory flips a bit while the packet waits, FCS 2 (frame check sequence, Ethernet's CRC field) is computed over the damaged data. It is perfectly valid. Only the end-to-end check can notice.

This does happen. Stone and Partridge (SIGCOMM 2000) studied traces in which between 1 packet in 1,100 and 1 in 32,000 failed the TCP checksum, on links where the CRC should have caught nearly everything. They traced causes to host hardware, host software, router memory and network interfaces. They estimated that 1 packet in 16 million to 10 billion carried an error the checksum missed. The measurements are old and the rates should not be reused today. The mechanism has not changed.

> [!warning]
> Neither check gives security. RFC 3385 section 10 notes that an attacker who can change the data "can also change the error-detection code to match". Protection against deliberate change needs a cryptographic check with a key. See [[25 - Cryptography for Protocol Designers]].

A cryptographic check also catches accidents. QUIC has no checksum of its own inside the UDP payload. Its AEAD (authenticated encryption, which rejects any modified packet) protects packets "against accidental modification" (RFC 9000 section 12.1). If your protocol authenticates every packet, a separate CRC adds little.

## Delay: transmission, propagation and the rest

The delay across one hop has four parts:

| Part | Formula | Reduced by |
| --- | --- | --- |
| Transmission (serialisation) | bits / link rate | A faster link, or smaller packets |
| Propagation | distance / signal speed | A shorter path only |
| Processing | Depends on the device | Better hardware or less work |
| Queuing | Bytes waiting ahead / link rate | Less load, better queue management ([[18 - Queues, Scheduling and QoS]]) |

Transmission time, including the 20 bytes of preamble and gap:

| Frame | 1 Gb/s | 10 Gb/s | 100 Gb/s | 400 Gb/s |
| --- | --- | --- | --- | --- |
| 64 bytes | 672 ns | 67.2 ns | 6.72 ns | 1.68 ns |
| 1,518 bytes | 12.3 us | 1.23 us | 123 ns | 30.8 ns |
| 9,018 bytes | 72.3 us | 7.23 us | 723 ns | 181 ns |

Propagation in single-mode fibre, one way, at 4.9 us per kilometre:

| Fibre length | One way | Round trip |
| --- | --- | --- |
| 100 m (across a hall) | 0.49 us | 0.98 us |
| 1 km (a campus) | 4.9 us | 9.8 us |
| 100 km (between nearby sites) | 0.49 ms | 0.98 ms |
| 1,000 km | 4.9 ms | 9.8 ms |
| 6,000 km (an ocean crossing) | 29.4 ms | 58.8 ms |

Real cables do not follow straight lines, so measured times are higher.

The two tables cross over. At 10 Gb/s a full frame takes 1.23 us to send, which equals the travel time over about 250 m of fibre. On shorter links, serialisation dominates. On longer ones, distance does. Over 1,000 km, moving from 10 to 100 Gb/s saves about 1 us out of 4,900.

### Store-and-forward or cut-through

A **store-and-forward** switch receives the whole frame, checks it, then sends it. It adds one full transmission time per hop. A **cut-through** switch starts sending as soon as it has read enough of the header. It is faster, but the CRC sits at the end of the frame. By the time the switch knows the frame is damaged, most of it has gone.

RFC 8238 section 2.2 notes that datacenter devices are often store-and-forward for small packets and change to cut-through above some size. For debugging, this means a damaged frame may be counted on a link far from the bad cable.

### Bandwidth-delay product

Multiply the rate by the round-trip time to get the **bandwidth-delay product** (BDP): the data in flight when the link is kept full. At 10 Gb/s over 1,000 km of fibre that is about 12.2 MB. A protocol that waits for an acknowledgement after each packet leaves almost all of it unused. This number drives window sizes, sequence number width and buffer sizes in [[21 - TCP Reliability and Flow Control]].

## Worked examples

> [!info] Illustrative
> These examples use documentation addresses. The bytes, checksums and CRCs were computed offline with scapy and Python for this file. Nothing was sent or captured.

### Example 1: an IPv4 header checksum by hand

This header belongs to a 30-byte packet from 192.0.2.10 to 198.51.100.20, carrying UDP, with a TTL (time to live, the hop limit) of 64:

```text
4500 001e 1c46 4000 4011 3237 c000 020a c633 6414
                         ^^^^ checksum field
```

Replace the field with zero and add the ten words:

```text
4500 + 001e + 1c46 + 4000 + 4011 + 0000 + c000 + 020a + c633 + 6414 = 2cdc6
fold the carry:  cdc6 + 2 = cdc8
invert:          ~cdc8    = 3237
```

The receiver adds all ten words with `3237` in place and gets `2fffd`. Folding gives `fffd + 2 = ffff`, so the header is accepted.

### Example 2: a router updates the checksum without re-adding

The router lowers the TTL from 64 to 63. TTL shares a 16-bit word with the protocol field, so the word `4011` becomes `3f11`. RFC 1624 equation 3 gives the new checksum from the old one (`HC`), the old word (`m`) and the new word (`m'`):

```text
HC' = ~( ~HC + ~m + m' )
    = ~( cdc8 + bfee + 3f11 )
    = ~( 1ccc7 )   fold: ccc7 + 1 = ccc8
    = 3337
```

Adding up the whole changed header gives the same `3337`. The value rose by `0x0100`, which mirrors the fall of one in the upper byte. The router needed only the checksum and one word, however long the packet is.

### Example 3: the blind spot, shown

Swap the source and destination addresses in the header from example 1. The packet now claims to travel the other way. The checksum is still `3237`, because the same words are being added in a different order.

Put the same packet in a minimum-size Ethernet frame, and the CRC-32 is `0x0956b2b3`. After the same swap it is `0x83585516`. The CRC depends on position, so it notices.

### Example 4: a CRC by long division

A 4-bit CRC shows the method. The message is `11010011`, and the generator is `10011` (x^4 + x + 1). Append four zeros. At each 1 in the leading position, XOR the generator underneath:

```text
110100110000   message with four zeros appended
10011          XOR at position 0
010010110000
 10011         XOR at position 1
000001110000
     10011     XOR at position 5
000000111100
      10011    XOR at position 6
000000011010
       10011   XOR at position 7
000000001001   remainder = 1001
```

The sender transmits `11010011 1001`. The receiver divides the whole thing and expects a remainder of zero.

CRC-32 is the same division with a 33-bit generator and two refinements: the register starts as all ones, and the result is inverted. Because of these, a good frame does not leave zero. It leaves a fixed value, `0xdebb20e3` in the bit order used by RFC 1662 appendix C.3. Running the frame from example 3 through the calculation with its CRC attached gives exactly that value. For reference, the CRC-32 of the nine ASCII characters `123456789` is `0xcbf43926`, and the CRC-32C is `0xe3069283`. Use these to test an implementation.

### Example 5: how often does a good link lose a frame?

A 10 Gb/s link runs exactly at a BER of 10^-12, full of 1,518-byte frames:

```text
bits per frame    = 1,518 x 8              = 12,144
P(frame damaged)  = 12,144 x 10^-12        = 1.21 x 10^-8
frames per second = 10^10 / (1,538 x 8)    = 812,743
damaged frames    = 812,743 x 1.21 x 10^-8 = 0.0099 per second, about one every 101 s
```

A slow, steady trickle of CRC errors on a very busy link can therefore be within its design target. The same trickle on an idle link is a fault. Always divide errors by traffic.

### Example 6: a latency budget

A request crosses 200 km of fibre and 4 store-and-forward hops after the sending host, all at 10 Gb/s, in a full-size frame. Assume 1 us of processing in each device as a placeholder:

```text
propagation    200 x 4.897 us = 979.4 us
transmission   5 x 1.23 us    =   6.2 us   (the sender plus 4 devices)
processing     4 x 1 us       =   4.0 us   (assumed)
queuing        0 us on an idle path
total one way                 = 989.6 us
```

Distance is 99% of the budget. Moving to 100 Gb/s saves 5.5 us. Removing one round trip from the protocol saves about 2,000 us. Now add 1 MB of queued data ahead of the packet at one 10 Gb/s hop: that alone costs 800 us.

## Design lessons

**1. Count round trips before bytes.**
Decision: spend bytes to remove a round trip, for example by sending parameters early.
Trade-off: larger first packets, and data sent before the peer has agreed.
Evidence: in example 6, one round trip takes over a thousand times longer than sending a full packet. Link speeds keep rising and signal speed does not. [[24 - QUIC]] and [[26 - TLS 1.3, Certificates and DTLS]] are built around this.

**2. Put an integrity check at the ends, even over good links.**
Decision: carry an end-to-end check that covers the payload and the fields that identify the conversation.
Trade-off: a few bytes and some computation per packet.
Evidence: RFC 3819 section 8.3 says that "even if every subnetwork implemented strong error detection, it is still essential that end-to-end checksums are used". Stone and Partridge measured the reason.

**3. Match the check to the threat and the size.**
Decision: choose a cryptographic check if packets are authenticated. Otherwise prefer CRC-32C to a 16-bit sum for bulk data.
Trade-off: a CRC is harder to update in transit and depends on hardware help for speed. A sum is cheap to patch, which routers and NAT devices rely on.
Evidence: SCTP began with a different checksum and changed to CRC-32C (RFC 3309, now part of RFC 9260). RFC 3385 recommended it for iSCSI. State the largest message your check is meant to cover.

**4. Prefer dropping to delivering damage.**
Decision: treat a packet that fails its check as lost, and recover by one mechanism.
Trade-off: applications that tolerate bit errors, such as some voice codecs, lose data they could have used.
Evidence: RFC 3819 section 8.3 says Internet protocols "are better suited to dealing with lost packets than to dealing with corrupted packets". UDP-Lite (RFC 3828) offers partial coverage for the exceptions, but the links below must also cooperate.

**5. Design framing for recovery, and bound its worst case.**
Decision: over a raw stream, choose framing that finds the next boundary after damage, with overhead that does not depend on the data.
Trade-off: a small constant cost, where escaping is often free on average.
Evidence: PPP escaping can double a packet (RFC 2615 section 6). COBS limits growth to one byte in 254. If your protocol runs over UDP or IP, the packet boundary is already given. Do not throw it away.

**6. Assume hostile payloads at every layer.**
Decision: do not let user data reach a mechanism that depends on its statistics. Scramble, encrypt or escape it first.
Trade-off: extra processing, and traffic that is harder to read while debugging.
Evidence: the change from RFC 1619 to RFC 2615 was made because users could upset the physical layer with chosen bytes.

**7. Design for grouped loss.**
Decision: test recovery against several consecutive lost packets, not only random single losses.
Trade-off: stronger recovery needs more state, or more redundancy.
Evidence: burst errors, and the all-or-nothing behaviour of FEC blocks, both remove neighbours together. RFC 3366 section 1.2 also lists link outages, when "all or virtually all frames" are lost for a time.

**8. Give negotiation a safe answer to silence.**
Decision: make both sides confirm what was chosen. If the peer does not answer, fail visibly or pick a mode that is safe in combination with anything.
Trade-off: some old or misconfigured peers will not connect.
Evidence: the duplex mismatch is a link that reports success while its two ends disagree.

## Failure modes

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| CRC errors rise with traffic on one port | Damaged cable, dirty or failing optic, electrical noise | Clean or replace the cable and module; confirm by moving the fault with the part |
| CRC errors appear on many ports at once | A cut-through switch is passing on damaged frames from one bad link | Trace towards the source, port by port, until the errors stop |
| Works when idle, collapses under load, link at 10 or 100 Mb/s | Duplex mismatch | Use the same setting at both ends; prefer autonegotiation |
| Link negotiates below the expected speed | Bad wire pair, unsuitable cable, or a mode not advertised | Run a cable test; compare the advertised modes on both sides |
| Link stays down although both optics are fine | FEC mode or speed differs between the ends | Compare the active FEC mode; set both ends alike |
| Sudden loss on a link that was perfect yesterday | Errors have passed what FEC can repair | Watch corrected and uncorrectable FEC counts; replace the part before corrected counts become uncorrectable |
| TCP or UDP checksum errors with clean link counters | Damage inside a device: memory, a driver or an offload fault | Compare captures at several points; test with offloads disabled |
| Outgoing packets show bad checksums in a local capture | Usually not an error: the NIC fills in the checksum after the capture point | Capture at the receiver ([[36 - Measuring and Debugging Networks]]) |
| Upgrading the link did not reduce response time | Propagation or round trips dominate | Shorten the path or remove round trips |

## Debugging

Work from the signal upward. First ask whether the link is up in the mode you expect, then whether it is clean, then whether damage appears above it.

| Question | Where to look on Linux |
| --- | --- |
| Is there a signal at all? | `ip link show dev eth0`; `NO-CARRIER` means no physical link was detected |
| Which speed, duplex and modes were agreed? | `ethtool eth0`, comparing the local and link partner lists |
| Has the link been flapping? | `/sys/class/net/eth0/carrier_changes`, or `Link Down Events` in `ethtool -I eth0` |
| Are frames arriving damaged? | `ip -s -s link show dev eth0`, the `crc` and `frame` columns |
| Is FEC hiding a problem? | `ethtool -I --show-fec eth0`, corrected and uncorrectable blocks, if the driver reports them |
| Is the copper cable faulty? | `ethtool --cable-test eth0`, if the PHY supports it; the test can interrupt the link |
| Is damage reaching IP, TCP or UDP? | `nstat -az IpExtInCsumErrors TcpInCsumErrors UdpInCsumErrors` |

Three cautions apply:

- **CRC errors are counted by the receiver.** If your host reports none, that says nothing about frames it sends. Check the switch port too.
- **A bad frame is normally dropped before any capture tool sees it.** The `rx-all` and `rx-fcs` features ask a NIC to deliver damaged frames and to keep the FCS. Support varies.
- **Counters are totals since some starting point.** Read them twice and compare the difference with the traffic in the same period.

**Rule of thumb:** a rising count of corrected FEC blocks is normal on fast links, because the design expects errors. A count of uncorrectable blocks that keeps rising is not. To test this on your hardware, record both on links known to be healthy and use that as the baseline.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for the reader |
| --- | --- | --- | --- |
| Incremental checksum update | RFC 1624 recommends equation 3 or 4. The older RFC 1141 method can produce `0xffff` where full computation gives `0x0000` | Linux v7.4 `ip_decrease_ttl()` in `include/net/ip.h` adds `0x0100` and adds one more when the result reaches `0xffff` | Linux uses a shortcut for the TTL case only, and its extra step avoids the `0xffff` result. For any other field, implement RFC 1624 |
| Strength of CRC-32C at great length | RFC 3385 disagrees with itself: section 3 gives this class of code a distance of 4 up to 2^31-1 bits, while the table in section 9 prints 3 | The search done for this file found no undetected 3-bit pattern up to 200,000 bits. The generator is divisible by x + 1, so it detects every odd number of flipped bits | Use 4. The section 9 value looks like a mistake |

## Checklist

- [ ] I can say which layer a quoted "speed" refers to, and what overhead it includes.
- [ ] Both ends of each link use the same autonegotiation, duplex and FEC settings.
- [ ] CRC and FEC counters are collected from hosts and switches, and compared with traffic.
- [ ] My protocol has an end-to-end integrity check, and I know which errors it can miss.
- [ ] The largest message is within the length for which that check was chosen.
- [ ] If the protocol runs on a raw stream, a receiver can find the next frame after damage.
- [ ] The worst-case size after escaping or stuffing is known and bounded.
- [ ] Loss recovery has been tested with bursts, not only with random loss.
- [ ] The latency budget lists propagation, transmission, processing and queuing separately.
- [ ] The number of round trips is justified against the longest path I expect.

## Try it yourself

1. **Watch a checksum catch damage.** Goal: connect two network namespaces with a veth pair, use the `corrupt` option of `tc netem` in one direction, and send UDP. Observe which counters rise in the receiving namespace, and which kinds of damage raise no checksum counter at all.
2. **Fool the Internet checksum.** Goal: write a few lines in any language that compute the RFC 1071 checksum and a CRC-32. Find three different changes to a message that leave the first unchanged. Observe whether any of them leaves the second unchanged.
3. **Separate delay from rate.** Goal: between two namespaces, emulate a slow link with no added delay, then a fast link with 20 ms of delay. Observe how the time to fetch a small object and a large object changes in each case.
4. **Break your own framing.** Goal: write two encoders for a byte stream, one with length prefixes and one with an escaped delimiter. Flip one random bit in the encoded stream. Observe how many later messages each decoder loses.

## Sources

**Standards and RFCs**
- RFC 1071, Computing the Internet Checksum (updated by RFC 1141), with its verified errata on section 4.1.
- RFC 1141, Incremental Updating of the Internet Checksum (updated by RFC 1624).
- RFC 1624, Computation of the Internet Checksum via Incremental Update.
- RFC 1662, PPP in HDLC-like Framing: sections 4.1 and 4.2, appendix C.3.
- RFC 2615, PPP over SONET/SDH: sections 2 and 6. It obsoletes RFC 1619.
- RFC 3309, SCTP Checksum Change (obsolete, cited as history), and RFC 9260, Stream Control Transmission Protocol, appendix A.
- RFC 3366, Advice to Link Designers on Link ARQ: sections 1.2 and 1.5.
- RFC 3385, iSCSI CRC/Checksum Considerations: sections 2, 3, 9 and 10.
- RFC 3819, Advice for Internet Subnetwork Designers: sections 2.1, 3 and 8.3.
- RFC 3828, The Lightweight User Datagram Protocol (UDP-Lite).
- RFC 5136, Defining Network Capacity.
- RFC 5180, IPv6 Benchmarking Methodology for Network Interconnect Devices: maximum frame rates.
- RFC 7143, Internet Small Computer System Interface (iSCSI) Protocol (Consolidated).
- RFC 8238, Data Center Benchmarking Terminology: section 2.
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport: section 12.1.

**IEEE 802.3.** I did not read the text of the standard, which is not freely fetchable. Statements about it rely on the kernel sources below and on public task force documents, read 2026-12-24. These are working papers, not the standard:
- P802.3bs objectives (17 March 2016) and P802.3dj objectives (14 March 2024).
- P. Anslow, "Error performance objective for 400GbE", September 2013.
- P. Anslow, "RS(544,514) FEC performance including precoding", July 2016.
- M. Gustlin and K. Lusted, "PCS, FEC and PMA Overview", P802.3db ad hoc, 25 June 2020 (marked draft).

**Linux v7.4**
- `Documentation/networking/phy.rst`, `ethtool-netlink.rst`, `statistics.rst`, `netdev-features.rst` and `checksum-offloads.rst`.
- `Documentation/networking/diagnostic/twisted_pair_layer1_diagnostics.rst` and `Documentation/staging/crc32.rst`.
- `include/linux/crc32.h`, `include/net/ip.h`, `include/uapi/linux/ethtool.h`, `include/uapi/linux/if_link.h`.
- `net/ethtool/common.c`, `net/ipv4/proc.c`, `drivers/net/phy/phy_caps.c`, `drivers/net/phy/phy_device.c`, `drivers/net/ethernet/intel/e1000e/netdev.c`.
- The `ethtool(8)` manual page at man7.org, read 2026-12-24, and `tc-netem(8)` from iproute2 v7.4.0.

**Measurements and papers**
- J. Stone and C. Partridge, "When the CRC and TCP Checksum Disagree", ACM SIGCOMM 2000.
- S. Cheshire and M. Baker, "Consistent Overhead Byte Stuffing", IEEE/ACM Transactions on Networking, April 1999.
- Corning SMF-28 Ultra Optical Fiber product information PI1424, read 2026-12-24.
- NIST CODATA value for the speed of light in vacuum: 299,792,458 m/s, read 2026-12-24.

## Self-check questions

1. A link sends 25.78125 billion two-level symbols per second and is sold as 25 Gb/s. Where did the rest go?
2. Why does a router's memory fault pass Ethernet's CRC but possibly fail the TCP checksum?
3. Two links have the same average bit error rate, but one has errors in long bursts. Which one damages more frames, and why?
4. Why does swapping two aligned 16-bit words escape the Internet checksum but not a CRC?
5. Your protocol moves from a 10 Gb/s to a 100 Gb/s path of the same 1,000 km. What improves for a single small request, and what does not?
6. Why is a length prefix safe over TCP but risky on a raw serial link?
7. A link shows millions of corrected FEC blocks and no uncorrectable ones. Is it faulty?
8. Your protocol encrypts and authenticates every packet with an AEAD. Do you still need a CRC in the header?

> [!success]- Answers
> 1. Into the 64B/66B line code. For every 64 data bits, 66 are sent: 25 x 66 / 64 = 25.78125.
> 2. The router checks the incoming CRC, then stores the packet, then computes a new CRC for the next link. Damage during storage is covered by the new CRC. The TCP checksum was computed by the sender, so it can reveal the change, unless the damage falls into one of its blind spots.
> 3. The one with independent errors. The same number of bad bits is spread over many more frames. Bursts concentrate them in a few.
> 4. A sum gives the same result in any order. In a CRC, each bit's contribution depends on its position.
> 5. Transmission time falls from about 1.2 us to 0.12 us for a full frame, and queues may drain faster. The 4.9 ms of one-way propagation is unchanged, so the response time is almost the same.
> 6. TCP hides damage and loss, so the lengths normally stay in step. On a raw link, one damaged length makes the receiver look for the next header in the wrong place, and nothing marks the correct one.
> 7. Not by itself. The design expects raw errors and repairs them. Watch the trend, and treat growing uncorrectable counts as a fault.
> 8. Usually not. The AEAD tag detects accidental damage as well as deliberate change. A CRC helps only for packets, or parts of packets, that the tag does not cover, such as any sent before keys exist.

**Next:** [[03 - Ethernet Frames and MAC Addressing]]
