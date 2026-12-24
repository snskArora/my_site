#networking #l4

# Congestion Control

> [!abstract] What you will learn
> - Why every sender on a shared network must limit itself, and what congestion collapse looks like.
> - How the congestion window, ACK clocking and pacing turn feedback into a sending rate.
> - How slow start, HyStart++, AIMD, Reno, NewReno and CUBIC work, with the formulas and constants.
> - How BBR models the path, and how the current draft (BBRv3) differs from the version shipped in Linux v7.4.
> - What ECN, DCTCP, L4S and Prague change, and why a finer signal allows a shorter queue.
> - Why fairness, RTT bias, short flows and application-limited senders are the difficult cases.
> - What the IETF requires of a new congestion controller, and what to test before you deploy one.

## Summary

A sender does not know how fast the path can carry its data. The path does not say, the answer changes all the time, and other senders share the same links. Congestion control is the part of a transport that estimates a safe sending rate from indirect evidence and keeps adjusting it. It runs at the sender and works on feedback from the receiver.

Do not confuse it with flow control. Flow control protects the **receiver's buffer** and uses a number the receiver states explicitly ([[21 - TCP Reliability and Flow Control]]). Congestion control protects the **network** and uses a number the sender has to infer.

Every controller answers four questions:

| Question | Typical answers |
|---|---|
| What signal says "too fast"? | Packet loss, an ECN mark (a router sets bits in the IP header instead of dropping), rising delay, a delivery rate that stops growing |
| What limits the sender? | A window (bytes in flight), a pacing rate (bytes per second), or both |
| How does it speed up? | Doubling per round trip at the start, then slowly, or along a curve |
| How does it slow down? | By a fixed factor, in proportion to the signal, or by matching a measured rate |

The main algorithms differ mostly in the first question:

| Algorithm | Signal | Status | In Linux v7.4 |
|---|---|---|---|
| Reno and NewReno | Loss, classic ECN | RFC 5681 (Draft Standard), RFC 6582 (Proposed Standard) | `reno`, always built in |
| CUBIC | Loss, classic ECN | RFC 9438 (Proposed Standard) | `cubic`, the kernel's default choice |
| BBRv3 | Delivery rate, minimum RTT, loss | Internet-Draft draft-ietf-ccwg-bbr-07, intended status Experimental | Not included. The module `bbr` is the first version |
| DCTCP | Fraction of ECN-marked packets | RFC 8257 (Informational), for controlled networks only | `dctcp` |
| Prague | Fraction of L4S ECN marks | Individual Internet-Draft, version 04, expired January 2025 | Not included |

A protocol designer does not have to invent one of these. But a designer does have to decide what feedback the receiver sends, and that decision fixes which controllers can ever run on the protocol. That is the main lesson of this file.

## Why congestion control exists

### Queues, the bottleneck and the bandwidth-delay product

On most paths one link is the slowest for your traffic at a given moment. It is the **bottleneck**. If packets arrive there faster than they leave, they wait in a queue. If the queue is full, packets are dropped. All other links on the path only add fixed delay.

Two numbers describe such a path:

- **Bottleneck bandwidth**: the rate at which data leaves the bottleneck.
- **Minimum RTT** (round-trip time): the time for a packet and its acknowledgement when all queues are empty.

Their product is the **bandwidth-delay product** (BDP). It is the amount of data that fits "in the pipe" without a queue.

```text
BDP = bottleneck bandwidth x minimum RTT
```

What happens depends on the amount of data in flight, meaning sent but not yet acknowledged:

| In flight | Delivery rate | RTT | State |
|---|---|---|---|
| Below the BDP | Grows with the data in flight | Minimum | Link not fully used |
| Equal to the BDP | Maximum | Minimum | Ideal point |
| BDP to BDP + buffer | Maximum, no gain | Grows with the queue | Extra data only adds delay |
| Above BDP + buffer | Maximum, plus loss | Maximum | Packets are dropped |

Loss-based algorithms work near the right edge of the third row, because they push until the buffer overflows. If the buffer is very large, this creates **bufferbloat**: constant high delay with no loss to stop it ([[18 - Queues, Scheduling and QoS]]). Model-based and fine-grained ECN algorithms try to stay near the second row.

### Congestion collapse

If senders do not slow down, the network does not simply share the pain. It can stop doing useful work. RFC 2914 (section 5) defines congestion collapse informally as an increase in load that causes a decrease in useful work, and describes two forms:

- **Classical collapse.** Delay rises above the retransmission timer, so senders send copies of packets that are still in the queue. The network then carries mostly duplicates. RFC 896 described this in 1984.
- **Collapse from undelivered packets.** Packets use capacity on early links and are then dropped at a later one. The work done on the early links is wasted. In the simulation in RFC 2914 (table 1), one unresponsive UDP flow reduces the total goodput of a shared link from 99.2 percent to 10.7 percent as its rate rises. Goodput is the data that arrives and is useful.

Van Jacobson's 1988 paper reports a real case from October 1986: the throughput between two sites 400 yards apart fell from 32 kbit/s to 40 bit/s. The algorithms in that paper became the basis of TCP congestion control.

RFC 2914 also names the worst design: an application that sends **more** when loss rises, for example by automatically adding more forward error correction. If your protocol uses redundancy, that redundancy must fit inside the congestion-controlled rate.

### Goals

1. **Safety**: never drive the network into collapse, even when all feedback disappears.
2. **Efficiency**: use the capacity that is available.
3. **Low delay and low loss**: do not fill queues without a reason.
4. **Fairness**: do not starve other flows, and let new flows in.
5. **Fast convergence**: reach a good rate quickly after start or after a change.

These goals conflict. Keeping a queue helps efficiency and hurts delay. Reacting strongly to a signal helps safety and wastes capacity. Each algorithm below is a different compromise.

## The basic machinery

### Congestion window

The **congestion window** (cwnd) is the sender's own limit on data in flight. RFC 5681 (section 3.1) says that the minimum of cwnd and the receiver's advertised window governs transmission. The resulting rate is about:

```text
rate = cwnd / RTT
```

The formula shows a useful safety property. If a queue builds and the RTT rises, the rate falls by itself, even before the algorithm reacts.

A second variable, **ssthresh** (slow start threshold), records the window at which the sender should stop growing quickly. Below it the sender uses slow start, above it congestion avoidance.

### ACK clocking

In steady state, a window-limited sender releases new data only when an acknowledgement (ACK) shows that old data has left the network. The ACKs arrive at the rate at which the bottleneck delivered the data, so the sender automatically copies the bottleneck's rate. This is **ACK clocking**. The 1988 paper calls the principle "conservation of packets": a new packet enters only when an old one leaves.

ACK clocking is elegant because it needs no timer and no rate estimate. It has three weaknesses:

- **It needs a start.** With nothing in flight there are no ACKs. Slow start exists partly to start the clock.
- **It stops when the sender is idle.** After a pause, a full window could leave at once, as one burst.
- **It copies distortions.** Wi-Fi, offload engines and ACK thinning deliver ACKs in groups, and the sender then sends in groups too.

### Pacing

