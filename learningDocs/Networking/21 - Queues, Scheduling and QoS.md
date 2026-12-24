#networking #linux #l3

# Queues, Scheduling and QoS

> [!abstract] What you will learn
> - Why queues form even on a link that is not full, where they sit between two hosts, and which one of them you can actually control.
> - What bufferbloat is, and why a bigger buffer can make a network worse.
> - How active queue management works: RED, CoDel, PIE, FQ-CoDel and CAKE, with the control laws and the default numbers.
> - What Linux queueing disciplines do, which one you get by default, and how pacing, earliest departure time and byte queue limits fit together.
> - The difference between shaping and policing, with the same burst sent through both.
> - What DSCP markings really buy you inside a network, on Wi-Fi and across the internet, and how Linux reads them.
> - How ECN marking and the L4S dual queue signal congestion without dropping packets.
> - What a protocol designer owes the queues their packets will cross.

## Summary

A queue forms whenever packets arrive at an interface faster than it can send them, even for a few microseconds. Short queues are useful: they absorb bursts and keep the link busy. Queues that never drain are harmful: they add delay to every packet and carry no extra data. The IETF text on CoDel calls these "good" queue and "bad" queue (RFC 8289 section 3).

A plain first-in, first-out queue that drops only when full lets the bad kind persist, because loss-based senders keep growing until something is dropped. When the buffer is also large, delay under load reaches hundreds of milliseconds or more. That is bufferbloat. The cure has three independent parts:

| Part | Question it answers | Examples |
|---|---|---|
| Queue management | When do we tell senders to slow down, and on which packet? | Tail drop, RED, CoDel, PIE |
| Scheduling | Which packet goes next? | FIFO, strict priority, deficit round robin, FQ |
| Rate control | How fast may this traffic leave at all? | Shaping, policing, pacing |

RFC 7567, the current IETF recommendation on queue management, says the first two are complementary and neither replaces the other (section 2.1). FQ-CoDel combines both. CAKE combines all three.

Linux puts its controllable queue in the queueing discipline (qdisc), the layer between the IP stack and the network driver. Everything below the qdisc (driver ring, hardware) and beyond the host (switches, modems, access points) is a queue too, and a clever qdisc is useless if the packets are waiting somewhere else. Most practical work on latency is about moving the queue to the place where you control it.

Quality of service (QoS) markings such as the Differentiated Services Code Point (DSCP) let packets ask for different treatment. They work inside a network whose operator configured them. Across the internet they are routinely erased or ignored, so a protocol must work correctly without them. Explicit Congestion Notification (ECN) is different: it is a two-bit signal from the queue back to the sender, and it is the basis for the newest low-latency work, L4S.

This file covers the queue side. How senders react is in [[25 - Congestion Control]]. The rest of the host path is in [[18 - The Linux Packet Path]].

## Why queues exist

### Three causes

RFC 8289 section 3 names two places where queues form: where the line rate drops from high to low, and where many links converge. A third cause is variation in the link itself, which matters most on wireless.

| Cause | Example | Lasts |
|---|---|---|
| Speed step-down | A 10 Gbit/s server sending to a client behind a 50 Mbit/s access link | As long as the sender has more in flight than the path holds |
| Convergence | Forty servers answering one client through one switch port (incast, see [[42 - Datacenter Networks]]) | Microseconds to milliseconds |
| Variable service rate | A Wi-Fi station moving away from its access point (see [[06 - Wi-Fi and Cellular Links]]) | Until the sender adapts |

### Waiting time grows without limit near full load

Random arrivals make queues even when the average load is below capacity. The simplest model from queueing theory (random independent arrivals, one server, called M/M/1) gives a mean time in the system of S / (1 - u), where S is the mean time to send one packet and u is the utilisation. For a mean packet of 1514 bytes at 1 Gbit/s, S is 12.1 microseconds.

| Utilisation | Mean time in system |
|---|---|
| 50% | 24 µs |
| 80% | 61 µs |
| 90% | 121 µs |
| 95% | 242 µs |
| 99% | 1.2 ms |

The exact numbers belong to the model, and real traffic is burstier than the model. The shape is the lesson: the last few percent of utilisation are bought with a steep increase in delay. **Rule of thumb:** if a link must have low latency and has no isolation between flows, leave headroom. Test it by plotting latency percentiles against offered load on your own link, not by assuming a fixed safe percentage.

### Standing queues come from windows, not rates

RFC 8289 section 3 has the clearest example of how a permanent queue forms. A path holds 20 packets: that is its bandwidth-delay product (BDP), the bottleneck rate multiplied by the round-trip time. A sender with a window of 25 packets keeps 25 in flight. Twenty fit in the path. The other five have nowhere to be except the queue in front of the bottleneck, and they stay there for as long as the window stays at 25.

Two conclusions matter for design:

- The sending rate is the same with a window of 20, 25 or 30. Only the delay changes. You cannot infer the sending rate from the queue length.
- The fix is fewer packets in flight, not a lower rate. This is why a congestion controller that never looks at delay cannot see the queue it is causing.

### Where the queues are

```mermaid
flowchart LR
  A["Application"] --> B["Socket send buffer"]
  B --> C["Qdisc (you control this)"]
  C --> D["Driver TX ring"]
  D --> E["NIC"]
  E --> F["Switch or router egress queues"]
  F --> G["Access link: modem, access point, base station"]
  G --> H["Receiver RX ring and backlog"]
  H --> I["Socket receive buffer"]
```

| Queue | What bounds it | Who can manage it |
|---|---|---|
| Socket send buffer | Buffer size; for TCP also the small-queue limit (below) | The application and the kernel |
| Qdisc | The qdisc's own limit and its queue management | The host administrator |
| Driver TX ring | Number of descriptors, and byte queue limits where the driver supports them | The driver |
| Switch and router egress | Shared buffer memory, configured thresholds | The network operator |
| Access link device | Whatever the vendor chose | Usually nobody you can reach |
| Receiver | See [[18 - The Linux Packet Path]] and [[19 - Sockets and IO Models]] | The receiving host |

Only the queue in front of the bottleneck grows persistently. If the bottleneck is a cable modem, tuning the qdisc on a server's 10 Gbit/s interface changes nothing about that queue. You either fix the modem or make your own device the bottleneck by shaping slightly below the modem's rate.

## Bufferbloat and why more memory does not help

Tail drop means: accept packets until the queue is full, then drop new arrivals. RFC 7567 section 2 lists four problems with it.

1. **Full queues.** Congestion is signalled only when the buffer is already full, so the buffer stays nearly full.
2. **Lock-out.** A few flows can hold all the space and keep others out.
3. **Burst damage.** A burst arriving at a full queue loses several packets at once, often from the same flow.
4. **Synchronisation.** Many flows lose packets at the same moment, back off together, then grow together.

RFC 7567 draws a counterintuitive conclusion: normally small queues can give higher throughput as well as lower delay. It says queue limits should reflect the size of the bursts to absorb, not the steady state you want.

