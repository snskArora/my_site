#networking #linux

# The Linux Packet Path

> [!abstract] What you will learn
> - The order of every stage a packet passes through in a Linux host, from the network card to `recvmsg()` and from `sendmsg()` back to the wire.
> - How interrupts, polling and budgets decide which CPU does the work, when, and for how long.
> - What an `sk_buff` is, why its memory cost is far larger than the packet, and why that matters for receive buffers.
> - How GRO, GSO, TSO and checksum offload cut per-packet cost, and exactly which packets they refuse to help.
> - How RSS, RPS, RFS and XPS spread flows over CPUs without reordering them.
> - Where Linux drops packets, which counter moves at each place, and which counters mislead.
> - What all of this means for the header, segment size and acknowledgement design of a new protocol.

## Summary

A Linux host moves a packet through a chain of queues. On receive the chain is: the ring in the network interface card (NIC), an optional per-CPU backlog, and the socket receive queue. On transmit it is: the socket send queue, the queueing discipline (qdisc), and the transmit ring. Between the queues sits code that runs once per packet, or once per batch of packets. Nearly every performance feature in the path exists to make "once per packet" into "once per batch".

Three ideas explain most of the design:

1. **Interrupt first, then poll.** The first packet raises an interrupt. The kernel then masks that interrupt and polls the ring until it is empty. Under load, interrupts almost disappear.
2. **Carry big packets inside the host, small ones on the wire.** The stack handles one large buffer that stands for many segments. The split happens as late as possible on transmit, and the merge as early as possible on receive.
3. **Keep one flow on one CPU at a time.** This preserves order and keeps caches warm. The cost is that one flow is limited by one CPU at each stage.

When any queue fills, something is dropped or the sender is made to wait. Knowing which queue filled tells you what to fix, so the drop table in this file is the part to come back to.

This file describes Linux v7.4 with IPv4 examples. IPv6 follows the same shape with its own functions and counters. Function names are given so that you can find the code and attach tracing tools. They are internal and change between versions. The vocabulary (frame, packet, segment) is defined in [[01 - How a Packet Travels]].

## The receive path at a glance

```mermaid
flowchart TD
    W["Frame arrives at NIC"] --> D["NIC writes frame to host memory by DMA, using a free RX descriptor"]
    D --> I["Hard interrupt: schedule NAPI"]
    I --> S["NET_RX softirq: driver poll function"]
    S --> X["XDP program, if attached"]
    X --> K["Build sk_buff, run GRO"]
    K --> R{"RPS or RFS picks another CPU?"}
    R -->|"yes"| B["Per-CPU backlog on that CPU"]
    R -->|"no"| C["Core receive: packet taps, tc ingress, nftables ingress"]
    B --> C
    C --> P["Protocol handler, for example ip_rcv"]
    P --> N["Netfilter PRE_ROUTING, then routing decision"]
    N -->|"not for this host"| F["Forward path"]
    N -->|"for this host"| L["Netfilter LOCAL_IN"]
    L --> T["tcp_v4_rcv or udp_rcv: socket lookup"]
    T --> Q["Socket receive queue"]
    Q --> A["Wake the application, recvmsg copies the data"]
```

Everything from the softirq box down to the socket queue normally runs in one uninterrupted pass on one CPU. Without RPS, there is no queue between the NIC ring and the socket.

## Receive, step by step

### 1. The NIC, DMA and the ring

DMA (direct memory access) means the NIC reads and writes host memory without the CPU copying bytes. The driver and the NIC share a **descriptor ring**: a circular array in memory. Each receive (RX) descriptor holds the address of an empty buffer. The NIC takes the next free descriptor, writes the frame into its buffer, and marks the descriptor as done, with extra facts such as length, checksum status and flow hash. The driver later reads the frame and gives the slot a fresh buffer.

The ring size is a hard limit on how long the CPU may be away. If there is no free descriptor, the NIC has nowhere to put the frame and drops it. The kernel never sees that packet. Only the hardware counts it.

Most NICs have several RX queues, each with its own ring and interrupt. The number of queues and the ring sizes are driver settings. As one concrete example, the `igb` driver defaults to 256 descriptors per ring and allows 4096.

### 2. The interrupt and NAPI

NAPI is the kernel's mechanism for handling device events. It was once called "New API", and the name no longer stands for anything. The sequence is:

1. The NIC raises an interrupt for the queue.
2. The driver's interrupt handler does almost nothing. It schedules the NAPI instance for that queue. The queue's interrupt stays masked from here on, either by the driver or by the device itself.
3. Scheduling NAPI puts the instance on this CPU's poll list and raises the `NET_RX` **softirq**. A softirq is deferred kernel work that runs soon after the interrupt, with interrupts enabled again.
4. The softirq calls the driver's poll function. It may process up to its **weight** in received packets, 64 by default.
5. If the driver used its whole weight, the instance stays scheduled and will be polled again, with no interrupt. If the ring is empty, the driver calls `napi_complete_done()` and unmasks the interrupt.

This gives low latency when idle (one interrupt, immediate work) and high efficiency when busy (pure polling). It also removes receive livelock, the state in which a host spends all its time taking interrupts and never finishes a packet.

NICs also delay the interrupt themselves, to collect several packets. This is **interrupt coalescing**, set with `ethtool -C`. It trades latency for fewer interrupts. NAPI can add a software version of it with the per-device `gro_flush_timeout` and `napi_defer_hard_irqs` settings.

NAPI has two other modes. **Threaded NAPI** runs the poll in a kernel thread that the scheduler can see and pin. **Busy polling** lets an application thread poll the queue itself. See [[16 - Sockets and IO Models]] for busy polling.

### 3. The softirq budget

A CPU that only received packets would never run applications. So each run of `net_rx_action()`, the `NET_RX` handler, is bounded. It polls every scheduled NAPI instance on this CPU once. Instances that still have work are left for the next run, and the softirq is raised again. The run also ends early when either limit is reached:

- a total of `net.core.netdev_budget` packets over all NAPI instances in this run, default 300
- a time of `net.core.netdev_budget_usecs`, default two timer ticks