**Pacing** spreads packets evenly over the RTT instead of sending them as soon as the window allows. It reduces bursts, and so it reduces short queues and loss. RFC 9002 (section 7.7) gives this formula for a window-based controller:

```text
rate     = N * congestion_window / smoothed_rtt
interval = (smoothed_rtt * packet_size / congestion_window) / N
```

N is a small factor of at least 1, for example 1.25, so that RTT variation does not leave the window unused. QUIC senders MUST either pace or limit bursts in some other way.

There are two ways to use a rate:

- **Window first**: cwnd is the real control, and pacing only smooths it. Reno, CUBIC and DCTCP work this way.
- **Rate first**: the pacing rate is the real control, and the window is a safety limit for the case that feedback stops. BBR works this way.

> [!info] Pacing in Linux
> Linux computes a pacing rate for every TCP socket: 200 percent of cwnd/RTT early in slow start, and 120 percent otherwise. For CUBIC and Reno, packets are actually spaced at that rate only if the `fq` queueing discipline is on the outgoing interface, or if the application sets `SO_MAX_PACING_RATE`. BBR turns on pacing itself: `fq` does the work if it is present, and otherwise TCP uses one high-resolution timer per socket (`net/ipv4/tcp_input.c`, `net/ipv4/tcp_bbr.c`, `net/sched/sch_fq.c`).

### Signals and their limits

| Signal | What it tells you | Where it misleads |
|---|---|---|
| Loss | A buffer overflowed, usually | Late (the queue is already full), and wrong for radio errors or for reordering mistaken for loss |
| Classic ECN mark | A queue manager sees a lasting queue | One bit of information per round trip in classic TCP feedback |
| Fine-grained ECN | How much of the traffic met a queue | Needs support in the network and accurate feedback |
| Delay increase | A queue is growing | Route changes, radio scheduling and ACK delays also change the RTT. RFC 9743 (section 7.3) warns that inferring congestion from delay then costs throughput |
| Delivery rate | What the path really carried | Low when the application has nothing to send, and too high when ACKs arrive in groups |

No signal is reliable alone. Most modern designs combine several. All of them keep one rule: if **no** feedback arrives, back off exponentially.

## Slow start and its exit

### The algorithm

A new connection knows nothing about the path. **Slow start** begins with a small window and grows it by the number of bytes acknowledged, which doubles it every round trip. It is "slow" only in comparison with sending a full receive window at once.

The first window is the **initial window** (IW). Three limits exist:

| Document | Limit | Status |
|---|---|---|
| RFC 5681, section 3.1 | 2 to 4 segments, depending on segment size (3 for a segment of 1460 bytes) | Draft Standard |
| RFC 6928, section 2 | min(10 x MSS, max(2 x MSS, 14600)) bytes | Experimental |
| RFC 9002, section 7.2 (QUIC) | 10 datagrams, limited to the larger of 14,720 bytes or two datagrams | Proposed Standard |

MSS is the maximum segment size. Linux uses 10 segments, and it can be changed per route with `initcwnd`.

Slow start ends when a loss or a congestion mark arrives, or when cwnd reaches ssthresh. The initial ssthresh SHOULD be arbitrarily high, so on a new path the first real limit is often the overflowing buffer. That is the **overshoot** problem. The sender learns about overflow one round trip late, and by then it has sent about twice what the path can hold.

### HyStart++

HyStart++ (RFC 9406, Proposed Standard) tries to leave slow start **before** the loss, by watching the RTT.

1. In each round, take the minimum of at least 8 RTT samples.
2. Compare it with the minimum of the previous round. The threshold is one eighth of that previous minimum, but at least 4 ms and at most 16 ms.
3. If the RTT grew by at least the threshold, do not leave slow start yet. Enter **Conservative Slow Start** (CSS), which grows at a quarter of the normal speed.
4. If the RTT falls below the CSS baseline during CSS, the alarm was false. Return to slow start.
5. If CSS lasts 5 rounds, set ssthresh to cwnd and enter congestion avoidance.

The interesting part is step 4. The older HyStart algorithm left slow start permanently at the first delay increase, and one moment of jitter could leave a flow slow for a long time. HyStart++ treats the delay signal as a suspicion that needs confirmation. RFC 9438 (section 4.10) says CUBIC SHOULD use HyStart++. Linux v7.4 still uses the older HyStart.

> [!tip] Short flows never leave slow start
> RFC 9743 (section 5.1.5) notes that many short flows today stay in slow start for their whole life. For them the initial window and the number of round trips matter, and the elegant steady-state algorithm is never used.

### Starting faster with memory

RFC 9959, Careful Resume (Proposed Standard, 2026), lets a sender reuse the window it measured earlier on a path to the same endpoint. After it checks that the path looks the same, including its RTT, it may jump to at most **half** the saved window, paces that data, and retreats if congestion appears. The rule shows a general pattern: old information can be used as a hint, but it must be discounted, checked, and easy to undo.

## AIMD: Reno and NewReno

### Additive increase, multiplicative decrease

After slow start, Reno uses **AIMD**:

- **Additive increase**: add about one segment to cwnd per round trip.
- **Multiplicative decrease**: on congestion, set ssthresh to half the data in flight, but at least 2 segments, and continue from there.

Drawn over time, cwnd forms a sawtooth. Why this combination? When two flows share a link, an equal increase keeps the **difference** between them constant, and a proportional decrease shrinks that difference. Repeated many times, the two become equal. If both steps were multiplicative, the ratio between synchronised flows would never change. The worked example below shows the numbers.

The strength of the reaction depends on how loss was detected:

| Event | ssthresh | cwnd | Reason |
|---|---|---|---|
| Loss found through ACKs | Half of the data in flight | Down to ssthresh | ACKs still arrive, so the clock still runs |
| Retransmission timeout | Half of the data in flight | At most 1 segment, then slow start | No feedback at all, so nothing is known about the path |

RFC 5681 (section 4.3) counts losses within one window as **one** congestion event. Loss in two successive windows, or loss of a retransmission, counts as two.

### What NewReno and SACK fixed

Classic Reno left recovery at the first ACK that acknowledged new data. If several packets of one window were lost, it could reduce the window several times or wait for a timeout. **NewReno** (RFC 6582) remembers the highest sequence number sent when recovery began. It stays in recovery until that number is acknowledged, and it treats each partial acknowledgement as a sign of the next hole.

NewReno is for connections without SACK (selective acknowledgement, where the receiver lists the ranges it holds). With SACK the sender knows exactly what is missing ([[21 - TCP Reliability and Flow Control]]). RFC 9002 describes QUIC's default controller as similar to NewReno, because it uses the same window rules, while QUIC's own acknowledgements provide the detailed loss information.

### Proportional Rate Reduction

If the window is halved at once, the sender must stay silent until half of the data in flight has drained, and then it sends again. This gap damages the ACK clock. **Proportional Rate Reduction** (PRR, RFC 9937, a Proposed Standard since December 2025 that replaces RFC 6937) spreads the reduction over the round trip. With a target of half, it sends about one segment for every two delivered. PRR does not choose the target. It only decides how to get there, so any window-based controller can use it. Linux uses PRR for controllers that do not supply their own control function.

### Why Reno does not scale

Reno's average window depends only on the loss probability p. RFC 3649 gives:

```text
average cwnd = 1.2 / sqrt(p)   segments
```

At 10 Gbit/s with a 100 ms RTT and 1500-byte packets, the average window must be 83,333 segments. That needs a loss rate of at most 2 x 10^-10, or one congestion event every 1 2/3 hours. RFC 3649 calls this an unrealistic requirement. A second problem is recovery time: after one loss, Reno needs tens of thousands of round trips to regain its window.

## CUBIC

CUBIC (RFC 9438) is the common answer to this problem. Its idea is to make growth depend on **elapsed time since the last congestion event**, not on the number of round trips.

```text
W_cubic(t) = C * (t - K)^3 + W_max
K          = cube_root((W_max - cwnd_epoch) / C)
C = 0.4    beta = 0.7
```

W_max is the window at the last congestion event, cwnd_epoch is the window at the start of the current congestion avoidance stage, and t is in seconds. K is the time needed to return to W_max.

The curve has three parts:

1. **Fast at first** (concave). The old window worked recently, so return to it quickly.
2. **Flat near W_max**. This is where loss happened last time, so spend time here and probe gently.
3. **Fast again** (convex). If nothing bad happens beyond W_max, conditions have changed, so search with increasing speed.

More details matter in practice:

- **Smaller decrease.** CUBIC goes to 70 percent, not 50. It loses less throughput per event, but converges more slowly and drains queues less.
- **Reno-friendly region.** On short or slow paths the cubic curve is slower than Reno. CUBIC therefore also calculates an estimate, W_est, of the window Reno would have, and uses the larger of the two. W_est grows by `3 * (1 - beta) / (1 + beta)` = 0.529 segments per RTT, because the smaller decrease must be balanced by a smaller increase. When W_est reaches the window held before the last reduction, the increase SHOULD become 1.
- **Fast convergence.** If a loss occurs below the previous W_max, the available share is probably shrinking. W_max is then set to `cwnd * (1 + beta) / 2`, which is lower than the actual window and leaves room for the new flow.
- **Bounded growth.** The target for the next RTT is never more than 1.5 times cwnd.

> [!info] A reported erratum in the CUBIC text
> RFC 9438 (sections 4.4 and 4.5) says to add `(target - cwnd) / cwnd` for each new ACK. Errata report 9186, filed in September 2026 and still in state "Reported" on 2026-12-24, points out that this must be multiplied by `segments_acked`. Otherwise a receiver that acknowledges every second segment halves the growth. If you implement CUBIC from the RFC, read that report. Linux counts acknowledged segments, so it already behaves as the report proposes.

CUBIC is still a loss-based algorithm. It fills a drop-tail buffer, and it does so faster than Reno (RFC 9438, section 5.4). It also mistakes random radio loss for congestion.

## Delay-based control

A queue shows up as delay before it causes loss. Delay-based algorithms keep a **base RTT**, the lowest value seen, and treat anything above it as queueing.

- **Vegas** compares the current minimum RTT with the base RTT once per round trip and adjusts the window. Linux includes it as `vegas`.
- **LEDBAT** (Low Extra Delay Background Transport, RFC 6817, Experimental) uses one-way delay and aims for at most 100 ms of extra queueing. It is meant for background transfers and yields to normal traffic.

Two problems have kept pure delay control from general use:

1. **It loses against loss-based flows.** Those keep filling the queue while the delay-based flow politely backs off. For LEDBAT this is the goal. For a general transport it means starvation.
2. **The base RTT may be wrong.** A flow that starts while a queue exists measures the queue as part of the path. RFC 6817 calls the result the "latecomer's advantage": the new flow takes the whole link and shuts out the old one.

Delay is therefore used today mostly as one input among several: HyStart++ uses it to end slow start, and BBR uses the minimum RTT to size its window.

## Model-based control: BBR

### The idea

BBR (Bottleneck Bandwidth and Round-trip propagation time) does not ask "was there a loss?". It asks "what does the path look like?" and keeps two measurements:

- **max_bw**: the highest recent delivery rate.
- **min_rtt**: the lowest recent RTT, over a window of 10 seconds.

```text
BDP estimate = max_bw * min_rtt
pacing rate  = pacing_gain * bw * 0.99
window limit = cwnd_gain * BDP + allowances for ACK aggregation and offload
```

The two values cannot be measured at the same time. To see the maximum bandwidth, you must fill the pipe, and that creates a queue. To see the minimum RTT, you must empty the queue, and that lowers the rate. BBR therefore alternates between states that probe for one or the other.

```mermaid
stateDiagram-v2
  [*] --> Startup
  Startup --> Drain: pipe looks full
  Drain --> DOWN: queue looks empty
  DOWN --> CRUISE
  CRUISE --> REFILL: time to probe
  REFILL --> UP: after one round trip
  UP --> DOWN: no more bandwidth, or loss above 2 percent
  CRUISE --> ProbeRTT: min_rtt is 10 s old
  ProbeRTT --> DOWN
```

The diagram follows draft-ietf-ccwg-bbr-07 and is simplified: ProbeRTT can be entered from any other state, and it returns to Startup if the pipe was never filled.

### Three versions, and which one you have

"BBR" means different algorithms in different places. This table compares the module in Linux v7.4 (the first version, often called BBRv1) with the current draft, which specifies BBRv3.

| Aspect | Linux v7.4 `tcp_bbr.c` | draft-ietf-ccwg-bbr-07 (BBRv3) |
|---|---|---|
| Startup gains | Pacing 2.89, window 2.89 | Pacing 2.77, window 2 |
| Startup ends when | Bandwidth grew less than 25 percent in 3 rounds | The same, **or** loss above 2 percent in a round with at least 6 loss events |
| Drain pacing gain | About 0.35 | 0.5 |
| Bandwidth probing | Cycle of 8 phases: 1.25, 0.75, then six at 1.0, each about one min_rtt long | DOWN 0.90, CRUISE 1.0, REFILL 1.0, UP 1.25 |
| Time between probes | About 8 min_rtt | The earlier of 2 to 3 seconds (random) and at most 62 to 63 round trips |
| Reaction to loss | No change of the model. Careful sending for one round, plus a detector for traffic policers | Above 2 percent stops probing. Outside probing, bandwidth and inflight limits fall by up to 30 percent per round with loss |
| Headroom for others | None | Leaves 15 percent below the level that caused loss |
| ProbeRTT | 4 packets in flight for at least 200 ms | Half of the BDP for at least 200 ms |
| ECN | No reaction | No specific response defined, but CE marks MUST be treated as congestion |

RFC 9743 (section 5.1.3) says openly that the first version failed the requirement to avoid high loss. An evaluation found sustained loss when several BBRv1 flows shared a bottleneck with a buffer below about 1.5 BDP. RFC 9743 says later versions fixed this. The draft's list of implementations points to BBRv3 for Linux in Google's own repository, not in the main kernel. It lists a QUIC implementation from Google too.

> [!warning] Do not combine Linux BBR with ECN
> If ECN is negotiated on a connection, Linux marks its data packets as ECN-capable, but the v7.4 `bbr` module contains no reaction to congestion marks. A router then marks packets instead of dropping them, and the sender ignores the marks. RFC 3168 requires a reaction. See "Where standards and implementations differ" below.