The idea is old. RFC 970 (John Nagle, 1985) shows by argument that a datagram network with infinite storage, first-in first-out queues and a finite packet lifetime will, under overload, drop *all* packets: each one waits so long that it expires just before or just after it is forwarded. The same RFC proposes serving sources in turn instead, an early form of what became fair queueing.

The delay of a full FIFO is its size in bits divided by the drain rate. A thousand packets of 1514 bytes is 12.1 ms at 1 Gbit/s and 606 ms at 20 Mbit/s. The same configuration is harmless on one link and unusable on the other. This is why a limit in packets is a poor control and why modern algorithms measure *time*.

## Active queue management

Active queue management (AQM) means dropping or marking packets *before* the buffer is full, so senders slow down early. RFC 7567 section 4 makes seven recommendations. The ones that shape every algorithm below are: network devices SHOULD implement some AQM; it SHOULD support ECN as well as loss; it SHOULD NOT need tuning in common cases; and it SHOULD NOT assume a specific transport protocol's behaviour. The last one is good news for anyone designing a new transport.

### RED: the first attempt

Random Early Detection (RED) keeps a moving average of the queue length. Below a minimum threshold it does nothing. Between the minimum and maximum thresholds it drops or marks with a probability that rises linearly. RFC 2309 recommended it as the internet default in 1998.

It works when the parameters are right. The parameters depend on link rate, round-trip time and number of flows, and predicting them proved difficult, so RED was mostly left disabled. RFC 7567 replaced RFC 2309 and explicitly withdrew the recommendation to use RED as the default (sections 1.2 and 1.4). Linux still has it as the `red` qdisc. Threshold-based marking also remains useful in datacenters, where link rates and round-trip times are known ([[42 - Datacenter Networks]]).

### CoDel: control the time spent in the queue

CoDel (Controlled Delay, RFC 8289, Experimental) changed what is measured. Each packet is timestamped on arrival. When it leaves, the difference is its sojourn time: the delay it really suffered. Sojourn time needs no knowledge of the link rate and stays meaningful when the rate varies or when several queues share a link.

CoDel then separates good from bad queue with the *minimum* sojourn time over an interval. A burst that drains has a low minimum. A standing queue does not. The algorithm has two constants:

| Constant | Default | Reason (RFC 8289) |
|---|---|---|
| INTERVAL | 100 ms | About the largest usual round-trip time, so endpoints have time to react (section 4.2) |
| TARGET | 5 ms | 5% of INTERVAL; below this, utilisation suffered in simulations, and above it little was gained (section 4.3) |

The control law, run at dequeue:

1. If the sojourn time is below TARGET, or no more than one MTU of bytes is queued, everything is fine. Clear the state.
2. If the sojourn time has stayed at or above TARGET for a whole INTERVAL, drop (or mark) the packet at the head and enter the dropping state.
3. While in the dropping state, schedule the next drop at INTERVAL / sqrt(count) after the previous one, where count is the number of drops so far.
4. Leave the dropping state as soon as one packet's sojourn time falls below TARGET.

The square root comes from the known relationship between loss rate and throughput for TCP-like senders: spacing drops this way reduces throughput roughly linearly. If CoDel re-enters the dropping state soon after leaving it, it resumes near the previous drop rate instead of starting from one.

Two details are worth copying. Dropping from the *head* sends the loss signal sooner than dropping the newest packet, by the length of the queue (RFC 8290 section 2). And because the minimum can only change when a packet leaves, all the work happens at dequeue, with no shared state between the two ends of the queue (RFC 8289 section 3.1).

The honest cost: a lone Reno flow does lose some throughput. The formula in RFC 8289 section 3.2 gives 75% utilisation with no standing queue, 79% with a queue of 5% of the round-trip time, and 100% only with a queue of a full round-trip time. That is the worst case, a single flow whose round-trip time equals the whole INTERVAL. Flows with shorter round trips, and mixes of flows, do better.

### PIE: a probability at the front door

PIE (Proportional Integral controller Enhanced, RFC 8033, Experimental) makes its decision at *enqueue*, which suits hardware that cannot drop at dequeue. It keeps a drop probability and updates it every 15 ms:

```text
p += alpha * (current_delay - target) + beta * (current_delay - previous_delay)
```

The first term corrects a standing error. The second reacts to the trend: a queue that is above target but shrinking is treated more gently than one that is growing. The adjustment is scaled down when p is small. The defaults in RFC 8033 are a 15 ms target, a 15 ms update period and a 150 ms burst allowance during which nothing is dropped. With ECN enabled, PIE marks while p is below 10% and drops above it (section 5.1). DOCSIS cable modems have a variant, RFC 8034.

### FQ-CoDel: isolate flows, then manage each one

FQ-CoDel (RFC 8290, Experimental) hashes each packet's 5-tuple, with a random salt, into one of 1024 queues. Each queue runs its own CoDel. The scheduler is deficit round robin (DRR): each queue may send a quantum of bytes per turn, 1514 by default, so fairness is measured in bytes and not in packets.

The important addition is a two-tier list.

```mermaid
stateDiagram-v2
  Empty --> New: packet arrives
  New --> Old: queue empties or uses up its quantum
  Old --> Old: uses up its quantum
  Old --> Empty: queue empties
```

*New* queues are served before *old* ones. A flow that sends less than a quantum per round is always new, so it is served ahead of bulk flows without any marking or configuration. DNS lookups, acknowledgements, keystrokes and voice packets tend to fall in this group. Moving an emptied new queue to the end of the old list, instead of forgetting it at once, prevents such flows from starving the others (RFC 8290 section 4.2).

This is why FQ-CoDel feels better than CoDel alone: a well-behaved thin flow does not wait behind anyone's bulk transfer, whatever that transfer's congestion control does.

Its limits, from RFC 8290 section 6:

- Fairness is per flow. An application that opens 20 connections gets 20 shares.
- Several flows inside one encrypted tunnel look like one flow, so they share one queue and one share of bandwidth.
- Delay-based background transports lose their signal, because the queue they watch for no longer grows, and they end up competing as equals.

> [!warning] ECN-capable traffic that ignores marks
> CoDel in FQ-CoDel marks ECN-capable packets instead of dropping them, with no upper bound on how long it does so. A flow that sets ECN bits and ignores the marks can grow its queue up to the global packet or memory limit. RFC 7567 asks for a switch to dropping in that case. See the differences table in the Debugging section.

### CAKE: the home-gateway package

CAKE (Common Applications Kept Enhanced) is a Linux qdisc, not an IETF standard. According to its man page and source it combines:

- a shaper that works on a deficit and therefore needs no burst parameter;
- an AQM called COBALT, which joins CoDel with BLUE, a probability-based fallback for flows that do not respond;
- flow isolation with 8-way set-associative hashing, so collisions are rare;
- fairness between *hosts* first and flows second (the default is `triple-isolate`), which removes the reward for opening many connections;
- up to eight DSCP-based priority tins, three by default, each with a bandwidth threshold above which its priority is reduced;
- compensation for link-layer overhead, so shaping matches what the modem really sends.

