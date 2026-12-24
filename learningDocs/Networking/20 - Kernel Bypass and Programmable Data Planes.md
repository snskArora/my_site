#networking #linux

# Kernel Bypass and Programmable Data Planes

> [!abstract] What you will learn
> - What a per-packet time budget is, and why it is the reason these technologies exist
> - What eBPF is, where it hooks into the Linux network path, and what the verifier allows
> - How XDP, tc (tcx) hooks and AF_XDP work, and what each one skips
> - How DPDK and other user-space stacks take over a network card, and what you must rebuild when they do
> - What NICs, SmartNICs and DPUs can offload, and why offloads favour protocols they already know
> - How RDMA and RoCEv2 move the transport into the NIC, and what P4 programs
> - How to choose where a new protocol should be implemented so that it can also be deployed

## Summary

The normal Linux packet path is general. Every packet gets a metadata structure, passes many optional hooks, is matched against routes and sockets, and is copied to the application. That costs hundreds of nanoseconds or more per packet. For most traffic this is fine, because large segments and offloads spread the cost over many bytes. For small packets at high rates it is not.

There are four ways to reduce that cost, and they differ in who runs the code and who owns the network interface card (NIC).

| Approach | Where your code runs | Who owns the NIC | What you give up |
|---|---|---|---|
| Programmable kernel (eBPF at tc, XDP and other hooks) | In the kernel, in a checked sandbox | Kernel driver | Free-form code; the program must satisfy the verifier |
| Partial bypass (AF_XDP) | In a user process, fed by an XDP program | Kernel driver, with selected queues shared | Kernel sockets, TCP, and routing for those packets |
| Full bypass (DPDK and similar) | In a user process with its own driver | The process, in most cases | Every kernel network service and tool on that port |
| Hardware (offloads, RDMA, P4 devices, DPUs) | In the NIC or switch | Firmware or a device program | Easy change, and portability between vendors |

The central point for a protocol designer is this: these are choices of *implementation*, but your wire format decides which of them are open to you. A protocol carried in UDP with a small fixed header can start in an ordinary socket, move to AF_XDP or DPDK when needed, and still be spread across CPU cores by today's NICs. A protocol with a new IP protocol number can use the same software, but most hardware will treat it as opaque.

File [[18 - The Linux Packet Path]] covers the normal path in detail, and [[19 - Sockets and IO Models]] covers the cheaper ways to use sockets. Read both before deciding that you need anything in this file.

## The per-packet budget

An Ethernet frame occupies more of the wire than its own length. Each frame also needs 8 bytes of preamble and start delimiter and a 12-byte gap, as explained in [[03 - Ethernet Frames and MAC Addressing]]. A minimum 64-byte frame therefore uses 84 bytes, or 672 bits.

| Link | 64-byte frames | Time per frame | 1518-byte frames | Time per frame |
|---|---|---|---|---|
| 10 Gb/s | 14.88 million/s | 67.2 ns | 0.81 million/s | 1230 ns |
| 25 Gb/s | 37.20 million/s | 26.9 ns | 2.03 million/s | 492 ns |
| 100 Gb/s | 148.81 million/s | 6.72 ns | 8.13 million/s | 123 ns |
| 400 Gb/s | 595.24 million/s | 1.68 ns | 32.51 million/s | 30.8 ns |

At 100 Gb/s with minimum frames, one 3.6 GHz core has about 24 clock cycles per packet. That is less than the time of one access to main memory on typical servers. No software design meets that on one core. The work must be spread across cores, done in batches, or moved into hardware.

With full-size frames the budget is about 18 times larger. This leads to the most useful conclusion in the file: **packets per second, not bits per second, is what software pays for**. Before you bypass anything, send fewer and larger packets, and use segmentation offload.

Where the normal path spends its time:

- **Per packet:** allocating and filling the `sk_buff` (the kernel's packet descriptor), running hooks, looking up routes and sockets, and waking the reader.
- **Per byte:** copying between kernel and user memory, checksums and encryption when not offloaded.
- **Per call:** entering and leaving the kernel.

RFC 4297 argues that at high speed the copying, not protocol processing, is the main overhead in network I/O. That is the argument that motivated RDMA. The two costs have different cures: batching and bypass reduce per-packet and per-call cost, while zero copy reduces per-byte cost.

## eBPF: running checked code in the kernel

eBPF is a small instruction set that the kernel can run safely on behalf of user space. RFC 9669 specifies the instruction set. It describes eBPF as technology "that can run untrusted programs in a privileged context", and notes that "BPF" is now a standalone name and no longer an acronym.

The life of a program:

1. You write restricted C (or another language) and compile it to BPF bytecode.
2. A loader passes the bytecode to the kernel with the `bpf()` system call.
3. The **verifier** simulates every path through the program. It rejects programs that could read outside packet bounds, use uninitialised data, or fail to finish.
4. A just-in-time (JIT) compiler turns the bytecode into native instructions.
5. The program is attached to a hook and runs on each event.

Programs keep state in **maps**: hash tables, arrays, longest-prefix-match tries, ring buffers and more, shared with user space. They call **helpers** (a stable list of kernel functions) and **kfuncs** (kernel functions exposed through what the kernel documentation calls an unstable interface).

| Limit in Linux v7.4 | Value | Source |
|---|---|---|
| Instructions the verifier will explore | 1,000,000 | `BPF_COMPLEXITY_LIMIT_INSNS`, `include/linux/bpf.h` |
| Program size for unprivileged programs | 4,096 instructions | `BPF_MAXINSNS`, `Documentation/bpf/bpf_design_QA.rst` |
| Base stack size | 512 bytes | `MAX_BPF_STACK`, `include/linux/filter.h` |
| Chained tail calls | 33 | `MAX_TAIL_CALL_CNT`, `include/linux/bpf.h` |

Two consequences matter for protocol work. First, the verifier must be able to prove that every packet access is in bounds, so a header with fixed offsets is easy to parse, while a chain of variable-length options needs a loop with a fixed upper bound. Second, the only reliable test of acceptance is to load the program. The kernel's own design notes say so: "The only way to know that the program is going to be accepted by the verifier is to try to load it."

Loading networking programs is a privileged operation. In v7.4 an XDP or tc program needs both `CAP_BPF` and `CAP_NET_ADMIN` (`kernel/bpf/syscall.c`). Unprivileged use of `bpf()` can be switched off entirely, and many kernels are built that way:

```properties
kernel.unprivileged_bpf_disabled = 2
net.core.bpf_jit_enable = 1
```

The value 2 disables unprivileged calls but lets an administrator change it later. The value 1 disables them until reboot.

### Where eBPF attaches in the network path

```mermaid
flowchart TD
  A["NIC receive queue"] --> B["Native XDP (in driver, no sk_buff yet)"]
  B -->|"XDP_PASS"| C["sk_buff built, GRO"]
  C --> D["Generic XDP (fallback)"]
  D --> E["Packet taps (tcpdump)"]
  E --> F["tc / tcx ingress"]
  F --> G["netfilter, routing"]
  G --> H["sk_lookup (listener and unconnected lookup)"]
  H --> I["Socket: reuseport select, sockmap, struct_ops"]
  B -->|"XDP_REDIRECT"| X["AF_XDP socket, other NIC or CPU"]
  B -->|"XDP_TX"| Y["Same NIC, transmit"]
```

| Hook | Sees | Typical use | Note for a new protocol |
|---|---|---|---|
| XDP | Raw frame, receive only | Drop, redirect, load-balance | Works for any EtherType or IP protocol |
| tc / tcx, ingress and egress | `sk_buff` with metadata | Container networking, encapsulation, marking | The normal place for programmable *transmit* |
| `sk_lookup` | Addresses, ports, protocol | One socket for many addresses or ports | TCP and UDP only |
| `sk_reuseport` | Packet and the socket group | Choose which worker gets a datagram | Can route by a connection ID inside UDP |
| `struct_ops` | Callbacks in kernel subsystems | TCP congestion control, queueing disciplines | Lets you change an algorithm without a kernel module |

In v7.4, `struct_ops` tables exist for TCP congestion control (`net/ipv4/bpf_tcp_ca.c`), a set of TCP event and header-option callbacks (`net/ipv4/bpf_tcp_ops.c`), and queueing disciplines (`net/sched/bpf_qdisc.c`). A new congestion controller for TCP can therefore ship as a loadable program. A completely new transport cannot: no hook registers a new socket type or IP protocol from eBPF.

## XDP: a decision before the stack

XDP (eXpress Data Path) runs an eBPF program on each received frame at the earliest software point. In native mode the driver calls it directly on the receive buffer, before an `sk_buff` exists. That is why it is cheap.

The program receives a small context (`struct xdp_md`) with pointers to the start and end of the data, the interface and the receive queue. It returns one of five verdicts:

| Verdict | Value | Meaning |
|---|---|---|
| `XDP_ABORTED` | 0 | Program error: drop, and fire the `xdp_exception` tracepoint |
| `XDP_DROP` | 1 | Drop; the driver can recycle the buffer at once |
| `XDP_PASS` | 2 | Continue into the normal stack |
| `XDP_TX` | 3 | Send the (possibly rewritten) frame back out of the same NIC |
| `XDP_REDIRECT` | 4 | Send to another device, another CPU, or an AF_XDP socket, using a map |

Redirect targets live in special maps: `DEVMAP` and `DEVMAP_HASH` (devices), `CPUMAP` (hand the raw frame to another CPU) and `XSKMAP` (AF_XDP sockets). Redirected frames are queued and flushed in bulk at the end of the driver's poll cycle, so the cost of touching the target is shared by a batch.

A program can grow or shrink the packet at the front with `bpf_xdp_adjust_head()`. The kernel guarantees `XDP_PACKET_HEADROOM`, 256 bytes, in front of the frame, which leaves space for adding tunnel headers.

### The three modes

| Mode | Where it runs | `ip link` keyword | Cost |
|---|---|---|---|
| Native (driver) | In the driver's receive loop | `xdpdrv` | Lowest software cost |
| Generic (SKB) | In the core stack, after the `sk_buff` is built | `xdpgeneric` | Loses the main benefit; useful for testing |
| Offloaded | On the NIC | `xdpoffload` | No host CPU cost, but rare hardware |

If you do not ask for a mode, the kernel uses native when the driver implements it and generic otherwise. Offload support is very narrow: in the v7.4 source tree, only the Netronome `nfp` driver and the `netdevsim` test driver handle hardware-mode programs.

> [!warning] Silent fallback
> With plain `xdp`, a driver without native support gives you generic mode without an error. Your program works but the performance does not appear. **Documented:** request `xdpdrv` (`ip-link(8)`) so that loading fails instead.

### What XDP does not do

- **No transmit hook.** XDP sees received frames only. Use tc egress for packets the host sends.
- **No stack services.** An XDP forwarder must do for itself what a router must do. RFC 1812 section 5.3.1 requires a forwarding router to reduce the TTL and to discard expired packets; XDP will happily send a frame whose TTL you forgot to change. The helper `bpf_fib_lookup()` lets a program use the kernel's routing and neighbour tables, but the header changes remain yours.
- **No reassembly.** Fragments arrive one by one, and only the first has the transport header.
- **Limited metadata.** Hardware results are available only through kfuncs that a driver may or may not implement. The set in v7.4 is receive timestamp, receive hash and VLAN tag.
- **Frame size limits.** Without multi-buffer support, the whole frame must fit in one buffer. Drivers refuse to attach, or refuse a larger MTU, when it does not fit. Programs that declare fragment support (section name `xdp.frags`) lift this on drivers that also support it.

## tc and tcx: programs with an sk_buff

The traffic control (tc) layer can run eBPF on ingress and on egress. The packet already has an `sk_buff`, so it costs more than XDP, but the program sees parsed metadata, can set marks and tunnel keys, and handles both directions on any device type.

**tcx** is the newer attachment method. Several programs can be attached to one hook in a defined order, and ownership is explicit through BPF links. In the kernel, tcx programs run first and the older tc classifiers run only if tcx returns "next" (`sch_handle_ingress()` in `net/core/dev.c`). The verdicts are `TCX_NEXT`, `TCX_PASS`, `TCX_DROP` and `TCX_REDIRECT`.

**netkit** is a virtual device pair for containers that runs a BPF program directly in its transmit function, as part of the device, not as an added layer (`drivers/net/netkit.c`). [[44 - Container and Cloud Networking]] covers how container networks use these.

**Rule of thumb:** use XDP when most packets will be dropped, bounced or redirected, and tc when most packets continue into the host stack. The reason is that XDP's saving is the avoided `sk_buff`, and you do not avoid it for packets you pass. Test it by counting verdicts on real traffic.

## AF_XDP: raw frames in user space, with the kernel driver

AF_XDP is a socket family that delivers whole frames to a user process through shared memory. The kernel driver still owns the NIC. An XDP program decides, per packet, whether it goes to the AF_XDP socket or into the normal stack.

### The four rings

All packet data lives in a **UMEM**, a region of user memory divided into equal chunks and registered with the kernel. Ownership of chunks moves between the application and the kernel through four rings. Each ring has exactly one producer and one consumer, so no locks are needed.

| Ring | Producer | Consumer | Carries |
|---|---|---|---|
| Fill | Application | Kernel | Empty chunks for reception (64-bit address) |
| RX | Kernel | Application | Received frames (`struct xdp_desc`) |
| TX | Application | Kernel | Frames to send (`struct xdp_desc`) |
| Completion | Kernel | Application | Chunks the kernel has finished with (64-bit address) |

```text
struct xdp_desc, 16 bytes per RX or TX entry

 byte 0        8        12       16
 +-------------+---------+--------+
 | addr (64)   | len(32) | opt(32)|
 +-------------+---------+--------+
 addr = offset into the UMEM, opt bit 0 = packet continues in next descriptor
```

```mermaid
sequenceDiagram
  participant A as "Application"
  participant K as "Kernel and driver"
  participant N as "NIC"
  A->>K: "Fill ring: chunk addresses"
  K->>N: "Post chunks as receive buffers (zero-copy mode)"
  N->>K: "DMA frame into chunk"
  K->>K: "XDP program returns XDP_REDIRECT into XSKMAP"
  K->>A: "RX ring: address and length"
  A->>K: "TX ring: address and length of reply"
  K->>N: "Transmit"
  K->>A: "Completion ring: chunk is free again"
```

A completion only returns ownership of the chunk. The kernel documentation is explicit that it does not guarantee that the packet was sent.

### Copy mode, zero-copy mode and wake-ups

- **Zero-copy:** the NIC writes directly into the UMEM. This needs driver support.
- **Copy:** the kernel copies each frame into the UMEM. It works with any driver, through native or generic XDP.

By default `bind()` tries zero-copy and falls back to copy. Pass `XDP_ZEROCOPY` to fail instead of falling back. The `XDP_USE_NEED_WAKEUP` flag tells the application when a system call is really needed, and the kernel documentation recommends always enabling it.

### The queue binding rule

A socket is bound to one device *and one receive queue*. It gets only traffic that the NIC places in that queue. If your protocol's packets arrive on another queue, the socket sees nothing. You must either steer the flow to the queue (`ethtool -N`), reduce the number of queues, or open one socket per queue.

This is where the wire format matters. Steering rules match known fields such as UDP ports. A new IP protocol may have no matching rule type on your NIC beyond addresses.

### Security and containers

Creating the socket requires `CAP_NET_RAW` in the user namespace that owns the network namespace (`net/xdp/xsk.c`). The application then sees raw frames, including any that the XDP program redirects by mistake. A privileged process can create the socket, restrict it to one interface with `SO_BINDTODEVICE`, and pass it to an unprivileged one.

In v7.4 a virtual netkit device can hold a **lease** on a physical NIC queue. The netdev netlink specification describes this as useful for AF_XDP and memory providers, so that applications in containers can bind against a virtual device. It is recent, so check your kernel and driver.

## DPDK and poll-mode drivers

DPDK (Data Plane Development Kit) is a set of user-space libraries and drivers. Its **poll-mode drivers** (PMDs) read and write the NIC's descriptor rings from the application and check for packets in a loop, without receive interrupts. This section describes release 26.11.

What makes it fast is a set of choices that work together:

- **Polling** removes interrupt and wake-up cost.
- **Bursts** share fixed costs. Applications receive and send arrays of packets.
- **One queue per core** removes locks. The documentation warns never to share a queue between cores without specific hardware support.
- **Huge pages** reduce address-translation misses for packet buffers.
- **Local memory** keeps buffers on the same NUMA node (the memory attached to the same processor) as the core and NIC.

### How the process gets the NIC

| Method | How | Effect |
|---|---|---|
| VFIO (`vfio-pci`) | Unbind the port from its kernel driver; the IOMMU (hardware that limits what memory a device can access) confines the device | Recommended by DPDK; the port disappears from Linux |
| UIO | Unbind, no IOMMU protection | DPDK calls it inherently unsafe |
| Bifurcated driver | The kernel driver stays; hardware splits flows between kernel and application | `ethtool` and the normal stack still work on the port |
| AF_XDP PMD | DPDK on top of an AF_XDP socket | Keeps the kernel driver; needs an XDP program |

### What you must rebuild

When a port leaves the kernel, so do ARP and Neighbor Discovery, routing, ICMP handling, path MTU discovery, firewall rules, TCP, `tcpdump`, `ss` and the interface counters. The application or its framework must provide whatever it needs. For a small closed system that may be nothing. For a general host it is a second operating system for networking.

### User-space network stacks

A user-space stack fills some of that gap. They are not all built for speed:

| Stack | Purpose (as its own documentation states) | How packets reach it |
|---|---|---|
| FD.io VPP | Layer 2-4 stack that processes packets in vectors (batches) | DPDK and other drivers |
| gVisor netstack | Isolation: a sandbox does not use the host's TCP/IP stack | AF_PACKET, AF_XDP, shared memory |
| Snap (Google, 2019 paper) | Host networking as an upgradable user-space service, including its own reliable transport | Its own user-space modules |
| QUIC libraries | A transport in user space over ordinary UDP sockets | Normal kernel sockets |

The last row is the important one. QUIC shows that a transport can live in user space *without* kernel bypass. RFC 9308 section 2 gives the reason for the UDP substrate: it "enables userspace implementation and permits traversal of network middleboxes (including NAT) without requiring updates to existing network infrastructure." See [[27 - QUIC]].

## When bypass pays, and what it costs

### Published measurements

These numbers are from papers of their time. Use them for ratios, not as predictions for your hardware.

| Test (single core, small packets) | Result | Source |
|---|---|---|
| Drop, Linux with connection tracking | 1.8 million packets/s | XDP paper, CoNEXT 2018 |
| Drop, Linux at the earliest iptables point (raw table) | 4.8 million packets/s | Same |
| Drop, native XDP | 24 million packets/s | Same |
| Drop, DPDK | 43.5 million packets/s | Same |
| AF_XDP receive and drop, before and after proposed optimisations | 15.1 and 39.3 million packets/s | AF_XDP paper, Linux Plumbers 2018 |

The first four were measured on one 3.6 GHz Xeon system with 100 Gb/s NICs and a pre-release of Linux 4.18. The AF_XDP test used different hardware (2.7 GHz, 40 Gb/s NICs), with the application and the driver on separate cores, so it must not be compared directly with the rows above.

Two more results from the XDP paper are as useful as the peak rates. DPDK used 100% of its core at every load, while XDP's CPU use followed the offered load. And adding an XDP program that only counts packets and passes them on reduced the Linux drop rate from 4.8 to 4.5 million packets/s, about 13.3 ns per packet. XDP is a tax on every packet that you do not drop or redirect.

### The cost side

| Cost | AF_XDP | DPDK with VFIO | RDMA |
|---|---|---|---|
| CPU when idle | Low with interrupts, high if busy polling | One full core per polling thread, unless power management is added | Low |
| Memory | Pinned UMEM | Huge pages reserved in advance | Pinned registered regions |
| Kernel tools | Work for traffic not redirected | Do not see the port | Do not see the data path |
| Isolation between tenants | Kernel driver and XDP program | IOMMU and virtual functions | NIC enforces memory keys |
| Portability | Any NIC in copy mode | NICs with a PMD | RDMA-capable NICs only |

**Rule of thumb:** try these in order, and stop when you meet the target: larger packets and offloads (GSO, GRO), batching system calls, `SO_REUSEPORT` with one socket per core, busy polling, XDP for early drops, AF_XDP, then DPDK. Each step costs more to operate than the one before. Test each step at your real packet size distribution, and record CPU cycles per packet, not only throughput.

There is also a middle path that keeps the kernel's TCP and removes only the copy. **io_uring zero-copy receive** places TCP payload in user memory, and **device memory TCP** places it in accelerator memory. In both, the kernel still processes the headers. Both need a NIC with header/data split and flow steering, which again means a header format the NIC can parse.

## Hardware offload: SmartNICs, DPUs and flow offload

A plain NIC already does work for the host: checksums, segmentation, and receive-side scaling (RSS), which spreads flows over queues by hashing header fields. More capable devices do more.

| Device class | What it adds | Example in Linux terms |
|---|---|---|
| NIC with stateless offloads | Checksum, segmentation, RSS, flow steering | `ethtool -k`, `ethtool -N` |
| SmartNIC | An embedded switch between the wire, the host and virtual functions; flow rules in hardware | tc flower offload with representor devices |
| DPU (data processing unit) | General-purpose cores on the card that run their own software | A separate computer in the data path |

The names are marketing terms with soft edges. The kernel's documentation says only that such designs "are variously called SmartNICs or DPUs". A **representor** is a normal Linux network device that stands for one port of the card's internal switch. Packets that match no hardware rule arrive on the representor, so software handles the first packets of a flow and hardware handles the rest.

AWS Nitro Cards are a large deployed example of the DPU idea. AWS describes them as cards with their own system-on-chip processors and firmware, physically separate from the host's main board, that implement VPC networking and storage and perform the encryption for them (page read 2026-12-24).

### Two ways to offload flows in Linux

- **tc flower:** a rule matches header fields and applies actions. The flag `skip_sw` means "hardware only, fail if impossible", and `skip_hw` means "software only".
- **netfilter flowtable:** after a connection is established, a rule adds it to a table that bypasses the normal forwarding path. The software version works on any device. The `offload` flag asks for hardware. In v7.4 the entries cover TCP, UDP and GRE (Generic Routing Encapsulation). TCP FIN and RST, fragments and packets above the MTU go back to the normal path.

Both show the same pattern: **the hardware handles the common case of known protocols, and software handles everything else**. The kernel's flow dissector, the parser that feeds flower, has a fixed list of keys, and each driver supports a subset. For example, the Intel `ice` driver rejects a rule that uses a key outside its list with "Unsupported key used".

### Offload and stateful protocols

Offloading state is harder than offloading arithmetic. Kernel TLS offload shows why. The NIC can encrypt TLS records only while it sees the TCP stream in order. When segments are retransmitted or reordered, the driver, the NIC and the kernel must resynchronise. The lesson is general: if each packet can be processed using only its own header, offload is simple. If a packet depends on earlier packets, offload needs a recovery mechanism.

## RDMA and RoCEv2

RDMA (Remote Direct Memory Access) moves the transport protocol into the NIC. The application asks the NIC to transfer memory, and the NIC does segmentation, acknowledgement, retransmission and placement into the remote application's memory. The remote CPU need not take part in the transfer.

The main ideas:

| Term | Meaning |
|---|---|
| Verbs | The API to RDMA hardware. Setup goes through the kernel; data transfer writes directly to mapped NIC registers without a system call |
| Queue pair (QP) | A send queue and a receive queue, the endpoint of communication |
| Completion queue | Where the NIC reports finished work |
| Memory region | Pinned, registered memory that the NIC may access, named by a key |
| Send / receive | Two-sided: the receiver supplies the buffer |
| Write / read | One-sided: the initiator names the remote memory address and key |

RDMA has three common wire forms:

| Form | Carried over | Loss handling | Routable |
|---|---|---|---|
| InfiniBand | Its own link layer | Own transport | Within the InfiniBand fabric |
| RoCEv2 (RDMA over Converged Ethernet, version 2) | UDP destination port 4791 over IP | InfiniBand transport in the NIC | Yes, over IP |
| iWARP | TCP or SCTP (RFC 5040, 5041, 5044) | The underlying transport | Yes, over IP |

### The RoCEv2 packet

```text
| Ethernet 14 | IPv4 20 or IPv6 40 | UDP 8 | BTH 12 | ext. headers | payload | ICRC 4 | FCS 4 |
```

The BTH (Base Transport Header) is 12 bytes:

| Field | Bits | Meaning |
|---|---|---|
| Opcode | 8 | Transport type and operation, for example 0x04 = reliable connection, "send only" |
| Solicited event | 1 | Ask the receiver to raise an event |
| Migration state | 1 | Path migration |
| Pad count | 2 | Padding bytes added to the payload |
| Transport version | 4 | 0 |
| Partition key | 16 | Isolation group |
| FECN, BECN | 1 + 1 | Congestion marks, forward and backward |
| Reserved | 6 | |
| Destination QP | 24 | Which queue pair receives this packet |
| Acknowledge request | 1 | Ask for an acknowledgement |
| Reserved | 7 | |
| Packet sequence number | 24 | For ordering and loss detection |

> [!info] Where this layout comes from
> The InfiniBand specification is published by the InfiniBand Trade Association and was not read for this file. The layout is from the Linux software implementation of RoCE, `drivers/infiniband/sw/rxe/rxe_hdr.h` at v7.4. The port number is from the IANA registry.

Three design choices stand out:

- **UDP for entropy, not for ports.** The source port carries no endpoint meaning. Linux derives it from a flow label and sets the top two bits, giving 49152-65535, so that equal-cost paths and RSS can tell flows apart.
- **An end-to-end check that survives routers.** The ICRC (invariant CRC) is a CRC-32 over the packet, with the fields that routers may change replaced by ones. These include TTL, the DSCP and ECN byte and the checksums.
- **A fixed header that hardware can parse.** The opcode alone tells the NIC which extension headers follow.

### What it depends on

Classic RoCE deployments rely on the network not dropping packets, using priority flow control (PFC). Microsoft's 2016 SIGCOMM paper reports what happens when that assumption breaks. Their NIC vendor's original recovery restarted the whole message after one loss ("go-back-0"). With a deterministic loss of 1 packet in 256 on a test link, the link was busy but the application made no progress. The fix was to restart from the lost packet ("go-back-N"). The same paper describes deadlocks and pause-frame storms caused by PFC. [[42 - Datacenter Networks]] covers these hazards.

AWS took a different route. Its Elastic Fabric Adapter (EFA) gives applications OS bypass through the Libfabric API with a transport named SRD (Scalable Reliable Datagram). AWS states that SRD relaxes in-order delivery and spreads packets over many paths, 64 at a time (AWS HPC Blog, June 2021). AWS also states that EFA traffic is not routable and cannot cross Availability Zones or VPCs (EC2 user guide, read 2026-12-24). That is a good example of a protocol that gains efficiency by limiting its scope.

One-sided access also changes the security model. Anyone who can present a valid key can read or write the memory it names. RFC 5042 analyses this for the IETF's RDMA protocols, and separates privileged from non-privileged users of the NIC for this reason. RoCEv2's ICRC detects corruption; it is not keyed and does not authenticate anything.

> [!warning] A checksum rule that RoCE bends
> Linux software RoCE sends a UDP checksum of zero, also over IPv6, and relies on the ICRC. IPv6 allows that only as an exception. See "Where standards and implementations differ" under Debugging before copying the idea.

## P4: programming the parser and the tables

P4 is a language for describing how a device processes packets. A P4 program defines three things: the headers and the parser that recognises them, the tables that match on fields and select actions, and the order in which these apply. The control plane fills the tables at run time, for example through the P4Runtime API.

A target can be a switch chip, a NIC, or software. An **architecture** describes what the target offers around the programmable parts. The P4 language consortium lists P4_16 version 1.2.5 (October 2024), P4Runtime 1.5.0 (February 2026), the Portable Switch Architecture 1.2 and the Portable NIC Architecture 0.7 (both December 2022) as current (read 2026-12-24).

For a protocol designer, P4 answers one question well: can a pipeline handle this header at line rate? Such pipelines work in fixed stages with limited state, so they reward headers that are short, fixed and at known offsets. Writing the parser for your protocol in P4 is a cheap test of the format, even if you never deploy it.

It is a weaker answer for deployment. Programmable switch hardware is not a safe assumption. The published source of Intel's Tofino development kit, for example, includes the simulation model but not the board packages needed for hardware, and says that Intel would stop granting access requests for those on 1 January 2026 (README read 2026-12-24).

## Where can a new protocol live?

| Substrate | Implement in | Existing NIC hashing and steering | Passes NAT and firewalls | Privilege needed |
|---|---|---|---|---|
| New EtherType | XDP, tc, AF_XDP, DPDK, AF_PACKET, kernel module | Usually MAC-level only | No, does not leave the L2 network | Yes |
| New IP protocol number | The same, plus raw sockets | Usually addresses only | Rarely on the internet | Yes |
| Inside UDP | Any of the above, or an ordinary socket | Yes, by ports | Mostly | No, for an ordinary socket |
| Inside TCP or TLS | Ordinary socket | Yes, with segmentation offload | Best | No |

The second row can be seen in the kernel itself. The function that finds ports for flow hashing, `proto_ports_offset()` in `include/linux/in.h`, knows TCP, UDP, DCCP, ESP, SCTP, UDP-Lite and AH. For any other protocol number it returns an error, so no ports are found. All traffic between two addresses then looks like one flow, unless the packets carry something else the kernel hashes, such as an IPv6 flow label. On an equal-cost network, or with software receive steering, that is one path and one core.

For experiments there are reserved code points: IP protocol numbers 253 and 254 (RFC 3692, RFC 4727) and EtherTypes 0x88B5 and 0x88B6 (IANA registry, "Local Experimental"). They are for testing and must not ship. [[53 - Specifying, Testing and Deploying a Protocol]] explains how to get real ones, and [[15 - NAT, Firewalls and Middleboxes]] explains why the third column looks as it does.

A practical staged plan, **rule of thumb**:

1. Build the first version over UDP with ordinary sockets, using batching and UDP segmentation offload. Everyone can run it.
2. Keep packet input and output behind a small interface in the code, so the protocol logic takes a buffer and a timestamp and returns buffers.
3. Add an AF_XDP back end where measurements show that the socket path is the limit.
4. Use XDP for the jobs that must happen before any state is touched: dropping floods, version filtering, and routing by connection ID.
5. Consider hardware only when the format is stable. Hardware makes the format permanent.

The reasoning behind the order is that each step keeps the wire format unchanged and narrows the set of machines that can run it. Test it by checking that both back ends interoperate on the same port.

## Worked examples

### Decode a RoCEv2 packet

> [!info] Illustrative
> Built offline with scapy and a CRC routine that follows `drivers/infiniband/sw/rxe/rxe_icrc.c` at v7.4. It was never sent. Addresses are documentation addresses; the FCS is not shown.

A reliable-connection "send only" with a 12-byte payload:

```text
0000  02 00 00 00 00 02 02 00 00 00 00 01 08 00 45 02
0010  00 38 00 01 40 00 40 11 4e 60 c0 00 02 0a c6 33
0020  64 14 e5 c9 12 b7 00 24 00 00 04 00 ff ff 00 00
0030  00 12 80 00 01 00 6e 65 77 2d 70 72 6f 74 6f 63
0040  6f 6c a2 35 fd 1d
```

| Offset | Bytes | Field | Value |
|---|---|---|---|
| 0x0c | `08 00` | EtherType | IPv4 |
| 0x0f | `02` | DSCP and ECN | DSCP 0, ECN-capable (ECT(0)) |
| 0x10 | `00 38` | IPv4 total length | 56 = 20 + 36 |
| 0x17 | `11` | Protocol | 17, UDP |
| 0x22 | `e5 c9` | UDP source port | 58825 (entropy) |
| 0x24 | `12 b7` | UDP destination port | 4791, RoCEv2 |
| 0x26 | `00 24` | UDP length | 36 = 8 + 12 + 12 + 4 |
| 0x28 | `00 00` | UDP checksum | Not used |
| 0x2a | `04` | BTH opcode | Reliable connection, send only |
| 0x2b | `00` | Flags | No pad, version 0 |
| 0x2c | `ff ff` | Partition key | Default |
| 0x2e | `00 00 00 12` | Marks and destination QP | No marks, QP 18 |
| 0x32 | `80 00 01 00` | Ack request and sequence number | Ack requested, PSN 256 |
| 0x36 | 12 bytes | Payload | "new-protocol" |
| 0x42 | `a2 35 fd 1d` | ICRC | CRC-32 with masked fields |

The source port comes from a 20-bit flow label, here 0x2A5C3. Linux folds the top 6 bits into the low 14 and sets the two highest port bits:

```text
low 14 bits   0x2A5C3 & 0x3FFF        = 0x25C3
high 6 bits   0x2A5C3 >> 14           = 0x000A
XOR           0x25C3 ^ 0x000A         = 0x25C9
OR 0xC000     0x25C9 | 0xC000         = 0xE5C9 = 58825
```

If a router lowers the TTL from 64 to 63 and marks congestion, the IPv4 header checksum changes but the ICRC does not, because those fields are treated as all ones in the calculation.

### Overhead of RoCEv2 by MTU

> [!info] Illustrative
> Arithmetic from the header sizes above. The software driver reserves 80 bytes for headers (`RXE_MAX_HDR_LENGTH`) and rounds down to an InfiniBand MTU of 256, 512, 1024, 2048 or 4096.

Bytes on the wire per packet beside the payload: 14 Ethernet + 20 IPv4 + 8 UDP + 12 BTH + 4 ICRC + 4 FCS + 20 preamble and gap = 82.

| Interface MTU | Available (MTU - 80) | RDMA MTU used | Efficiency |
|---|---|---|---|
| 1500 | 1420 | 1024 | 1024 / 1106 = 92.6% |
| 9000 | 8920 | 4096 | 4096 / 4178 = 98.0% |

Power-of-two payloads are convenient for memory hardware, but on a 1500-byte MTU they leave 396 of 1420 available bytes unused. That is a trade-off to copy only on purpose.

### Size a UMEM and its rings

> [!info] Illustrative
> Arithmetic only, using the frame rates from the budget table.

Choose 4096-byte chunks and 4096 fill-ring entries. The memory is 4096 x 4096 = 16,777,216 bytes, or 16 MiB, pinned.

How long can the application stall before the kernel has no free chunk?

- 100 Gb/s of 1518-byte frames: 4096 / 8.13 million per second = 504 microseconds.
- 100 Gb/s of 64-byte frames: 4096 / 148.81 million per second = 27.5 microseconds.

A scheduler delay of one millisecond exceeds both. This is why such programs pin threads to dedicated cores, and why buffer sizes should be calculated in time, not in packets.

The kernel reserves 256 bytes of headroom in each chunk. A 2048-byte chunk therefore has 2048 - 256 = 1792 bytes for the frame. That is enough for a 1514-byte frame but not for a jumbo frame, which needs multi-buffer mode.

### An XDP filter for a protocol inside UDP

> [!info] Illustrative
> The protocol is invented. The code passed a C syntax check with stubbed helper headers. It was not compiled to BPF or loaded, so the verifier has not seen it. The includes, the licence line and the definition of the XSKMAP `xsks` are left out.

The program sends version 1 packets for UDP port 50000 to an AF_XDP socket, drops other versions, and leaves everything else to the kernel.

```c
struct demo_hdr {
	__u8 version;
	__u8 type;
	__be16 conn_id;
};

SEC("xdp")
int demo_rx(struct xdp_md *ctx)
{
	void *data = (void *)(long)ctx->data;
	void *end = (void *)(long)ctx->data_end;
	struct ethhdr *eth = data;
	struct iphdr *ip = (void *)(eth + 1);
	struct udphdr *udp = (void *)(ip + 1);
	struct demo_hdr *h = (void *)(udp + 1);

	if ((void *)(h + 1) > end)
		return XDP_PASS;
	if (eth->h_proto != bpf_htons(ETH_P_IP) || ip->ihl != 5 ||
	    ip->protocol != IPPROTO_UDP ||
	    (ip->frag_off & bpf_htons(0x3fff)))
		return XDP_PASS;
	if (udp->dest != bpf_htons(50000))
		return XDP_PASS;
	if (h->version != 1)
		return XDP_DROP;

	return bpf_redirect_map(&xsks, ctx->rx_queue_index, XDP_PASS);
}
```

What to notice:

- **One bounds check covers 14 + 20 + 8 + 4 = 46 bytes**, because every offset is fixed. This is the check the verifier needs.
- **IPv4 options are passed to the kernel** (`ihl != 5`), and so are fragments: the mask 0x3fff covers the "more fragments" bit and the 13-bit offset.
- **The map is indexed by receive queue**, following the queue binding rule. The last argument is the verdict if that slot is empty, so traffic falls back to the normal socket path.
- **It does not check the UDP checksum.** The application must.
- **VLAN tags and IPv6 are missing.** Real code needs both.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| Put the fields needed for steering at fixed offsets, early in the packet | Less room for flexible options in exchange for one bounds check in eBPF, and simple matching in NICs and P4 | The verifier must prove each access; RoCEv2's 12-byte BTH; AF_XDP steering needs the NIC to match fields |
| Carry the protocol in UDP unless you control every device | 8 bytes and a checksum rule, in exchange for hashing, steering and NAT traversal | `proto_ports_offset()` returns an error for unknown protocols; RFC 9308 section 2 |
| Vary the UDP source port per flow | Gives up the port as an identifier, in exchange for spreading over paths and cores | RoCEv2 port derivation in `include/rdma/ib_verbs.h` |
| Tolerate reordering | Receiver needs reassembly state, but packets can use many paths and cores | AWS on SRD: it relaxed ordering and reports lower tail latency |
| Design recovery for real loss, even in a "lossless" network | More state in the NIC or host, in exchange for not collapsing on rare loss | Microsoft 2016: go-back-0 made no progress at 1/256 loss |
| Make each packet independently processable | Larger per-packet overhead (its own number and authentication tag), in exchange for easy offload and parallelism | Kernel TLS offload needs resynchronisation when TCP segments arrive out of order |
| Separate mutable from immutable header fields | Needs a clear list in the specification, but allows an end-to-end check that survives forwarding | The ICRC masks TTL, traffic class and checksums |
| Design for batches and large packets | Can add delay while a batch fills, in exchange for far fewer per-packet costs | 24 cycles per minimum frame at 100 Gb/s against about 440 at 1518 bytes |
| Keep the protocol logic independent of packet I/O | One more internal interface, in exchange for moving between sockets, AF_XDP and DPDK without changing the wire | DPDK itself offers AF_XDP as one back end among many |
| Freeze the format before asking for hardware | Slower start, but hardware support turns early mistakes into permanent ones | Offload lists in v7.4 contain only established protocols |

Two broader lessons:

- **User space and kernel bypass are different choices.** User space gives fast deployment: you ship the transport with the application. Bypass gives packet rate. QUIC took the first without requiring the second. The Snap abstract credits its user-space design with fast development and with transparent upgrades, as well as over 3 times the throughput per core for RPC workloads.
- **Efficiency per packet comes from fewer decisions per packet.** Everything fast in this file removes a lookup, a copy, a lock or a wake-up. When you add a feature to your protocol, ask which of those it adds back.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| XDP program loads but is no faster than the normal stack | Generic mode was chosen because the driver has no native support | Check `ip link show` for `xdpgeneric`; request `xdpdrv` so it fails loudly |
| Attaching XDP fails, or the MTU can no longer be raised | Frame does not fit in one buffer. In the v7.4 `ena` driver the limit is a page minus headers, headroom and tail space | Lower the MTU, or use a multi-buffer (`xdp.frags`) program on a driver that supports it |
| Attaching XDP fails with "Native and generic XDP can't be active at the same time" | Another program is already attached in the other mode | Remove it first; find its owner before you do |
| Verifier rejects the program | A packet access is not proven in bounds, or the paths are too many | Add an explicit check against `data_end`; bound every loop; simplify variable-length parsing |
| AF_XDP socket receives nothing | Traffic lands on a queue with no socket bound | Steer the flow with `ethtool -N`, or bind one socket per queue |
| AF_XDP receives, then stops | The fill ring is empty, so the kernel has no free chunks | Return chunks promptly; size the ring for the longest stall |
| Corrupted AF_XDP packets | The same chunk is in two rings at once | Track the owner of each chunk; one owner at any time |
| Packets vanish after `XDP_REDIRECT` | The target cannot transmit redirected frames, or the target's queue is full | Count the `xdp_redirect_err` and `xdp_devmap_xmit` tracepoints |
| Redirect to a `veth` device fails | The peer has no NAPI (receive polling) instance, which `veth` needs to accept XDP frames | Enable GRO or attach an XDP program on the peer |
| `tcpdump` shows nothing for traffic that is arriving | XDP dropped or redirected it before the capture point | Use a tool that hooks XDP itself, such as `xdpdump` from xdp-tools, or driver counters |
| An interface disappears after starting DPDK | The port was bound to `vfio-pci` | Expected. Use a bifurcated or AF_XDP driver to share the port; never bind the management interface |
| A CPU core is at 100% with no traffic | Poll-mode driver or busy polling | Expected. Measure useful work per cycle instead, or add power management |
| One core or path is overloaded with a custom protocol | Hashing finds no ports, so all traffic between two hosts is one flow | Carry it in UDP and vary the source port, or steer explicitly |
| RDMA throughput collapses with small loss | Recovery resends far more than what was lost | Fix the loss source first; see [[42 - Datacenter Networks]] |

## Debugging

### Which path did the packet take?

Work from the wire upwards. With bypass, the usual tools show only part of the picture.

| Question | Where to look |
|---|---|
| Is an XDP program attached, and in which mode? | `ip -details link show dev eth0`; `bpftool net` also lists tc programs |
| Which programs and maps are loaded? | `bpftool prog show`, `bpftool map show` |
| Did XDP drop or redirect it? | `ethtool -S eth0`; counter names differ by driver, for example `rx_xdp_drop` in `mlx5` |
| Why did a redirect fail? | Tracepoints `xdp:xdp_redirect_err`, `xdp:xdp_redirect_map_err`, `xdp:xdp_exception` |
| Which queue received it? | `ethtool -S` per-queue counters; `ethtool -n` for steering rules |
| Is the AF_XDP socket in zero-copy mode? | `getsockopt(XDP_OPTIONS)`, flag `XDP_OPTIONS_ZEROCOPY` |
| Is the AF_XDP socket dropping? | `getsockopt(XDP_STATISTICS)` |
| Is a flow offloaded? | `conntrack -L` shows `[OFFLOAD]` or `[HW_OFFLOAD]`; `tc -s filter show` for flower |

The kernel documentation gives this one-liner to count all XDP tracepoints. It needs root and observes only:

```bash
bpftrace -e 'tracepoint:xdp:* { @cnt[probe] = count(); }'
```

`struct xdp_statistics` tells you which side is at fault:

| Counter | Meaning | Likely fix |
|---|---|---|
| `rx_ring_full` | The application is not consuming | Faster processing, more queues |
| `rx_fill_ring_empty_descs` | The application is not returning chunks | Refill earlier, larger ring |
| `rx_dropped` | Other receive drops, for example no buffer or a frame too large | Check the MTU and chunk size |
| `rx_invalid_descs`, `tx_invalid_descs` | Bad addresses or lengths | A bug in ring handling |

For programs dropped at a hook that has an `sk_buff`, the kernel records a drop reason. `TC_INGRESS`, `TC_EGRESS` and `XDP` (redirect failure in generic mode) are the ones relevant here. Native XDP drops have no `sk_buff` and so no drop reason. [[46 - Measuring and Debugging Networks]] shows how to read them.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| UDP checksum over IPv6 | RFC 8200 section 8.1: the sender must compute it. Zero is allowed only for protocols that use UDP as a tunnel encapsulation, on specific ports, following RFC 6936 | Linux software RoCE always writes zero (`prepare_udp_hdr()` in `drivers/infiniband/sw/rxe/rxe_net.c`), and its receive socket accepts zero. Integrity comes from the ICRC | RFC 6936 section 5 requires a non-IP payload to have a CRC or similar check, which the ICRC provides. Middleboxes may still drop such packets. For a new protocol, send a real checksum |
| Forwarding with XDP | RFC 1812 section 5.3.1: a forwarding router must reduce the TTL, and discard the packet at zero | The kernel does not check what an XDP program does before `XDP_TX` or `XDP_REDIRECT` | A missing decrement removes loop protection. Test for it |
| BPF instruction set | RFC 9669 defines the instructions and conformance groups | Linux v7.4 also accepts instructions that RFC 9669 does not list, such as load-acquire and store-release (`include/uapi/linux/bpf.h`) | Programs that use them are not portable to other runtimes that follow only the RFC |

The kernel's own documentation also lags its code in places. These are not standards, but they can mislead you:

| Topic | Document | Code at v7.4 |
|---|---|---|
| UMEM chunk size | `af_xdp.rst`: "can only be 2K or 4K" | Any power of two from 2048 to the page size; other sizes in unaligned mode (`net/xdp/xdp_umem.c`) |
| AF_XDP statistics | `af_xdp.rst` lists three counters | `struct xdp_statistics` has six |
| Empty XSKMAP slot | `af_xdp.rst`: the packet is dropped | The `flags` argument of `bpf_redirect_map()` chooses the verdict, as `map_cpumap.rst` describes for that map type |
| Loops in eBPF | `verifier.rst`: the first step disallows loops | Bounded loops are accepted, and a `bpf_loop()` helper exists |

## Checklist

- [ ] The target is stated in packets per second, packet size and latency percentile, not only in Gb/s.
- [ ] Larger packets, segmentation offload and system call batching were tried first and measured.
- [ ] CPU cycles per packet were measured before and after each change.
- [ ] The hashing and steering fields are ones that the chosen NICs understand.
- [ ] XDP mode is requested explicitly, and the MTU limit of each driver is known.
- [ ] The XDP program handles fragments, IP options, VLAN tags and IPv6, or passes them on.
- [ ] A path exists for traffic the fast path does not handle.
- [ ] Rings and buffers are sized in microseconds of stall, not only in packets.
- [ ] Services lost by bypass (neighbour resolution, ICMP, path MTU, firewall, capture) are replaced or declared unnecessary.
- [ ] The management interface is never handed to a user-space driver.
- [ ] VFIO with an IOMMU is used, not UIO or no-IOMMU mode.
- [ ] The protocol works, more slowly, on a machine with none of these features.

## Try it yourself

1. In two network namespaces joined by a `veth` pair, attach a small XDP program that drops ICMP echo requests. Goal: compare what `ping`, `tcpdump` and the `ethtool -S` counters show. Then repeat in generic mode.
2. Extend the program to count packets by IP protocol in a per-CPU map. Observe what changes when you send fragmented datagrams.
3. Write a parser for a header with a variable number of options, first with an unbounded loop and then with a fixed upper bound. Goal: read the verifier's messages, and decide what they imply for your own header design.
4. Bind an AF_XDP socket in copy mode to a `veth` device and stop refilling the fill ring. Observe which statistics counter grows.

## Sources

**Standards**

- RFC 9669, BPF Instruction Set Architecture (ISA)
- RFC 8200, Internet Protocol, Version 6 (IPv6) Specification, section 8.1
- RFC 6935, IPv6 and UDP Checksums for Tunneled Packets, and RFC 6936, Applicability Statement for the Use of IPv6 UDP Datagrams with Zero Checksums
- RFC 1812, Requirements for IP Version 4 Routers, section 5.3.1
- RFC 9308, Applicability of the QUIC Transport Protocol, section 2
- RFC 4297, Remote Direct Memory Access (RDMA) over IP Problem Statement
- RFC 5040, A Remote Direct Memory Access Protocol Specification; RFC 5041, Direct Data Placement over Reliable Transports; RFC 5044, Marker PDU Aligned Framing for TCP Specification; RFC 5042, Direct Data Placement Protocol (DDP) / Remote Direct Memory Access Protocol (RDMAP) Security (all updated by RFC 7146)
- RFC 3692, Assigning Experimental and Testing Numbers Considered Useful, and RFC 4727, Experimental Values In IPv4, IPv6, ICMPv4, ICMPv6, UDP, and TCP Headers
- IANA Service Name and Transport Protocol Port Number Registry (4791/udp) and IEEE 802 Numbers registry (0x88B5, 0x88B6), read 2026-12-24
- The InfiniBand and RoCEv2 specifications and the IEEE 802 standards were not read. RoCE facts come from Linux and IANA.

**Linux v7.4**

- `Documentation/networking/`: `af_xdp.rst`, `xdp-rx-metadata.rst`, `nf_flowtable.rst`, `representors.rst`, `tls-offload.rst`, `iou-zcrx.rst`, `devmem.rst`, `scaling.rst`
- `Documentation/bpf/`: `redirect.rst`, `verifier.rst`, `bpf_design_QA.rst`, `prog_sk_lookup.rst`, `map_cpumap.rst`
- `Documentation/admin-guide/sysctl/` (`kernel.rst`, `net.rst`), `Documentation/infiniband/user_verbs.rst`, `Documentation/netlink/specs/netdev.yaml`
- `include/uapi/linux/bpf.h`, `include/uapi/linux/if_xdp.h`, `include/linux/bpf.h`, `include/linux/filter.h`, `include/net/ip.h`, `include/rdma/ib_verbs.h`, `include/rdma/ib_pack.h`
- `net/core/dev.c`, `net/core/filter.c`, `net/xdp/xsk.c`, `net/xdp/xdp_umem.c`, `net/netfilter/nf_flow_table_ip.c`, `kernel/bpf/syscall.c`
- `drivers/net/netkit.c`, `drivers/net/veth.c`, `drivers/net/ethernet/amazon/ena/ena_xdp.h`, `drivers/net/ethernet/intel/ice/ice_tc_lib.c`, `drivers/infiniband/sw/rxe/`
- iproute2 v7.4.0: `ip-link(8)`, `tc-flower(8)`

**Project and vendor documentation, read 2026-12-24**

- DPDK 26.11 documentation: Poll Mode Driver, Linux Drivers, System Requirements, Power Management, AF_XDP Poll Mode Driver
- P4 Language Consortium, Specifications page; README of the GitHub repository `p4lang/open-p4studio`
- gVisor Networking Guide; FD.io VPP 25.10 documentation
- AWS: EC2 User Guide, Elastic Fabric Adapter; whitepaper The Security Design of the AWS Nitro System; AWS HPC Blog, "In the search for performance, there's more than one way to build a network", 22 June 2021

**Papers, for history and measurements**

- Høiland-Jørgensen and others, "The eXpress Data Path", ACM CoNEXT 2018
- Karlsson and Töpel, "The Path to DPDK Speeds for AF XDP", Linux Plumbers Conference 2018
- Guo and others, "RDMA over Commodity Ethernet at Scale", ACM SIGCOMM 2016
- Marty and others, "Snap: a Microkernel Approach to Host Networking", ACM SOSP 2019 (abstract only)

## Self-check questions

1. Why is packets per second a better measure of software cost than bits per second?
2. What does native XDP avoid that a tc program cannot avoid?
3. An AF_XDP socket is bound to queue 0, but your UDP flow never appears. What is the most likely reason?
4. Which rings does the application produce into, and what happens if the fill ring runs empty?
5. Name four kernel services that are lost when a port is given to DPDK through VFIO.
6. Why does RoCEv2 use a varying UDP source port, and what would happen with a new IP protocol number instead?
7. Why is a protocol whose packets can be processed independently easier to offload?
8. What is the difference between a user-space transport and kernel bypass? Give an example of the first without the second.

> [!success]- Answers
> 1. Most software costs (metadata, lookups, hooks, wake-ups) occur once per packet, whatever its size. Only copying, checksums and encryption grow with bytes.
> 2. Building the `sk_buff`. Native XDP runs in the driver before it exists.
> 3. The NIC placed the flow on a different receive queue. A socket gets only the traffic of the queue it is bound to.
> 4. The fill ring and the TX ring. With an empty fill ring the kernel has no buffers, so received frames for that socket are dropped.
> 5. Any four of: neighbour resolution, routing, ICMP, path MTU discovery, firewall and connection tracking, TCP, packet capture, socket tools, interface counters.
> 6. To give switches and NICs a field that differs between flows, so that traffic spreads over paths and queues. With an unknown IP protocol, Linux and many devices can hash only addresses, so all traffic between two hosts follows one path to one queue.
> 7. The device needs no state from earlier packets, so loss and reordering cause no resynchronisation.
> 8. A user-space transport keeps its logic in the application, but may still use kernel sockets for packet input and output. Bypass removes the kernel from the data path. QUIC over ordinary UDP sockets is the first without the second.

**Next:** [[21 - Queues, Scheduling and QoS]]