### Costs and limits of BBR

- **It needs pacing and per-packet state.** The delivery rate sampler stores data for every packet and must recognise samples that are limited by the application.
- **It can overestimate.** ACKs that arrive in groups can make the delivery rate look too high. The draft limits each sample by the sending rate.
- **ProbeRTT costs a little throughput.** The draft calculates about 1 percent for a busy flow, and the comment in the Linux code about 2 percent for the first version.
- **It does not suit constantly application-limited traffic.** The draft (section 3.8) says BBR does not deal well with flows such as low-latency audio or video, because they never measure the full bandwidth.

## ECN and scalable control

### Classic ECN

**Explicit Congestion Notification** (ECN, RFC 3168) lets a router mark a packet instead of dropping it. The two ECN bits in the IP header have four values:

| Bits | Name | Meaning |
|---|---|---|
| 00 | Not-ECT | The transport does not support ECN |
| 10 | ECT(0) | ECN-capable transport |
| 01 | ECT(1) | ECN-capable transport. Since RFC 9331 it identifies L4S traffic |
| 11 | CE | Congestion experienced, set by a router |

The receiver must return the information to the sender. Classic TCP does this with one flag, ECE (ECN-Echo), and repeats it until the sender confirms with CWR (Congestion Window Reduced). The sender therefore learns at most once per round trip that **some** packet was marked. RFC 3168 required the sender to react as if the packet had been lost.

This avoids loss and retransmission delay, but it cannot say how much congestion there is. RFC 8311 later allowed experiments with a different reaction. One of them is RFC 8511 (Alternative Backoff with ECN, Experimental): use a factor of 0.8 for a mark and keep 0.5 for a loss. The reason is that a mark usually comes from a managed, short queue, while a loss often comes from a full buffer of unknown size.

### DCTCP

**DCTCP** (Data Center TCP, RFC 8257) uses the **fraction** of marked bytes. Switches mark every packet that arrives when the queue is above a low threshold. The sender estimates the fraction M once per RTT and smooths it:

```text
alpha = alpha * (1 - g) + g * M        (g = 1/16 is common)
cwnd  = cwnd * (1 - alpha / 2)         (only when marks were reported)
```

If all packets are marked, alpha approaches 1 and DCTCP halves the window as Reno does. If 10 percent are marked over a long time, the reduction is only 5 percent. Small, frequent corrections replace large, rare ones, so a short queue is enough to keep the link busy.

> [!info] The condition matters
> The text of RFC 8257 (section 3.3, step 9) can be read as reducing the window after every update of alpha. Errata report 6697 (held for document update) clarifies that the reduction applies only when ECE was received.

DCTCP pays for this with strict limits (RFC 8257, sections 1, 4.1 and 5):

- It MUST NOT be used on the public internet without additional measures.
- It needs ECN marking on every switch that can become a bottleneck.
- It needs a special receiver that reports marks accurately, and it has no negotiation for this.
- It takes more than its share from ordinary TCP in the same queue, so the two should be separated.

### L4S and Prague

**L4S** (Low Latency, Low Loss, and Scalable throughput) brings the DCTCP idea to the internet. The architecture is in RFC 9330 (Informational), the ECN protocol in RFC 9331 and the queue in RFC 9332 (both Experimental). It has three parts:

1. **A scalable sender.** "Scalable" means that the time between congestion signals does not grow as the flow gets faster. RFC 9331 gives two marks per round trip as the example for DCTCP.
2. **An identifier.** L4S packets carry ECT(1), so that the network can tell them from classic traffic.
3. **Separate queues.** L4S traffic gets a very short queue with immediate marking. Classic traffic keeps its longer queue. The marking of the two is coupled, so that neither starves the other.

The contrast with classic control is large. In RFC 9330 (section 5.1), at 120 Mbit/s and a maximum RTT of 30 ms, CUBIC needs about 4.3 s to recover from one reduction. At 960 Mbit/s it needs 12.2 s. A scalable control gets feedback about twice per round trip at any rate.

A sender may set ECT(1) only if it follows the "Prague L4S Requirements" in RFC 9331 (section 4.3). In short:

- It must provide and use accurate feedback about the **extent** of marking. For TCP this means Accurate ECN (RFC 9768). QUIC reports exact counters already (RFC 9000, section 13.4).
- It must still react to loss in a way that is safe beside Reno.
- It must be possible to replace it with a classic controller.
- It must detect classic ECN routers on the path, because classic queues expect a much stronger reaction to a mark.
- It must depend as little as possible on the RTT within the usual range, and its loss detection should tolerate reordering.

The requirement about classic ECN routers exists for a measured reason. RFC 9331 (section 4.3.1) reports a worst case of 25:1 in favour of the L4S flow when it shares one classic ECN queue with a classic flow.

**Prague** is the reference design for such a sender. It is described only in an individual draft, draft-briscoe-iccrg-prague-congestion-control-04, which has expired. That draft says itself that no implementation satisfies all requirements yet. Linux v7.4 contains the network side as the `dualpi2` queueing discipline, and TCP support for Accurate ECN, but no Prague controller.

## Fairness and difficult cases

### What fairness means here

RFC 2914 expects flows to share a link "reasonably equitably", and it defines a TCP-compatible flow as one that uses no more bandwidth than a conformant TCP under comparable conditions. This has two known gaps:

- **Per flow or per user?** An application that opens six connections gets six shares. RFC 2914 (section 3.2) warns of a spiral of ever more aggressive applications.
- **Bandwidth only?** A flow can take a fair rate and still harm others by filling the queue. RFC 9743 (section 5.2) therefore talks about **harm**, which includes added latency and loss as well as lost capacity.

### RTT bias

Reno adds one segment per RTT, so a flow with a short RTT grows faster in real time and also turns the same window into a higher rate. With equal loss rates, throughput is proportional to 1/RTT. If all flows lose packets at the same moments, the ratio becomes quadratic. CUBIC keeps it linear in both cases outside the Reno-friendly region (RFC 9438, section 3.3), because its growth depends on time.

Removing the queue makes the bias worse. A queue adds the same delay to every flow and so hides differences in base RTT. This is why RFC 9331 requires scalable senders to reduce RTT dependence.

### Application-limited senders

Many real flows send only part of what the window allows: request-response traffic, video at a fixed rate, telemetry. Then the window is not being tested, and three things can go wrong:

| Problem | Rule |
|---|---|
| The window grows although it was never used, and later releases a large burst | Do not grow cwnd while it is underused (RFC 9002, section 7.8). CUBIC also excludes this time from t (RFC 9438, section 4.2) |
| The window is old after an idle period | TCP SHOULD fall back to at most the restart window if it has sent nothing for longer than the retransmission timeout (RFC 5681, section 4.1) |
| Low delivery rate samples look like a slow path | Mark samples as application-limited and ignore them unless they raise the estimate (draft-ietf-ccwg-bbr-07, section 5.5.4) |

RFC 7661 (Experimental) offers a middle way for traffic that comes and goes: keep the window for a limited time (at most 5 minutes), do not let it grow while less than half of it is used, and reduce it to a value based on recent real use if congestion appears.