The timer tick rate (`CONFIG_HZ`) is a build option, so the default time limit depends on your kernel: 2,000 microseconds at 1000 Hz and 8,000 at 250 Hz. When a limit stops the run, the kernel adds one to the CPU's `time_squeeze` counter.

The generic softirq loop around it has its own limits. It makes at most 10 passes, for about 2 ms, and stops earlier if another task needs the CPU. Then it hands the remaining work to the per-CPU thread `ksoftirqd`. That thread competes with your applications under normal scheduling. A busy `ksoftirqd/N` therefore means that CPU N has more softirq work than it can finish in passing.

> [!info] A squeeze is not a drop, and its absence is not health
> `time_squeeze` says that work was postponed. Packets are lost only if the ring fills before polling resumes. The reverse also holds: one overloaded queue uses 64 packets per run, never reaches a budget of 300, and shows up as a busy `ksoftirqd` instead. Read the counter together with the NIC's missed counter and CPU use.

The documentation describes `net.core.dev_weight` as the packet limit for a NAPI interrupt. In the v7.4 code it sets the weight of the per-CPU backlog and the quota of a qdisc run. The weight of a NIC driver's NAPI instance is a constant, 64 for nearly all drivers, and this setting does not change it.

### 4. XDP and the sk_buff

If an XDP (eXpress Data Path) program is attached in native mode, the driver runs it on the raw buffer, before any kernel packet structure exists. It can drop, pass, transmit or redirect the frame. That is why XDP is the cheapest place to drop unwanted traffic. See [[17 - Kernel Bypass and Programmable Data Planes]].

Otherwise the driver wraps the data in a **`struct sk_buff`** (skb, "socket buffer"), the structure that represents a packet everywhere in the stack.

```text
struct sk_buff (metadata)              data buffer
+---------------------------+          +------------------------------+ <- head
| next, prev, dev, sk       |          | headroom: space for headers  |
| cb[48]  scratch per layer |          +------------------------------+ <- data
| len, data_len, truesize   |          | headers and linear data      |
| ip_summed, csum, hash     |          +------------------------------+ <- tail
| protocol, header offsets  |          | tailroom                     |
| head, data, tail, end     |--------->+------------------------------+ <- end
+---------------------------+          | skb_shared_info:             |
                                       |   gso_size, gso_segs         |
                                       |   frags[]: pages of payload  |
                                       +------------------------------+
```

Four properties matter to a designer:

- **Headers are added and removed by moving a pointer.** A layer "pushes" a header into the headroom by moving `data` back, and "pulls" it by moving `data` forward. No payload is copied.
- **Payload can live in separate pages.** `frags[]` holds up to 17 page fragments by default (`MAX_SKB_FRAGS`). This lets the NIC gather headers and payload from different places.
- **An skb can be cloned.** Two skbs can share one data buffer. TCP sends a clone and keeps the original for retransmission.
- **`truesize` is the real memory cost**, including the structures and unused buffer space. Socket limits are charged in `truesize`, not in payload bytes. The second worked example shows how large the difference is.

### 5. GRO: merging on receive

Generic receive offload (GRO) looks at the packets of one poll run and merges consecutive segments of the same flow into one large skb. Everything above then runs once for the merged packet. When a poll run ends, held packets are flushed upward, so GRO adds little delay unless a flush timeout is configured.

GRO must be reversible: a merged packet that is forwarded has to be split back into the same frames. That makes its rules strict. In v7.4, an IPv4 TCP segment joins the held packet only if all of these are true:

| Rule | Reason |
| --- | --- |
| IPv4 header is exactly 20 bytes, with no options, and is not a fragment | Fixed offsets, and ports must be present |
| Same MAC header, VLAN tag, addresses, protocol and ports | Same flow |
| Same TTL, same TOS byte (DSCP and ECN) and same DF bit | These cannot be restored if they differ |
| IPv4 Identification rises by one per packet, or stays fixed | The split must reproduce it |
| TCP sequence number is exactly the next expected | No gaps and no reordering |
| Same acknowledgement number, same flags apart from FIN and PSH, and identical TCP options | One header must stand for all segments |
| Payload is not larger than the first segment's | All segments but the last must be equal in size |

A shorter segment, or one with PSH, FIN, SYN, RST or URG, ends the merge. So do reordering, a change of ECN mark, and a change in the TCP timestamp value.

UDP is merged only when it is asked for: the receiving socket enables UDP GRO, or a device feature turns it on for forwarding. The datagrams need equal lengths (the last may be shorter) and a non-zero checksum, and at most 64 are merged.

By default a merged packet stays under 65,536 bytes. The device limits `gro_max_size` and `gro_ipv4_max_size` can be raised for plain TCP.

### 6. Choosing the CPU: RSS, RPS and RFS

These are three answers to the same question: which CPU should process this flow?

| Mechanism | Where it runs | What it does | Default |
| --- | --- | --- | --- |
| RSS (receive side scaling) | NIC | Hashes header fields, usually addresses and ports, and uses the low bits to index a table of RX queues | Set up by the driver |
| RPS (receive packet steering) | Software, after GRO | Uses the flow hash to pick a CPU from a mask and queues the packet on that CPU's backlog | Off |
| RFS (receive flow steering) | Software, on top of RPS | Picks the CPU where the application last read or wrote this flow | Off |
| Accelerated RFS | Software programs the NIC | Installs filters so the NIC delivers to a queue near the application's CPU | Off, needs driver support |

All of them pin a flow to a CPU rather than spreading its packets, because two CPUs working on one flow would reorder it. RFS shows how much care this takes. When the application moves to another CPU, RFS switches the flow only after every packet already queued on the old CPU has been processed.

If RPS or RFS chooses another CPU, the packet waits in that CPU's **backlog**. The backlog limit is `net.core.netdev_max_backlog`, 1000 packets by default.

> [!warning] netdev_max_backlog does not size your NIC queue
> A normal NAPI driver with RPS off never uses the backlog. It is used by RPS and RFS, and by software devices that call `netif_rx()`, such as loopback and, in its usual mode, veth (the virtual cable between network namespaces). If the NIC reports missed packets, raising `netdev_max_backlog` does nothing.

### 7. Core receive: taps, tc, bridges and protocol handlers

`__netif_receive_skb_core()` offers the packet to a fixed list of consumers, in this order:

1. generic XDP, if it is in use instead of native XDP
2. **packet taps**, which is where `tcpdump` gets its copy
3. tc (traffic control) ingress, including eBPF programs attached there
4. the netfilter ingress hook, used by nftables `ingress` chains
5. VLAN handling, which may restart the loop on the VLAN device
6. the device's `rx_handler`, if it belongs to a bridge, bond or similar device
7. the handler registered for the EtherType, for example `ip_rcv()` for 0x0800

If no handler takes the packet, it is dropped and counted in `rx_dropped`. That is a common harmless source of "dropped" on a LAN: frames of a protocol this host does not speak.

The position of the tap explains two everyday surprises. `tcpdump` shows incoming packets that nftables then drops. And it does not show packets that native XDP dropped.

### 8. IP input, netfilter and routing

`ip_rcv()` counts the packet, checks the version, header length, header checksum and total length, and trims Ethernet padding. The `PRE_ROUTING` hook runs next. Then comes the routing decision: deliver locally, forward, or reject.

For local TCP and connected UDP sockets, Linux takes a shortcut called **early demux**. It looks up the socket before routing and reuses the route cached on that socket.

- **Local packets**: fragments are reassembled, the `LOCAL_IN` hook runs, and the IP protocol number selects the transport handler.
- **Forwarded packets**: the TTL is checked and reduced, the MTU is checked, the `FORWARD` hook runs, and the packet joins the transmit path at `POST_ROUTING`. No socket is involved.

The five IPv4 hooks and the order of the usual work at each are below. A lower priority number runs first.

| Hook | Seen by | Typical work, in order (priority) |
| --- | --- | --- |
| `PRE_ROUTING` | All arriving packets | raw (-300), conntrack (-200), mangle (-150), destination NAT (-100) |
| `LOCAL_IN` | Packets for this host | mangle, filter (0), security (50), source NAT (100) |
| `FORWARD` | Packets passing through | mangle, filter |
| `LOCAL_OUT` | Packets made on this host | raw, conntrack, mangle, destination NAT, filter |
| `POST_ROUTING` | All leaving packets | mangle, source NAT (100) |

Netfilter is covered in [[13 - NAT, Firewalls and Middleboxes]] and route lookup in [[10 - IP Forwarding and Route Lookup]].

### 9. Socket lookup

TCP looks first in the table of connected sockets, using both addresses and both ports. Only if that fails does it look for a listening socket. UDP looks for the best match among the sockets bound to the destination port. With no match, TCP answers with a reset, and UDP answers with an ICMP port unreachable message.

The transport checksum is also settled here. If the NIC already verified it (`CHECKSUM_UNNECESSARY`), or supplied a sum over the packet (`CHECKSUM_COMPLETE`), the CPU has little left to do. If neither, the kernel computes it in software. Drivers are told to pass packets with bad TCP or UDP checksums up the stack rather than drop them, so that the protocol counters show the problem.

### 10. The socket queue and the wake-up

**TCP** has two cases:

- No thread holds the socket lock. The softirq runs the TCP state machine directly: it processes the ACK, queues in-order data on the receive queue and out-of-order data on a separate queue, and sends or schedules an ACK.
- A thread is inside a system call on this socket. The segment goes to the **socket backlog** (not the per-CPU backlog), and that thread processes it when it releases the lock.

TCP advertises a window, so a correct sender should not overrun the buffer. When memory runs out anyway, Linux first compacts the queues, and then discards out-of-order data, even data it has already reported in a SACK (selective acknowledgement). RFC 2018 section 8 permits this and discourages it. See [[21 - TCP Reliability and Flow Control]].

**UDP** has no such protection. If the memory already charged plus this packet's `truesize` exceeds the socket's receive buffer, the datagram is dropped. The one exception is an empty queue, which always accepts one datagram.

After queueing, the kernel calls the socket's `sk_data_ready` function. It wakes threads sleeping in `recvmsg()` and notifies `epoll`. The application then runs on some CPU, and `recvmsg()` copies the payload to user memory. This copy, and the scheduling delay before it, are often the largest costs in the whole path.

## The transmit path at a glance

```mermaid
flowchart TD
    A["Application calls sendmsg"] --> B["Copy into skbs on the socket send queue"]
    B --> T["TCP decides what may be sent: windows, pacing, small queue limit"]
    T --> H["Build TCP header, ask for checksum and segmentation offload"]
    H --> I["Route lookup or cached route, IP header"]
    I --> O["Netfilter LOCAL_OUT, then POST_ROUTING"]
    O --> G["Neighbour entry gives the destination MAC"]
    G --> E["nftables egress, then tc egress"]
    E --> X["Pick TX queue: XPS or hash"]
    X --> Q["Qdisc: queue, schedule, shape"]
    Q --> V["Software GSO and checksum if the NIC cannot do them"]
    V --> P["Packet taps"]
    P --> D["Driver maps buffers, fills descriptors, rings the doorbell"]
    D --> W["NIC reads memory by DMA, segments, checksums, sends"]
    W --> C["Completion: NAPI poll frees the skb and credits the socket"]
```

The sending thread often carries the packet all the way to the driver inside its own system call. Transmission moves to a softirq or a worker when something has to wait: a full ring, pacing, or an ACK that opens the window.

## Transmit, step by step

### 1. The socket send queue

For TCP, `sendmsg()` copies user data into page fragments attached to skbs on the send queue. Each skb is filled to a **size goal**, a multiple of the maximum segment size (MSS) of up to about 64 KB by default. If the send buffer is full, the call blocks or returns `EAGAIN`. Data stays charged to the socket until it is acknowledged.

For UDP, `sendmsg()` normally builds the complete packet and sends it at once. There is no send queue to wait in.

> [!warning] A successful UDP send does not mean the packet left
> If a local queue drops the datagram, Linux counts it in `UdpSndbufErrors` and still returns success, unless the socket has enabled `IP_RECVERR`. A datagram protocol has to detect local loss in the same way as network loss.

### 2. What TCP allows out

TCP sends the head of the queue only if every gate is open: the congestion window, the peer's receive window, Nagle's rule, the pacing timer, and **TCP small queues** (TSQ).

