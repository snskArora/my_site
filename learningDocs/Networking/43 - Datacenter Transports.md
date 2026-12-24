#networking #l4

# Datacenter Transports

> [!abstract] What you will learn
> - What a datacenter asks of a transport protocol, and which of those demands ordinary TCP cannot meet.
> - How delay became a usable congestion signal (TIMELY, Swift), and why Swift dropped its predecessor's main idea.
> - What a sender can do when switches write exact load data into packets (HPCC).
> - How receiver-driven designs work (pHost, NDP, Homa, ExpressPass), how each handles the first round trip, and what they assume about the network.
> - Why RDMA over Ethernet leaned on a lossless network, and how IRN, Falcon and Ultra Ethernet remove that need.
> - What AWS (SRD) and Google (Pony Express, PLB) chose for networks they actually run.
> - Why sending packets over many paths forces decisions about ordering, loss detection and the application interface.
> - A comparison of all these designs, and the lessons to take into your own protocol.

## Summary

A datacenter transport has unusual freedom. One organisation owns both ends and every switch between them, the round trip is measured in microseconds, and the topology is known. In return the demands are harsh. Thousands of short requests must finish quickly even at the 99th percentile, while bulk transfers use the same links.

[[42 - Datacenter Networks]] covers the fabric, incast, priority flow control and the basics of DCTCP and DCQCN. [[25 - Congestion Control]] covers congestion control in general, including DCTCP's arithmetic. This file looks at the transports designed after DCTCP. They differ mainly in five decisions:

| Decision | Options | Examples |
|---|---|---|
| Who decides when data is sent? | The sender, from feedback | TIMELY, Swift, HPCC, DCQCN, SRD |
| | The receiver, by granting permission | pHost, NDP, Homa, ExpressPass |
| What is the signal? | ECN marks, delay, exact switch data, trimmed headers, or dropped credits | One or two per design |
| What happens in the first round trip? | Send blindly, or wait for permission | Homa sends, ExpressPass asks |
| How many paths does one transfer use? | One, one at a time with changes, or many at once | TCP, PLB, SRD |
| What does the application see? | A byte stream, messages, or memory operations | TCP, Homa, RDMA |

The decisions depend on each other. Using many paths at once causes reordering. Reordering makes "a later packet arrived" useless as a sign of loss. That calls for another loss signal, and for an interface that does not promise byte order. Most of this file is about following such chains.

Two warnings before the details. First, almost nothing here is an IETF standard. The authority for each design is the paper or specification that defines it, named in Sources. Second, every performance figure below is the authors' own, from their own test or simulation, and usually against a baseline they chose. Read the figures as evidence that an idea can work, not as a ranking.

## What a datacenter asks of a transport

| Requirement | Why it matters | Where ordinary TCP falls short |
|---|---|---|
| Low **tail latency** (the slowest 1% or 0.1% of operations) | A request that fans out to many servers waits for the slowest one | Queues built by large flows delay small ones; a lost last packet waits for a timer in milliseconds |
| Short flows finish in about one round trip | Most messages are small | A handshake and slow start cost several round trips |
| Survive **incast** (many senders, one receiver) | Fan-out makes replies arrive together | The burst is over before feedback returns |
| High fan-in | Hundreds or thousands of flows may share one receiver link | A window cannot go below one packet |
| Use all parallel paths | Fabrics get capacity from many equal links | In-order delivery ties a flow to one path |
| Little CPU and little state | CPU is what the operator sells; NIC memory is small | State per connection, and processing per packet |

**The sub-packet problem.** The requirement about fan-in is easy to miss. The **bandwidth-delay product** (BDP, link rate multiplied by round-trip time) is the amount of data that fills the path. At 100 Gbit/s and 10 µs it is 125,000 bytes, about 83 full-size Ethernet packets. If 400 flows share that link, each one's fair share is a fifth of a packet per round trip. A window with a minimum of one packet cannot express that. The queue then stands permanently, however clever the algorithm is. Swift solves it by pacing below one packet per round trip. Receiver-driven designs solve it because the receiver simply does not grant everyone at once.

**Size matters more than fairness.** Internet congestion control aims at roughly equal shares. Inside one organisation the goal is often to finish work early. Scheduling theory has a strong answer for that: **SRPT** (shortest remaining processing time first) always serves the transfer with the least left to send. Several designs below approximate it. The price is that the transport must know the message size, and a policy that favours small requests may be wrong when tenants compete. The Swift paper makes exactly this objection: one tenant's large request may matter more than another tenant's small one.

## Delay as the signal

Delay has a bad reputation on the internet, for reasons given in [[25 - Congestion Control]]: it loses against loss-based flows, and the base round-trip time is hard to know. Neither problem is fatal in a datacenter. The operator can separate traffic classes, and distances are short and known. What remained was measurement. A queue of one 1500-byte packet at 10 Gbit/s is 1.2 µs, and operating-system noise is far larger than that.

### TIMELY (Google, SIGCOMM 2015)

TIMELY showed that network cards with hardware timestamps make round-trip time (RTT) precise enough. The paper's argument for delay over ECN is worth remembering: a mark is one bit saying that *one* queue crossed *one* threshold. RTT is a number that sums the queueing over the whole path.

TIMELY controls a rate, not a window. It reacts to the **gradient**, meaning whether the RTT is rising or falling:

```text
if rtt < T_low:       rate = rate + delta
else if rtt > T_high: rate = rate * (1 - beta * (1 - T_high / rtt))
else if gradient <= 0: rate = rate + N * delta        (N = 5 after five such events, else 1)
else:                 rate = rate * (1 - beta * gradient)
```

The gradient is the smoothed change in RTT divided by the minimum RTT. The idea is to act when a queue *starts* to grow, before a standing queue exists.

The weakness is visible in the rules. A gradient of zero means that the queue is not changing. It does not say that the queue is short. The paper acknowledges this and adds `T_high` as a guard. There is also a measurement cost. RTT includes the reverse path, so acknowledgements delayed by other traffic look like forward congestion. The paper's remedy is to send acknowledgements at higher priority.

### Swift (Google, SIGCOMM 2020)

Swift is TIMELY after five years of production experience, and the main change is a simplification. It drops the gradient and compares delay with a **target delay**:

```text
on ACK:
  if delay < target:  cwnd grows by ai in total per RTT
  else, at most once per RTT:
                      cwnd = cwnd * max(1 - beta * (delay - target) / delay,  1 - max_mdf)
```

`ai` is the additive increment, `beta` the decrease factor, and `max_mdf` the largest allowed decrease. Four further decisions matter to a designer:

