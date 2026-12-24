#networking #l4

# TCP Reliability and Flow Control

> [!abstract] What you will learn
> - How TCP numbers bytes, what an acknowledgement really promises, and how to compare numbers that wrap.
> - How the receiver decides when to acknowledge, and what delayed ACKs save and cost.
> - How the sender decides that data is lost: the retransmission timer, duplicate ACKs, SACK, and the time-based RACK-TLP algorithm.
> - How a sender discovers that it retransmitted for nothing, using DSACK, timestamps and F-RTO.
> - How the receive window works, including scaling, zero-window probes, silly windows and Linux buffer autotuning.
> - Why small writes can stall, and what Nagle, `TCP_NODELAY`, corking and quick ACKs each do.
> - What head-of-line blocking costs, and why it follows from TCP's service and not from a bug.
> - Which of these decisions a new protocol should copy, and which it should avoid.

## Summary

TCP turns a network that loses, repeats and reorders packets into an ordered byte stream. It does this with one basic loop. The sender numbers every byte, keeps a copy, and starts a timer. The receiver reports how far it has a complete stream. The sender repeats whatever is not reported in time.

Everything else in this file refines one of three questions:

| Question | Basic answer | Refinements |
|---|---|---|
| What has arrived? | Cumulative acknowledgement | Delayed ACK, SACK (selective acknowledgement), DSACK (duplicate SACK) |
| What is lost? | Retransmission timeout (RTO) | Fast retransmit, RACK, tail loss probe |
| How much may I send? | Receive window | Window scaling, zero-window probes, silly window avoidance, autotuning |

Most of the difficulty comes from one early decision: the sequence number says **where** a byte belongs in the stream, and TCP also uses it to work out **which transmission** arrived. A retransmitted segment carries the same number as the original, so an acknowledgement cannot say which copy it answers. SACK, timestamps, DSACK, F-RTO and RACK all repair parts of that ambiguity. QUIC removed it by using separate numbers ([[27 - QUIC]]).

This file covers reliability and **flow control**, which protects the receiver's memory. Protecting the network is **congestion control**, a separate limit covered in [[25 - Congestion Control]]. A sender may send only what both limits allow. Opening and closing connections is in [[23 - TCP Connections and State]].

## Sequence and acknowledgement numbers

### Numbering bytes

Every byte in a TCP stream has a 32-bit sequence number (RFC 9293, section 3.4). The Sequence Number field holds the number of the first data byte in the segment. The SYN and FIN flags also use one number each, so that they can be acknowledged and retransmitted like data.

The Acknowledgment Number is **cumulative**: value X means "I have every byte before X, and X is the next one I expect". Three variables describe the sender, and two describe the receiver:

| Variable | Meaning |
|---|---|
| `SND.UNA` | Oldest byte sent but not acknowledged |
| `SND.NXT` | Next new byte to send |
| `SND.WND` | Window offered by the peer |
| `RCV.NXT` | Next byte expected from the peer |
| `RCV.WND` | Window offered to the peer |

```text
sender's view of the sequence space

 acknowledged | sent, not acknowledged | may be sent now | not allowed yet
 -------------|------------------------|-----------------|----------------
           SND.UNA                  SND.NXT       SND.UNA + SND.WND
```

Cumulative ACKs have a valuable property: they repair themselves. If the ACK for 5000 is lost, the ACK for 8000 carries the same information and more. This is why pure ACKs do not need to be acknowledged or retransmitted.

They also have a serious weakness. If bytes 5000 to 5999 are missing and 6000 to 60000 arrived, the acknowledgement number stays at 5000. It cannot say that the rest is safe.

> [!warning] What an ACK does not mean
> An ACK says that the peer's TCP has the bytes. It does not say that the application read them, processed them or stored them. If the peer process crashes, acknowledged data can be lost. A protocol that needs "processed" must send its own reply at the application layer.

### Numbers that wrap

The space is finite, so all arithmetic is modulo 2^32 (RFC 9293, section 3.4). "Less than" becomes a question of distance: a is before b if going forward from a to b takes fewer than 2^31 steps. In C this is a signed test of the 32-bit difference, `(int32_t)(a - b) < 0`. An ordinary comparison works for months in testing and fails when a connection crosses zero.

This rule limits the window too. Old and new must never be confusable, so the window must stay below 2^30 bytes (RFC 7323, section 2.3).

### Which segments are acceptable

A receiver accepts a segment only if part of it falls inside the receive window, `RCV.NXT` to `RCV.NXT + RCV.WND - 1`. If a segment is not acceptable, the receiver discards it and sends an ACK with its current state, unless the segment was a reset (RFC 9293, section 3.10.7.4). This reply is what lets two sides that have drifted apart find each other again. Keepalives and window probes use it on purpose: they send something old or unacceptable to get an ACK back.

A receiver should queue segments that arrive out of order instead of dropping them (RFC 9293, SHLD-31).

## Sending acknowledgements

### Delayed ACKs

Sending one ACK per segment is wasteful. A receiver that waits a little can acknowledge two segments at once, attach the ACK to reply data, or combine it with a window update. The rules (RFC 9293, section 3.8.6.3, and RFC 5681, section 4.2):

| Situation | Rule |
|---|---|
| In-order data | Delayed ACKs SHOULD be used |
| Two full-sized segments received | An ACK SHOULD be sent at least this often |
| Maximum delay | MUST be less than 0.5 seconds |
| Segment above a gap | An immediate duplicate ACK SHOULD be sent |
| Segment that fills all or part of a gap | An immediate ACK SHOULD be sent |

The last two rules exist because the sender detects loss from ACKs. Delay is acceptable when all is well and harmful when something is missing.

Fewer ACKs are not free. The sender uses returning ACKs to pace new data, so a rare ACK that covers many segments releases a burst. RFC 2525 (section 2.13) calls this a "stretch ACK" and lists bursts, slower window growth and needless timeouts as the results. In practice receivers send fewer ACKs than the rule suggests. RFC 9293 names generic receive offload (merging packets before TCP sees them, [[18 - The Linux Packet Path]]) among the causes.

### What Linux does