TSQ limits how much of one connection may sit in the qdisc and driver. The limit is the larger of two skbs and roughly one millisecond of data at the current pacing rate, capped by `net.ipv4.tcp_limit_output_bytes` (4 MB). When the NIC finishes sending a buffer, the completion lets TCP send more. The local queue therefore stays short, and TCP keeps its data where it can still decide what to send next.

### 3. Headers, route and neighbour

TCP writes its header into the headroom. It does not normally compute the checksum. It sets `CHECKSUM_PARTIAL` and writes only the pseudo-header sum, as the first worked example shows. The socket caches its route, so a lookup is needed only when the cached route is missing or no longer valid. The IP header, with its checksum, is always built in software.

After `LOCAL_OUT` and `POST_ROUTING`, the neighbour table supplies the Ethernet header. If the address is not resolved yet, the packet waits in a small queue on the neighbour entry, limited by bytes. When that queue overflows, the **oldest** packet is dropped. See [[05 - ARP and Neighbor Discovery]].

### 4. Picking a transmit queue

A multi-queue NIC has several transmit (TX) queues. The kernel picks one per flow and remembers it on the socket. The choice comes from XPS (transmit packet steering), which maps CPUs or RX queues to TX queues, or from the flow hash if XPS is not configured. The remembered choice changes only when that is unlikely to reorder the flow: when TCP signals that nothing is outstanding (`ooo_okay`), or when the choice is older than `net.core.txq_reselection_ms`, one second by default.

### 5. The qdisc

A qdisc (queueing discipline) decides the order and timing of packets for one TX queue. The kernel's built-in default is `pfifo_fast`. Many distributions set `net.core.default_qdisc` to `fq_codel`. Multi-queue devices get an `mq` root with one default qdisc per TX queue. Purely virtual devices such as loopback and veth have no qdisc by default (`noqueue`).

If the qdisc is empty and allows it, the packet bypasses the queue and goes straight to the driver. If the TX ring is full, the packet stays in the qdisc and is retried. This is a **requeue**, not a drop. A qdisc drop happens when the queue is over its limit or an active queue management algorithm chooses to drop. See [[18 - Queues, Scheduling and QoS]].

### 6. Segmentation: TSO, GSO and USO

Up to this point one skb may stand for dozens of segments, with `gso_size` holding the payload size of each.

| Name | Who splits | What it needs |
| --- | --- | --- |
| TSO (TCP segmentation offload) | The NIC | Hardware that understands these headers, plus checksum offload |
| USO (UDP segmentation offload) | The NIC | Hardware support. The result is separate datagrams, not IP fragments |
| GSO (generic segmentation offload) | The kernel, just before the driver | Only a software segmentation function for the protocol |

The kernel compares what the skb asks for with what the device offers. If the device cannot do it, the kernel does it in software at this point. Even software GSO saves work, because routing, netfilter and the qdisc ran once for the whole batch.

TCP does not always build the largest possible batch. It sizes TSO packets from the pacing rate, so that slow flows send small bursts.

### 7. Checksum offload

The contract is simple and general: "sum from `csum_start` to the end of the packet, and store the result at `csum_start + csum_offset`". It works for any protocol with the 16-bit ones' complement Internet checksum, provided the NIC advertises the generic feature `NETIF_F_HW_CSUM`. Older feature flags cover only plain TCP and UDP.

Only **one** checksum per packet can be requested this way. Tunnels need tricks for the second one (see [[14 - Tunnels and Overlays]]). CRC32c, used by SCTP, needs its own hardware feature. If the hardware does not have it, the CPU computes it.

### 8. The driver, the ring and completion

The driver maps the buffers for DMA, writes one or more descriptors, and tells the NIC with a write to a register, the **doorbell**. That write is expensive, so when more packets follow immediately, the kernel tells the driver and one doorbell covers the batch.

**Byte queue limits** (BQL) cap the bytes that sit in the TX ring. They adjust themselves to the smallest amount that keeps the NIC busy. A backlog then waits in the qdisc, where it can be scheduled, and not in the ring, which is first in, first out.

When the NIC has read the data, it signals completion. The NAPI poll frees the skbs and returns the memory to the sockets. This closes three feedback loops: socket buffer space, TSQ and BQL. A driver that delays completions can stall senders.

## Where packets are dropped

Since the kernel frees dropped packets through `kfree_skb_reason()`, most drops in software carry a **drop reason**, visible at the `skb:kfree_skb` tracepoint. The names below are shown without their `SKB_DROP_REASON_` prefix. Counters are named as `nstat` prints them.