CAKE also raises its target on slow links to at least 1.5 times the time needed to send one full-size packet. The 5 ms default is below one packet time at 1 Mbit/s, where 1500 bytes take about 12 ms. Plain `fq_codel` leaves this to you: RFC 8290 section 5.2.2 says to raise the target to at least one packet time. A `cake_mq` variant spreads the shaper over several hardware queues.

### Comparison

| Algorithm | Measures | Acts at | Isolation | Status | Main weakness |
|---|---|---|---|---|---|
| Tail drop | Queue length | Enqueue | None | Universal | Standing full queues |
| RED | Average queue length | Enqueue | None | No longer recommended as default (RFC 7567) | Needs tuning per link |
| CoDel | Minimum sojourn time | Dequeue | None | RFC 8289, Experimental | Slow to control unresponsive floods |
| PIE | Estimated delay and its trend | Enqueue | None | RFC 8033, Experimental | Single queue: thin flows still wait |
| FQ-CoDel | Sojourn time per flow queue | Dequeue | Per flow | RFC 8290, Experimental | Per-flow state; tunnels look like one flow |
| CAKE | Sojourn time per flow queue | Dequeue | Host, then flow | Linux qdisc | CPU cost of shaping at high rates |
| DualPI2 | Delay of two coupled queues | Dequeue by default | Two classes | RFC 9332, Experimental | Relies on senders marking honestly |

"Experimental" here means the IETF wants experience before it standardises, not that the code is unproven. RFC 8290 section 7 says FQ-CoDel has shipped in Linux since version 3.5 in 2012.

## Linux queueing disciplines

### What you get by default

The kernel's built-in default is `pfifo_fast`. The kernel can be built with another default, and the sysctl below changes it at run time. The systemd project ships this value in `sysctl.d/50-default.conf` (checked at tag v263), so many distributions use `fq_codel` in practice:

```properties
net.core.default_qdisc = fq_codel
```

Three rules decide what an interface really gets (kernel `Documentation/admin-guide/sysctl/net.rst` and `net/sched/sch_generic.c`):

1. A network card with several transmit queues gets `mq` as its root, with one instance of the default qdisc under each hardware queue.
2. Virtual devices such as loopback, veth, bridges, VXLAN and WireGuard get `noqueue`. Packets pass straight through to the device below. Any queueing happens at the physical interface.
3. Everything else gets the default qdisc.

Rule 1 has a consequence that surprises people. With `mq`, fairness holds only *within* each hardware queue. Two flows on different hardware queues are arbitrated by the card, and a per-interface limit does not exist.

### The common qdiscs

| Qdisc | What it does | Defaults worth knowing (v7.4) | Use it for |
|---|---|---|---|
| `pfifo_fast` | Three strict-priority FIFO bands chosen by packet priority | Each band holds `txqueuelen` packets, 1000 for Ethernet | Fast links that never queue |
| `fq` | One queue per socket, round robin, honours departure times | 10,000 packets, 100 per flow; first 10 MTUs of a flow unpaced | Servers that send a lot of TCP or QUIC |
| `fq_codel` | Flow queues with CoDel | 10,240 packets, 32 MB, 1024 queues, target 5 ms, interval 100 ms, ECN on | Routers, general hosts |
| `cake` | Shaper, FQ, AQM and tins | No rate limit until you set `bandwidth`; RTT 100 ms | Slow or shaped internet links |
| `tbf` | One token bucket | None: rate, burst and limit are required | A simple rate cap |
| `htb` | A tree of token buckets with borrowing | Unclassified traffic is *not shaped* unless `default` names a leaf class | Dividing one link between classes |
| `mq` | One child per hardware queue | Created automatically | Multi-queue cards |
| `etf` | Sends packets at an exact requested time | Drops packets whose time has passed | Time-sensitive networking |
| `dualpi2` | L4S dual queue | Target 15 ms, step 1 ms, coupling factor 2 | L4S experiments |

Two notes. First, `fq` and `fq_codel` solve different problems despite the names. `fq` is for locally generated traffic: it knows the socket and paces it, and it has no CoDel. `fq_codel` is for controlling queueing delay, including for forwarded traffic, and does not pace. Second, the HTB behaviour in the table is easy to miss: if the default class is absent or is not a leaf, the packet goes to a "direct" queue that bypasses all the limits (`htb_classify()` in `net/sched/sch_htb.c`).

### Shaping with a hierarchy

HTB gives each class a guaranteed `rate` and a maximum `ceil`, and lets a class borrow from its parent up to `ceil`. The usual pattern is HTB for the rates and an AQM qdisc in each leaf, because HTB's own leaf queue is a plain FIFO:

```bash
tc qdisc add dev eth0 root handle 1: htb default 20
tc class add dev eth0 parent 1:  classid 1:1  htb rate 95mbit
tc class add dev eth0 parent 1:1 classid 1:10 htb rate 30mbit ceil 95mbit prio 0
tc class add dev eth0 parent 1:1 classid 1:20 htb rate 65mbit ceil 95mbit prio 1
tc qdisc add dev eth0 parent 1:10 fq_codel
tc qdisc add dev eth0 parent 1:20 fq_codel
```

Class 1:10 receives nothing until a `tc filter` steers packets into it. The top rate of 95 Mbit/s for a 100 Mbit/s access link is the "make yourself the bottleneck" trick. **Rule of thumb:** start a few percent below the real rate, because your shaper and the link count overhead differently. Test by measuring ping times during a saturating transfer, and raise the rate until latency starts to climb.

You can only shape what you *send*. To manage a download, a Linux router redirects arriving packets to an `ifb` (intermediate functional block) device and shapes there, below the incoming link rate. It works indirectly: the drops make remote senders slow down, so it does not help against senders that ignore loss.

## Below the qdisc: byte queue limits

After the qdisc releases a packet, it waits in the driver's transmit ring. A ring of 1000 descriptors is a second FIFO with no management, and it can hold far more *time* than you want: with segmentation offload, one entry may be a 64 KB burst.

Byte queue limits (BQL) fix this. The driver reports bytes queued and bytes completed. The kernel keeps a limit per transmit queue and stops the queue above it, so packets wait in the qdisc instead. The limit adapts (`lib/dynamic_queue_limits.c`): if the hardware ran dry while the queue was held back by the limit, raise it; if there was always spare data over a hold period, 1000 ms by default, lower it by the smallest excess seen. The result is roughly the smallest amount of data that keeps the card busy.

BQL needs support in each driver. Check that the values under `/sys/class/net/<iface>/queues/tx-<n>/byte_queue_limits/` move under load. If `inflight` stays at zero while traffic flows, the driver does not report, and your qdisc may be managing an empty queue.

TCP has its own guard on the same problem. TCP Small Queues limits how much one socket may have waiting in the qdisc and device to about 1 ms of data at its current pacing rate, with a floor of two buffers. The cap is:

```properties
net.ipv4.tcp_limit_output_bytes = 4194304
```

A new protocol over UDP does not get this protection. It must limit its own data in the host's queues, or it will build bufferbloat inside its own machine.

## Pacing and earliest departure time