### Datacenter and internet compared

| Property | Datacenter | Internet |
|---|---|---|
| RTT | Below 2 ms (RFC 9743, section 7.11) | Commonly tens of ms, and far more on satellite paths |
| Typical problem | Many senders answer at the same moment (incast), shallow switch buffers | Unknown buffers, wireless links, policers |
| Signals | The operator can enable ECN on every switch | Loss is the only signal you can count on |
| Other traffic | The operator can limit which controllers run | Unknown, so coexistence is required |
| Suitable design | DCTCP and similar, with separation | CUBIC, BBR, or L4S with fallback |

With incast, one window per sender can already be too much. If 100 senders each send an initial window of 10 segments of 1500 bytes, 1.5 MB reaches one switch port at once. No feedback loop can prevent that, because the data arrives before any feedback exists. [[34 - Datacenter Networks]] covers the remedies.

## Requirements for a new congestion controller

### If your protocol runs over the internet

RFC 8085 (BCP 145) applies to everything built on UDP. The central points of section 3.1 are:

- Bulk transfers SHOULD use TCP-like or TFRC congestion control, or otherwise compete fairly with TCP "within an order of magnitude".
- A flow with only a few datagrams SHOULD send no more than one datagram per RTT on average. If it gets no return traffic, it SHOULD NOT send more than one every 3 seconds.
- When a timer that detects loss expires, it MUST be treated as a sign of congestion.
- The limit applies to **all** traffic to a destination, even when it uses several sockets.
- Congestion control is not an add-on. Consider it during the whole design, as you do for security.

The cheapest compliant choice is to reuse an existing controller. RFC 9002 describes one that is independent of TCP's byte stream and can be adapted to other packet formats.

### If you design a new algorithm

RFC 9743 (BCP 133, which replaced RFC 5033 in 2025) lists what the IETF evaluates. It is also a good test plan for a private protocol.

| Area | Question | Section |
|---|---|---|
| Collapse | Does it stop or back off exponentially under extreme loss? | 5.1.1 |
| Bufferbloat | Does it avoid holding large queues? | 5.1.2 |
| Loss | Does it avoid causing high loss, also with many flows and small buffers? | 5.1.3 |
| Self-fairness | How do several of its own flows share? | 5.1.4 |
| Short flows | How do short and long flows affect each other? | 5.1.5, 5.2.3 |
| Coexistence | What harm does it do to Reno, CUBIC and QUIC's controller? Can anyone starve? | 5.2 |
| Deployment | Does it work when only some hosts or routers support it? | 5.3.2 |
| Queues | Tail drop MUST be tested, and queue managers such as FQ-CoDel, PIE and L4S SHOULD be | 6.1, 7.1 |
| Paths | Wired, wireless, changing delay, high delay, reordering, route changes | 6.3 to 7.9 |
| Attack | What if the receiver or a router lies? | 7.6 |

RFC 9743 (section 3.2) adds a deployment rule: experimental algorithms SHOULD NOT be deployed as a default, and only where they are measured and can be switched off.

## Worked examples

> [!info] Illustrative numbers
> All values in this section were calculated from the cited formulas with a short script. Nothing was measured on a network. Unless stated otherwise, the path has a bottleneck of 100 Mbit/s, a minimum RTT of 40 ms and no other traffic, and segments carry 1448 bytes of data. Header overhead and transmission time are ignored.

### Size the pipe

```text
BDP = 100,000,000 bit/s x 0.040 s / 8 = 500,000 bytes
500,000 / 1448 = 345 segments
```

A full-speed flow needs a window of about 345 segments. The receive window and the socket buffers must also allow 500,000 bytes, or they become the limit and congestion control never acts.

The buffer at the bottleneck decides what loss-based control does to delay:

| Buffer | Extra delay when full | Utilisation just after a Reno decrease (x 0.5) | After a CUBIC decrease (x 0.7) |
|---|---|---|---|
| 0.05 BDP = 25,000 bytes | 2 ms | 52.5 percent | 73.5 percent |
| 1 BDP = 500,000 bytes | 40 ms | 100 percent | 100 percent |
| 8 BDP = 4,000,000 bytes | 320 ms | 100 percent | 100 percent |

The utilisation is `beta x (BDP + buffer) / BDP`, limited to 100 percent. This is the classic dilemma: with one Reno flow, a small buffer wastes capacity and a large buffer wastes time.

### Follow a download through slow start

A server sends 1,000,000 bytes, which is 691 segments, over a new connection with an initial window of 10.

| Round | Sent in this round | Total segments | Total bytes |
|---|---|---|---|
| 1 | 10 | 10 | 14,480 |
| 2 | 20 | 30 | 43,440 |
| 3 | 40 | 70 | 101,360 |
| 4 | 80 | 150 | 217,200 |
| 5 | 160 | 310 | 448,880 |
| 6 | 320 | 630 | 912,240 |
| 7 | 61 of a possible 640 | 691 | 1,000,000 |

- The last data leaves the server 6 x 40 = 240 ms after the first and arrives 20 ms later. The same data at 100 Mbit/s takes 80 ms. The connection spends most of its time finding the speed, not using it.
- With an initial window of 3 the totals are 3, 9, 21, 45, 93, 189, 381, 765, so 8 rounds are needed. A larger initial window saves one round here. For an object of 10 segments it saves two, from 3 rounds to 1.
- If the server had more data and the bottleneck buffer were 1 BDP, the path could hold 690 segments. Round 7 (640) fits, with a queue of about 295. Round 8 (1280) exceeds the path by about 590 segments, and those are lost. This is slow start overshoot.
- HyStart++ would look for an RTT increase of max(4, min(40 / 8, 16)) = 5 ms between rounds. At 100 Mbit/s, 5 ms of queue is 62,500 bytes, or about 43 segments. The alarm can therefore come long before the buffer is full.

### Watch AIMD become fair

Two Reno flows share a link with a capacity of 100 units. Both add the same amount until the link is full, and both then halve. The table shows their shares each time the link is full.

| Loss event | Flow A | Flow B | Difference |
|---|---|---|---|
| Start | 90 | 10 | 80 |
| 1 | 70 | 30 | 40 |
| 2 | 60 | 40 | 20 |
| 3 | 55 | 45 | 10 |
| 4 | 52.5 | 47.5 | 5 |

Step 1 in detail: halving gives 45 and 5. That leaves 50 units free, and each flow gains 25, which gives 70 and 30. The halving cuts the difference in half and the increase does not change it. With a multiplicative increase, 45 and 5 would grow back to 90 and 10.

### Calculate a CUBIC epoch

A flow loses a packet at a window of 1000 segments, with an RTT of 100 ms.

```text
cwnd after the loss = 0.7 x 1000 = 700
K = cube_root((1000 - 700) / 0.4) = cube_root(750) = 9.09 s
W_cubic(2) = 0.4 x (2 - 9.09)^3 + 1000 = 857.7
```

| t in seconds | W_cubic | W_est |
|---|---|---|
| 0 | 700 | 700 |
| 1 | 788.6 | 705.3 |
| 2 | 857.7 | 710.6 |
| 4 | 947.4 | 721.2 |
| 6 | 988.2 | 731.8 |
| 9.09 | 1000.0 | 748.1 |
| 12 | 1009.9 | 763.5 |