| Place | Why | Drop reason | Counter and where to read it |
| --- | --- | --- | --- |
| NIC, RX ring full | The CPU did not refill the ring in time | None, the kernel never saw it | `rx_missed_errors`: `missed` in `ip -s link`, and per-queue names in `ethtool -S`, which vary by driver |
| NIC, bad frame | FCS error or bad length | None | `rx_crc_errors`, `rx_length_errors`: `ip -s -s link` |
| Native XDP | The program returned drop | None | Driver-specific, or a counter kept by the program |
| tc ingress or egress | A filter or program dropped it | `TC_INGRESS`, `TC_EGRESS` | `tc -s filter show` |
| Per-CPU backlog | RPS target or software device over `netdev_max_backlog`, or flow limit | `CPU_BACKLOG` | Column 2 of `/proc/net/softnet_stat`, also `rx_dropped` |
| Core receive | No handler for the protocol | `UNHANDLED_PROTO` | `rx_dropped` |
| Inactive bond member and similar | The device should not receive this | `UNHANDLED_PROTO` | `rx_nohandler` |
| IP input | Destination MAC is another host's | `OTHERHOST` | `rx_otherhost_dropped` |
| IP input | Bad header or header checksum | `IP_INHDR`, `IP_CSUM` | `IpInHdrErrors`, `IpExtInCsumErrors` |
| Routing | Reverse path filter | `IP_RPFILTER` | `TcpExtIPReversePathFilter` |
| Routing | Not for this host and forwarding is off | `IP_INADDRERRORS` | `IpInAddrErrors` |
| Any netfilter hook | A rule said drop | `NETFILTER_DROP` | The rule's own counter, if it has one |
| UDP | No socket on the port | `NO_SOCKET` | `UdpNoPorts` |
| UDP | Receive buffer full | `SOCKET_RCVBUFF` | `UdpRcvbufErrors` and `UdpInErrors`, `d` in `ss -uam` |
| UDP | Protocol-wide memory limit | `PROTO_MEM` | `UdpMemErrors` and `UdpInErrors` |
| UDP or TCP | Bad checksum | `UDP_CSUM`, `TCP_CSUM` | `UdpInCsumErrors`, `TcpInCsumErrors` |
| TCP | Socket backlog over its limit | `SOCKET_BACKLOG` | `TcpExtTCPBacklogDrop` |
| TCP | No memory for in-order data | `PROTO_MEM` | `TcpExtTCPRcvQDrop` |
| TCP | Out-of-order queue pruned | `TCP_OFO_QUEUE_PRUNE` | `TcpExtOfoPruned` |
| TCP | Data arrived while the window was zero | `TCP_ZEROWINDOW` | `TcpExtTCPZeroWindowDrop` |
| IP output | No route | `IP_OUTNOROUTES` | `IpOutNoRoutes` |
| Neighbour queue | Too much waiting for address resolution | `NEIGH_QUEUEFULL` | `unresolved_discards` in `/proc/net/stat/arp_cache` |
| Neighbour | Address resolution failed | `NEIGH_FAILED` | `ip -s neigh`, state `FAILED` |
| Qdisc | Over limit, or dropped by active queue management | `QDISC_DROP` | `dropped` in `tc -s qdisc` |
| Before the qdisc | Too many CPUs queueing at once (`qdisc_max_burst`) | `QDISC_BURST_DROP` | The drop reason only |
| Device transmit | Software segmentation or checksum failed | Varies | `tx_dropped`: `ip -s link` |

Listen queue drops belong to connection setup and are covered in [[20 - TCP Connections and State]].

Two traps in reading these:

- `/proc/net/dev` adds `rx_missed_errors` into its `drop` column. `ip -s link` shows `dropped` and `missed` separately. Use the second, because the two have different cures.
- `rx_dropped` mixes real problems with frames nobody wanted. A slow, steady rise on a LAN is usually the second kind. The drop reason tells you which.

## Settings that matter

These are the v7.4 defaults, except that `rmem_default` and `netdev_budget_usecs` depend on the build. The values shown for those two are for x86-64 and for a 250 Hz kernel. Check your own system, because distributions change several of them.

```properties
net.core.netdev_budget = 300
net.core.netdev_budget_usecs = 8000
net.core.dev_weight = 64
net.core.netdev_max_backlog = 1000
net.core.rps_sock_flow_entries = 0
net.core.rmem_default = 212992
net.core.rmem_max = 4194304
net.core.default_qdisc = pfifo_fast
net.ipv4.tcp_limit_output_bytes = 4194304
net.ipv4.tcp_rmem = 4096 131072 33554432
```

The last value of `tcp_rmem` is scaled to memory size, between 131,072 bytes and 32 MB.

**Documented** advice from the kernel's scaling guide:

- For low latency, allocate as many RX queues as CPUs, or the NIC's maximum if that is lower.
- For the most efficient high rate, use the fewest queues at which no queue overflows because its CPU is saturated.
- RPS is probably redundant if every CPU already has its own hardware queue.

**Rule of thumb**: change one thing at a time, in the order of the path. Confirm the ring is not missing packets before you tune budgets, and confirm budgets before you tune sockets. The reason is that an early drop hides later ones. To test, watch the counter for the stage you changed and the one after it.

## Worked examples

### Example 1: what the stack writes and what the NIC finishes

> [!info] Illustrative
> Built offline with scapy from documentation addresses. No packet was sent. The arithmetic was checked by script.

A UDP datagram from 192.0.2.10 port 5000 to 198.51.100.20 port 6000 with the 4-byte payload `ping`:

```text
IP   45 00 00 20 00 00 40 00 40 11 4e 7b c0 00 02 0a c6 33 64 14
UDP  13 88 17 70 00 0c 09 bb
Data 70 69 6e 67
```

IP total length is 0x0020 = 32 = 20 + 8 + 4. UDP length is 0x000c = 12 = 8 + 4.

**Step 1, the kernel.** It sums the pseudo-header: both addresses, protocol 17 and the UDP length.

```text
c000 + 020a + c633 + 6414 + 0011 + 000c = 1ec6e
fold the carry:  ec6e + 1 = ec6f
```

It stores `ec6f` in the UDP checksum field, not inverted. It sets `csum_start` to the start of the UDP header and `csum_offset` to 6.

**Step 2, the NIC.** It sums from `csum_start` to the end, including the seed already in the field:

```text
1388 + 1770 + 000c + ec6f + 7069 + 6e67 = 1f643
fold:    f643 + 1 = f644
invert:  ffff - f644 = 09bb
```

It writes `09bb`, which matches the packet above. The NIC never needed to know about pseudo-headers. The kernel put all protocol knowledge into the seed. This is why one hardware feature can serve protocols that did not exist when the NIC was made.

It also explains why `tcpdump` on a sender reports bad checksums: the tap sees `ec6f`, the state between the two steps.

### Example 2: how many small datagrams fit in a default UDP buffer

> [!info] Illustrative
> Calculated from structure definitions for x86-64 with 64-byte cache lines and 4 KB pages. It assumes a driver that builds the skb around a 2,048-byte half page, as `igb` does for a standard MTU. Other drivers and kernels give other numbers.

The default buffer is 256 packets of a nominal 256 bytes, with overhead:

```text
truesize(256)  = 256 data + 256 sk_buff + 320 skb_shared_info = 832
rmem_default   = 832 x 256 = 212,992 bytes
```

A 100-byte datagram received by this driver occupies the entire half page, plus the skb structure:

```text
truesize       = 2,048 + 256 = 2,304 bytes
92 x 2,304     = 211,968  fits
93 x 2,304     = 214,272  exceeds 212,992, so the 93rd is dropped
```

The buffer looks like room for more than 2,000 datagrams of 100 bytes (212,992 / 100 = 2,129). It holds 92. At 100,000 datagrams per second that is 0.92 ms of buffering. An application that is descheduled for 1 ms loses data, on an idle network, and the only sign is `UdpRcvbufErrors`.