A window says how much may be in flight. It does not say *when* to send. A sender that receives one acknowledgement for 40 packets may send 40 packets back to back at line rate, and the bottleneck queue must absorb them. Pacing spreads them across the round trip.

RFC 9002 section 7.7 makes this a rule for QUIC: a sender SHOULD pace, and MUST either pace or limit bursts. It gives the formula rate = N × congestion_window / smoothed_rtt, with N slightly above 1, for example 1.25. Linux TCP uses the same shape, with N as a percentage:

```properties
net.ipv4.tcp_pacing_ss_ratio = 200
net.ipv4.tcp_pacing_ca_ratio = 120
```

These are the defaults. The first applies while the window is below half the slow-start threshold, the second after that. TCP always computes this rate, but something must enforce it (next paragraph).

Linux implements pacing as earliest departure time (EDT). Instead of asking a queue to enforce a rate, the sender writes a departure timestamp on each packet, and the `fq` qdisc holds the packet until that time. The `tc-fq` man page dates this model to Linux 4.20. The advantages are structural: any layer can push the timestamp later, one timer structure serves every flow, and no per-class token bucket is needed.

> [!warning] Without `fq`, most Linux TCP is not paced
> TCP enforces the pacing rate itself, with a timer, only when the socket asked for it: through `SO_MAX_PACING_RATE`, or through a congestion control that needs pacing, such as BBR. An ordinary CUBIC connection on an interface using `pfifo_fast` or `fq_codel` sends its window as fast as acknowledgements allow (`tcp_needs_internal_pacing()` in `include/net/tcp.h`).

An application has three ways to use this:

| Interface | What you control | Notes |
|---|---|---|
| `SO_MAX_PACING_RATE` | A rate cap per socket | Enforced by `fq`; TCP also enforces it with its own timer, UDP does not |
| `SO_TXTIME` with `SCM_TXTIME` | A departure time per message | For UDP-based protocols; honoured by `fq` and `etf` |
| A timer in user space | Everything | Portable, but costs wake-ups and is only as precise as the scheduler |

`fq` drops packets whose departure time is more than 10 seconds ahead by default, so a clock mistake shows up as loss, not as delay. The socket side is covered in [[19 - Sockets and IO Models]].

Pacing has a cost: it works against segmentation offload, which gets its efficiency from large bursts. The usual compromise is to pace *bursts* of a limited duration rather than single packets.

## Shaping versus policing

Both compare traffic with a profile, almost always a token bucket: tokens arrive at rate r, at most b of them can be stored, and a packet needs tokens equal to its size. They differ in what happens when the tokens run out. RFC 2475 section 2.3.3 defines them:

| | Shaper | Policer |
|---|---|---|
| Excess packets | Delayed in a buffer | Dropped (or re-marked) |
| Adds delay | Yes, up to its buffer | No |
| Adds loss | Only when its buffer overflows | At once |
| Needs memory | Yes | Only counters |
| Where possible | Where you send | Anywhere, including on arrival |
| In Linux | `tbf`, `htb`, `cake`, `fq maxrate` | The `police` action |

RFC 2475 notes that a policer is a shaper whose buffer is zero or a few packets. That is the whole difference, and it matters greatly to transports. A policer gives no early warning: delay stays flat while the bucket has tokens, then loss starts suddenly, often in long runs. A sender may first see a rate far above the policed rate (while the stored tokens last) and then heavy loss.

**Documented:** RFC 9002 section 7.7 tells senders to pace or limit bursts, which is also the best defence against a shallow bucket. **Rule of thumb:** when you must police, size the bucket for at least the largest burst a normal sender emits, including one segmentation-offload burst of 64 KB. Test with a single long transfer: if throughput sits far below the configured rate, the bucket is too small.

Two standard meters with three outcomes (green, yellow, red) exist for marking traffic rather than dropping it: RFC 2697 (one rate, two burst sizes) and RFC 2698 (two rates).

## DiffServ and DSCP

### The model

Differentiated Services (DiffServ, RFC 2474 and RFC 2475) puts a 6-bit code point, the DSCP, in each packet. It occupies the upper six bits of what used to be the IPv4 Type of Service byte and of the IPv6 Traffic Class. The lower two bits are the ECN field (RFC 3168).

```text
  0   1   2   3   4   5   6   7
+---+---+---+---+---+---+---+---+
|         DSCP          |  ECN  |
+---+---+---+---+---+---+---+---+
```

The code point selects a per-hop behaviour (PHB): how *this node* queues and drops the packet. Classification and policing happen at the edge of a domain, and the core only looks at six bits. No signalling, no per-flow state. The price is that nothing is promised end to end. Each network decides what a code point means to it.

RFC 2474 section 3 says a node MUST match the whole 6-bit field, must ignore the two bits below it, and SHOULD forward unknown code points as default traffic without changing them.

### Code points that matter

| Name | DSCP | Byte (ECN 00) | Intended for | Defined in |
|---|---|---|---|---|
| DF (CS0) | 0 | 0x00 | Everything else | RFC 2474 |
| LE | 1 | 0x04 | Background traffic that may be starved | RFC 8622 |
| CS1 | 8 | 0x20 | Older mark for background traffic, now ambiguous | RFC 2474, RFC 8622 |
| AF11 | 10 | 0x28 | High-throughput data | RFC 2597 |
| AF21 | 18 | 0x48 | Low-latency data | RFC 2597 |
| AF31 | 26 | 0x68 | Multimedia streaming | RFC 2597 |
| AF41 | 34 | 0x88 | Video conferencing | RFC 2597 |
| VOICE-ADMIT | 44 | 0xb0 | Voice with admission control | RFC 5865 |
| NQB | 45 | 0xb4 | Low-rate traffic that does not build queues | RFC 9956 |
| EF | 46 | 0xb8 | Voice | RFC 3246 |
| CS6 | 48 | 0xc0 | Routing protocols | RFC 2474 |

The uses come from RFC 4594 (as updated by RFC 5865 and RFC 8622), which is guidance and not a rule. The values were checked against the IANA registry (read 2026-12-24). In each Assured Forwarding class (AF), the second digit is the drop precedence: AF43 is dropped before AF41. All packets of one flow within one AF class must stay in order whatever their drop precedence (RFC 2597 section 2).

Expedited Forwarding (EF) is usually built as a strict priority queue. RFC 3246 section 2.10 then requires a limit on it, because an unlimited priority queue lets one class starve the rest. Priority does not create capacity. It moves delay onto someone else.

### NQB: a marking that is honest by design

The Non-Queue-Building PHB (RFC 9956, May 2026, Proposed Standard) is the most instructive code point for a protocol designer. It offers a separate, shallow queue with the *same* scheduling weight as default traffic. There is no priority, so there is nothing to gain by lying: a bulk flow that marks itself NQB overflows the shallow buffer and hurts itself. The sender's side of the contract is checkable from outside: over any time T the flow must send no more than R × T + MTU bytes, where R is about 1% of a typical path's capacity, given as 500 kbit/s today (section 4).