1. **Split the delay by cause.** Timestamps at the network card and in the software separate time in the fabric from time in the hosts. Swift keeps two windows, one for each, and uses the smaller. The paper says that the authors first underestimated congestion in the hosts, and that separating the two improved the tail latency of most applications by a factor of two.
2. **Let the target depend on the path.** The target is a base value, plus an amount per hop, plus an amount that grows as the window shrinks. Hops are counted from the IP TTL (time to live) that the receiver sees and echoes back. The last term exists because queueing by chance collisions grows with the number of flows.
3. **Allow less than one packet.** The window may fall to 0.001 packets. Below 1, the sender turns the window into a pause of RTT / cwnd between packets. Above 1 it relies on ACK clocking, because pacing every packet cost CPU without improving results.
4. **Put loss recovery second.** Loss is rare when the delay is held down, so a selective-acknowledgement bitmap and a timer were enough.

The paper reports loss at least 10 times lower than with a DCTCP-style protocol, and stable behaviour in incasts of about ten thousand flows. Swift does not share queues freely with other traffic: it gets its own set of switch queues with a guaranteed share.

> [!tip] Rule of thumb: look for a signal the switch cannot get wrong
> Swift's authors report that delay targets on hosts were easier to keep correct than ECN thresholds across several switch generations. A threshold in bytes means something different at each link speed. To test your own design, list each switch setting it needs and ask what happens if one switch out of a thousand has the wrong value.

## Asking the switch: HPCC and in-band telemetry

ECN gives one bit and delay gives one number. **In-band telemetry** goes further: each switch writes its own measurements into the packet as it passes. The IETF's general form is IOAM (In Situ Operations, Administration, and Maintenance), whose data fields are in RFC 9197. HPCC uses the switch vendors' feature of this type, known as INT (in-network telemetry).

**HPCC** (High Precision Congestion Control, Alibaba and others, SIGCOMM 2019) has each switch add a timestamp, the queue length, a count of bytes sent, and the link speed for the output port. The receiver copies all this into the acknowledgement. The sender can then calculate how full each link is:

```text
U = qlen / (B * T) + txRate / B        B = link rate, T = base RTT
```

`U` is the data in flight on that link, as a fraction of what the link can hold without a queue. The sender takes the most loaded link. If `U` is at or above 0.95, it sets its window so that `U` moves back to 0.95. If `U` is lower, it first tries a few small additive steps and then uses the same formula to grow:

```text
W = Wc / (U / 0.95) + W_AI             Wc = reference window, W_AI = a small constant for fairness
```

Two details carry most of the value.

- **React to every ACK without reacting twice.** Several ACKs describe the same queue. If each one cut the window, the sender would cut far too much. HPCC calculates each new window from the *reference* window `Wc`, which is updated only once per round trip. So the reaction is immediate, but it does not accumulate.
- **Limit bytes in flight, not only the rate.** When congestion delays the feedback, a sender that controls only a rate keeps sending. A sender with a window stops.

The cost is 42 bytes for a path of 5 hops, which the paper counts as 4.2% of a 1 KB packet. The larger cost is dependence: every switch that can be a bottleneck must support the feature in a compatible way. Aiming at 95% also gives away 5% of the capacity on purpose, in exchange for almost empty queues.

## Letting the receiver decide

Most datacenter congestion occurs at the last link, from the leaf switch to the receiver ([[42 - Datacenter Networks]] explains why). The receiver knows who wants to send to it, how much, and how fast its own link is. A sender knows none of that. So let the receiver hand out permission:

```mermaid
sequenceDiagram
  participant S as Sender
  participant R as Receiver
  S->>R: "First data, or a request to send (says how much is waiting)"
  Note over R: "Chooses which sender goes next"
  R->>S: "Permission for some bytes"
  S->>R: "Exactly that much data"
  R->>S: "More permission, paced to the receiver's link rate"
  S->>R: "Data arrives at the rate the link can carry"
```

Permission has a different name in each paper: token, pull, grant or credit. The common difficulty is that permission takes a round trip to arrive. Each design makes a different choice about that first round trip.

### pHost (CoNEXT 2015)

A sender announces a flow with a request packet. The receiver sends one **token** per packet time, and each token allows one packet. Three mechanisms repair the weaknesses of this simple scheme:

- **Free tokens.** Each new flow starts with a small budget, so short flows need not wait.
- **Expiry.** A token is valid for only 1.5 packet times. An old token used late would arrive at a moment that the receiver has already given to someone else.
- **Downgrading.** If a sender leaves about one BDP of tokens unused, the receiver ignores it for a while (three round trips by default).

The switches need only a few priority levels and packet spraying. The evaluation is a simulation. Loss recovery comes almost for free: a token names a packet, so the receiver just issues the token again.

### NDP (SIGCOMM 2017)

NDP changes the switch as well. Its senders transmit a full window at line rate immediately, without a handshake, and spread the packets over all paths. The switch keeps a very short data queue of eight packets. When that is full, the switch removes the payload and forwards the header in a priority queue. This is **packet trimming**.

The receiver therefore learns exactly what was sent, whatever the order of arrival. For each header it sends a NACK (negative acknowledgement, "this one did not arrive"). For each header or packet it queues a **PULL**. PULLs leave at the speed at which the receiver's link can take the resulting data. Each PULL carries a counter, not a simple "send one more". If one PULL is late, the next has a counter that is two higher, and the sender transmits two packets. That makes the permission robust to reordering and loss.

Because nothing is lost silently, NDP needs no congestion window at all in a fully provisioned Clos fabric. The paper is open about the boundary: with paths of unequal length, spraying uses expensive long paths, and the authors expect poor behaviour in such topologies.

### Homa (SIGCOMM 2018)

Homa adds two ideas: message sizes, and switch priorities used well.

- The unit is a **message** with a known length. Homa carries remote procedure calls (RPCs): a request message and a response message. There are no connections.
- The first part of each message, called RTTbytes (about 10 KB at 10 Gbit/s in the paper), is sent **unscheduled**, without permission. The rest is **scheduled** and needs GRANT packets.
- The receiver approximates SRPT. It grants to the messages with the fewest bytes left, and each grant names the switch priority to use. For unscheduled data the receiver tells senders in advance which message sizes map to which priority.
- **Overcommitment.** A granted sender may be busy sending to somebody else. If the receiver grants to only one sender, its link then sits idle. In the paper's simulation, one active message limited the network to about 63% load for one workload, and seven allowed 89%. So Homa grants to several at once and accepts a small queue.

That last point is the most transferable lesson of the paper. Removing all buffering also removes throughput. Homa's answer is to keep a small queue and use priorities, so that short messages do not wait in it.

**Homa/Linux.** John Ousterhout wrote a kernel module (USENIX ATC 2021). On a 40-node cluster, with all nodes on one switch, he measured 99th percentile latency for short messages 7 to 83 times lower than with TCP and DCTCP. He also found the next bottleneck: software. Spreading the protocol's work over cores cost a factor of 2 to 3 in efficiency, and he concludes that such transports belong in the network card.