### Example 3: one TSO packet, 45 frames

> [!info] Illustrative
> Calculated for MTU 1500, IPv4, TCP timestamps on, 10 Gb/s Ethernet, default GSO size limit.

```text
MSS payload            = 1500 - 20 (IP) - 20 (TCP) - 12 (timestamps) = 1448
largest TCP batch      = 65,536 - 320 (header room, build dependent) - 1 = 65,215 bytes
segments per batch     = floor(65,215 / 1448) = 45
payload per batch      = 45 x 1448 = 65,160 bytes
bytes on the wire each = 1500 + 14 (Ethernet) + 4 (FCS) + 8 (preamble) + 12 (gap) = 1538
wire time              = 45 x 1538 x 8 / 10^10 = 55.4 microseconds
```

The stack, netfilter, the qdisc and the driver handled one packet. The wire carried 45. On a receiver with GRO, the 45 frames can again become one or a few packets. A flow that cannot use these offloads needs 45 passes for the same data, within the same 55 microseconds, which leaves 1.23 microseconds per packet.

The batch leaves the NIC as one burst at line rate, which is the cost of the design. Switch buffers have to absorb it.

### Example 4: ring size against the softirq budget

> [!info] Illustrative
> Calculated for 10 Gb/s and one RX queue. A minimum frame occupies 84 bytes on the wire: 64 + 8 + 12.

```text
minimum frames per second = 10^10 / (84 x 8) = 14.88 million, one per 67.2 ns
256-entry ring, minimum frames    = 256 x 67.2 ns  = 17.2 microseconds
256-entry ring, 1538-byte frames  = 256 x 1.23 us  = 315 microseconds
4096-entry ring, minimum frames   = 4096 x 67.2 ns = 275 microseconds
```

Now the softirq side. One run polls each scheduled queue once, so a single busy queue gets 64 packets per run, and at most 10 x 64 = 640 packets before `ksoftirqd` takes over. The budget of 300 matters only when at least five busy queues share a CPU: 4 x 64 = 256 is under 300, and the fifth poll brings it to 320.

At this rate, 640 packets arrive in 640 x 67.2 ns = 43 microseconds. To keep up, the CPU must also spend no more than 67.2 ns on each packet, which is about 200 cycles at 3 GHz.

Compare the two scales. The ring covers tens or hundreds of microseconds. The generic softirq limits and the scheduler work in milliseconds. If a CPU is kept away from its queue for one millisecond, none of these rings is large enough for small packets. A bigger ring helps with short bursts. It cannot fix a CPU that is too busy, and it adds queueing delay.

## Design lessons

### Make consecutive packets look alike

**Decision**: keep every header field constant across a burst, except those that advance in a predictable way.

**Trade-off**: you give up per-packet metadata such as a fresh timestamp or a random field in each packet's clear header, and in return the host can merge packets.

**Evidence**: GRO merges only if TTL, TOS, flags, acknowledgement number and all option bytes match (`net/ipv4/tcp_offload.c`, `include/net/gro.h`). An encrypted protocol cannot meet such rules for its inner fields. It has to rely on batching whole UDP datagrams of equal size, and do its own per-packet work above that.

### Use equal-sized packets, with only the last one short

**Decision**: split a message into identical sizes and let only the tail differ.

**Trade-off**: message boundaries do not line up with packets. Small messages sent as separate packets of mixed size lose the benefit.

**Evidence**: TSO, USO and GSO describe a batch with a single number, `gso_size`. TCP and UDP GRO both end a batch at the first size mismatch.

### Put flow identity where hosts and NICs already look

**Decision**: run over UDP, or accept that your flows look like one flow.

**Trade-off**: eight bytes of UDP header, in exchange for load spreading at every hop.

**Evidence**: the Linux software flow hash reads ports only for a short fixed list: TCP, UDP, DCCP, SCTP, UDP-Lite, and the security parameter index of ESP and AH (`include/linux/in.h`, `proto_ports_offset`). For a new IP protocol number, only addresses and protocol are hashed. All traffic between two hosts would then share one queue and one CPU.

### Never depend on IP fragmentation

**Decision**: size packets to the path MTU inside the protocol.

**Trade-off**: you must discover the MTU yourself (see [[09 - ICMP, Path MTU and Fragmentation]]).

**Evidence**: later fragments carry no ports. The Linux flow dissector skips ports for fragments, and GRO refuses them. A large fragmented datagram therefore loses load spreading and merging, as well as being fragile in the network.

### Choose an integrity check that existing hardware can compute

**Decision**: for a cleartext checksum, use the 16-bit Internet checksum over a range that runs to the end of the packet, with the field at a fixed offset. For anything stronger, plan for authenticated encryption, which already has fast CPU instructions.

**Trade-off**: the Internet checksum is weak (see [[02 - Bits, Signals and the Physical Link]]).

**Evidence**: the generic transmit offload supports exactly one such checksum per packet (`Documentation/networking/checksum-offloads.rst`). CRC32c needs a dedicated feature flag. Even with a well-shaped checksum, hardware may be narrower than the kernel's interface: the `igb` driver recognises only the TCP, UDP and SCTP checksum offsets and falls back to software for others.

### Treat the receiving host as part of the lossy path

**Decision**: include flow control, and let the receiver say how much it can take.

**Trade-off**: extra state and feedback traffic.

**Evidence**: a UDP socket drops silently when full, and Example 2 shows how little "full" can be. Credit counted in payload bytes also misjudges memory. The kernel charges `truesize`, so many tiny messages use far more than their size. Consider limiting the number of messages as well as the number of bytes.

### Do not tie the protocol's clock to one ACK per packet

**Decision**: make acknowledgements cumulative or range-based, and let one ACK cover any number of packets.

**Trade-off**: the sender sees coarser feedback and must pace, because a single ACK can release a large burst.

**Evidence**: after GRO, the receiver's transport sees one packet where the wire carried dozens. RFC 9293 section 3.8.6.3 names GRO among the practices that reduce the number of ACKs. Arrival times are blurred too, because interrupt coalescing and polling deliver packets in groups. Use NIC or driver timestamps if you measure delay.