CUBIC regains more than half of the lost window within 2 seconds and then waits near 1000. Reno would restart at 500 and need 500 round trips, or 50 seconds.

On a small path the result is the opposite. With W_max = 100 and an RTT of 20 ms, W_cubic(1) = 86.7, but W_est(1) = 70 + 0.529 x 50 = 96.5. The larger value wins, so CUBIC follows its Reno estimate.

### Update DCTCP's estimate

Start with alpha = 0 and g = 1/16. In each of three round trips, 10 percent of the bytes are marked.

```text
round 1: alpha = 0       x 15/16 + 0.1 x 1/16 = 0.00625
round 2: alpha = 0.00625 x 15/16 + 0.1 x 1/16 = 0.0121
round 3: alpha = 0.0121  x 15/16 + 0.1 x 1/16 = 0.0176
```

After many rounds alpha approaches 0.1. A window of 100 segments then becomes 100 x (1 - 0.1 / 2) = 95. Reno would go to 50.

Linux stores alpha as an integer from 0 to 1024 and calculates `cwnd - ((cwnd * alpha) >> 11)`. For alpha = 0.1, which is 102, this gives 100 - 4 = 96. Integer rounding also means that a small window with a small alpha is not reduced at all: with alpha = 20 and cwnd = 100, the reduction is 2000 >> 11 = 0.

### Read BBR's operating point

BBRv3 has measured max_bw = 100 Mbit/s and min_rtt = 40 ms. The gains and the 1 percent pacing margin come from the draft. Allowances for aggregation and offload are left out.

| State | Pacing rate | Limit on data in flight |
|---|---|---|
| CRUISE | 1.0 x 0.99 x 100 = 99 Mbit/s | 2 x BDP = 1,000,000 bytes |
| UP | 1.25 x 0.99 x 100 = 123.75 Mbit/s | 2.25 x BDP = 1,125,000 bytes |
| DOWN | 0.90 x 0.99 x 100 = 89.1 Mbit/s | 2 x BDP |
| ProbeRTT | 99 Mbit/s | 0.5 x BDP = 250,000 bytes for at least 200 ms |

In UP the flow sends 23.75 Mbit/s more than the link carries. In one RTT this adds 23,750,000 x 0.040 / 8 = 118,750 bytes of queue, which is 9.5 ms of delay. This is the price of finding out whether more bandwidth exists.

### See why pacing helps

A sender on a 10 Gbit/s link has a window of 500,000 bytes and 1500-byte packets.

- **Without pacing**, after an idle period, about 333 packets leave within roughly 0.4 ms. They reach the 100 Mbit/s bottleneck almost together and need 40 ms to drain. The queue delay is close to 40 ms, and a smaller buffer drops packets.
- **With pacing** and N = 1.25, the interval is 40 ms x 1500 / 500,000 / 1.25 = 96 microseconds. The bottleneck needs 120 microseconds per packet, so the queue grows slowly, not at once.

## Design lessons

1. **Design the feedback before the algorithm.**
   - *Decision:* let the receiver report exactly which packets arrived, when, and how many carried each ECN value.
   - *Trade-off:* richer acknowledgements cost bytes and work on the return path. Poor ones lock you into simple controllers.
   - *Evidence:* TCP's single ECE flag could not support L4S, and TCP needed a new extension (RFC 9768). QUIC reports ECN counters in its ACK frames and is listed as sufficient already (RFC 9331, section 4.2). RFC 9002 (section 7) calls its signals generic, so a sender can choose its own algorithm.

2. **Keep the algorithm at the sender and out of the wire format.**
   - *Decision:* do not negotiate the controller and do not put its state in packets.
   - *Trade-off:* the receiver cannot check what the sender does.
   - *Evidence:* CUBIC needed changes only at the sender (RFC 9438, section 5.10) and could spread one host at a time. DCTCP needs both ends changed and has no negotiation, so it needs configuration on both sides (RFC 8257, section 5).

3. **Separate "what is lost" from "how fast to send".**
   - *Decision:* give loss detection, congestion control and pacing their own interfaces.
   - *Trade-off:* a little more structure in exchange for being able to replace each part.
   - *Evidence:* PRR works with any algorithm that sets a target (RFC 9937, section 6.1). Linux defines a controller as a table of functions, and even lets eBPF programs provide one (`net/ipv4/bpf_tcp_ca.c`).

4. **Treat silence as congestion.**
   - *Decision:* when all feedback stops, reduce to a minimum and back off exponentially.
   - *Trade-off:* recovery after a short outage is slower.
   - *Evidence:* RFC 8085 (section 3.1.1) makes this a MUST for loss detection timers, and RFC 9743 (section 5.1.1) calls the requirement crucial.

5. **Match the size of the reaction to the quality of the signal.**
   - *Decision:* react strongly to rare, late signals such as loss, and gently to frequent, early ones such as fine-grained marks.
   - *Trade-off:* a gentle reaction is safe only if the signal is really frequent, and that needs support in the network.
   - *Evidence:* the factors 0.5 (Reno), 0.7 (CUBIC), 0.8 for a mark (RFC 8511) and 1 - alpha/2 (DCTCP). The 25:1 imbalance in RFC 9331 shows what happens when sender and router disagree about what a mark means.

6. **Probe for more, and yield on purpose.**
   - *Decision:* include a phase that tests for more capacity and one that leaves room for others.
   - *Trade-off:* probing causes queues and loss, while headroom costs throughput.
   - *Evidence:* CUBIC's convex region and fast convergence. BBRv3 added 15 percent headroom and a loss limit after the first version caused sustained loss in shallow buffers (RFC 9743, section 5.1.3).

7. **Optimise the first ten round trips.**
   - *Decision:* spend design effort on the initial window, on leaving slow start, and on careful reuse of old information.
   - *Trade-off:* a faster start means more risk for others on slow links.
   - *Evidence:* the 1 MB download above never leaves slow start. RFC 9959 allows a jump, but only to half the saved window, with pacing and a retreat.

8. **Handle idle and application-limited periods explicitly.**
   - *Decision:* define what happens to the window and to every estimate when the application has nothing to send.
   - *Trade-off:* discarding state makes the restart slow, while keeping it risks a burst into a changed path.
   - *Evidence:* RFC 5681, RFC 7661, RFC 9002 and the BBR draft all need separate rules for this case.

9. **Do not trust the receiver completely.**
   - *Decision:* count acknowledged bytes, not acknowledgements, and make it possible to detect false acknowledgements.
   - *Trade-off:* small amounts of extra state.
   - *Evidence:* a receiver could speed up a sender by splitting ACKs, so RFC 5681 recommends counting bytes. QUIC lets a sender skip packet numbers to catch a peer that acknowledges packets it never received (RFC 9000, section 21.4).

10. **State where your design is allowed to run.**
    - *Decision:* decide between controlled networks and the internet, and enforce the limit.
    - *Trade-off:* a controlled network permits simpler and faster designs, but traffic tends to leak out of it.
    - *Evidence:* RFC 8257 forbids DCTCP on the public internet without additional measures. RFC 8085 (section 3.1.9) asks for mechanisms at the network edge that prevent such leaks.