**Status (checked 2026-12-24).** Homa is *not* in Linux v7.4: there is no `net/homa` directory. A reduced version has been under review on the netdev mailing list since October 2024. The latest posting found is dated 14 September 2026, and its newest changelog entry is version 20. Its cover letter says the series holds only the minimum needed to run RPCs, about 8,000 lines out of 20,000, and that its performance is "not very interesting" yet. The full module is on GitHub and is still changing. IANA has assigned it IP protocol number 146.

> [!warning] The paper and the module are not the same protocol
> The 2018 paper describes at-least-once execution without explicit acknowledgements. The current module promises at-most-once and has added acknowledgement packets to achieve it. If you copy the design, choose deliberately. See "Where standards and implementations differ" under Debugging.

### ExpressPass (SIGCOMM 2017)

ExpressPass lets the *network* enforce the permission. The receiver sends small **credit** packets, and each allows one full-size data packet. Every switch limits credits to about 5% of the link rate and drops the excess. That leaves 95% of the opposite direction, exactly the space for the data that surviving credits will trigger.

```mermaid
flowchart LR
  R1["Receiver A"] -->|"credits"| Q["Switch port: credits limited to 5%"]
  R2["Receiver B"] -->|"credits"| Q
  Q -->|"surviving credits"| S["Senders"]
  Q -.-> X["Excess credits dropped"]
  S ==>|"data takes the reverse path and fits"| Q
```

The elegant part is what gets dropped. **Losing a credit costs 84 bytes on the wire and no data.** A flow can therefore ramp up aggressively and find its share within a few round trips. The receiver measures credit loss from sequence numbers and deliberately aims at a small loss rate, so that freed capacity is noticed at once.

The costs are clear too. Data must return on exactly the path that the credits took, which needs symmetric hashing in every switch. A sender without a pending credit waits a full round trip before its first byte. And a one-packet flow wastes the other credits already on their way.

### What receiver-driven designs assume

| Assumption | If it is false |
|---|---|
| Congestion is at the receiver's link, not in the core | The receiver cannot see the queue. An oversubscribed fabric breaks the model for pHost and Homa |
| One scheduler sees all traffic for the link | Two virtual machines, or two protocols, each grant the full rate. The Homa paper names this as an open problem |
| The first round trip fits in the buffers | A large incast of unscheduled data still overflows. Homa's paper caps unscheduled bytes for incasts that the receiver itself caused |
| Senders use the permission they get | The link idles, unless there is expiry or overcommitment |

Google's Falcon paper (2025) gives the first item as its reason not to choose a receiver-driven design. Ultra Ethernet recommends running a sender-based algorithm beside its receiver-based one, for the same reason.

## RDMA transports

RDMA (remote direct memory access) lets a network card read and write another host's memory. [[20 - Kernel Bypass and Programmable Data Planes]] decodes RoCEv2, its most common form on Ethernet. Here the question is how its transport behaves.

### RoCEv2 and DCQCN

RoCEv2 took its transport from InfiniBand, whose links do not drop packets for lack of buffer. A receiver discards any packet that arrives out of order. The sender then repeats everything from the missing packet on (**go-back-N**). This needs almost no state in the card, and it is why operators wanted a lossless network.

**DCQCN** (SIGCOMM 2015) added congestion control within the limits of the hardware of that time. [[42 - Datacenter Networks]] describes the three roles. The sender's arithmetic is DCTCP's, applied to a rate and triggered by a congestion notification packet (CNP):

```text
on CNP:          target = rate;  rate = rate * (1 - alpha / 2);  alpha = (1 - g) * alpha + g
no CNP for 55 us: alpha = (1 - g) * alpha
recovery:        rate = (target + rate) / 2     five times, then target rises in small steps
```

Compare this with HPCC to see what the constraint cost. The receiver sends at most one CNP per 50 µs for each flow, because generating them was expensive. The control loop is thus slower than the network's round trip. Recovery runs on timers and byte counters that must be tuned. The HPCC authors, who ran DCQCN in production, describe the result: aggressive timers bring more pause frames, cautious ones waste bandwidth, and tuning for a new environment took months.

The paper is also explicit that DCQCN does not replace priority flow control (PFC). Flows start at line rate, so the first burst still needs it.

### IRN: is losslessness needed?

**IRN** (Improved RoCE NIC, SIGCOMM 2018) changes two things and no more:

1. **Selective retransmission.** The receiver keeps out-of-order packets. Its NACK carries the cumulative acknowledgement and the number of the packet that triggered it. The sender keeps a bitmap and repeats only what is missing.
2. **A fixed cap on data in flight**, equal to one BDP of the longest path.

The cap does two jobs. It limits queueing, and it *bounds the size of the bitmap*, which is what makes the first change affordable in hardware. The paper estimates 3 to 10% more card resources. In its simulations, IRN without PFC beat RoCE with PFC. Enabling PFC made IRN worse, because pauses spread congestion to innocent flows. This happened although 8.5% of packets were dropped in the base case.

The conclusion is a design lesson: the lossless network was needed because of the weak loss recovery, not because of RDMA.

**Falcon** (Google, SIGCOMM 2025) shows where that line of thought leads in a real card. It carries RDMA and NVMe storage commands over lossy Ethernet in hardware. It uses a variant of Swift, several paths per connection, 128-bit acknowledgement bitmaps, and a hardware version of RACK-TLP, the time-based loss detection known from TCP ([[24 - TCP Reliability and Flow Control]]). The congestion algorithm runs as software on a general-purpose processor, so that it can change without new silicon.

### Ultra Ethernet Transport

The Ultra Ethernet Consortium, an industry group under the Linux Foundation, publishes a full specification for AI and high-performance computing networks. Version 1.0 appeared in June 2025. The newest release notes found are for **1.0.3, dated 16 July 2026**. They call most changes editorial, but include corrections that conforming implementations must apply. The details below come from the full text of version 1.0.2.

Its transport, **UET**, runs over UDP destination port 4793 (registered with IANA) or, experimentally, directly over IP. It draws together most ideas in this file:

| Topic | What UET specifies |
|---|---|
| Connections | None. Short-lived packet delivery contexts are created by the first data packet, with no extra round trip |
| Delivery modes | Four: reliable unordered (RUD), reliable ordered (ROD), reliable unordered for operations that may safely repeat (RUDI), and unreliable |
| Sender control (NSCC) | A window driven by ECN *and* delay |
| Receiver control (RCCC) | Credit paced to the receiver's link rate, after an initial speculative window |
| Paths | The sender picks an **entropy value** per packet, carried in the UDP source port. Spraying is recommended for unordered traffic |
| Loss signal | Optional trimming in switches; every endpoint must accept trimmed packets |
| Security | Optional encryption and authentication that work with sprayed packets |

The way NSCC combines two signals deserves attention. It asks for ECN marks to be set when a packet *leaves* the queue. The mark then describes the queue behind the packet, which is news about the near future. Delay describes the queue that the packet itself met, which is old news.