Linux uses an adaptive delay between 40 ms and 200 ms (`TCP_DELACK_MIN` and `TCP_DELACK_MAX`), based on the time between arriving segments and limited by the measured RTT. The first segments of a connection are acknowledged at once, up to 16 quick ACKs, because a sender that has just started needs ACKs to grow its window. Linux also decides whether a connection looks like bulk data or like a two-way conversation. In a conversation it delays more readily, hoping to attach the ACK to a reply.

**Documented:** the socket option `TCP_QUICKACK` asks for immediate ACKs, but the tcp(7) manual page warns that it is not permanent: the kernel may return to delayed ACKs by itself.

After several duplicate ACKs, Linux also compresses further SACKs, which is a deviation described under "Where standards and implementations differ":

```properties
net.ipv4.tcp_comp_sack_nr = 44
net.ipv4.tcp_comp_sack_delay_ns = 1000000
net.ipv4.tcp_comp_sack_rtt_percent = 33
```

## The retransmission timer

The retransmission timeout (RTO) is the last line of defence. If nothing comes back, only a timer can detect it. Too short a timeout sends duplicates into a network that may already be overloaded. Too long a timeout leaves the application waiting.

### Estimating the round trip

A fixed value cannot work, because RTTs range from microseconds in a rack to hundreds of milliseconds across an ocean. TCP measures. RFC 6298 keeps a smoothed RTT (`SRTT`) and a smoothed deviation (`RTTVAR`):

```text
first sample R:      SRTT = R            RTTVAR = R / 2
later samples R':    RTTVAR = 3/4 * RTTVAR + 1/4 * |SRTT - R'|
                     SRTT   = 7/8 * SRTT   + 1/8 * R'
always:              RTO = SRTT + max(G, 4 * RTTVAR)      G = clock granularity
```

The deviation term matters as much as the average. A path with a steady 100 ms needs a small margin. A path that swings between 50 and 150 ms has the same average and needs a large one.

| Rule | RFC 6298 |
|---|---|
| Before any sample | RTO SHOULD be 1 second |
| Lower bound | SHOULD be rounded up to 1 second |
| Upper bound | MAY exist, and must then be at least 60 seconds |
| Each expiry | RTO MUST double (exponential backoff) |
| New ACK arrives | Restart the timer with the current RTO |

Backoff is a safety rule for the network, not a tuning choice. If the timeouts come from congestion, repeating at the same rate would keep the congestion alive.

### Karn's algorithm