### Keep your queue where you can still change your mind

**Decision**: hold data in the protocol, and hand the host only about a millisecond's worth.

**Trade-off**: more wake-ups, and a dependency on timely completion signals.

**Evidence**: TSQ and BQL exist for this reason. Data already in the ring or qdisc cannot be reprioritised, cancelled or replaced by a retransmission.

### Allow one association to use several flows

**Decision**: let a connection spread over multiple 5-tuples, with ordering kept per stream.

**Trade-off**: the protocol has to handle reordering between flows, and congestion control across them.

**Evidence**: RSS, RPS, RFS and TX queue selection all keep one flow in order by keeping it on one queue or CPU at a time. That protection is also a ceiling on single-flow throughput.

## Failure modes

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `missed` rises in `ip -s link` during bursts | RX ring too small for the burst, or its CPU was busy elsewhere | Enlarge the ring with `ethtool -G`, spread interrupts, move heavy work off that CPU |
| `missed` rises and one CPU is at 100% softirq | One queue gets most traffic: a single large flow, or a tunnel with no entropy in its outer header | Check the RSS hash fields, use several flows, use a tunnel that varies its outer UDP source port, use RPS for tunnels |
| Column 3 of `softnet_stat` rises, with nothing missed | Many busy queues share one CPU, or a run took too long | Usually harmless. If latency suffers, spread the queues over CPUs, then try a larger budget |
| `ksoftirqd/N` is busy, with no squeezes | One queue has more work than its CPU can do in passing | Spread flows over more queues, reduce work per packet |
| Column 2 of `softnet_stat` rises | Per-CPU backlog overflow: RPS, veth or loopback | Spread RPS over more CPUs, raise `netdev_max_backlog`, reduce work per packet on the path |
| `UdpRcvbufErrors` rises | The application reads too slowly or stalls | Read in batches, use more sockets with `SO_REUSEPORT`, raise the socket's receive buffer |
| UDP throughput far below TCP on the same link | One pass through the stack per datagram | Use UDP GSO and GRO, see [[16 - Sockets and IO Models]] |
| Throughput falls after adding a tunnel or an option | The packets no longer qualify for TSO or GRO | Compare `ethtool -k` on the device, check packet sizes in a capture on the receiver |
| Good throughput but poor latency under load | Deep queue in the qdisc or ring | Use `fq` or `fq_codel`, confirm the driver supports BQL |
| Reordering inside one flow on the host | RSS, RPS or queue settings changed under load, or a flow mixes fragments with whole packets | Keep steering stable, avoid fragmentation |
| Capture shows bad checksums or frames above the MTU | Offloads, seen from inside the host | Nothing is wrong. Capture on another machine to see the wire |

## Debugging

Work along the path and stop at the first counter that moves. Take two readings some seconds apart, because totals since boot say little.

| Step | Question | Command |
| --- | --- | --- |
| 1 | Did the NIC lose it? | `ip -s -s link show dev eth0`, `ethtool -S eth0`, `ethtool -g eth0` |
| 2 | Is one CPU overloaded? | `cat /proc/interrupts`, `cat /proc/softirqs`, `mpstat -P ALL 1` |
| 3 | Did softirq processing fall behind? | `cat /proc/net/softnet_stat` |
| 4 | Did IP, UDP or TCP reject it? | `nstat -az`, filtered for the names in the drop table |
| 5 | Is a socket full? | `ss -uam` or `ss -tmi`, field `skmem` |
| 6 | Did the transmit queue drop it? | `tc -s qdisc show dev eth0` |
| 7 | Still unknown? | Trace `skb:kfree_skb` and group by reason and location |

**Reading `softnet_stat`.** There is one line per online CPU, and all values are hexadecimal.

| Column | Meaning |
| --- | --- |
| 1 | Packets processed by core receive. A packet that restarts the loop, for example for a VLAN device, counts again |
| 2 | Dropped at the backlog, including by flow limit |
| 3 | `time_squeeze`: the budget or time limit was reached with work possibly left |
| 4 to 9 | Always zero, kept for compatibility |
| 10 | Times this CPU was woken by another CPU for RPS |
| 11 | Dropped by flow limit |
| 12 | Current backlog length |
| 13 | CPU number |
| 14, 15 | The two parts of the backlog length: input queue and process queue |

**Reading `skmem` in `ss`.** `r` is memory in use for receive and `rb` is its limit. `t` is memory handed to the lower layers for transmit, and `tb` is the send limit. `bl` is the socket backlog, and `d` is the number of packets dropped by this socket.

**Finding the drop reason.** Either of these prints the reason and the kernel function for each drop. Both need root, and they add overhead on a host that drops a lot.

```bash
perf record -e skb:kfree_skb -a -- sleep 10 && perf script
bpftrace -e 'tracepoint:skb:kfree_skb { @[args->reason, ksym(args->location)] = count(); }'
```

The second prints numeric reasons. The numbers can change between kernel versions, so map them with the `enum skb_drop_reason` of the running kernel. Not every reason is a fault: `TCP_OLD_DATA`, for example, is only a duplicate. The wider method is in [[36 - Measuring and Debugging Networks]].

**Where a capture sits.** On receive, the tap is after GRO and before tc and netfilter. On transmit, it is after netfilter, the qdisc and software GSO, but before the NIC's TSO and checksum. So a transmit capture shows large packets only if the NIC does the splitting.

### Where standards and implementations differ

| Topic | What the standard says | What Linux v7.4 does | What it means for you |
| --- | --- | --- | --- |
| IP packet counters | `ipSystemStatsInReceives` is the total number of input IP datagrams received, and `ipSystemStatsOutTransmits` those supplied to the lower layers (RFC 4293 section 5) | `IpInReceives` counts packets after GRO, and `IpOutTransmits` counts a GSO packet once (`include/net/snmp.h`, `Documentation/networking/snmp_counter.rst`) | These are not packet rates on the wire. The ECN counters, such as `IpExtInNoECTPkts`, do count each segment |
| TCP segment counters | `tcpInSegs` is the total number of segments received (RFC 4022) | `TcpInSegs` adds one per merged packet, while `TcpOutSegs` counts every segment of a GSO packet (`net/ipv4/tcp_ipv4.c`, `net/ipv4/tcp_output.c`) | Never compare one host's `TcpOutSegs` with its peer's `TcpInSegs` to estimate loss |
| ACK frequency | An ACK SHOULD be sent for at least every second full-sized segment (RFC 9293 section 3.8.6.3, RFC 5681 section 4.2) | The check runs once per merged packet, so one ACK can cover dozens of segments (`net/ipv4/tcp_input.c`, `__tcp_ack_snd_check`) | RFC 9293 acknowledges the practice. A sender must not assume a steady ACK clock |