**Rule of thumb:** for a new protocol, start with an existing controller and precise feedback, and change the algorithm only when a measurement shows the need. The reason is the length of the RFC 9743 list: the hard part is not the formula but proving that it is safe beside others. Test it by running your protocol with CUBIC first and recording what is actually missing.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Throughput stays far below the link rate, few losses, high RTT path | The receive window or a socket buffer is smaller than the BDP | Compare the BDP with the buffers. Look for `rwnd_limited` and `sndbuf_limited` in `ss` |
| Throughput collapses with a small random loss rate, for example on radio links | Loss-based control reads radio errors as congestion | Repair loss at the link layer, or evaluate a model-based controller |
| Ping times rise by hundreds of ms during one upload | Loss-based control fills a large buffer | Use queue management at the bottleneck ([[18 - Queues, Scheduling and QoS]]) |
| High retransmission rate with Linux `bbr` | Several flows of the first BBR version share a shallow buffer | Use CUBIC, or a tested BBRv3 build, and measure loss |
| A flow leaves slow start early and then grows slowly | Jitter triggered HyStart | Check the `TCPHystart*` counters, and compare results on a path without jitter |
| Every burst after a pause is slow | The window was reduced after idle | See `tcp_slow_start_after_idle`, and use pacing before you turn it off |
| A burst after a pause causes loss | The window was kept after idle, without pacing | Pace, or limit the burst to the initial window |
| DCTCP flows starve normal TCP, or the reverse | Both share one queue with a low marking threshold | Separate them by DSCP and queue |
| `ss` shows `dctcp:fallback_mode` | ECN was not negotiated on the connection | Enable ECN on both hosts and along the path |
| One user gets most of the capacity | Many parallel connections | Share one controller across them, or use per-host fairness at the bottleneck |

## Debugging

Ask first **what limits the sender**. It is often not congestion control at all.

| Limited by | How to see it with `ss -ti` |
|---|---|
| Application | `app_limited` is shown, and `notsent` is close to 0 |
| Receiver | `rwnd_limited` has a high percentage |
| Send buffer | `sndbuf_limited` has a high percentage |
| Congestion window | `unacked` is close to `cwnd`, and none of the above applies |
| Pacing | `delivery_rate` is close to `pacing_rate` |

More fields for this topic: `cwnd` and `ssthresh` in segments, `rtt` (smoothed value and variation, in ms), `minrtt`, `retrans`, `lost`, `delivered_ce` for marked segments, `bbr:(...)` with the current model and gains, and `dctcp:(...)` with alpha on a scale of 0 to 1024. The difference between `rtt` and `minrtt` is a rough estimate of the queueing delay.

Useful host-wide counters, shown by `nstat -az`:

| Counter | Meaning |
|---|---|
| `TcpRetransSegs` | Retransmitted segments |
| `TcpExtTCPTimeouts` | Retransmission timer expiries, the most expensive kind of loss recovery |
| `TcpExtTCPHystartTrainDetect`, `TcpExtTCPHystartDelayDetect` | Slow starts ended by HyStart, by detection method |
| `TcpExtTCPDelivered`, `TcpExtTCPDeliveredCE` | Delivered segments, and those reported as ECN-marked |

Settings that change the behaviour, with the documented or usual defaults:

```properties
net.ipv4.tcp_congestion_control = cubic
net.ipv4.tcp_ecn = 2
net.ipv4.tcp_slow_start_after_idle = 1
net.ipv4.tcp_pacing_ss_ratio = 200
net.ipv4.tcp_pacing_ca_ratio = 120
net.ipv4.tcp_no_metrics_save = 0
```

`tcp_congestion_control` is set at kernel build time, so a distribution may ship another value. An application can choose per socket with the `TCP_CONGESTION` option, and a route can fix it with `ip route ... congctl`. The value 2 for `tcp_ecn` means that ECN is accepted but not requested. The value 0 for `tcp_no_metrics_save` means that Linux remembers metrics from closed connections, so a repeated test to the same host may not start like the first one.

Over time, a plot of cwnd and RTT shows the algorithm clearly: a sawtooth is Reno, a flattened curve with a steep end is CUBIC, and regular short dips about every 10 seconds are BBR's ProbeRTT. [[36 - Measuring and Debugging Networks]] explains how to collect the data and how to emulate paths.

### Where standards and implementations differ

Linux means v7.4 throughout.

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| ECN reaction in BBR | A CE mark MUST cause essentially the same reaction as a single dropped packet (RFC 3168, section 5), unless an Experimental RFC says otherwise (RFC 8311, section 4.1). The BBR draft also requires it. | `tcp_output.c` marks data as ECN-capable for any controller once ECN is negotiated. `tcp_bbr.c` never uses the marks. | Do not use Linux `bbr` with ECN. The flow gets marks instead of drops and does not slow down, which can harm other flows. |
| BBR version | The current draft specifies BBRv3 (draft-ietf-ccwg-bbr-07, November 2026). It is not a standard. | `tcp_bbr.c` is the first version, without a loss limit or headroom | Results published for "BBR" may not apply to your kernel |
| Leaving slow start | CUBIC SHOULD use HyStart++ (RFC 9438, section 4.10) | `tcp_cubic.c` uses the older HyStart, with ACK train and delay detection and no confirmation phase | Jitter can end slow start too early, with no way back |
| Initial window | 3 segments for a segment size of 1460 bytes (RFC 5681, section 3.1). RFC 6928 allows 10, but is Experimental. | 10 (`TCP_INIT_CWND` in `include/net/tcp.h`) | The common practice follows the experimental document |
| Growth in slow start | At most one segment size per ACK (RFC 5681, section 3.1) | `tcp_slow_start()` adds all segments acknowledged, without a cap per ACK | Growth does not suffer when one ACK covers many segments, but bursts can be larger. RFC 9406 permits this only for paced senders. |
| Reno estimate in CUBIC | Raise the increase to 1 once W_est reaches the earlier window (SHOULD, RFC 9438, section 4.3) | `tcp_cubic.c` always uses one step per 1.875 windows acknowledged, which is 0.533 | Slightly less aggressive than the RFC on small paths |
| Base for the decrease | Data in flight (RFC 5681 and RFC 9438, section 4.6). Using cwnd is accepted if cwnd cannot grow while unused. | Reno and CUBIC use cwnd, and growth stops when the flow is not limited by cwnd | Within the RFC 9438 exception |
| Smallest window after ECN marks | CUBIC must go down to 1 segment and then slow down further with a timer (RFC 9438, section 4.6) | `cubictcp_recalc_ssthresh()` never returns less than 2 | With very many flows on a slow link, marks alone cannot slow Linux senders enough |
| Restart after idle | At most the restart window after one retransmission timeout (SHOULD, RFC 5681, section 4.1) | `tcp_cwnd_restart()` halves cwnd once for each timeout period that passed, down to the initial window. Controllers with their own control function, such as BBR, skip it. | After a short pause, a burst larger than the RFC allows is possible |