| ECN mark | Delay | Meaning | Action |
|---|---|---|---|
| No | Below target | Not congested | Increase, more when further below target |
| No | At or above target | Was congested, is draining | Small additive increase |
| Yes | Below target | Queue is starting to build | Hold |
| Yes | At or above target | Congested | Decrease in proportion to the excess |

RUDI is a second good idea. A plain memory write gives the same result if it is applied twice. For such **idempotent** operations the receiver need not detect duplicates, so it keeps no state at all.

> [!info] Implementation status in Linux
> The Linux v7.4 tree contains no Ultra Ethernet transport or driver subsystem (searched 2026-12-24). It does contain RoCE and the driver for the AWS adapter described next.

## Two deployed designs

### AWS SRD

AWS described **SRD** (Scalable Reliable Datagram) in IEEE Micro in 2020. The paper explains why existing options were rejected. TCP takes about 25 µs at best but 50 ms or more in bad cases, because its retransmission timer must allow for operating-system delays. RoCE needed PFC, which AWS considered infeasible at its scale. Both suffer when large flows are hashed onto the same path.

SRD's decisions form a chain:

1. **Use many paths for every flow.** The sender steers packets by changing the encapsulation header that switches hash. No special switch is needed.
2. **Avoid slow paths.** SRD shares the network with ordinary traffic, so random spraying is not enough. It measures RTT per path and avoids overloaded ones. A retransmission can take a different path at once, without waiting for routing to converge.
3. **Do not restore order.** Reordering buffers in a card are expensive, and most waiting packets have nothing to do with the missing one. SRD delivers reliably but **out of order**, and leaves ordering to the layer above.
4. **Therefore, offer messages.** Out-of-order delivery is unusable for a byte stream. It is easy for messages that fit in one packet, so SRD limits the message size.
5. **Separate path congestion from destination congestion.** If RTT rises on most paths, the problem is common to all, such as incast, and the sender slows down. If it rises on one path, the sender just moves.

The paper adds a warning that applies to all spraying: it can make incast *worse*. A burst that one path would have spaced out can arrive over many paths at the same moment. The congestion controller, not the spraying, must deal with that.

Customers reach SRD in two ways. The Elastic Fabric Adapter (EFA) exposes the unordered service to high-performance libraries. **ENA Express** hides SRD under ordinary TCP and UDP and puts packets back in order at the receiver. The AWS documentation (read 2026-12-24) lists the consequences: a single flow may reach 25 Gbit/s instead of 5, tail latency falls under load, but median latency may rise by tens of microseconds when the network is quiet. It also needs a lower MTU and a path without middleboxes.

### Google Snap and Pony Express

**Snap** (SOSP 2019) is a user-space process that runs Google's host networking functions. **Pony Express** is the transport inside it, and Swift is its later congestion controller. Two decisions matter here more than the performance figures.

**Where the code lives.** The paper says that a kernel change took one to two months to deploy. As a separate user-space process, Snap can be released weekly and replaced while applications keep running. The old process hands its state to the new one. The paper reports more than three times the throughput per core of kernel TCP for RPC work. But it presents the speed of *change* as a central motive.

**How it is layered.** A lower layer delivers individual packets reliably between two engines and runs congestion control. An upper layer handles operations, reassembly and ordering. Applications submit operations and collect completions. Because the layers are separate, application connections are mapped onto network flows, and only the operations that need order pay for it.

The wire format changes often. Peers exchange the versions they support over an ordinary TCP connection and choose one that both understand. Old versions are deleted once the whole fleet has moved on. A closed fleet makes that possible. On the internet it is not ([[50 - Protocol Design - Principles]]).

## Many paths and the price of reordering

### From one path to all paths

| Strategy | Reordering | Needs | Example |
|---|---|---|---|
| One path per flow | None | Nothing | TCP over equal-cost routing (ECMP) |
| Move the flow when it suffers | Rare | A hashed field that the sender may change | PLB |
| Several flows inside one connection | Between flows | State per flow, scheduling | Falcon |
| Every packet anywhere, blindly | Constant | Tolerant receiver; works best with trimming | NDP, UET "oblivious" |
| Every packet, avoiding bad paths | Constant | The same, plus feedback per path | SRD, UET "path-aware" |

### PLB in Linux

**PLB** (Protective Load Balancing, Google, SIGCOMM 2022) is the most conservative step up from plain hashing, and together with DCTCP the only design in this file that the TCP stack of an unmodified Linux v7.4 offers. When a connection has seen several congested round trips in a row, the sender gives it a new random IPv6 flow label. Switches that include the label in their hash will probably move it to another path. PLB prefers to act when nothing is in flight, because then nothing can be reordered.

The paper reports that, across Google's datacenters, the median load imbalance on busy top-of-rack uplinks fell by 60%, packet drops by 33%, and 99th percentile latency of small RPCs by 20%. The change was about 50 lines in the kernel. An earlier experiment is just as instructive. Moving flows *blindly* after every megabyte made the balance worse. Flows on quiet links ran faster, moved more often, and so gathered on the busy links.

In Linux the settings are:

```properties
net.ipv4.tcp_plb_enabled = 0
net.ipv4.tcp_plb_cong_thresh = 128
net.ipv4.tcp_plb_idle_rehash_rounds = 3
net.ipv4.tcp_plb_rehash_rounds = 12
net.ipv4.tcp_plb_suspend_rto_sec = 60
```

These are the defaults. The threshold 128 stands for 128/256: a round trip counts as congested if at least half of its packets were marked. After 3 such rounds the path may change if nothing is in flight, and after 12 it changes anyway. After a retransmission timeout, PLB pauses for 60 to 120 seconds, so that it does not steer the flow back onto a broken path.

Three conditions must hold (**Documented**, `ip-sysctl.rst` and the source). The traffic is IPv6, the switches hash the flow label, and the congestion control module supports PLB. In v7.4 only `dctcp` calls it.

### What reordering breaks

If you send over many paths at once, check each of these:

- **Loss detection.** "Three later packets arrived" no longer means loss. Alternatives are time (RACK), an explicit statement from the switch (trimming), or a check per path.
- **State size.** The receiver must remember which packets arrived. Limit it by capping the data in flight, as IRN does.
- **Memory placement.** Each packet should carry enough information to be stored in its final position. Homa's data packets carry the offset in the message for this reason.
- **Permission messages.** Grants and pulls get reordered too. Send totals ("you may send up to byte N"), never increments ("send one more").
- **Receive offloads.** Linux merges consecutive segments (GRO) and stops merging when order breaks. The PLB paper names this CPU cost as the reason to avoid reordering for TCP.
- **Connection setup.** The first packet to arrive may not be the first one sent. NDP marks *every* packet of the first round trip as an opening packet, with its offset.

## Messages or streams

TCP offers a stream of bytes. Nearly every datacenter application then builds messages on top of it, so the transport cannot see where a message starts or ends. The consequences reach far:

| With a byte stream | With messages |
|---|---|
| A short reply waits behind a long one on the same connection | Messages are independent and can overtake |
| The transport cannot tell short work from long work | The length is known, so shortest-first scheduling is possible |
| Bytes must be delivered in order, so one path at a time | Any packet order works, so many paths at a time |
| One connection is bound to one receiving thread | Each message can go to any idle core |
| State for every peer, even when idle | State only for active messages (Homa) |

Messages also have costs. The receiver must have space for a whole message. A total size limit is usual. Applications that really produce a stream, or do not know the length in advance, fit badly. A new interface needs new application code. Homa's author suggests changing a few RPC frameworks instead of every application.

RDMA offers a third abstraction: **operations on memory**. A one-sided read involves no code on the remote application's side. Pony Express shows what software can add, such as a read that follows a pointer and saves a round trip. The paper also shows the drawback: an application cannot slow down its peers by not reading, because it is not involved. Some other limit must protect it.

QUIC is a middle way, with many independent streams in one connection ([[27 - QUIC]]). It removes blocking between streams but still orders the bytes within each.

## Comparison

| Design | Year, source | Control | Signal | First round trip | Special switch support | Paths | Unit | Status |
|---|---|---|---|---|---|---|---|---|
| DCTCP | 2010; RFC 8257 (Informational, 2017) | Sender window | Fraction of ECN marks | Initial window | ECN | One | Stream | In Linux and others |
| DCQCN | 2015 | Sender rate | ECN, as CNPs | Line rate | ECN, and PFC | One | RDMA operations | In RoCE cards |
| TIMELY | 2015 | Sender rate | RTT gradient | Rate based | None | One | Messages over RDMA | Succeeded by Swift |
| pHost | 2015 | Receiver tokens | Tokens unused | Free tokens | A few priorities, spraying | Many | Flow | Research |
| NDP | 2017 | Receiver pulls | Trimmed headers | Full window | Trimming | Many | Transfer | Research; ideas used in UET |
| ExpressPass | 2017 | Receiver credits | Credit loss | Wait for credit | Credit limiting, symmetric hashing | One, symmetric | Flow | Research |
| Homa | 2018 | Receiver grants | Known message sizes | RTTbytes | Priorities | Many | RPC messages | Linux module, under review |
| IRN | 2018 | Fixed cap, optional extra control | Loss | One BDP | None | One | RDMA operations | Research |
| HPCC | 2019 | Sender window and pacing | Exact load per link | Line rate, one BDP | Telemetry | One | RDMA operations | Implemented by Alibaba |
| Swift | 2020 | Sender window, pacing below 1 | Delay against a target | Long-lived flows | Separate queues | One at a time | Operations (Pony Express) | Production at Google |
| SRD | 2020 | Sender rate and in-flight limit | ACK timing, RTT per path | Not published | None | Many | Datagram messages | Production at AWS |
| Falcon | 2025 | Sender windows | Delay | Not covered here | None | Several flows | Transactions | Built into a 200 Gbit/s network card by Google |
| UET | 2025, 1.0.3 in 2026 | Sender window, receiver credit, or both | ECN and delay, trimming | Speculative window | ECN; trimming optional | Many, or one if ordered | Messages, RDMA operations | Consortium specification |

Read down the columns and a direction appears. Designs moved from one path to many, from ordered to unordered delivery, and from "the network must not lose packets" to "loss is cheap to repair". Two debates remain open: sender or receiver control, where UET simply specifies both, and how much to ask of switches.

## Worked examples

> [!info] How these were built
> All examples are illustrative. The arithmetic uses the formulas quoted above with invented inputs. The Homa packet was assembled offline from the header definition in the GitHub repository `PlatformLab/HomaModule` (commit e484b61, 17 December 2026); its IPv4 checksum was calculated by scapy. Nothing was sent.

### 1. When one packet per flow is too many

Link 100 Gbit/s = 12.5 GB/s, base RTT 10 µs, 400 senders, 1500-byte packets.

```text
BDP                       = 12.5e9 * 10e-6           = 125,000 bytes
one packet per sender     = 400 * 1500               = 600,000 bytes
standing queue            = 600,000 - 125,000        = 475,000 bytes
delay from that queue     = 475,000 / 12.5e9         = 38 us, almost four times the base RTT
window that just fits     = 125,000 / 600,000        = 0.208 packets
Swift's pause at that cwnd = RTT / cwnd = 10 / 0.208 = 48 us between packets
```

Check: 400 senders with one packet every 48 µs give 400 × 1500 / 48 µs = 12.5 GB/s, exactly the link rate.

### 2. Swift and TIMELY look at the same queue

Assume a Swift target of 50 µs, beta 0.8 and a largest decrease of 0.5 (illustrative values), and a window of 20 packets.

| Measured delay | Factor | New window |
|---|---|---|
| 40 µs | Below target | Grows |
| 80 µs | 1 - 0.8 × 30/80 = 0.70 | 14 |
| 200 µs | 1 - 0.8 × 150/200 = 0.40, limited to 0.50 | 10 |

Now TIMELY with a low threshold of 50 µs, a high threshold of 500 µs, beta 0.8 and a minimum RTT of 20 µs. If the smoothed RTT is rising by 4 µs per sample, the gradient is 4/20 = 0.2 and the rate falls by a factor of 1 - 0.8 × 0.2 = 0.84. If the RTT is *steady* at 300 µs, the gradient is 0 and TIMELY **increases** the rate. Swift, seeing 300 µs against a target of 50, would halve its window. That is the difference between "is the queue growing?" and "is the queue long?".

### 3. HPCC calculates the overload

Link 100 Gbit/s, T = 10 µs, so B × T = 125,000 bytes. An ACK reports a queue of 50,000 bytes and a link sending at full rate.

```text
U = 50,000 / 125,000 + 12.5e9 / 12.5e9 = 0.4 + 1.0 = 1.4
W = 125,000 / (1.4 / 0.95) + W_AI      = 84,821 bytes + W_AI
```

One acknowledgement tells the sender by how much to shrink. If a second ACK shows the same queue, the result is again 84,821 and not a further cut, because `Wc` is still 125,000. An ECN mark would only have said "too much".

The header cost for 5 hops: 2 bytes of hop count and path identifier, plus 5 × 8 bytes = 42 bytes.

### 4. The 5% in ExpressPass

A credit is a minimum-size Ethernet frame, 84 bytes with preamble and gap. It triggers at most 1538 bytes of data on the wire.

```text
credit share of the link    = 84 / (84 + 1538)          = 5.2%
time between credits, 10G   = 1622 * 8 / 10e9           = 1.30 us
best TCP payload share      = 1460 / 1622               = 90.0%
```

### 5. Homa's grants for one message

A message of 25,000 bytes, RTTbytes of 10,000, packets carrying 1,000 bytes, one sender, no competition.