## Checklist

- [ ] I can name the queues on the receive and transmit paths, in order, and the limit of each.
- [ ] I know how many RX queues the host has, which CPUs serve them, and whether RPS is on.
- [ ] I read `missed` and `dropped` separately.
- [ ] I have baseline values for `softnet_stat`, `nstat` and `tc -s qdisc` from a healthy period.
- [ ] UDP receive buffers are sized in `truesize`, not in payload bytes, and `UdpRcvbufErrors` is monitored.
- [ ] I know which offloads are active, and I remember them when I read a capture.
- [ ] My protocol's packets are equal-sized, unfragmented, carry ports, and have stable headers within a burst.
- [ ] My protocol works when ACKs arrive rarely and data arrives in clumps.

## Try it yourself

Use two network namespaces joined by a veth pair, or loopback, on a machine where experiments are safe.

1. **Overflow a UDP socket.** Send small datagrams to a receiver that sleeps between reads. Observe how many it holds before `UdpRcvbufErrors` moves, and compare that number with the payload size and with `skmem`.
2. **See segmentation offload from inside.** Run a bulk TCP transfer over the veth pair and capture on it, first with segmentation offloads on and then off. Observe packet sizes, CPU use and throughput.
3. **Name a drop.** Send UDP to a closed port, then to a port blocked by an nftables rule. Observe which counters move in each case, and which drop reason the tracepoint shows.

## Sources

Standards:

- RFC 9293, Transmission Control Protocol (TCP), section 3.8.6.3.
- RFC 5681, TCP Congestion Control, section 4.2.
- RFC 2018, TCP Selective Acknowledgment Options, section 8.
- RFC 1122, Requirements for Internet Hosts - Communication Layers, sections 3.2.1.2 and 4.1.3.4, for the duty to discard packets with bad checksums.
- RFC 4293, Management Information Base for the Internet Protocol (IP).
- RFC 4022, Management Information Base for the Transmission Control Protocol (TCP).

Kernel documentation, Linux v7.4:

- `Documentation/networking/`: `napi.rst`, `scaling.rst`, `segmentation-offloads.rst`, `checksum-offloads.rst`, `statistics.rst`, `snmp_counter.rst`, `driver.rst`, `ip-sysctl.rst`.
- `Documentation/admin-guide/sysctl/net.rst`.
- `Documentation/ABI/testing/sysfs-class-net-queues`, for steering and byte queue limits.

Kernel source, Linux v7.4:

- `net/core/`: `dev.c`, `gro.c`, `skbuff.c`, `sock.c`, `neighbour.c`, `flow_dissector.c`, `hotdata.c`, `net-procfs.c`.
- `net/ipv4/`: `ip_input.c`, `ip_forward.c`, `ip_output.c`, `route.c`, `af_inet.c`, `tcp_ipv4.c`, `tcp_input.c`, `tcp_output.c`, `tcp_offload.c`, `tcp.c`, `udp.c`, `udp_offload.c`, `proc.c`.
- `net/sched/sch_generic.c`, `net/netfilter/core.c`, `kernel/softirq.c`.
- `include/linux/skbuff.h`, `include/linux/in.h`, `include/linux/dynamic_queue_limits.h`, `include/net/gro.h`, `include/net/dropreason-core.h`, `include/uapi/linux/if_link.h`, `include/uapi/linux/netfilter_ipv4.h`.
- `drivers/net/ethernet/intel/igb/`, `drivers/net/veth.c` and `drivers/net/loopback.c`, as example drivers.

Tools: iproute2 v7.4.0, `man/man8/ss.8` and `ip/ipaddress.c`.

## Self-check questions

1. Why does a busy NIC queue raise almost no interrupts?
2. A host shows `missed` rising. Will a larger `netdev_max_backlog` help?
3. A UDP socket has a 212,992-byte buffer and receives 100-byte datagrams. Why might it hold fewer than 100 of them?
4. Your new protocol uses its own IP protocol number. What happens to its traffic on a 16-queue receiver?
5. Name three header differences that stop GRO from merging two consecutive TCP segments.
6. A capture on the sender shows a 65,212-byte IP packet with a bad TCP checksum on a 1500-byte MTU link. Is something wrong?
7. Why does RFS wait before it moves a flow to the application's new CPU?
8. An application's UDP `sendmsg()` calls all succeed, yet some datagrams never leave the host. How can that be?

> [!success]- Answers
> 1. The first interrupt schedules NAPI and the queue's interrupt stays masked. The kernel polls until the ring is empty and only then unmasks it.
> 2. No. Missed packets were dropped by the NIC because the ring was full. The backlog is used only by RPS, RFS and software devices.
> 3. The buffer is charged in `truesize`. If the driver uses a 2,048-byte buffer per packet, each datagram costs about 2,304 bytes, so 92 fit.
> 4. Without ports, the Linux software hash covers only addresses and protocol, so all traffic between two hosts lands on one CPU. A NIC that does not know the protocol cannot do better with a hash of addresses.
> 5. Any three of: different TTL, DSCP or ECN bits, different acknowledgement number, different option bytes such as the timestamp, a sequence gap, IP options, or a larger payload than the first segment.
> 6. No. The tap is before the NIC's segmentation and checksum work. The large packet is a TSO batch (45 x 1448 + 52 = 65,212), and the checksum field holds only the pseudo-header sum.
> 7. Packets still queued on the old CPU could be processed after newer packets on the new CPU. Waiting until the old ones are done keeps the flow in order.
> 8. A local queue such as the qdisc dropped them. Linux counts this in `UdpSndbufErrors` but returns success unless `IP_RECVERR` is set on the socket.

**Next:** [[16 - Sockets and IO Models]]