RFC 9956 calls this principle incentive alignment. It also recommends that nodes check flows and move offenders to the ordinary queue, because incentives do not stop malice or bugs.

### What happens to markings in practice

- **On the internet**, networks erase or rewrite DSCPs. RFC 9435 section 4 catalogues the observed behaviours: setting the field to zero ("bleaching"), clearing only the top three bits, or rewriting everything to one value. Clearing the top three bits turns AF11, AF21, AF31 and AF41 all into DSCP 2.
- **On Wi-Fi**, common equipment maps the top three bits of the DSCP to a Wi-Fi priority. EF then lands in the *video* class instead of voice (RFC 8325 section 2.3). RFC 8325 recommends a better table, and RFC 9956 adds NQB to it. See [[06 - Wi-Fi and Cellular Links]].
- **On Linux**, the default interpretation is older than DiffServ, as the next section shows.
- **In tunnels**, the outer header carries the marking that routers see. Whether the inner marking is copied out depends on the tunnel. See [[16 - Tunnels and Overlays]].

### How Linux reads the byte

Linux gives each packet a priority number, `skb->priority`, and qdiscs such as `pfifo_fast` map that number to a band. For IPv4 the number is derived from the DS byte in two cases: when an application sets `IP_TOS` on a socket, and when a router forwards a packet (controlled by a sysctl, on by default):

```properties
net.ipv4.ip_forward_update_priority = 1
```

The conversion table, `ip_tos2prio` in `net/ipv4/route.c`, uses only bits 1 to 4 of the byte, counting the least significant bit as 0 (mask 0x1E). That is the Type of Service layout from before DiffServ, and it ignores the three most significant bits of the DSCP. Applied to modern code points the result is close to random:

| Marking | Priority number | `pfifo_fast` band (0 is served first) |
|---|---|---|
| Unmarked, LE, CS1, CS6 | 0 | 1 |
| EF | 4 | 1, same as unmarked |
| VOICE-ADMIT, NQB | 6 | 0 |
| AF11, AF21, AF31, AF41 | 2 | 2, *behind* unmarked traffic |
| AF12, AF22, AF32, AF42 | 6 | 0 |
| AF13, AF23, AF33, AF43 | 4 | 1 |

> [!warning] Linux `pfifo_fast` does not implement DiffServ
> With `pfifo_fast` on an IPv4 router, video marked AF41 is served after unmarked traffic, and EF gets no advantage. If you need DSCP treatment, use a qdisc that reads the DSCP (`cake`) or classify explicitly with `tc` filters. Details are in the differences table in the Debugging section.

For IPv6, no code under `net/ipv6` in v7.4 calls this conversion, so the traffic class alone does not change the priority. An application can set the number directly with `SO_PRIORITY` for either version. `fq` uses the same number-to-band map, but shares bandwidth between bands by weight (9:3:1) instead of starving the lower ones. `fq_codel` ignores DSCP completely.

## ECN: signalling without loss

ECN (RFC 3168) lets a queue say "slow down" by changing two bits instead of discarding the packet.

| Bits | Name | Meaning |
|---|---|---|
| 00 | Not-ECT | The transport does not support ECN; drop to signal |
| 01 | ECT(1) | ECN-capable; since RFC 9331 it identifies L4S traffic |
| 10 | ECT(0) | ECN-capable, classic behaviour |
| 11 | CE | Congestion Experienced: set by a queue |

The path of a mark is: the sender sets ECT, an AQM turns it into CE instead of dropping, the receiver sees CE and reports it to the sender in the transport protocol, the sender reduces. The network layer carries the mark in one direction only. **The return path is your protocol's job.** TCP's original feedback could report only one mark per round trip. RFC 9768 (April 2026) defines the more accurate version, AccECN. QUIC reports counts from the start ([[27 - QUIC]]).

Linux accepts ECN when the peer asks for it but does not ask by default:

```properties
net.ipv4.tcp_ecn = 2
```

ECN avoids retransmissions and the delay they cause. It does not replace dropping. RFC 3168 section 7 and RFC 7567 section 4.2.1 both want a queue to go back to dropping when the marking rate stays high, because a broken or hostile sender can ignore marks.

## L4S: two queues, one bottleneck

Even with a good AQM, classic congestion control needs a queue of several milliseconds, because senders cut their window by a large step and need a buffer to ride through it. RFC 9330 reports 5 to 20 ms of average queueing delay for classic congestion control with state-of-the-art AQMs, and about 1 to 2 ms at the 99th percentile for L4S in the same kind of test (section 1).

L4S (Low Latency, Low Loss, and Scalable Throughput) changes both ends. Senders use a *scalable* congestion control that receives about two marks per round trip at any speed and makes small adjustments. The network marks early, at about 1 ms, and without smoothing. The two kinds of traffic cannot share a queue fairly, so RFC 9332 defines a coupled pair:

```mermaid
flowchart LR
  I["Arriving packets"] --> K{"ECN field?"}
  K -->|"ECT(1) or CE"| L["L queue: shallow, marked early"]
  K -->|"ECT(0) or Not-ECT"| C["C queue: classic, deeper"]
  C -->|"base probability p'"| B["Base AQM"]
  B -->|"drop or mark with p' squared"| C
  B -->|"mark with at least k times p'"| L
  L --> S["Scheduler: L first, with a bound"]
  C --> S
  S --> O["Link"]
```