| Event | Receiver has | Grant says "send up to" |
|---|---|---|
| Sender transmits bytes 0-9,999 without permission | 0 | Nothing yet |
| First packet arrives | 1,000 | 11,000 |
| Second packet arrives | 2,000 | 12,000 |
| ... | ... | ... |
| Fifteenth packet arrives | 15,000 | 25,000, the whole message |
| Packets 16 to 25 arrive | 25,000 | No more grants needed |

That is 25 data packets and 15 grants. The grant is always 10,000 bytes ahead, so an unloaded transfer never pauses. If the fourth grant is lost, the fifth still authorises everything the fourth did.

Now the risk. Suppose 40 servers reply at once at 100 Gbit/s, and each may send 40,000 bytes without permission (the module's default at the commit above). That is 1.6 MB for one port, or 128 µs of queue. Limiting the unscheduled part to 500 bytes makes it 20,000 bytes, or 1.6 µs. That is why the paper lowers the limit when a client knows that it has caused a large fan-in.

### 6. A Homa data packet, byte by byte

IPv4, no options, then a DATA packet for bytes 2,800 to 4,199 of a 10,000-byte request. Payload omitted.

```text
0x00  45 00 05 c4 00 01 40 00 40 92 b0 88 c0 00 02 0a
0x10  c0 00 02 14 c0 30 0f a0 00 00 00 00 00 00 00 10
0x20  e0 00 00 00 00 00 00 00 00 00 00 00 00 00 12 34
0x30  00 00 27 10 00 00 27 10 00 00 00 00 00 00 12 30
0x40  0f a0 00 00 00 00 00 00 00 00 0a f0
```

| Offset | Bytes | Field | Meaning |
|---|---|---|---|
| 0x02 | `05 c4` | IPv4 Total Length | 1476 = 20 + 56 + 1400 |
| 0x09 | `92` | IPv4 Protocol | 146, Homa |
| 0x14 | `c0 30` | Source port | 49200 |
| 0x16 | `0f a0` | Destination port | 4000 |
| 0x18 | `00` × 7 | Unused | Where TCP keeps its sequence number and most of its acknowledgement number |
| 0x1f | `10` | Type | DATA |
| 0x20 | `e0` | Data offset | 14 × 4 = 56 bytes, in the place where TCP has it |
| 0x21 | `00` × 7 | Unused | TCP's flags, window, checksum and urgent pointer |
| 0x28 | `00 .. 12 34` | Sender's RPC identifier | Lowest bit 0, so the sender is the client |
| 0x30 | `00 00 27 10` | Message length | 10,000 |
| 0x34 | `00 00 27 10` | Incoming | The sender will transmit all 10,000 without more grants |
| 0x38 | `00 .. 12 30`, `0f a0` | Piggybacked acknowledgement | RPC 0x1230 at server port 4000 is finished, its state can go |
| 0x42 | `00 00` | Cutoff version | Which set of priority limits the sender knows |
| 0x44 | `00` | Retransmit | First transmission |
| 0x45 | `00 00 00` | Padding | |
| 0x48 | `00 00 0a f0` | Offset | 2,800 |

Notice the 14 unused bytes. The header imitates TCP's layout so that network cards made to segment TCP will also segment Homa. That is a quarter of the 56-byte header spent on compatibility with existing hardware. Notice also what makes the packet independent: length, offset and RPC identifier are all present, so it can arrive first, last or alone.

### 7. What go-back-N costs

With a window of 120 packets and go-back-N, each loss repeats about 120 packets. With loss probability p, the useful share of transmissions is about 1 / (1 + 120 × p / (1 - p)). Selective retransmission achieves 1 - p.

| Loss | Go-back-N | Selective |
|---|---|---|
| 0.01% | 98.8% | 99.99% |
| 0.1% | 89.3% | 99.9% |
| 1% | 45.2% | 99% |

This ignores timeouts and assumes a full window and independent losses. It explains why RoCE needed a lossless network, and why a longer or faster path (a larger window) makes the problem worse.

### 8. Reordering in bytes

If the slowest path in use is 20 µs slower than the fastest, a receiver at 100 Gbit/s may take in 12.5e9 × 20e-6 = 250,000 bytes that overtook one packet. With 4,096 bytes per packet, that is about 61 packets. A rule of "three later packets means loss" would fire constantly. A bitmap of 128 packets would still be sufficient.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| Decide early whether you promise order | Order is convenient for applications, but ties you to one path or forces buffering. Without it, applications need messages or sequence numbers of their own | SRD leaves order to the layer above; UET offers both modes and recommends spraying only for unordered traffic |
| Send totals, not increments, in control messages | A few more bytes, in exchange for control packets that may be lost or reordered | NDP's pull counter, Homa's grant offset, UET's cumulative credit target |
| Make each packet self-describing | More header bytes per packet, in exchange for direct placement and parallel processing | Homa carries length and offset in every DATA packet |
| Choose a control loop for the place where congestion occurs | Receiver control is precise at the last link and blind in the core. Sender control sees the whole path, but late | Homa and pHost assume an uncongested core; UET recommends NSCC beside RCCC |
| Let something cheap be lost | You need a second kind of packet, in exchange for loss that carries information and costs little | Credits in ExpressPass (84 bytes), trimmed headers in NDP |
| Bound the data in flight, even if you also control the rate | Slightly lower peak use, in exchange for safety when feedback is late and bounded state for tracking | HPCC's window, IRN's cap of one BDP |
| Plan for less than one packet per round trip | Needs a precise timer, in exchange for stability in large incasts | Swift goes down to 0.001 packets |
| Accept a small queue and order it well | Some buffering, in exchange for full links | Homa: 63% load with one active message, 89% with seven, for one workload |
| Measure the host as well as the network | Extra timestamps in the acknowledgement, in exchange for reacting to the right cause | Swift's two windows; host queues hidden in a single RTT would slow the wrong thing |
| Repair the endpoint before demanding a perfect network | More state in the card, in exchange for freedom from PFC and its hazards | IRN's simulations; Falcon and UET follow the same line |
| Mark operations that are safe to repeat | The application must be honest about it, in exchange for a receiver with no state | UET's RUDI mode |
| Reuse the switch features that exist | You live with fields made for others, in exchange for deployment now | PLB uses the flow label, SRD its encapsulation header; NDP needed new switch behaviour and stayed research until it was standardised elsewhere |
| Keep the algorithm replaceable | An interface between policy and mechanism, in exchange for the ability to learn in production | Swift replaced TIMELY's gradient; Falcon runs its algorithm in software beside fixed hardware |

> [!warning] These freedoms end at the datacenter door
> Sending a full window blindly, trimming packets, ignoring fairness and assuming known round-trip times are safe only where one operator controls everything. RFC 8257 forbids DCTCP on the public internet without additional measures, and the Ultra Ethernet specification says trimmed packets should not leave the operator's network. If your protocol might run on both sides, treat the datacenter mode as a separate, fenced profile. [[51 - Protocol Design - Reliability, Performance and Security]] lists the obligations outside.

> [!tip] Rule of thumb: try the smallest change first
> Work through these in order: DCTCP with correct ECN thresholds, PLB, a messaging layer with several connections, and only then a new transport. The reason is deployment cost: each step touches more hosts, switches or application code than the one before. To test, replay your real message-size distribution at 50% and 80% load and compare the 99th percentile *per message size*, not the overall average.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Median latency is good, the 99th percentile is 50 ms or 200 ms | Loss of the last packet of a message, repaired by a timer | Reduce the burst; use probes or time-based loss detection; check the minimum timeout |
| Queue at one port grows with the number of senders and never drains | One packet per flow already exceeds the BDP | Pace below one packet per RTT, limit fan-in, or schedule from the receiver |
| Receiver-driven transport, link idle although senders have data | Permission given to senders that are busy elsewhere | Overcommit to several senders; let permission expire |
| Receiver-driven transport, large queues in the core | Oversubscription or a failed link that the receiver cannot see | Add a sender-side control loop; reduce the core load |
| Delay-based flow slows down although the forward path is empty | Reverse-path or host queueing is included in the RTT | Prioritise ACKs; separate host time with timestamps |
| Delay-based flow starves beside other traffic | A loss-based flow fills the same queue | Separate queues for each kind of control |
| RoCE throughput falls far more than the loss rate suggests | Go-back-N recovery | Find the lossy link; use cards with selective retransmission |
| Many retransmissions but no drops after enabling spraying | Reordering taken for loss | Time-based detection or trimming; larger reordering window |
| PLB is enabled but the counter stays at zero | IPv4 traffic, a congestion control other than DCTCP, or no sustained marking | Check each condition listed above |
| PLB counter rises but load stays uneven | Switches do not hash the flow label | Change the switch hash configuration |
| CPU load rises when paths change often | Reordering defeats receive merging | Change paths only when idle |
| Trimmed packets reach an application as broken data | An endpoint that does not know trimming | Allow trimmable DSCP values only towards endpoints that support it |
| ENA Express is enabled, latency is slightly worse at low load | Documented behaviour: tens of microseconds in the median | Use it for large flows and congested periods; measure both |

## Debugging

### An order of questions

1. **Which sizes are slow?** Record completion time by message size. Slow small messages mean queueing or timeouts. Slow large ones mean lack of bandwidth or bad paths.
2. **Where is the queue?** At the last link (incast), in the core (hash collisions, oversubscription) or in the host (CPU, PCIe, a full receive ring). The remedies have nothing in common.
3. **What does the control loop see?** Marks, delay or grants. If the signal is missing, the loop cannot work, however good its algorithm.
4. **Is it loss or reordering?** Compare retransmissions with switch and card drop counters. Retransmissions without drops suggest reordering.

### Commands and counters

| Command | What it tells you |
|---|---|
| `ss -ti` | Per connection: congestion control, RTT, window, retransmissions, and `rehash`, the number of path changes by PLB or timeouts |
| `nstat -az TcpExtTCPPLBRehash TcpExtTcpTimeoutRehash` | Path changes by PLB, and by retransmission timeout |
| `sysctl net.ipv4.tcp_available_congestion_control` | Whether `dctcp` is loaded |
| `rdma statistic show` | Counters of RDMA devices |
| `ethtool -S <interface>` | Card counters: drops, pauses, marks. The names depend on the driver |

For cards using the `mlx5` driver, the RDMA counters include `np_ecn_marked_roce_packets` (marked packets received), `np_cnp_sent` and `rp_cnp_handled`. Marks without CNPs, or CNPs sent but not handled at the other end, point to a DCQCN configuration problem.

On EC2, the `ena` driver reports `ena_srd_mode`, `ena_srd_tx_pkts`, `ena_srd_eligible_tx_pkts`, `ena_srd_rx_pkts` and `ena_srd_resource_utilization` in `ethtool -S`. If the number of eligible packets rises but the number sent over SRD does not, a requirement at the other end or on the path is not met.

[[46 - Measuring and Debugging Networks]] covers the general method and how to measure latency distributions correctly.

### Where standards and implementations differ

| Topic | What the standard or paper says | What the implementation does | What it means for you |
|---|---|---|---|
| Homa execution semantics | SIGCOMM 2018 paper, section 3: at-least-once, no explicit acknowledgements | The module (`protocol.md`, commit e484b61) ensures at-most-once, and uses ACK and NEED_ACK packets | Do not assume that a request can run twice, or that it cannot, without checking the version. Avoiding duplicates costs state on the server |
| Homa and incast | Paper, section 3.6: fewer unscheduled bytes during a self-inflicted incast | The module's README says that this is not implemented yet | A large fan-in may overflow buffers more than the paper suggests |
| Homa's unscheduled limit | Paper: enough to cover the round trip | One default of 40,000 bytes for all peers; `protocol.md` notes that a value per peer is not implemented | Tune it to your link speed and distance |
| Homa on the wire | IANA: IP protocol 146 | The module can also send Homa packets disguised as TCP segments ("TCP hijacking"), to use card offloads | Captures and firewalls may see TCP that is not TCP |
| PLB and congestion control | SIGCOMM 2022 paper: implemented with BBRv2 for TCP and with Swift for Pony Express | Linux v7.4: only `net/ipv4/tcp_dctcp.c` calls PLB, and it is off by default | With CUBIC or the in-tree BBR, enabling the sysctl changes nothing |
| Stable flow label | RFC 6437, section 3: RECOMMENDED to use the same value for all packets of a flow | PLB, and Linux after a retransmission timeout, change the label during a connection | Intended here, but it can confuse stateful devices that hash the label. See [[10 - IPv6]] |

## Checklist

- [ ] I know my message-size distribution, my fan-in and my latency target at the 99th percentile.
- [ ] I know where congestion occurs: last link, core or host.
- [ ] The design has an answer for the first round trip, and a limit on what is sent without permission.
- [ ] It remains stable when flows outnumber the packets that fit in the path.
- [ ] Data in flight has an upper bound, and so has the state for tracking it.
- [ ] Loss detection does not depend on arrival order if packets use several paths.
- [ ] Control messages carry totals and survive loss and reordering.
- [ ] Each packet can be processed without the ones before it.
- [ ] The interface says clearly what is ordered, what is reliable and what may run twice.
- [ ] Every switch feature the design needs is listed, with the effect of one wrongly configured switch.
- [ ] Traffic with other congestion control is in separate queues, or coexistence is tested.
- [ ] There is a fence that keeps the protocol inside the network it was designed for.
- [ ] The congestion algorithm can be replaced without changing the wire format.

## Try it yourself

1. **See the sub-packet regime.** Connect network namespaces so that many TCP senders share one slow, low-delay link. Raise the number of flows until each has less than one packet per round trip. Observe the queue, the RTT and the retransmissions.
2. **Turn reordering into false loss.** Between two namespaces, use `netem` to delay a random share of packets, without any loss. Observe which TCP counters change, and how throughput reacts as the extra delay grows.
3. **Watch a connection change its label.** Run a TCP connection over IPv6 between namespaces, then block all packets for some seconds. Observe the flow label in a capture before and after, and the rehash counters.
4. **Write a toy receiver-driven protocol over UDP on loopback.** One receiver, several senders, permission expressed as a total offset. Observe what happens to the receiver's queue when you grant to one sender at a time, and then to all.

## Sources

**RFCs** (status checked in the RFC index on 2026-12-24)

- RFC 8257, Data Center TCP (DCTCP): TCP Congestion Control for Data Centers (Informational)
- RFC 3168, The Addition of Explicit Congestion Notification (ECN) to IP (updated by RFC 4301, 6040, 8311 and 9768)
- RFC 6437, IPv6 Flow Label Specification
- RFC 8985, The RACK-TLP Loss Detection Algorithm for TCP
- RFC 9197, Data Fields for In Situ Operations, Administration, and Maintenance (IOAM), named only as the IETF's general form of in-band telemetry

**Papers**, each the authority for the design it defines. Unless noted, the design and the main evaluation sections were read, not every page. All measurements are the authors' own.

- R. Mittal and others, "TIMELY: RTT-based Congestion Control for the Datacenter", SIGCOMM 2015
- G. Kumar and others, "Swift: Delay is Simple and Effective for Congestion Control in the Datacenter", SIGCOMM 2020
- Y. Li and others, "HPCC: High Precision Congestion Control", SIGCOMM 2019
- P. X. Gao and others, "pHost: Distributed Near-Optimal Datacenter Transport Over Commodity Network Fabric", CoNEXT 2015
- M. Handley and others, "Re-architecting datacenter networks and stacks for low latency and high performance" (NDP), SIGCOMM 2017
- B. Montazeri and others, "Homa: A Receiver-Driven Low-Latency Transport Protocol Using Network Priorities", SIGCOMM 2018 (extended version, arXiv 1803.09615)
- J. Ousterhout, "A Linux Kernel Implementation of the Homa Transport Protocol", USENIX ATC 2021
- I. Cho, K. Jang and D. Han, "Credit-Scheduled Delay-Bounded Congestion Control for Datacenters" (ExpressPass), SIGCOMM 2017
- Y. Zhu and others, "Congestion Control for Large-Scale RDMA Deployments" (DCQCN), SIGCOMM 2015
- R. Mittal and others, "Revisiting Network Support for RDMA" (IRN), SIGCOMM 2018 (extended version, arXiv 1806.08159)
- L. Shalev and others, "A Cloud-Optimized Transport Protocol for Elastic and Scalable HPC" (SRD), IEEE Micro, 2020
- M. Marty and others, "Snap: a Microkernel Approach to Host Networking", SOSP 2019
- M. A. Qureshi and others, "PLB: Congestion Signals are Simple and Effective for Network Load Balancing", SIGCOMM 2022
- A. Singhvi and others, "Falcon: A Reliable, Low Latency Hardware Transport", SIGCOMM 2025 (introduction and first design sections)

**Specifications and registries** (read 2026-12-24)

- Ultra Ethernet Consortium, Ultra Ethernet Specification v1.0.2: the overview, transport, congestion management and trimming sections. The cover is dated 28 January 2026; the later release notes give 21 January.
- Ultra Ethernet Consortium, release notes for v1.0.3, 16 July 2026. The full text of 1.0.3 was not read.
- IANA, Service Name and Transport Protocol Port Number Registry (UDP 4793) and Assigned Internet Protocol Numbers (146)
- The InfiniBand specification, which defines the RoCEv2 transport, was not read. Statements about RoCE's behaviour come from the DCQCN, IRN and Falcon papers.

**Source code and documentation**

- Linux v7.4 `net/ipv4/tcp_plb.c`, `net/ipv4/tcp_dctcp.c`, `net/ipv4/tcp_timer.c`, `net/ipv4/proc.c`, `include/net/tcp.h`, `Documentation/networking/ip-sysctl.rst`, `drivers/infiniband/hw/mlx5/counters.c`, `drivers/net/ethernet/amazon/ena/ena_ethtool.c`
- iproute2 v7.4.0 `misc/ss.c` and `man/man8/rdma-statistic.8`
- The GitHub repository `PlatformLab/HomaModule` at commit e484b61 (17 December 2026): `README.md`, `protocol.md`, `homa_wire.h`, `homa_utils.c`
- LWN.net, copy of the posting "Begin upstreaming Homa transport protocol", 14 September 2026 (read 2026-12-24)
- AWS, Amazon EC2 User Guide, "Improve network performance between EC2 instances with ENA Express" (read 2026-12-24)

## Self-check questions

1. Why can no window-based algorithm with a minimum of one packet keep the queue short when 400 flows share a 100 Gbit/s link with a 10 µs round trip?
2. TIMELY sees a steady RTT of 300 µs. What does it do, and what would Swift do with a target of 50 µs?
3. How can HPCC react to every ACK without cutting its window several times for the same queue?
4. Why does Homa grant to several senders although the receiver's link can serve only one at a time?
5. In ExpressPass, why is it acceptable to drop credits but not data?
6. IRN limits data in flight to one BDP. Which two problems does that solve?
7. SRD sees the RTT rise on one path, and later on most paths. What does it do in each case, and why?
8. You enable PLB on a host that uses CUBIC over IPv4. What happens?

> [!success]- Answers
> 1. The path holds about 83 packets. 400 flows with one packet each put 400 in flight, so roughly 317 packets always wait in a queue. The minimum window prevents any further reduction.
> 2. The gradient is zero and 300 µs is below the high threshold of 500 µs, so TIMELY increases its rate. Swift compares the delay with the target, finds it far above, and cuts its window by the largest allowed factor.
> 3. It calculates every new window from a reference window that changes only once per round trip. Several ACKs about the same queue therefore give the same result.
> 4. A granted sender may be busy sending to someone else. With a single grant the receiver's link would then be idle. Several grants keep it busy, and priorities make sure that the shortest message still goes first.
> 5. A credit is 84 bytes on the wire and carries no data. Losing it only means "do not send now", and it tells the receiver about congestion. Losing data costs a retransmission and at least a round trip.
> 6. It reduces queueing, and it limits how many packets can arrive out of order. The bitmap that tracks them can then be small enough for a network card.
> 7. For one path it moves traffic to other paths, because the congestion is local to that path. For most paths it reduces its sending rate, because the congestion is common to all, for example incast at the destination.
> 8. Nothing. In Linux v7.4 only the DCTCP module calls PLB, and changing the flow label has no effect on IPv4 packets.

**Next:** [[44 - Container and Cloud Networking]]