Suppose a segment is sent at time 0, repeated at 300 ms, and acknowledged at 320 ms. Is the RTT 320 ms or 20 ms? The ACK does not say. TCP therefore MUST NOT take RTT samples from retransmitted segments (RFC 6298, section 3, called Karn's algorithm), unless timestamps show which copy was answered.

### What Linux does

Linux v7.4 uses the same formula with a different floor. RFC 6298 rounds the **whole RTO** up to 1 second. Linux keeps the **deviation term** at no less than 200 ms and then adds the SRTT (`tcp_rtt_estimator()` and `__tcp_set_rto()`). On a stable 20 ms path the RFC gives 1000 ms, and Linux gives 220 ms. The limits are configurable:

```properties
net.ipv4.tcp_rto_min_us = 200000
net.ipv4.tcp_rto_max_ms = 120000
net.ipv4.tcp_retries1 = 3
net.ipv4.tcp_retries2 = 15
```

The minimum can also be set per route or per socket, and the route setting wins. Inside a datacenter the 200 ms floor is thousands of times the real RTT, so avoiding the RTO matters there more than anywhere else ([[42 - Datacenter Networks]]).

`tcp_retries2` decides when Linux gives up. The value 15 is converted into a time, 924.6 seconds with the default limits, which is a lower bound for the real timeout. `TCP_USER_TIMEOUT` sets a limit per socket ([[23 - TCP Connections and State]]).

> [!warning] A lower RTO limit has a partner
> A receiver may delay its ACK. If the sender's RTO is shorter than the RTT plus that delay, every delayed ACK causes a needless retransmission. Linux keeps its own delayed ACK below its own minimum RTO, but it cannot know what the peer does. **Rule of thumb:** lower the RTO floor only where you control both ends, and watch `TCPSpuriousRTOs` and `TCPDSACKRecv` afterwards.

## Detecting loss from ACKs

### Fast retransmit

When a segment is lost and later ones arrive, each later one triggers an ACK that repeats the same number. RFC 5681 (section 3.2) takes three duplicate ACKs as a sign of loss and retransmits at once, normally about one RTT after the loss instead of one RTO.

Why three and not one? Networks also reorder packets, and a reordered packet looks exactly like a lost one for a while. The number three is a compromise: tolerate small reordering, still react quickly.

Counting has three blind spots, listed in RFC 8985 (section 1):

1. **Tail loss.** If the last segments of a response are lost, nothing follows them, so there are no duplicate ACKs. Only the RTO is left.
2. **Lost retransmissions.** Duplicate ACKs do not show that the repeated copy was lost as well.
3. **Reordering beyond three segments.** This triggers a false retransmission and an unnecessary reduction of the sending rate.

### Selective acknowledgement

With cumulative ACKs alone, a sender that lost several segments in one window learns about one hole per round trip. SACK (RFC 2018) lets the receiver list the blocks it holds beyond the gap. Each side offers it with the 2-byte SACK-permitted option in its SYN.

| Field | Bits | Meaning |
|---|---|---|
| Kind | 8 | 5 |
| Length | 8 | 8 x n + 2 bytes for n blocks |
| Left Edge of block | 32 | First sequence number in the block |
| Right Edge of block | 32 | Sequence number just after the block |

TCP has 40 bytes for options, so at most 4 blocks fit, and only 3 when timestamps are also used. The first block must report the segment that triggered this ACK, unless that segment advanced the acknowledgement number. The remaining space repeats recently reported blocks. In normal operation each block is therefore reported in at least three successive ACKs, which protects the information against lost ACKs.

SACK is **advisory**. The receiver may discard data that it has already reported, called reneging, if it runs out of memory. The sender must therefore keep every byte until the cumulative ACK covers it (RFC 2018, section 8). This permission is rarely used and always paid for: every sender must hold the memory and handle the case.

### RACK: use time instead of counting

RACK (Recent Acknowledgment, RFC 8985) replaces "how many segments came after it" with "how long ago was it sent, compared with something that did arrive". The sender records the transmission time of every segment, including retransmissions. A segment is lost when both are true:

1. A segment sent later has been delivered.
2. More than one RTT plus a **reordering window** has passed since this segment was sent.

| Property | Counting duplicates | RACK |
|---|---|---|
| Evidence | 3 later segments arrived | 1 later segment arrived, and enough time passed |
| Lost retransmission | Not detected | Detected, because each copy has its own send time |
| Small flights | Fails with fewer than 3 later segments | Works |
| Reordering | Tolerates a fixed number of segments | Tolerates a time, which adapts |
| Cost | Little state | A timestamp per segment, finer than 1/4 of the minimum RTT |

The reordering window starts at 1/4 of the minimum RTT. While no reordering has been seen, it is zero once three segments have been SACKed or recovery has begun, so ordinary losses are still repaired at once. Each round trip that brings proof of a needless retransmission (a DSACK) widens it by another quarter, up to one SRTT. It returns to the start value after 16 recoveries without such proof.

The bound is deliberate. TCP tolerates reordering within about one round trip and no more, so networks still have a reason to keep packets in order.

### Tail loss probe

RACK needs at least one ACK to work with. The tail loss probe (TLP, same RFC) makes sure there is one. If nothing has been heard for about two SRTTs, the sender transmits one more segment: new data if it has any, otherwise the last segment again. The answer to that probe lets RACK mark the earlier segments as lost. The sender then repairs them with fast recovery and not with an RTO, which would reset the congestion window.

If only one segment is outstanding, the peer may simply be delaying its ACK, so the RFC allows extra time. Linux adds its minimum RTO (200 ms) in that case. If the probe would be later than the RTO, it is sent at the RTO time.

```mermaid
sequenceDiagram
  participant S as Sender
  participant R as Receiver
  S->>R: P0, P1, P2, P3
  Note over S,R: P1, P2 and P3 are lost
  R->>S: ACK P0
  Note over S: about 2 SRTT pass, TLP fires
  S->>R: P3 again (probe)
  R->>S: SACK P3
  Note over S: RACK marks P1 and P2 lost
  S->>R: P1, P2 again
  R->>S: ACK of everything
```

Linux v7.4 has RACK as its only loss detection for connections with SACK. Setting bit 0x1 of `tcp_recovery` to zero no longer has an effect.

```properties
net.ipv4.tcp_sack = 1
net.ipv4.tcp_dsack = 1
net.ipv4.tcp_recovery = 1
net.ipv4.tcp_early_retrans = 3
net.ipv4.tcp_reordering = 3
net.ipv4.tcp_max_reordering = 300
```

`tcp_early_retrans` controls TLP despite its name: 3 or 4 enables it, 0 disables it. How much to send during recovery is a congestion control question, answered by Proportional Rate Reduction (RFC 9937) in [[25 - Congestion Control]].

## Discovering a mistake

A retransmission is **spurious** if the original was only late. The duplicate costs little. The expensive part is the reaction: the sender assumed congestion and cut its rate. Three methods find the error afterwards so that the sender can undo it.

| Method | How it knows | Needs |
|---|---|---|
| DSACK (RFC 2883) | The receiver reports a segment it received twice | SACK, and receiver support |
| Eifel detection (RFC 3522, experimental) | The ACK echoes a timestamp older than the retransmission, so it answers the original | Timestamps |
| F-RTO (RFC 5682) | After a timeout, ACKs arrive for data that was never retransmitted | Only the sender |

**DSACK** reuses the SACK option. The first block describes the duplicate bytes. The sender recognises it because the block lies below the cumulative ACK **in the same packet**, or inside the second SACK block. The sender must not compare with its own `SND.UNA`, because ACKs can be reordered (RFC 2883, section 5). Each duplicate is reported once only, so the report can be lost.

**F-RTO** changes the order of work after a timeout. The sender repeats only the first segment. If the next ACK moves forward, it sends new data instead of more retransmissions, and waits. If the following ACK also moves forward, covering data that was never repeated, the originals were only delayed. The timeout was spurious and the remaining segments need not be sent again. This helps on paths with delay spikes, such as [[06 - Wi-Fi and Cellular Links]].

Linux uses all three ideas. It restores the previous congestion window when every retransmission was reported as a duplicate, or when a timestamp shows that the original arrived.

## Timestamps and PAWS

The Timestamps option (RFC 7323) is 10 bytes: kind 8, length 10, a 4-byte `TSval` (the sender's clock) and a 4-byte `TSecr` (an echo of the peer's). With padding it costs 12 bytes in every segment. Both sides must offer it in the handshake. It has two separate uses.

**Measuring RTT.** The sender subtracts the echoed value from its clock. This works for retransmissions too. The echo rules make the measurement cautious: when ACKs are delayed, the receiver echoes the timestamp of the earliest unacknowledged segment, so the sample includes the ACK delay.

**PAWS (Protection Against Wrapped Sequences).** At high speed, 32 bits of sequence number are used up quickly:

| Rate | Time to send 2^32 bytes |
|---|---|
| 1 Gbit/s | 34.4 s |
| 10 Gbit/s | 3.4 s |
| 100 Gbit/s | 0.34 s |
| 400 Gbit/s | 0.086 s |

A segment delayed in the network for that long would carry a number that is valid again, and its old bytes would be accepted as new. PAWS uses the timestamp as an extension of the sequence number: a segment whose `TSval` is older than the most recent valid one is discarded and answered with an ACK. The receiver needs no synchronised clock, only values that never go backwards.

RFC 7323 recommends a random offset per connection, because raw uptime in every packet reveals information about the host. Linux does this by default:

```properties
net.ipv4.tcp_timestamps = 1
```

> [!warning] Timestamps can disappear on the way
> Once negotiated, the option must be in every segment except resets, and RFC 7323 says a segment without it SHOULD be dropped. Linux accepts such segments. See "Where standards and implementations differ" below.

## Flow control: the receive window

### What the window means

Every segment carries a 16-bit Window field: the number of bytes, counted from the acknowledgement number, that the sender of this segment is willing to accept. The peer may send up to `SEG.ACK + window`, called the right edge.

```text
usable window U = SND.UNA + SND.WND - SND.NXT
```

A receiver should not **shrink** the window, which means moving the right edge to the left, because data may already be in flight towards the space it withdraws. A sender must still survive it (RFC 9293, section 3.8.6). When data arrives and the application does not read, a correct receiver leaves the right edge where it is: the acknowledgement number goes up and the window goes down by the same amount.

A window is a permission that is repeated in every ACK. It needs no separate reliable message, except in one case, described under "The window that closes".

### Window scaling

A sender can have at most one window of data in flight per RTT, so throughput cannot exceed window divided by RTT. With 16 bits the window ends at 65,535 bytes. On an 80 ms path that is 6.6 Mbit/s, on a link of any speed.

The amount needed to fill a path is the bandwidth-delay product (BDP). For 1 Gbit/s and 80 ms it is 10 MB. The Window Scale option (kind 3, length 3, RFC 7323) carries a shift count from 0 to 14. After the handshake, each side shifts the received window field left by the count that its peer announced.

| Rule | Reason |
|---|---|
| Only in the SYN and SYN-ACK, and both sides must send it | Both ends must agree on the meaning of the field |
| The window in a SYN or SYN-ACK is never scaled | The agreement does not exist yet |
| Each direction has its own shift count | Each receiver chooses for its own buffer |
| The count is at most 14 | The window must stay below 2^30 bytes |

The cost is precision. With a count of 10 the window can be expressed only in steps of 1024 bytes. Another cost falls on observers: a capture or a firewall that missed the handshake cannot interpret the window field.

Linux derives the count once, from the largest buffer the socket could ever get (`tcp_rmem[2]` or `net.core.rmem_max`, whichever is larger). A maximum of 32 MB gives a count of 10. Because the count is fixed in the handshake, raising the limits helps only new connections.

### The window that closes

If the application stops reading, the buffer fills and the window reaches zero. The sender stops. Later the application reads and the receiver sends an ACK with a new window. That ACK carries no data, so nobody retransmits it if it is lost. Both sides would then wait forever.

The sender must therefore probe a zero window (RFC 9293, section 3.8.6.1). The first probe SHOULD come after one RTO, and the interval SHOULD then grow exponentially. As long as the receiver answers, the sender must keep the connection open, however long it takes. A stuck reader can hold sender memory without limit, so servers need an application timeout or `TCP_USER_TIMEOUT`. The latter also covers data that cannot be sent because of a zero window.

### Silly window syndrome

Suppose the application reads one byte at a time from a full buffer. If the receiver announced each free byte, the sender would send one-byte segments, and the pattern would never end. RFC 9293 (section 3.8.6.2) requires avoidance on both sides:

- **Receiver:** do not advance the right edge until it can move by at least the smaller of one full segment and half the buffer.
- **Sender:** send when a full segment fits, or when all queued data fits and is pushed, or when at least half of the largest window ever seen can be used. An override timer of 0.1 to 1.0 seconds prevents a deadlock.

Linux goes further on the receive side. It announces zero when free space drops below 1/16 of the buffer or below one segment. An application read triggers a window update when the window can at least double.

### Buffers and autotuning in Linux

The window has to come from real memory. A buffer that is too small limits throughput. A large buffer for every socket wastes memory when there are thousands of connections. Linux adjusts each socket while it runs.

```properties
net.ipv4.tcp_moderate_rcvbuf = 1
# minimum, default, maximum, in bytes (maximum shown for a host with enough RAM)
net.ipv4.tcp_rmem = 4096 131072 33554432
net.ipv4.tcp_wmem = 4096 16384 4194304
```

**Receive side.** About once per RTT, the kernel compares how many bytes the application copied with the previous measurement. If the number grew, it enlarges the buffer to at least twice that amount, because the sender may double its rate in the next round trip (`tcp_rcv_space_adjust()` and `tcp_rcvbuf_grow()`). A slow reader therefore gets no larger buffer, which is correct.

**Send side.** The send buffer must hold everything that is unacknowledged plus what is waiting. Linux grows it to about twice the congestion window.

Three details cause most surprises:

1. **Buffer size is not window size.** The limit counts kernel memory, including per-packet bookkeeping. Linux starts by assuming that half of it is payload and then measures the real ratio. A default of 131,072 bytes gives an initial window of about 64 KB.
2. **Setting `SO_RCVBUF` or `SO_SNDBUF` turns autotuning off** for that socket and direction (**Documented** in `ip-sysctl.rst`). A fixed value that was generous years ago can be the bottleneck today.
3. **Both ends count.** A path is limited by the smaller of the receiver's window, the sender's buffer and the congestion window.

`TCP_NOTSENT_LOWAT` limits data that the application has written and TCP has not yet sent. It keeps waiting data in the application, where it can still be reordered or cancelled, which helps protocols that multiplex. See [[19 - Sockets and IO Models]].

## Segment size

The maximum segment size (MSS) option tells the peer the largest segment this side can receive. It is announced in the SYN and is not a negotiation: each direction has its own value.

```text
announced MSS = MTU - fixed IP header - fixed TCP header
IPv4, MTU 1500:  1500 - 20 - 20 = 1460
IPv6, MTU 1500:  1500 - 40 - 20 = 1440
```

Options are **not** subtracted in the announced value. The sender subtracts them from the data of each segment (RFC 9293, section 3.7.1). With timestamps, a full IPv4 segment therefore carries 1460 - 12 = 1448 bytes. If the option is missing, the peer must assume 536 for IPv4 and 1220 for IPv6.

The sender uses the smaller of the peer's MSS and what the path allows. Finding the latter is the subject of [[11 - ICMP, Path MTU and Fragmentation]].

## Small writes: Nagle, NODELAY and corking

### The problem and Nagle's answer

One typed character costs 1 byte of data and 40 bytes of headers. RFC 896 (John Nagle, 1984) called this the small-packet problem and gave a rule that needs no timer: while any sent data is unacknowledged, hold new data until an ACK arrives or a full segment is ready.

The rule adapts by itself. On a fast path the ACK returns before the next keystroke and nothing is delayed. On a slow path, characters collect into larger segments. RFC 9293 says that implementations SHOULD have it, and that applications MUST be able to disable it for a connection.

### The bad interaction

Nagle waits for an ACK. A delayed ACK waits for more data. When an application writes a request in two small pieces and then waits for the answer, the sender holds the second piece, and the receiver holds the ACK because it cannot answer half a request. Nothing moves until the delayed ACK timer fires. The pattern to avoid is **write, write, read**. The worked example below puts numbers on it.

**Rule of thumb:** fix the application first, because the real cause is the two writes. You can test this by comparing response times with one write and with two. An application that collects its message and writes once never meets the problem.

### The controls

| Control | Effect | Use it when |
|---|---|---|
| One write, or `writev()` | The whole message is there at once | Always, as the first choice |
| `TCP_NODELAY` | Small segments are sent immediately | You write complete messages and latency matters |
| `TCP_CORK` | Holds partial segments until uncorked | A header and a file are sent with separate calls |
| `MSG_MORE` | The same idea for one call | You know that more data follows at once |
| Automatic corking | Holds a small write if an earlier packet of the same socket is still queued in the host | Default in Linux |

```properties
net.ipv4.tcp_autocorking = 1
```

Linux applies a milder form of Nagle, known as Minshall's modification: a small segment waits only if an earlier **small** segment is unacknowledged. A write of three and a half segments is therefore sent completely, and the last half does not wait for an ACK. The write, write, read pattern still stalls. RFC 9293 (appendix A.3) mentions this kind of variation as harmless for interoperability, but the standard does not include it.

## Head-of-line blocking

TCP delivers bytes in order. If one segment is missing, everything behind it waits in the receiver's kernel, even if it has arrived and even if it belongs to an unrelated message.

```text
stream:    [ message A ][ message B ][ message C ]
received:      lost         here          here
delivered: nothing, until A is retransmitted
```

The wait is at least one RTT, because the sender needs feedback before it repeats the data. For a single file this does not matter much. For a protocol that carries independent requests on one connection, one loss delays all of them. This is how HTTP/2 on TCP behaves, and the main reason for the streams in QUIC ([[36 - HTTP 2 and HTTP 3]]).

There is no option to turn it off. Order is the service TCP offers. An application can open several connections, at the cost of more handshakes and separate congestion control, or use a transport with independent streams.

## Worked examples

### Decode an ACK with three SACK blocks

> [!info] Illustrative bytes
> Built offline with scapy, never sent. The situation is case 3 of RFC 2018, section 7: segments of 500 bytes start at 5000, and the 2nd, 4th, 6th and 8th are lost. Addresses, window and timestamps are invented.

```text
0000  45 00 00 50 2a 10 40 00 40 06 24 0a c6 33 64 50
0010  c0 00 02 0a 01 bb c9 3a 9f 00 00 01 00 00 15 7c
0020  f0 10 01 f5 e2 5f 00 00 01 01 08 0a 00 0a ae db
0030  00 05 57 58 01 01 05 1a 00 00 1f 40 00 00 21 34
0040  00 00 1b 58 00 00 1d 4c 00 00 17 70 00 00 19 64
```

| Bytes | Field | Meaning |
|---|---|---|
| `00 50` | IP Total Length | 80 bytes: 20 (IP) + 60 (TCP) + 0 data |
| `00 00 15 7c` | Acknowledgment Number | 5500: everything before 5500 has arrived |
| `f0 10` | Data Offset, flags | Offset 15, so 15 x 4 = 60 bytes, the largest TCP header. Flag ACK. |
| `01 f5` | Window | 501. With a shift count of 7: 501 x 128 = 64,128 bytes |
| `01 01 08 0a` + 8 | Two paddings, timestamps | 12 bytes |
| `01 01 05 1a` | Two paddings, SACK | Length 0x1a = 26 = 8 x 3 + 2 |
| `00 00 1f 40`, `00 00 21 34` | Block 1 | 8000 to 8500, the segment that triggered this ACK |
| `00 00 1b 58`, `00 00 1d 4c` | Block 2 | 7000 to 7500 |
| `00 00 17 70`, `00 00 19 64` | Block 3 | 6000 to 6500 |

Options: 12 + 2 + 26 = 40 bytes, so the space is full. The right edge of the window is 5500 + 64,128 = 69,628.

The sender now knows three holes: 5500 to 6000, 6500 to 7000 and 7500 to 8000. It does **not** know about the lost segment 8500 to 9000, because nothing after it has arrived. That one is a tail loss, and a probe or a timeout must find it.

### Compute the RTO from samples

> [!info] Illustrative samples
> Calculated with the RFC 6298 formulas and with the arithmetic of `tcp_rtt_estimator()` in Linux v7.4, assuming one sample per round trip. All values are in milliseconds.

| Sample | SRTT | RTTVAR | RFC formula | RFC RTO | Linux RTO |
|---|---|---|---|---|---|
| 100 | 100 | 50 | 300 | 1000 | 300 |
| 120 | 102.5 | 42.5 | 272.5 | 1000 | 302.5 |
| 300 | 127.2 | 81.3 | 452.2 | 1000 | 452.2 |

The third row in steps:

```text
RTTVAR = 3/4 * 42.5 + 1/4 * |102.5 - 300| = 31.875 + 49.375 = 81.25
SRTT   = 7/8 * 102.5 + 1/8 * 300          = 89.6875 + 37.5  = 127.1875
RTO    = 127.1875 + 4 * 81.25             = 452.1875
```

One late packet raised the SRTT by 25 ms and the timeout by 180 ms. That is the purpose of the deviation term. In row two, Linux is above the formula because its deviation term may not fall below 200: 102.5 + 200.

### The cost of a lost tail

> [!info] Illustrative timeline
> Assumptions: ten segments sent at once at time 0, constant RTT of 40 ms, the last three lost, no delayed ACKs, no other loss, Linux v7.4 timer values. The last ACK, for segment 7, arrives at 40 ms.

| Step | With RACK-TLP | With the RTO only |
|---|---|---|
| Timer started at 40 ms | 2 x 40 + 2 = 82 ms | 40 + 200 = 240 ms |
| Timer fires | 122 ms: segment 10 is sent again | 280 ms: segment 8 is sent again |
| Feedback | 162 ms: SACK for 10, RACK marks 8 and 9 | 320 ms: ACK for 8 |
| Repair | 162 ms: 8 and 9 are sent | 320 ms: 9 and 10 are sent |
| All acknowledged | **202 ms** | **360 ms** |

RACK marks segment 8 at 162 ms because it was sent at time 0, and 0 + 40 (RTT) + 10 (reordering window, 40 / 4) = 50 has long passed. With the 1-second minimum of RFC 6298 the right column would start at 1040 ms. Without loss the transfer takes 40 ms.

### Write, write, read

> [!info] Illustrative timeline
> Assumptions: RTT of 10 ms, a server that answers immediately once it has the complete request, a delayed ACK of 40 ms, and a connection that is past its initial quick ACKs.

| Time | Two small writes, Nagle on |
|---|---|
| 0 ms | Header is sent. Body is written and held: a small segment is unacknowledged. |
| 5 ms | Header arrives. The server cannot answer yet and delays its ACK. |
| 45 ms | The delayed ACK timer fires, and the ACK is sent. |
| 50 ms | The ACK arrives and the body is sent. |
| 55 ms | The body arrives and the server answers. |
| 60 ms | The answer arrives. |

With one write, or with `TCP_NODELAY`, the answer arrives after 10 ms. The bandwidth is irrelevant. A fixed delay of about 40 ms per request in a latency graph is a strong hint for this pattern.

### Is the buffer large enough?

> [!info] Illustrative sums
> Calculated by hand from the Linux v7.4 default maximums on a host with enough memory, and the 50% payload ratio that Linux assumes at the start.

```text
goal: 1 Gbit/s at 80 ms RTT
BDP                      = 1,000,000,000 x 0.080 / 8        = 10,000,000 bytes
unscaled window          = 65,535 x 8 / 0.080               = 6.6 Mbit/s
receive buffer 32 MiB    = about 16 MiB of window at a 50% payload ratio
                         = 16,777,216 x 8 / 0.080           = 1.68 Gbit/s, enough
send buffer 4 MiB        = 4,194,304 x 8 / 0.080            = 419 Mbit/s, not enough
```

With the default maximums, the **sender's** buffer limits this transfer, although many tuning guides discuss only the receiver. The 419 Mbit/s is an upper estimate, because the buffer also holds bookkeeping.

## Design lessons

1. **Number transmissions and data separately.**
   - *Decision:* give every packet a number that is never reused, and place data with a separate stream offset.
   - *Trade-off:* a second number costs bytes, and the sender must map packets to the data they carried.
   - *Evidence:* RFC 9002 (section 4.2) states that this removes the retransmission ambiguity and makes loss detection simpler. TCP needed Karn's algorithm, timestamps, DSACK and F-RTO instead.

2. **Make acknowledgements cumulative, repeated and rich.**
   - *Decision:* let each ACK describe the whole current state, so that losing one does no harm.
   - *Trade-off:* larger ACKs, and a limit on how many ranges to report.
   - *Evidence:* cumulative ACKs repair themselves. RFC 2018 repeats each block in at least three ACKs for this reason, but TCP has room for only 3 or 4. RFC 9002 (section 4.5) lists more ACK ranges as an advantage of QUIC in high loss.

3. **Do not let the receiver take back an acknowledgement.**
   - *Decision:* once data is reported as received, it is received.
   - *Trade-off:* the receiver must commit memory, so its flow control must be honest.
   - *Evidence:* RFC 2018 allows reneging, so every TCP sender keeps acknowledged data. RFC 9002 (section 4.4) forbids it and names simpler implementations and less sender memory as the gain.

4. **Detect loss by time, with a bounded tolerance for reordering, and probe the tail.**
   - *Decision:* keep a send time per packet, wait a fraction of the RTT, and send a probe when feedback stops.
   - *Trade-off:* state per packet and precise timers. Tolerating more reordering delays every real repair.
   - *Evidence:* RFC 8985 (sections 1 and 3) shows the cases that counting misses.

5. **State the acknowledgement delay in the protocol.**
   - *Decision:* the receiver tells the peer its maximum delay and reports the actual delay in each ACK.
   - *Trade-off:* a few bytes, and a value that the peer can misreport.
   - *Evidence:* a TCP sender must guess. RFC 6298 uses a 1-second minimum, and Linux uses 200 ms. RFC 9002 (section 4.7) replaces the fixed minimum with the peer's announced maximum.

6. **Keep a conservative timer as the last resort.**
   - *Decision:* start at 1 second without a measurement, include the variance, never use ambiguous samples, and back off exponentially.
   - *Trade-off:* rare cases recover slowly, in exchange for not adding load to a failing network.
   - *Evidence:* RFC 8961, a best current practice for time-based loss detection in any protocol, makes the initial second, the exclusion of ambiguous samples and the backoff mandatory.

7. **Express flow control as an absolute limit, and make its update reliable.**
   - *Decision:* announce "you may send up to offset N", in a field that is wide enough, and make sure a lost update is repaired.
   - *Trade-off:* a wider field, and one more thing to retransmit.
   - *Evidence:* TCP's 16-bit relative window needed a scale factor that can be set only in the handshake and that middleboxes can remove (RFC 7323, section 7). Its unreliable updates need zero-window probes. QUIC uses absolute byte offsets for each stream and for the connection (RFC 9000, section 4.1).

8. **Separate reliability from order.**
   - *Decision:* guarantee order only inside a unit that needs it.
   - *Trade-off:* more state per stream, and flow control on two levels.
   - *Evidence:* head-of-line blocking cannot be removed from TCP by an option, because it is the service. See [[26 - SCTP, MPTCP and Other Transports]] for an earlier answer.

9. **Check how two sensible optimisations behave together.**
   - *Decision:* for every "wait for more" rule, ask what the other side is waiting for, and let the application mark the end of a message.
   - *Trade-off:* an explicit flush in the interface places responsibility on the application.
   - *Evidence:* Nagle and delayed ACKs each save packets. Together they stall request-response traffic (RFC 9293, appendix A.3).

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Requests take a constant extra 40 ms or up to 200 ms | Write, write, read with Nagle and delayed ACK | Write the message once, or set `TCP_NODELAY` |
| Rare requests take 200 ms longer or more on a fast network | Lost tail or lost single segment, repaired by the RTO | Find the drops, and check that SACK and TLP are enabled |
| Throughput stays near 6.6 Mbit/s at 80 ms, at any link speed | Window scaling is off or was removed by a middlebox | Compare both SYNs in a capture taken at both ends |
| Throughput equals buffer divided by RTT | Fixed `SO_RCVBUF` or `SO_SNDBUF`, or low maximums | Remove the fixed setting and raise `tcp_rmem` or `tcp_wmem` |
| Transfer stops, and the peer's window is 0 | The receiving application does not read | Fix the reader, and set an application timeout |
| Many DSACKs and retransmissions without real loss | Reordering, or sudden delay increases | Look for per-packet load balancing or link-layer retries on the path |
| A connection hangs for 15 minutes before an error | Retransmission runs until `tcp_retries2` is exhausted | Set `TCP_USER_TIMEOUT` or an application deadline |
| All requests on one connection stall together | Head-of-line blocking after a loss | Reduce loss, use several connections, or use independent streams |
| Transfer fails after long high-speed runs, or data is corrupt | Sequence wrap without timestamps | Keep timestamps enabled on both ends |

## Debugging

Start with one connection and ask what limits it. `ss -tino` shows the state that TCP uses for its decisions, and `-m` adds the buffers.

| Field in `ss -ti` | Question it answers |
|---|---|
| `rtt:a/b`, `minrtt`, `rto` | Is the delay stable? Is the timeout reasonable? The unit is milliseconds. |
| `wscale:a,b` | Was scaling negotiated? (peer's count, own count) |
| `snd_wnd`, `rcv_wnd` | What does each side allow at the moment? |
| `rwnd_limited` | For how long did the peer's window stop the sender? |
| `sndbuf_limited` | For how long was the send buffer the limit? |
| `retrans:a/b`, `lost` | Segments being retransmitted now, and the total so far |
| `dsack_dups`, `reord_seen` | Were retransmissions needless? Does the path reorder? |
| `rcv_ooopack` | Did data arrive out of order? |
| `backoff` | Is the connection in repeated timeouts? |
| `notsent` | How much data is waiting that was never sent? |

The counters from `nstat -az` show the same for the whole host:

| Counter | Meaning |
|---|---|
| `TcpRetransSegs` | All retransmitted segments |
| `TcpExtTCPTimeouts` | RTO expiries: the expensive kind of recovery |
| `TcpExtTCPLossProbes`, `TcpExtTCPLossProbeRecovery` | Tail loss probes sent, and losses they repaired |
| `TcpExtTCPLostRetransmit` | Retransmissions that were lost again |
| `TcpExtTCPSpuriousRTOs` | Timeouts found to be unnecessary by F-RTO |
| `TcpExtTCPDSACKRecv` | Duplicates reported by peers |
| `TcpExtTCPToZeroWindowAdv`, `TcpExtTCPFromZeroWindowAdv` | This host closed or reopened a window: local readers are slow |
| `TcpExtTCPWinProbe` | Zero-window probes sent: the peer is slow |
| `TcpExtTCPRcvQDrop`, `TcpExtTCPZeroWindowDrop` | Data dropped for lack of receive memory, or because it arrived at a zero window |
| `TcpExtPAWSEstab` | Segments rejected by PAWS |
| `TcpExtTCPSACKReneging` | A peer withdrew data it had reported |

Three habits help with captures:

- **Include the handshake.** Without the SYNs, neither you nor the tool knows the scale factor, and a window of 501 may mean 501 or 64,128 bytes.
- **Capture on the sender to study retransmissions**, and on both sides to separate lost data from lost ACKs.
- **Expect segments larger than the MSS** and missing ACKs on Linux hosts, because of offloads. See [[46 - Measuring and Debugging Networks]].

### Where standards and implementations differ

| Topic | What the standard says | What Linux v7.4 does | What it means for you |
|---|---|---|---|
| Minimum RTO | The RTO SHOULD be rounded up to 1 s (RFC 6298, section 2, rule 2.4) | Keeps the deviation term at 200 ms or more, so the RTO is at least SRTT + 200 ms (`net/ipv4/tcp_input.c`, `include/net/tcp.h`) | Faster recovery, with more risk of needless timeouts if a peer delays ACKs for longer than 200 ms |
| Maximum RTO | A maximum must be at least 60 s (rule 2.5) | Default 120 s, but `tcp_rto_max_ms` accepts values down to 1000 (`Documentation/networking/ip-sysctl.rst`) | A value below 60,000 leaves the standard and weakens the backoff. Adjust `tcp_retries2` with it. |
| SACK state after a timeout | The original text says the sender MUST ignore earlier SACK information (RFC 2018, section 5.1). Verified erratum 1610 changes this to SHOULD and names Linux as the reason. | Keeps the information unless the first unacknowledged segment is itself marked as SACKed, which reveals reneging (`tcp_timeout_mark_lost()`) | Less duplicate data. Do not copy the original MUST from the RFC text without the erratum. |
| Immediate duplicate ACKs | An out-of-order segment SHOULD trigger an immediate duplicate ACK (RFC 5681, sections 3.2 and 4.2) | After the first few, further SACKs may wait for a timer: a third of the RTT, at most 1 ms by default (`__tcp_ack_snd_check()`) | Fewer ACKs during recovery. ACK counts in captures do not equal the number of arriving segments. |
| Nagle algorithm | Hold a small segment while **any** data is unacknowledged (RFC 9293, section 3.7.4) | Holds it only while an earlier **small** segment is unacknowledged (`tcp_nagle_check()`) | The end of a large write is not delayed. Other systems may delay it. |
| Zero-window probe | Send at least one byte of new data, or retransmit (RFC 9293, section 3.8.6.1) | With a closed window, sends an empty segment with an old sequence number, which the peer must answer (`tcp_xmit_probe_skb()`) | The probe looks like a keepalive in a capture |
| Missing timestamps | After negotiation, a segment without the option SHOULD be dropped (RFC 7323, section 3.2) | Skips the PAWS check and processes the segment (`tcp_validate_incoming()`) | Connections survive a middlebox that removes options, but those segments have no wrap protection |
| Old timestamps after idle time | Invalidate the stored value after more than 24 days (RFC 7323, section 5.5) | Relaxes the check after about 2147 s, or 36 minutes (`TCP_PAWS_WRAP`), which also suits its optional microsecond clock | After 36 idle minutes, the first segment is not protected by PAWS |

> [!question] Verify against current documentation
> These differences were read from the v7.4 source. Several of the mechanisms are recent, so check the source of the kernel you run before you rely on a detail.

## Checklist

- [ ] I treat a TCP ACK as "received by the kernel", and I have an application reply where I need "processed".
- [ ] My sequence comparisons work across the wrap at 2^32.
- [ ] Requests leave in one write, or `TCP_NODELAY` is set on purpose.
- [ ] SACK, timestamps and window scaling appear in both SYNs of important connections.
- [ ] I calculated the bandwidth-delay product, and both the send and receive buffer maximums cover it.
- [ ] No code sets `SO_RCVBUF` or `SO_SNDBUF` without a recorded reason.
- [ ] Readers that stop reading are detected by a timeout.
- [ ] I monitor `TCPTimeouts` separately from all retransmissions.
- [ ] For my own protocol, I decided how to number packets, how to report ranges, how to bound ACK delay, and what happens when a window update is lost.

## Try it yourself

1. **Find the 40 ms.** On loopback or between two network namespaces, write a small client that sends a request in two writes and a server that answers only when it has both. Goal: measure the response time for many requests on one connection, then with one write, then with `TCP_NODELAY`. Observe when the delay starts.
2. **Close the window.** Let a server accept a connection and never read. Goal: watch in a capture and in `ss -tino` how the window goes to zero, how the probe interval grows, and what the sender's `notsent` value shows.
3. **Lose the tail.** Use netem between two namespaces to add delay and loss. Goal: compare many short responses with TLP enabled and disabled in the sender's namespace, and relate the slowest ones to `TCPTimeouts` and `TCPLossProbes`.
4. **Simulate the timer.** Implement the RFC 6298 estimator in a few lines. Goal: feed it a stable series, a sudden step and an alternating series, and find the input that produces a needless timeout.

## Sources

Standards (read from the RFC text; status checked in the RFC index):

- RFC 9293, Transmission Control Protocol (TCP), sections 3.4, 3.7, 3.8, 3.10.7.4 and appendix A.3. It replaced RFC 793 and also RFC 6691 on the MSS. Errata read 2026-12-24.
- RFC 6298, Computing TCP's Retransmission Timer.
- RFC 5681, TCP Congestion Control, sections 3.2 and 4.2. Updated by RFC 9438.
- RFC 2018, TCP Selective Acknowledgment Options, with verified erratum 1610 (rfc-editor.org, read 2026-12-24).
- RFC 2883, An Extension to the Selective Acknowledgement (SACK) Option for TCP.
- RFC 8985, The RACK-TLP Loss Detection Algorithm for TCP.
- RFC 5682, Forward RTO-Recovery (F-RTO), and RFC 3522, The Eifel Detection Algorithm for TCP (experimental).
- RFC 7323, TCP Extensions for High Performance.
- RFC 8961, Requirements for Time-Based Loss Detection (BCP 233).
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport, sections 4.1 and 13.2, and RFC 9002, QUIC Loss Detection and Congestion Control, sections 4 and 6.2.
- RFC 9937, Proportional Rate Reduction (PRR), named only. It replaced RFC 6937.

History:

- RFC 896, Congestion Control in IP/TCP Internetworks, 1984.
- RFC 2525, Known TCP Implementation Problems, 1999, section 2.13.

Implementation:

- Linux v7.4 `Documentation/networking/ip-sysctl.rst`, `net/ipv4/tcp.c`, `net/ipv4/tcp_input.c`, `net/ipv4/tcp_output.c`, `net/ipv4/tcp_timer.c`, `net/ipv4/tcp_recovery.c`, `net/ipv4/proc.c`, `include/net/tcp.h`.
- iproute2 v7.4.0 `misc/ss.c`, `man/man8/ss.8` and `man/man8/ip-route.8.in`.
- Linux manual page tcp(7), man7.org, read 2026-12-24.

## Self-check questions

1. A receiver has bytes up to 4999 and also 6000 to 6999. Which acknowledgement number does it send, and what does SACK add?
2. Why does a sender keep data that has been reported in a SACK block?
3. An RTT sample arrives for a segment that was sent twice. When may the sender use it?
4. Ten segments are sent and only the last is lost. Why does fast retransmit not help, and what does?
5. A receive window is 65,535 bytes without scaling, and the RTT is 200 ms. What is the highest possible throughput?
6. Why are zero-window probes necessary if the receiver sends an update as soon as it has space?
7. An application sets `TCP_NODELAY` and still sends each request in two writes. What improves, and what is still wasted?
8. How does PAWS tell an old segment from a new one with the same sequence number?

> [!success]- Answers
> 1. 5000, because it is the first missing byte. SACK adds the block 6000 to 7000, so the sender knows that only 5000 to 5999 is missing.
> 2. The receiver is allowed to discard SACKed data. Only the cumulative acknowledgement is final.
> 3. Only if it can tell which copy was acknowledged, for example with the Timestamps option. Otherwise Karn's algorithm forbids it.
> 4. No later segments arrive, so there are no duplicate ACKs. A tail loss probe repeats the last segment before or at the RTO. Without a probe, the RTO repairs it.
> 5. 65,535 x 8 / 0.2 = 2.6 Mbit/s.
> 6. The update is an ACK without data. TCP does not retransmit it, so if it is lost, both sides wait. The probe forces a new report.
> 7. The stall disappears, because the second write no longer waits for an ACK. Each request still costs an extra packet, with its headers and processing.
> 8. By the timestamp. The old segment carries a `TSval` smaller than the most recent valid one, in modular arithmetic, so it is discarded.

**Next:** [[25 - Congestion Control]]