- Classic traffic is dropped or marked with probability p_C = (p')².
- L4S traffic is marked with at least p_CL = k × p', with k = 2 recommended.

The square is the clever part. A classic sender's window shrinks with the square root of the loss probability, and a scalable sender's window shrinks with the probability itself. Squaring one side cancels the difference, so both kinds of flow get about the same rate with no per-flow state in the router. The priority for the L queue is then safe, because the coupling makes L4S senders leave room for classic ones. The scheduler still bounds that priority so that classic traffic cannot starve (RFC 9332 section 2.5.1).

The three core documents are RFC 9330 (Informational) and RFC 9331 and RFC 9332 (both Experimental). A sender may set ECT(1) only if it meets the "Prague requirements" in RFC 9331 section 4. Linux v7.4 ships the queue as `dualpi2`, but `net/ipv4` contains no Prague congestion control, so the sender side must come from elsewhere. `fq_codel` can also mark L4S packets early: set `ce_threshold`, and limit it to ECT(1) and CE with `ce_threshold_selector 0x1/0x1`. The known risk is an older single-queue AQM that marks ECT(1) as if it were ECT(0): the L4S sender then reduces too little and takes capacity from classic flows in that queue. RFC 9331 section 4.3 makes the sender responsible for detecting this and falling back.

L4S (ECT(1), adaptive senders) and NQB (DSCP 45, slow senders) are complementary. An L4S queue may also accept NQB traffic (RFC 9332 section 2.3).

## Worked examples

> [!info] How these examples were built
> The numbers are illustrative. Header bytes were generated offline with scapy, and timings were calculated with a short Python script from the formulas in the cited RFCs. Nothing was sent or measured.

### 1. A thin flow behind a bulk transfer

A 10 Mbit/s uplink carries one bulk upload. A DNS query arrives. One 1514-byte frame takes 1514 × 8 / 10,000,000 = 1.21 ms to send.

| Queue | What the query waits for | Delay before it is sent |
|---|---|---|
| FIFO holding 1000 packets | All 1000 | 1000 × 1.21 = 1211 ms |
| Single queue with CoDel, settled at its target | About 5 ms of queue | about 5 ms |
| `fq_codel` | At most the frame already being sent, since the query's queue is on the "new" list | up to 1.21 ms |
| `fq_codel` above a driver ring holding one 64 KB burst | The whole burst: 65,536 × 8 / 10,000,000 | about 52 ms |

The last line is why byte queue limits and splitting large offloaded bursts matter. The qdisc made the right decision, but too late.

### 2. The CoDel drop schedule

The queue has been above 5 ms for a full 100 ms interval, and an unresponsive sender keeps it there. Each gap is 100 / sqrt(count).

| Drop number | Gap since previous | Time since first drop |
|---|---|---|
| 1 | - | 0 ms |
| 2 | 100 / sqrt(1) = 100.0 ms | 100.0 ms |
| 3 | 100 / sqrt(2) = 70.7 ms | 170.7 ms |
| 4 | 100 / sqrt(3) = 57.7 ms | 228.4 ms |
| 5 | 100 / sqrt(4) = 50.0 ms | 278.4 ms |
| 10 | 100 / sqrt(9) = 33.3 ms | 470.5 ms |

After one second there have been 33 drops. For one TCP flow, the first drop is normally enough. For a 1000 packet-per-second flood it is about 3%, so the queue keeps growing. CoDel is gentle by design. That is why it is combined with flow isolation (FQ-CoDel) or a probability-based fallback (COBALT).

### 3. The same burst through a policer and a shaper

Twenty frames of 1514 bytes arrive back to back at 1 Gbit/s. The profile is 10 Mbit/s with a bucket of 15,140 bytes, which is ten frames. The bucket is full.

- The burst lasts 20 × 12.1 µs = 242 µs. In that time the bucket refills by only about 300 bytes, less than one frame.
- **Policer:** frames 1 to 10 pass at once. Frames 11 to 20 are dropped. Loss: 50%, all consecutive. Added delay: none.
- **Shaper:** frames 1 to 10 pass at once. Frame 11 waits 1.09 ms, frame 12 waits 2.29 ms, and frame 20 waits 11.88 ms. Loss: none, if the buffer holds ten frames.
- **Paced sender at 10 Mbit/s:** one frame every 1.21 ms. Neither device touches it.

### 4. The DS byte and a congestion mark

An application marks its flow NQB and uses ECT(1). DSCP 45 is `101101`, ECN is `01`, so the byte is `10110101` = 0xb5. A 40-byte IPv4/UDP packet from 192.0.2.10 to 198.51.100.20 has this header:

```text
45 b5 00 28 12 34 00 00 40 11 7b 8a c0 00 02 0a c6 33 64 14
   ^^ DS byte                 ^^^^^ header checksum
```

A queue decides to mark it. ECN becomes `11`, so the byte becomes 0xb7:

```text
45 b7 00 28 12 34 00 00 40 11 7b 88 c0 00 02 0a c6 33 64 14
```

The first 16-bit word grew by 2, so the checksum fell by 2, from 0x7b8a to 0x7b88. Linux does exactly this incremental update in `IP_ECN_set_ce()`, without summing the header again. IPv6 has no header checksum, so there only the traffic class changes.

### 5. How often do flows collide in fq_codel?

With 1024 queues and 100 active flows, assuming a perfect hash:

- One given flow shares its queue with nobody with probability (1023/1024)^99 = 90.8%.
- *No* flow shares with any other with probability (1024 × 1023 × ... × 925) / 1024^100 = 0.7%.

RFC 8290 section 5.3 gives 90.78% as "the probability of no collision" for 100 flows. The arithmetic shows this is the chance for one given flow. So with 100 flows, some collision is almost certain, but any particular flow is probably alone. The errata page for the RFC was not checked for this wording.

### 6. Coupled marking in DualPI2

The base controller settles at p' = 5% with k = 2.

- Classic packets: p_C = 0.05² = 0.25% are dropped or marked.
- L4S packets: p_CL = 2 × 0.05 = 10% are marked.
- At p' = 50%, p_CL reaches 100% and marking cannot get stronger. This is the overload point where the queue must begin to drop L4S packets as well (RFC 9332 section 2.5.1.1).

## Design lessons

**1. Measure congestion in time, not in packets or bytes.** *Trade-off:* a timestamp per packet, and clocks that are cheap to read. *Evidence:* RED's length-based thresholds needed tuning per link and were left off (RFC 7567 section 1.2). CoDel's sojourn time works across link rates with fixed constants (RFC 8289 section 3.1). If your protocol has any internal queue, record how long data sat in it.

**2. Assume your packets will meet a policer, a tail-drop FIFO and a flow-queueing AQM.** *Trade-off:* a controller tuned for one of them may fail on the others. *Evidence:* RFC 9743 section 7.1 says a new congestion control SHOULD be evaluated under a variety of queue disciplines, and names FQ-CoDel, PIE and L4S. Section 5.1.2 asks new designs not to maintain excessive queues.

**3. Pace from the first version.** *Trade-off:* timers and less offload efficiency. *Evidence:* RFC 9002 section 7.7 requires pacing or burst limits. Worked example 3 shows the same traffic with 50% loss or none, depending only on spacing. Design the send path around departure times, as Linux did, instead of adding pacing later.

**4. Put flow identity where the network can see it, or accept being one flow.** *Trade-off:* visibility against privacy. *Evidence:* flow-queueing schedulers and multipath routers hash the 5-tuple. RFC 8290 section 6.2 describes how tunnels that hide inner flows lose isolation and get a single share. A protocol without ports is hashed on addresses and protocol number alone. Running over UDP gives you ports for free. The IPv6 flow label is the other standard place ([[10 - IPv6]]).

**5. Be thin where you can be thin.** *Trade-off:* splitting control and bulk data costs a second flow. *Evidence:* FQ-CoDel serves flows that stay under one quantum first (RFC 8290 section 1.3), and NQB formalises the same idea (RFC 9956 section 4). If latency-critical messages share a 5-tuple with a bulk transfer, they share its queue too, and no router can help you.

**6. Never let correctness or security depend on a marking.** *Trade-off:* you cannot promise users a priority. *Evidence:* RFC 9435 section 4 lists networks that erase or rewrite DSCPs. RFC 2474 section 3 lets every operator remap them. Treat a DSCP as a hint that improves latency when it survives.

**7. If you define a priority, make lying useless.** *Trade-off:* the honest version offers less. *Evidence:* EF needs policing at every domain edge, and RFC 3246 section 3 says to accept none of it from a neighbour without an agreed rate. NQB gives a shallow buffer at equal weight, so a mis-marked bulk flow harms mainly itself (RFC 9956 section 5). Prefer a contract that a third party can verify from the packets alone.

**8. Support ECN feedback in the wire format from day one, with counts.** *Trade-off:* a few bytes in acknowledgements. *Evidence:* TCP's one-bit echo could report one mark per round trip. Fixing it took a new negotiation, standardised only in 2026 (RFC 9768). RFC 9331 section 4.2 makes feedback on the *extent* of marking a prerequisite for L4S. RFC 9330 notes that QUIC receivers have always been suitable.

**9. Do not overwhelm your own host.** *Trade-off:* less data ready to send. *Evidence:* the kernel documentation says bulk TCP senders filled local queues and hurt other flows, which is why TCP Small Queues exists. A user-space protocol must keep its own bound. Decide what to send as late as possible, so that urgent data does not queue behind your own older data.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Ping rises from 20 ms to hundreds of ms during an upload | Bufferbloat in the modem or access point | Shape slightly below the link rate on your router with `cake`, or HTB with `fq_codel` leaves |
| `fq_codel` is configured, but latency under load is unchanged and it reports no drops or marks | The queue is elsewhere: driver ring without BQL, or a slower device downstream | Check `byte_queue_limits`; make the qdisc the bottleneck |
| Throughput far below a policed rate, with bursts of retransmissions | Policer bucket smaller than the sender's bursts | Enlarge the burst, replace the policer with a shaper, pace the sender |
| Some traffic ignores the HTB limits | Unclassified packets go to the direct queue | Set `default` to an existing leaf class; watch `direct_packets_stat` |
| One user takes most of a shared link | Per-flow fairness and many parallel connections | Fairness by host: `cake` with `dual-srchost`, `dual-dsthost` or `triple-isolate` |
| All VPN traffic becomes slow together | Many inner flows in one outer 5-tuple share one queue | Run the AQM on the tunnel endpoint before encryption |
| Low throughput on a very slow link with `fq_codel` | Target is below the time to send one packet | Raise the target to at least one packet time (RFC 8290 section 5.2.2), or use `cake` |
| Marked video is slower than unmarked traffic through a Linux router | `pfifo_fast` reading the old Type of Service bits | Use `cake`, or classify on the DSCP explicitly |
| A paced UDP sender loses packets inside the host | Departure times beyond `fq`'s 10-second horizon, or more than 100 packets queued for one flow | Fix the clock; queue less in the kernel; read `horizon_drops` and `flows_plimit` |
| Marking works at home and vanishes at the server | DSCP bleached on the path | Expect it; do not depend on markings across networks |

## Debugging

Start by finding *which* queue is standing, then ask why.

1. **Is there a queue problem at all?** Measure latency when idle, then while saturating the link in one direction at a time. A difference of a few milliseconds is normal. Hundreds means a bloated queue. Measuring properly is covered in [[46 - Measuring and Debugging Networks]].
2. **Is it in this host?** Read the qdisc statistics:

```bash
tc -s qdisc show dev eth0
tc -s class show dev eth0
```

| Field | Meaning | What to look for |
|---|---|---|
| `backlog` | Bytes and packets waiting now | Constantly non-zero: this host is the bottleneck |
| `dropped` | Packets dropped by this qdisc | Normal in small numbers when an AQM is working |
| `overlimits` | Times the qdisc held a packet back to respect a rate | Rising on a shaper means it is active |
| `requeues` | Packets the driver could not take | Driver ring full; usually harmless |
| `ecn_mark` | Packets marked instead of dropped | Shows that ECN senders are present |
| `drop_overlimit` | `fq_codel` drops because the hard limit was hit | Should stay near zero; otherwise something is unresponsive |
| `new_flows_len`, `old_flows_len` | `fq_codel` lists now | Many old flows mean many competing bulk flows |

3. **Is the driver hiding a queue?** Compare `limit` and `inflight` in `byte_queue_limits` under load.
4. **Why was a packet dropped?** Current kernels attach a reason to qdisc drops (`include/net/dropreason-qdisc.h`), visible in the `skb:kfree_skb` tracepoint. In v7.4 they include:

| Reason | Meaning |
|---|---|
| `QDISC_DROP_OVERLIMIT` | The queue limit was reached |
| `QDISC_DROP_CONGESTED` | An AQM decided to signal |
| `QDISC_DROP_FLOOD_PROTECTION` | An unresponsive-flow defence, such as BLUE in CAKE |
| `QDISC_DROP_BAND_LIMIT` | A priority band of `fq` was full |
| `QDISC_DROP_FLOW_LIMIT` | One flow exceeded its own limit |
| `QDISC_DROP_HORIZON_LIMIT` | The departure time was too far in the future |

5. **Is it in the network?** If local queues are empty and latency still rises under load, the queue is downstream. The rise in round-trip time over the idle value is that queue's delay.
6. **Do markings survive?** Capture at both ends and compare the DS byte. A capture on the sender shows only what you asked for.

> [!question] Verify against current documentation
> The names shown by `tc` and the tracepoints change between kernel and iproute2 versions. The ones here are from v7.4 of both. Check yours with `tc -s -d qdisc show` and the man page for the qdisc.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Reading the DSCP | RFC 2474 section 3: a node MUST match the entire 6-bit field | Linux IPv4 derives the packet priority from four bits (mask 0x1E) of the old Type of Service byte (`ip_tos2prio`, `net/ipv4/route.c`; `rt_tos2priority()`, `include/net/route.h`) | `pfifo_fast`, `prio` and the bands of `fq` do not follow DiffServ. Classify explicitly |
| Order within an AF class | RFC 2597 section 2: a node MUST NOT reorder packets of one flow within one AF class | The same table puts AF41, AF42 and AF43 in three different `pfifo_fast` bands | If a meter re-marks part of a flow from AF41 to AF42, a Linux router using `pfifo_fast` can reorder it |
| Unresponsive ECN traffic | RFC 7567 section 4.2.1: SHOULD drop excessive traffic even when it is ECN-capable | `fq_codel` keeps marking until the packet or memory limit is hit (`net/sched/sch_fq_codel.c`). RFC 8290 section 5.2.6 describes this as intended | The flow mostly hurts its own queue, but can use up the shared limit. `cake` drops such flows through BLUE |
| Drops per CoDel dequeue | RFC 8289 section 5.5: the drop loop has no upper bound | Linux stops after 256 drops in one call and reschedules (`CODEL_MAX_DROPS_PER_DEQUEUE`, `include/net/codel.h`) | Protects the CPU during floods. No effect on normal traffic |
| Overflow in FQ-CoDel | RFC 8290 section 4.1: drop half the *packets* of the largest queue, at most 64 | Linux drops until half the *bytes* are gone, at most `drop_batch` packets (default 64), and adds a 32 MB memory limit the RFC does not mention | Large offloaded packets can hit the memory limit before the packet limit |
| High-priority packets in `fq` | Not a standard: the `tc-fq` man page describes one special FIFO for control packets | The v7.4 code has three bands weighted 9:3:1 (`fq_init()`, `net/sched/sch_fq.c`) | Trust the code: control traffic is favoured by weight, not absolutely |

## Checklist

- [ ] I know which device on the path is the bottleneck, and I have measured latency there under load.
- [ ] The queue in front of that bottleneck is managed by time, not only by a packet limit.
- [ ] Transmit queues of physical interfaces show working byte queue limits.
- [ ] Hosts that send much TCP or QUIC use `fq`; routers and shared links use `fq_codel` or `cake`.
- [ ] Every HTB tree has a valid `default` leaf class and an AQM in every leaf.
- [ ] Policers have a bucket larger than the biggest normal burst, or have been replaced by shapers.
- [ ] Any strict-priority class has a rate limit.
- [ ] DSCP trust and re-marking are decided at the network edge, and nothing depends on markings beyond it.
- [ ] My protocol paces, limits its own data in the host's queues, and reacts to loss, CE marks and rising delay.
- [ ] My protocol's acknowledgements carry counts of ECN marks.
- [ ] I have tested my protocol through tail drop, a policer, `fq_codel` and `dualpi2`.

## Try it yourself

Use two or three network namespaces joined by veth pairs, with a rate limit on the middle link.

1. **See bufferbloat.** Goal: compare ping latency during a bulk transfer through a slow link with a large FIFO, then with `fq_codel` in the same place. Observe the latency, the throughput, and which counters move.
2. **Tell a shaper from a policer.** Goal: apply the same average rate with `tbf` and with a `police` action, and run one TCP transfer through each. Observe the round-trip time, the retransmissions and the throughput, then vary the burst size.
3. **Beat FQ-CoDel, then lose.** Goal: run one bulk flow against eight parallel flows through `fq_codel`, then through `cake` with host fairness. Observe how the bandwidth is divided.
4. **Watch a mark travel.** Goal: enable ECN on both ends and find a CE mark in a capture after the queue. Observe the DS byte before and after, and how the sender's window responds.

## Sources

Standards (read from the RFC Editor's text, December 2026):

- RFC 970, On Packet Switches With Infinite Storage (history)
- RFC 2474, Definition of the Differentiated Services Field; RFC 2475, An Architecture for Differentiated Services
- RFC 2597, Assured Forwarding PHB Group; RFC 3246, An Expedited Forwarding PHB; RFC 5865, A DSCP for Capacity-Admitted Traffic
- RFC 2697, A Single Rate Three Color Marker; RFC 2698, A Two Rate Three Color Marker
- RFC 3168, The Addition of Explicit Congestion Notification (ECN) to IP, updated by RFC 8311 and RFC 9768 among others
- RFC 4594, Configuration Guidelines for DiffServ Service Classes
- RFC 7567, IETF Recommendations Regarding Active Queue Management (BCP 197; replaces RFC 2309)
- RFC 8033, Proportional Integral Controller Enhanced (PIE); RFC 8034, the DOCSIS variant
- RFC 8289, Controlled Delay Active Queue Management; RFC 8290, The Flow Queue CoDel Packet Scheduler and Active Queue Management Algorithm
- RFC 8325, Mapping Diffserv to IEEE 802.11 (used for its account of Wi-Fi priorities; the IEEE 802.11 text itself was not read)
- RFC 8622, A Lower-Effort Per-Hop Behavior (LE PHB); RFC 9435, Considerations for Assigning a New Recommended DSCP
- RFC 9002, QUIC Loss Detection and Congestion Control, section 7.7
- RFC 9330, RFC 9331 and RFC 9332, the L4S architecture, ECN protocol and dual-queue coupled AQM
- RFC 9743, Specifying New Congestion Control Algorithms (BCP 133)
- RFC 9768, More Accurate ECN Feedback in TCP
- RFC 9956, A Non-Queue-Building Per-Hop Behavior (NQB PHB)
- IANA registry "Differentiated Services Field Codepoints (DSCP)", last updated 2026-05-13, read 2026-12-24

Implementation:

- Linux v7.4: `net/sched/` (`sch_generic.c`, `sch_fq.c`, `sch_fq_codel.c`, `sch_pie.c`, `sch_cake.c`, `sch_dualpi2.c`, `sch_htb.c`, `sch_tbf.c`, `act_police.c`), `include/net/codel.h`, `include/net/codel_impl.h`, `include/net/inet_ecn.h`, `include/net/dropreason-qdisc.h`, `net/ipv4/route.c`, `net/ipv4/tcp_input.c`, `net/ipv4/tcp_output.c`, `lib/dynamic_queue_limits.c`
- Linux v7.4 documentation: `Documentation/networking/ip-sysctl.rst`, `Documentation/admin-guide/sysctl/net.rst`, `Documentation/ABI/testing/sysfs-class-net-queues`
- iproute2 v7.4.0 man pages: `tc-cake`, `tc-codel`, `tc-dualpi2`, `tc-etf`, `tc-fq`, `tc-fq_codel`, `tc-htb`, `tc-mirred`, `tc-pfifo_fast`, `tc-police`, `tc-red`, `tc-tbf`
- The GitHub repository `systemd/systemd` at tag v263, `sysctl.d/50-default.conf`

The M/M/1 waiting-time formula is a textbook result and is used only as a model.

## Self-check questions

1. A sender's window is 30 packets and the path holds 20. How long is the standing queue, and what happens to the sending rate if the window drops to 20?
2. Why does CoDel track the minimum sojourn time and not the average?
3. You install `fq_codel` on a server's 10 Gbit/s interface, and users on 50 Mbit/s lines still see high latency during downloads. Why?
4. How does `fq_codel` give low latency to a DNS query without looking at any marking?
5. A policer and a shaper have the same rate and bucket. What does a TCP sender see from each when it exceeds the rate?
6. Why does DualPI2 square the probability for classic traffic?
7. Why is there little to gain from marking a bulk download as NQB?
8. Your new protocol runs over UDP and wants to use ECN. Which part does the network do, and which part must you build?

> [!success]- Answers
> 1. Ten packets. The sending rate stays the same, because the bottleneck was already fully used. Only the delay disappears.
> 2. A burst that drains each round trip has a high average but a minimum near zero. Only a standing queue has a high minimum, so the minimum separates harmful queue from useful queue.
> 3. The queue forms in front of the bottleneck, which is the access link and not the server's interface. The server's qdisc is empty. Pacing and a better congestion control on the server can help. The real fix is queue management at the access link.
> 4. The query's flow has no backlog, so its queue is on the "new" list, which is served before the "old" list of flows that keep a backlog.
> 5. From the shaper, rising delay first and loss only when the buffer overflows. From the policer, no change in delay and then sudden loss, often of many packets in a row.
> 6. A classic sender's window is proportional to one over the square root of the loss probability, and a scalable sender's window to one over the marking probability. Squaring the classic probability cancels the square root, so both get about the same rate.
> 7. The NQB queue has the same scheduling weight as default traffic and a shallow buffer. A bulk flow gets no extra bandwidth, and it overflows the buffer or is moved to the default queue.
> 8. The network changes ECT to CE. You must set ECT on sent packets, read the ECN bits on receipt, carry counts of marks back to the sender in your own acknowledgements, and reduce the sending rate in response.

**Next:** [[22 - UDP and Datagram Transport]]