One difference is inside Linux itself. The help text in `net/ipv4/Kconfig` says that BBR requires the `fq` packet scheduler. The code falls back to a timer inside TCP when `fq` is missing, at a higher CPU cost.

## Checklist

- [ ] I can say which device is protected by flow control and which by congestion control.
- [ ] I know the BDP of the paths my protocol must support, and my buffers allow it.
- [ ] My receiver reports loss precisely and reports ECN marks as counts, not as one flag.
- [ ] My sender reacts to loss, reacts to marks if it sets an ECN-capable codepoint, and backs off exponentially when feedback stops.
- [ ] My sender paces, or limits bursts to the initial window.
- [ ] The window does not grow while the application is the limit, and I defined what happens after idle.
- [ ] Redundant packets and retransmissions count against the congestion limit.
- [ ] Parallel connections to one destination do not multiply my share by accident.
- [ ] I tested against CUBIC and Reno flows, with small and large tail-drop buffers, with queue management, and with changing delay.
- [ ] I do not set ECT(1) unless I meet the requirements of RFC 9331, section 4.3.
- [ ] The controller can be replaced or switched off without a change to the wire format.

## Try it yourself

1. **See three signatures.** Connect two network namespaces and use `netem` and a rate limit to create a path of 50 Mbit/s and 40 ms. Goal: record cwnd and RTT over time for `reno`, `cubic` and `bbr`, and recognise each one by its shape.
2. **Change only the buffer.** Repeat one CUBIC transfer with a bottleneck buffer of 0.1, 1 and 10 BDP. Goal: predict throughput and RTT from the table in this file first, and then explain any difference.
3. **Test coexistence.** Run one CUBIC flow and one BBR flow through the same bottleneck, once with a shallow and once with a deep buffer. Goal: find out which flow wins in each case, and relate it to the signal each one uses.
4. **Add random loss.** Set 0.1 percent random loss with no congestion. Goal: compare the average window of a Reno flow with 1.2 / sqrt(p).

## Sources

Standards and other RFCs (status checked in the RFC index; errata checked on 2026-12-24 for RFC 3168, 5681, 8257, 9002, 9331, 9406, 9438, 9743 and 9937):

- RFC 896, Congestion Control in IP/TCP Internetworks, and RFC 2914 (BCP 41), Congestion Control Principles.
- RFC 3168, The Addition of Explicit Congestion Notification (ECN) to IP, updated by RFC 8311, Relaxing Restrictions on ECN Experimentation, and RFC 9768, More Accurate ECN Feedback in TCP.
- RFC 3649, HighSpeed TCP for Large Congestion Windows (Experimental), used for the Reno response function.
- RFC 5681, TCP Congestion Control, updated by RFC 9438, and RFC 6582, The NewReno Modification to TCP's Fast Recovery Algorithm.
- RFC 6817, Low Extra Delay Background Transport (LEDBAT) (Experimental).
- RFC 6928, Increasing TCP's Initial Window (Experimental), and RFC 7661, Updating TCP to Support Rate-Limited Traffic (Experimental).
- RFC 8085 (BCP 145), UDP Usage Guidelines.
- RFC 8257, Data Center TCP (Informational), with errata report 6697.
- RFC 8511, TCP Alternative Backoff with ECN (Experimental).
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport, and RFC 9002, QUIC Loss Detection and Congestion Control.
- RFC 9330 (Informational), RFC 9331 and RFC 9332 (Experimental), the L4S architecture, ECN protocol and dual-queue coupled queue management.
- RFC 9406, HyStart++: Modified Slow Start for TCP.
- RFC 9438, CUBIC for Fast and Long-Distance Networks, which replaced RFC 8312, with errata report 9186.
- RFC 9743 (BCP 133), Specifying New Congestion Control Algorithms, which replaced RFC 5033.
- RFC 9937, Proportional Rate Reduction, which replaced RFC 6937.
- RFC 9959, Careful Resume: Convergence of Congestion Control from Retained State.

Internet-Drafts (work in progress, not standards):

- draft-ietf-ccwg-bbr-07, BBR Congestion Control, 2 November 2026, read 2026-12-24.
- draft-briscoe-iccrg-prague-congestion-control-04, Prague Congestion Control, July 2024, expired 25 January 2025, read 2026-12-24.

Implementation:

- Linux v7.4 `net/ipv4/tcp_cong.c`, `net/ipv4/tcp_cubic.c`, `net/ipv4/tcp_bbr.c`, `net/ipv4/tcp_dctcp.c`, `net/ipv4/tcp_vegas.c`, `net/ipv4/tcp_input.c`, `net/ipv4/tcp_output.c`, `net/ipv4/Kconfig`, `net/ipv4/proc.c`, `net/sched/sch_fq.c`, `net/sched/sch_dualpi2.c`, `net/core/sock.c`, `include/net/tcp.h`, `Documentation/networking/ip-sysctl.rst`.
- iproute2 v7.4.0 `misc/ss.c`, `man/man8/ip-route.8.in`.

History:

- Van Jacobson and Michael Karels, "Congestion Avoidance and Control", 1988 (revised version from the Lawrence Berkeley National Laboratory site), read 2026-12-24.

## Self-check questions

1. A path has 1 Gbit/s and a minimum RTT of 20 ms. How large is the BDP, and what happens if the window is twice that and the buffer is large?
2. Why does a sender reset its window almost to zero after a timeout, but only reduce it by a factor after loss found through ACKs?
3. Two flows both use additive increase and multiplicative decrease. Which of the two steps makes them fair?
4. Why is CUBIC's growth based on time, and what does this change for flows with different RTTs?
5. Why can BBR not measure its two main values at the same moment?
6. DCTCP has alpha = 0.2 and a window of 200 segments, and marks arrive. What is the new window? What would Reno do?
7. Why may a sender not set ECT(1) just to get into the shorter queue?
8. Your protocol sends 20 percent extra packets for forward error correction and raises this to 40 percent when loss increases. What is wrong, and how do you fix it?

> [!success]- Answers
> 1. 1,000,000,000 x 0.020 / 8 = 2,500,000 bytes. The extra 2,500,000 bytes sit in the queue, so the RTT doubles to 40 ms and the throughput stays the same.
> 2. After a timeout there is no feedback, so the sender knows nothing about the path and has lost its ACK clock. ACK-based detection shows that packets still arrive, so a smaller step is enough.
> 3. The multiplicative decrease. It shrinks the difference between the flows, while the additive increase leaves the difference unchanged.
> 4. On fast, long paths, growth per round trip is too slow. With growth by time, flows with different RTTs reach similar windows, so the throughput ratio is only linear in the RTT ratio.
> 5. Measuring the maximum bandwidth needs a full pipe, which tends to create a queue. Measuring the minimum RTT needs an empty queue.
> 6. 200 x (1 - 0.2 / 2) = 180. Reno would go to 100.
> 7. ECT(1) promises the scalable reaction and the other requirements of RFC 9331. A sender that reacts differently damages the short queue for everyone or takes an unfair share.
> 8. The total rate rises just when the network is congested, which is the pattern RFC 2914 warns about. Put the redundancy inside the congestion-controlled rate, so that more protection means less application data and not more packets.

**Next:** [[23 - SCTP, MPTCP and Other Transports]]
