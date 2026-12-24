#networking #operations #linux

# Measuring and Debugging Networks

> [!abstract] What you will learn
> - A method that turns "the network is slow" into one testable question at a time, layer by layer.
> - How packet capture works on Linux, how to filter it, and what is inside a pcap and a pcapng file.
> - Where a capture lies: offloads, time stamps, silent capture drops, and analysis flags that are only guesses.
> - Which tool answers which question: `ip`, `ethtool`, `nstat`, `ss`, `ping`, `traceroute`, `mtr`, `iperf3` and eBPF tracing.
> - How to emulate a bad network with netem without fooling yourself.
> - How to debug encrypted transports, where the packets no longer tell the story: key logs, qlog and the QUIC spin bit.
> - How to report latency honestly: percentiles, sample size, and the trap of coordinated omission.
> - What to build into a new protocol so that other people can measure and debug it.

## Summary

Most network debugging fails for one of two reasons. Either people look at the wrong layer, or they trust a number without knowing where it was taken.

The first problem has a method. State the symptom as a number, find which flows it affects, then find the first place along the path where reality departs from expectation. Counters come before captures, because counters are cheap and always on. A capture answers the question the counters leave open.

The second problem needs knowledge of the tools. A capture on a Linux host shows packets as the kernel holds them, not as the wire carries them. `ping` measures how a host answers ICMP, not how an application performs. `iperf3` measures two hosts as well as the network between them. A mean latency hides the requests that users complain about. Each of these tools is good, but each answers a narrower question than people ask of it.

For a protocol designer there is a third point. Encrypted transports removed most of what an observer could read from packets. That was deliberate, and it moved the burden: if the endpoints do not log what they decided and why, nobody can find out. Measurability is now a design feature, and it has to be planned.

This file is about method, tools and measurement. The counters and queues inside the host are in [[18 - The Linux Packet Path]]. ICMP and the mechanics of `ping` and `traceroute` are in [[11 - ICMP, Path MTU and Fragmentation]].

## A method

### Five questions before any tool

1. **What exactly is wrong, as a number?** "Slow" is not testable. "99th percentile response time rose from 20 ms to 250 ms at 14:00" is.
2. **What is the scope?** One client or all? One server? One direction? One packet size? One protocol? Scope often finds the layer for free.
3. **What changed?** Deployments, routes, kernel versions, traffic volume.
4. **What should happen?** Write down the expected path, MTU, round-trip time (RTT, the time for a packet to go out and its answer to return) and rate. Without an expectation, no output looks wrong.
5. **Where can I observe?** Client, server, and any router, load balancer or switch between them. Two points are worth far more than one.

### Three kinds of trouble

Nearly every complaint is one of these. Each has a different first step.

| Kind | Typical form | First step |
| --- | --- | --- |
| It does not connect | Timeout, refused, unreachable | See how it fails. A fast refusal means something answered. A timeout means silence |
| It connects, then stalls | Small requests work, large ones hang | Suspect path MTU first, then a zero window, then a stateful middlebox that lost the flow |
| It works, but slowly | Low rate or high latency | Ask what limits the sender: application, receiver, or network. `ss -ti` says which |

The way a connection fails is evidence. This table is for TCP.

| What the client sees | What it tells you |
| --- | --- |
| Connection refused, at once | An RST came back. The host, or a firewall acting for it, is reachable and rejects the port |
| No route to host, after a few seconds | Often the neighbour lookup failed on the last hop, see [[05 - ARP and Neighbor Discovery]] |
| Timeout | The SYN or its answer was lost or silently dropped. Capture at the server to learn which |
| Connected, then reset | A device or application dropped the flow after it was established |

### Work by layer, stop at the first anomaly

| Layer | Question | Command | Healthy answer |
| --- | --- | --- | --- |
| Link | Is it up, at the right speed, without errors? | `ethtool eth0`, `ip -s -s link show dev eth0` | Expected speed, error counters not moving |
| Neighbour | Is the next hop's MAC address known? | `ip neigh show` | `REACHABLE`, `STALE`, `DELAY` or `PROBE`, not `FAILED` |
| Route | Which interface, source address and next hop? | `ip route get 198.51.100.20` | What you wrote down in question 4 |
| Path | Does a full-size packet get through, both ways? | `ping`, `traceroute`, `mtr` | Stable RTT, no loss at the destination |
| Filter | Is a rule or connection table in the way? | `nft list ruleset`, `conntrack -S` | No growing drop counters |
| Transport | What limits the flow? | `ss -tin`, `nstat` | Few retransmissions, no window limit |
| Name | Does the name resolve, quickly, to the right address? | `getent ahosts example.com`, `dig` | Expected addresses in milliseconds |
| Application | Is the time spent on the network at all? | Application log, trace, capture | A split between network time and server time |

**Rule of thumb:** go bottom up when nothing works and top down when something works badly. A dead link explains everything above it, so it pays to rule it out first. A slow service is more often slow in the application than in the cable. You can test the choice on past incidents: count how often the cause was below or above the transport layer.

> [!tip] Read counters twice
> A counter since boot tells you almost nothing. Read it, wait, read it again, and look at the difference. `nstat` does this for you: it prints the increase since its previous use.

### Bisect the path

When you have two observation points, ask one question about one packet: was it seen here, and was it seen there?

```mermaid
flowchart TD
  A["Client sends a request, no answer arrives"] --> B{"Seen leaving the client?"}
  B -- "no" --> C["Client host: route, firewall, socket"]
  B -- "yes" --> D{"Seen arriving at the server?"}
  D -- "no" --> E["Forward path: loss, filter, MTU, routing"]
  D -- "yes" --> F{"Answer seen leaving the server?"}
  F -- "no" --> G["Server host: firewall, reverse path filter, socket, application"]
  F -- "yes" --> H["Return path: often a different route"]
```

Four observations divide the problem into four regions. The return path deserves its own box. Internet routing is often asymmetric, so a test that works in one direction proves nothing about the other. See [[14 - BGP and How the Internet Is Wired]].

## Active and passive measurement

RFC 7799 separates two ways of measuring, and the difference decides what the result means.

| | Active | Passive |
| --- | --- | --- |
| How | Generate packets for the purpose of measuring | Only observe packets that exist anyway |
| Examples | `ping`, `iperf3`, STAMP | Captures, `ss`, interface counters |
| Strength | Works without user traffic, with known input | Measures what users really get |
| Weakness | Adds load, and may be treated differently from real traffic | Needs traffic, and needs fields that can be read |

Methods in between are called hybrid. The QUIC spin bit, described below, is the best-known example: real traffic carries a bit that exists only for measurement.

For continuous active measurement the IETF has a standard: the Simple Two-way Active Measurement Protocol (STAMP, RFC 8762). A sender transmits numbered and time-stamped UDP packets, by default to port 862, and a reflector returns them with its own time stamps. Unlike ICMP echo, this gives per-direction information when the clocks are good enough.

## Packet capture

### How a capture works on Linux

A capture tool opens a packet socket. The kernel then hands it a copy of each frame that passes the tap points. `tcpdump` and Wireshark both do this through the library libpcap.

Three steps matter:

1. **Filter in the kernel.** The filter expression is compiled to a small BPF (Berkeley Packet Filter) program, which runs in the kernel on every frame. Frames that do not match cost very little. `tcpdump -d` prints the compiled program.
2. **Copy into a buffer.** Matching frames are cut to the snapshot length and copied into a buffer. In libpcap 1.11.1 on Linux the default is 2 MiB. `tcpdump -B` changes it, in units of KiB.
3. **Read from user space.** If the reader is too slow, the buffer fills and the kernel drops the copy. The real packet is not affected.

The kernel offers frames to the tap at one point on receive and one on transmit:

| Direction | The tap comes after | The tap comes before |
| --- | --- | --- |
| Receive | NIC, native XDP, GRO | tc ingress, netfilter, IP |
| Transmit | netfilter, qdisc, software segmentation | the driver, and therefore the NIC's segmentation and checksum work |

XDP is the eBPF hook in the driver, and GRO (generic receive offload) merges received segments into larger packets. So an incoming packet that your firewall drops **is** in the capture, and one dropped by native XDP **is not**. An outgoing packet dropped by the firewall or the qdisc is not in the capture either.

### Capturing well

```bash
tcpdump -i eth0 -n -s 128 -B 16384 -C 100 -W 20 -w /var/tmp/trace.pcap 'host 198.51.100.20 and port 443'
```

| Option | Effect | Why |
| --- | --- | --- |
| `-n` | Do not translate addresses and ports to names | Otherwise the tool causes DNS traffic of its own |
| `-s 128` | Keep 128 bytes per packet | Headers are usually enough. Less data, fewer capture drops, less private content |
| `-B 16384` | 16 MiB buffer | Absorbs bursts |
| `-C 100 -W 20` | 20 files of 100 million bytes, overwritten in a ring | Can run until the fault happens without filling the disk |
| `-w` | Write raw packets | Decoding while capturing is slow, and you cannot decode again later |

The default snapshot length of `tcpdump` is 262,144 bytes, so without `-s` whole packets are stored.

> [!warning] A capture is sensitive data
> A capture holds addresses, names and any unencrypted content. Capture the smallest set of packets that answers the question, cut them short, and delete the file afterwards.

When `tcpdump` stops, it prints three numbers. On Linux, "received by filter" counts only packets that matched the filter, including those that were then dropped for lack of buffer space. "Dropped by kernel" is the number lost that way. If it is not zero, the capture has holes, and you cannot tell those holes from network loss.

### Capture filters

Capture filters and Wireshark display filters are two different languages. A capture filter decides what is recorded and cannot be undone. A display filter only hides.

| Goal | Capture filter |
| --- | --- |
| One conversation | `host 198.51.100.20 and tcp port 443` |
| Connection starts and ends | `tcp[tcpflags] & (tcp-syn\|tcp-fin\|tcp-rst) != 0` |
| IPv4 packets with the congestion mark set | `ip[1] & 0x3 == 0x3` |
| Path MTU messages, IPv4 | `icmp[icmptype] == icmp-unreach and icmp[icmpcode] == 4` |
| Path MTU messages, IPv6 | `icmp6[icmp6type] == icmp6-packettoobig` |
| QUIC long headers over IPv4 | `udp port 443 and udp[8] & 0xc0 == 0xc0` |
| Later fragments, IPv4 | `ip[6:2] & 0x1fff != 0` |

The backslashes belong to this table only. In a shell, put the expression in single quotes and leave them out.

`ip[6:2]` means two bytes, starting at offset 6 of the IP header. In the QUIC line, `udp[8]` is the first byte after the 8-byte UDP header. A QUIC long header sets its two top bits, 0x80 and 0x40.

Five traps, all documented in the libpcap filter manual:

- **IPv6.** Byte access such as `tcp[13]` does not match IPv6 packets. The filter returns nothing, without an error.
- **IPv6 extension headers.** `port` does not match an IPv6 packet that carries extension headers.
- **Fragments.** `port` matches only the first fragment of an IPv4 packet, because later fragments carry no ports. To see a fragmentation problem, filter on `host`.
- **VLANs.** The keyword `vlan` shifts all later offsets. `vlan and host X` finds tagged frames, and `host X or vlan` is not the same as `vlan or host X`.
- **Tunnels.** A filter looks at the outer packet. libpcap has `geneve` since 1.8.0 and `vxlan` since 1.11.0 to move the rest of the expression inside.

## The capture file

### pcap

The pcap format is decades old and very simple: one 24-byte file header, then for each packet a 16-byte record header and the bytes. It is described in an Internet-Draft, draft-ietf-opsawg-pcap-09, meant to become a Historic RFC. It is not a standard.

| File header field | Bytes | Meaning |
| --- | --- | --- |
| Magic Number | 4 | `0xA1B2C3D4` for microseconds, `0xA1B23C4D` for nanoseconds |
| Major, Minor Version | 2 + 2 | 2 and 4 |
| Reserved1, Reserved2 | 4 + 4 | Zero |
| SnapLen | 4 | Maximum bytes kept per packet |
| LinkType and additional information | 4 | What the packets start with. 1 is Ethernet |

| Record field | Bytes | Meaning |
| --- | --- | --- |
| Timestamp, seconds | 4 | Since 1970-01-01 UTC |
| Timestamp, fraction | 4 | Microseconds or nanoseconds, by magic number |
| Captured Packet Length | 4 | Bytes stored |
| Original Packet Length | 4 | Bytes the packet had |

Fields are in the byte order of the machine that wrote the file. The reader learns the order from the magic number.

### pcapng

Pcap has one link type per file, no names for interfaces, no comments and no record of lost packets. Its successor pcapng (draft-ietf-opsawg-pcapng-06, also a draft) is a sequence of typed blocks. Every block has the same envelope:

```text
Block Type (4) | Block Total Length (4) | Body | Block Total Length (4)
```

| Block | Type | Holds |
| --- | --- | --- |
| Section Header | `0x0A0D0D0A` | Byte order, version |
| Interface Description | 1 | Link type, snapshot length, time stamp resolution |
| Enhanced Packet | 6 | Interface, 64-bit time stamp, both lengths, data, options such as a comment |
| Interface Statistics | 5 | Packets received and dropped |
| Decryption Secrets | 10 | Session keys, so that the file can be decrypted later |

The design is worth a look in its own right. A reader skips a block it does not know, because the length is in a fixed place. The length is repeated at the end, so a tool can also walk backwards. The section type `0x0A0D0D0A` reads the same in both byte orders, so the reader can recognise it before it knows the order. It also contains line-feed and carriage-return bytes, so a file damaged by a text-mode transfer can be detected.

## Where captures lie

### Packets that were never on the wire

| What you see | What is really happening |
| --- | --- |
| TCP packets far larger than the MTU, outgoing | The NIC will cut them (TSO, TCP segmentation offload) |
| TCP packets far larger than the MTU, incoming | GRO merged several segments before the tap |
| Wrong TCP or UDP checksums, outgoing | The NIC will complete them. The field holds only the pseudo-header part. The arithmetic is in [[18 - The Linux Packet Path]] |
| Fewer ACKs than expected | One merged packet gets one ACK |
| No outer Ethernet FCS | The NIC normally checks and removes it, see [[03 - Ethernet Frames and MAC Addressing]] |

Wireshark 4.2 and later recognises partial checksums and marks them as such. Its manual says that checksum validation is off by default because of offloads.

If you need the real packet sizes and spacing, capture outside the host: on a switch mirror port, on a tap, or on another machine. Turning offloads off with `ethtool -K` also works, but it changes the timing and CPU load that you wanted to observe.

### Time stamps are taken late

RFC 2330 defines **wire time**: when the bits actually pass a point on the link. A software time stamp is **host time**, which is something else.

On receive, the kernel stamps a frame when it enters the core receive code. By then it has waited for the interrupt and has possibly been merged by GRO. So packets that arrived 12 microseconds apart can carry almost equal stamps, and a merged packet has only one. On transmit, the copy for the tap is stamped just before the driver gets the packet, so time in the NIC queue is missing.

The libpcap manual lists more reasons for doubt: the system clock may be adjusted during the capture, and different CPU cores may not agree. Stamps can even go backwards.

For microsecond work, use NIC time stamps where they exist. `ethtool -T eth0` shows what the hardware can do, `tcpdump -J` lists what libpcap offers, and `-j adapter_unsynced` or `-j adapter` selects it. Clocks are covered in [[34 - DHCP, NTP and PTP]].

### Expert flags are inferences

Wireshark marks packets "TCP Retransmission", "TCP Out-Of-Order" and so on. No such field exists in the packet. The tool guesses from sequence numbers and timing, at the place where the capture was made. Its manual gives the rules:

- **Fast Retransmission** requires that the last ACK was seen less than 20 ms ago, and normally two duplicate ACKs, among other conditions.
- **Out-Of-Order** applies if the late segment comes within the initial RTT, or within 3 ms if the handshake was not captured.
- **Previous segment not captured** means only that a gap exists. It can be network loss or a hole in the capture.

The manual says that the RACK-TLP algorithm (RFC 8985) is not considered. Modern senders retransmit by time rather than by counting duplicate ACKs, so the label can differ from what the sender did. The sender's own counters are the authority.

## Counters and socket state

### Interface and protocol counters

`ip -s -s link` shows the standard interface counters. `ethtool -S` shows the driver's own, whose names differ between drivers. `ethtool -S eth0 --groups eth-mac eth-phy rmon` asks for the standardised groups, where the driver supports them.

`nstat` prints the protocol counters. These are the ones to know:

| Counter | Rises when |
| --- | --- |
| `TcpRetransSegs` | TCP sends a segment again, for any reason |
| `TcpExtTCPTimeouts` | A retransmission timer expired. Much worse for latency than fast recovery |
| `TcpExtTCPLostRetransmit` | A retransmission was itself lost |
| `TcpExtTCPDSACKRecv` | The peer reports data received twice, so some retransmissions were unnecessary |
| `TcpExtListenOverflows` | An accept queue was full. The application accepts too slowly |
| `TcpExtTCPToZeroWindowAdv` | This host told a peer to stop. The local application reads too slowly |
| `UdpRcvbufErrors` | A UDP socket buffer was full |
| `UdpNoPorts` | Datagrams arrived for a port nobody listens on |
| `IpExtInCEPkts` | Packets arrived with a congestion mark |
| `TcpExtIPReversePathFilter` | The reverse path check rejected a packet, see [[12 - IP Forwarding and Route Lookup]] |

> [!warning] nstat keeps history per user
> Plain `nstat` shows the increase since its last use and then updates its history. A script and a person who share an account disturb each other. Use `nstat -as` for absolute values without touching the history.

These counters cover one network namespace. In a container host, run the tools inside the namespace that owns the traffic.

### What limits this TCP flow?

`ss -tin` prints the kernel's own view of each connection. No capture gives you this. The fields that matter most:

| Field | Meaning |
| --- | --- |
| `rtt:a/b` | Smoothed RTT and its mean deviation, in ms |
| `minrtt` | Smallest RTT in a recent window, 300 s by default. `rtt` far above `minrtt` means queueing |
| `cwnd` | Congestion window, in segments |
| `retrans:a/b` | Retransmitted segments now in flight, and total |
| `unacked` | Segments sent and not yet acknowledged |
| `notsent` | Bytes the application wrote that TCP has not sent yet |
| `busy` | Time with data to send |
| `rwnd_limited`, `sndbuf_limited` | The part of `busy` spent waiting for the peer's window, or for local send buffer |
| `app_limited` | The rate sample was taken when the application had too little data to send |

This gives a short decision rule for a slow transfer:

1. `app_limited` is shown and `notsent` is absent: the sending application is the limit.
2. `rwnd_limited` is a large share of `busy`: the receiver is the limit. Its application reads slowly, or its buffer is too small for the path.
3. `sndbuf_limited` is large: the local send buffer is too small.
4. None of these: the congestion window is the limit. Look at loss, marks and RTT. See [[25 - Congestion Control]].

The windows and timers behind these numbers are explained in [[24 - TCP Reliability and Flow Control]].

## Ping, traceroute and mtr

These tools are cheap and universal, but they observe the **handling of ICMP**, which differs from the forwarding of traffic.

- Routers forward in hardware but usually answer ICMP in software, at low priority and with a rate limit. RFC 4443 requires IPv6 nodes to limit ICMP errors, and RFC 1812 says IPv4 routers should be able to. A Linux router limits several message types, including Time Exceeded, to an average of one per 1000 ms per destination by default (`net.ipv4.icmp_ratelimit`).
- So loss or delay that `mtr` shows at a **middle hop only** is not a fault. It matters if it starts at one hop and continues at every hop after it, up to the destination.
- `traceroute` shows the forward path. The RTTs include the return path, which can be completely different.
- With equal-cost paths, probes with different ports take different paths. Keep the ports constant. The details are in [[11 - ICMP, Path MTU and Fragmentation]].

Test with the protocol and port that fail. `traceroute -T -p 443` sends TCP SYNs, and `mtr --tcp --port 443` does the same continuously. Firewalls and equal-cost hashing then treat the probe much like the real traffic.

`ping` on Linux sends one probe per second by default. A hundred probes cannot say anything about loss rates of one in a thousand. The arithmetic is in the worked examples.

## Measuring throughput

### What iperf3 measures

`iperf3` sends data as fast as it can, or at a given rate, between two hosts you control, and discards it. It measures the **smallest of four limits**: the sender's CPU and buffers, the path, the receiver's CPU and buffers, and TCP's behaviour on that path. The number alone does not say which one you found.

| Pitfall | Fact | Do this |
| --- | --- | --- |
| UDP result is about 1 Mbit/s | That is the default UDP rate | Set `-b` |
| Slow start lowers the average | The default test lasts 10 s | `-t 30 -O 5` runs 5 s before the measured 30 s and leaves them out |
| One stream fills one CPU | One stream uses one thread. Before version 3.16 all streams shared one | Watch CPU, compare `-P 1` with `-P 8` |
| Loss in UDP tests | It may be the receiver's socket buffer, not the network | Read `UdpRcvbufErrors` on the receiver |
| Bursty UDP | The pacing timer fires every 1000 microseconds by default, so each tick can send a burst | Use `--fq-rate` or a smaller `--pacing-timer` |
| Only one direction tested | The client sends by default | Repeat with `-R` |

The number reported is **goodput**: application bytes. On 1 Gbit/s Ethernet with 1500-byte MTU, TCP with time stamps carries 1448 data bytes in every 1538 bytes of link time, so 941 Mbit/s is a perfect result.

RFC 6349 gives a method for TCP throughput tests: find the path MTU first, then the baseline RTT and the bottleneck bandwidth, and only then test, with buffers at least as large as the bandwidth-delay product. It also defines the **buffer delay percentage**: how far the RTT rises during the test, compared with the baseline. Report this next to every throughput figure. A path that gives 900 Mbit/s and adds 400 ms of delay is not a good path.

> [!warning] Do not run lab benchmarks on production networks
> RFC 2544 describes how to load network devices to their limit in an isolated laboratory. RFC 6815 states that using those methods on production networks is harmful. For the capacity of a live path, RFC 9097 defines a metric and a method with a controlled sending rate.

### Latency under load

An idle RTT and a throughput number together still miss the most common complaint: the connection becomes unusable while a transfer runs. Measure latency **during** the load, as [[21 - Queues, Scheduling and QoS]] explains. An IETF draft, draft-ietf-ippm-responsiveness-09, defines such a test and reports round-trips per minute. It is a draft, not a standard.

## Emulating a bad network

netem is a Linux queueing discipline that adds delay, loss, duplication, corruption, reordering and a rate limit to outgoing packets. It is the standard way to test a protocol against conditions you do not have.

```bash
# in a test namespace: 25 ms each way, 100 Mbit/s, 0.5% random loss
tc qdisc add dev veth0 root netem delay 25ms rate 100mbit loss 0.5% limit 2000 seed 42
tc -s qdisc show dev veth0
```

Things that make a netem experiment wrong:

1. **The queue limit.** `tc` sets a limit of 1000 packets by default. Every delayed packet occupies a place. With a high rate and a long delay, the limit itself drops packets and caps the throughput.
2. **Loss counts kernel packets, not wire packets.** With segmentation offload, one kernel packet can hold dozens of segments. In v7.4 netem makes one loss decision for the whole packet, so a "0.5% loss" removes large bursts. For a faithful per-segment loss, turn off TSO and GSO in the test, or place netem on a router in the middle and check the packet sizes there.
3. **Placement on the sender.** The netem manual says that for realistic TCP results netem must be on the ingress of the receiver. TCP on Linux limits how much data it leaves in local queues (TCP Small Queues), so a local delay queue distorts it. Ingress placement needs an `ifb` device, or simply a middle namespace that acts as router.
4. **Jitter causes reordering.** Packets are sent in order of their computed departure time. With `delay 100ms 75ms`, later packets overtake earlier ones. If you want jitter without reordering, the manual describes adding a `pfifo` child.
5. **Independent loss is unrealistic.** `loss random` treats every packet alone. Real loss comes in bursts. `loss gemodel` implements a two-state model with a good and a bad state, see [[02 - Bits, Signals and the Physical Link]] for error models.
6. **One direction only.** netem acts on egress. For a symmetrical path, configure both ends.

Fix the `seed`, so that a failed test can be repeated. Always measure the emulated path with `ping` and `iperf3` before testing your protocol on it.

## Tracing inside the kernel

Counters say how many. Tracing says which ones and why. eBPF (small verified programs that run in the kernel, see [[20 - Kernel Bypass and Programmable Data Planes]]) makes this possible on a live host, often far cheaper than a capture because only rare events are recorded.

The BCC project (release v0.37.0 read here) ships ready-made tools:

| Tool | Question it answers |
| --- | --- |
| `tcpretrans` | Which connections retransmit, and in what state? |
| `tcpdrop` | Which TCP packets did the kernel drop, with reason and kernel stack? |
| `tcpconnlat` | How long do outgoing connections take to open? |
| `tcplife` | Which connections existed, how long, with how many bytes? |
| `tcprtt` | What is the distribution of RTT? |
| `tcpstates` | How long did a connection stay in each state? |
| `gethostlatency` | How long do name lookups take? |
| `softirqs` | How much CPU time goes to network processing? |

For anything else, a bpftrace one-liner on a kernel tracepoint is often enough:

```bash
# retransmissions by destination port
bpftrace -e 'tracepoint:tcp:tcp_retransmit_skb { @[args.dport] = count(); }'
```

**Rule of thumb:** prefer tracepoints to probes on kernel functions. Function names and arguments change between kernel versions, while tracepoints change rarely. Test a script on each kernel you support.

## Debugging encrypted transports

### What an observer still sees

With TCP and TLS, an observer can read sequence numbers, ACKs and windows, and only the content is hidden. With QUIC, packet numbers, ACKs and flow control are encrypted too. RFC 9312 states that passive loss measurement is not possible with the present QUIC packet format, and that RTT measurement is limited.

What remains for QUIC version 1:

- Addresses, ports, sizes, timing, and the version-independent header fields.
- The first Initial packets. They are encrypted with keys derived from a public salt and the connection ID in the packet, so any tool can decrypt them. This is obfuscation, not confidentiality.
- The **spin bit** (RFC 9000 section 17.4). The client inverts it and the server reflects it, so it flips once per RTT while both sides send. An observer times the flips. It is optional, and endpoints that support it must still disable it on at least one in every 16 paths or connection IDs. Both ends choose independently, so it is missing on about one in eight paths even if everyone supports it.

RFC 9506 describes further measurement bits for delay and loss that a protocol could carry.

### Key logs

To read an encrypted capture, you need the session keys. TLS libraries can write them to a file in the SSLKEYLOGFILE format, now documented in RFC 9850. Wireshark reads this file and decrypts TLS and QUIC. `editcap --inject-secrets` stores the secrets in the pcapng file itself.

> [!danger] A key log removes all protection
> RFC 9850 says this mechanism MUST NOT be used in a production system. Anyone with the file and the capture can read the traffic, and forward secrecy no longer helps. Use it in test systems only, and prefer builds that cannot enable it in production.

### qlog

A decrypted capture shows what was sent. It does not show why. The sender knew its congestion window, its RTT estimate and the reason it declared a packet lost, and none of that is on the wire.

**qlog** is a common log format for this knowledge. It is still an Internet-Draft on 2026-12-24: draft-ietf-quic-qlog-main-schema-16 for the format, with companion drafts for QUIC and HTTP/3 events. Expect names and fields to change until it is published.

| Element | Meaning |
| --- | --- |
| Trace | Events from one vantage point: client, server or network |
| Event | A `time` in milliseconds, a `name` and `data` |
| `group_id` | Links traces that belong together, for example both ends of one connection |
| Importance | Core, Base or Extra, so that an implementation can choose how much to log |

A shortened example in the streamable form, with one JSON record per event:

```text
{"time": 41.2, "name": "quic:packet_sent", "data": {"header": {"packet_type": "1RTT", "packet_number": 57}}}
{"time": 88.9, "name": "quic:recovery_metrics_updated", "data": {"smoothed_rtt": 44.1, "congestion_window": 28800}}
{"time": 90.3, "name": "quic:packet_lost", "data": {"header": {"packet_type": "1RTT", "packet_number": 57}, "trigger": "time_threshold"}}
```

The last line is what no capture can tell you: the packet was declared lost by the time rule, not by the reordering rule. The transport itself is described in [[27 - QUIC]].

qlog files can contain addresses, connection IDs and even plaintext. The draft advises access control, retention limits and encryption, as for captures.

## Measuring latency correctly

### Say what you measured

"Latency" has at least four meanings. State the start event, the stop event and the clock.

| Term | From | To |
| --- | --- | --- |
| One-way delay (RFC 7679) | First bit leaves the source | Last bit arrives at the destination |
| Round-trip delay (RFC 2681) | First bit of the request leaves | Last bit of the response arrives at the sender |
| Service time | The server starts the work | The server finishes |
| Response time | The user wanted to send | The user has the full answer |

One-way delay needs two clocks that agree. An error of 1 ms in the clocks is an error of 1 ms in the result. RTT needs one clock, but it cannot tell you which direction is slow.

### Use distributions, not averages

Delay has a hard minimum, set by distance, and a long tail, set by queues and retransmissions. A mean describes neither. Report the minimum, the median (50th percentile), and high percentiles such as the 99th and 99.9th, together with the number of samples.

RFC 2330 defines the X-th percentile as the smallest value for which at least X percent of the samples are less than or equal. It adds a warning that is often ignored: always state the sample size N, because a percentile finer than 1/N has no meaning. A 99.9th percentile from 200 samples is simply the maximum.

Three rules follow:

- **Do not average percentiles.** The mean of ten servers' 99th percentiles is not the 99th percentile of the service. Merge histograms, then compute.
- **Count lost packets.** RFC 7679 treats a lost packet as an infinite delay when it computes percentiles. If you simply leave out the timeouts, the worst cases disappear and the system looks better as it gets worse.
- **Remember fan-out.** If a page needs 100 backend calls, the chance that at least one is slower than the 99th percentile is 1 - 0.99^100 = 63%. The tail of the part is the normal case of the whole.

### Coordinated omission

A simple load generator sends a request, waits for the answer, then sends the next one. If the server stalls for 5 seconds, the generator stalls too. It records **one** slow sample, although hundreds of users would have wanted service in that time. The tool and the system under test have coordinated to hide the problem. The usual name for this is coordinated omission.

The remedy is an **open-loop** generator. It decides in advance when each request should start, and it measures from that intended time, even if the request could not be sent yet. The documentation of HdrHistogram, a widely used histogram library, describes the problem and offers a correction for closed-loop data. Measuring from the intended time is better than correcting afterwards. The worked example shows how large the difference is.

### Jitter

"Jitter" has several definitions, so say which one you use. RFC 5481 compares the two main ones:

| Form | Formula | Good for |
| --- | --- | --- |
| Packet delay variation (PDV) | D(i) - D(min) | Queue depth, buffer sizing, a single reportable percentile |
| Inter-packet delay variation (IPDV) | D(i) - D(i-1) | Short-term changes, frequent path changes, clocks that drift |

The jitter that `iperf3` and RTP report is a third thing: a running average of the absolute IPDV, updated as J = J + (|D| - J)/16. It is cheap to compute, and it hides individual spikes.

### When to sample

Evenly spaced probes can fall into step with something periodic in the network, and then they always see the same phase. RFC 2330 recommends random spacing for this reason, with exponentially distributed gaps (Poisson sampling) as the main method. RFC 3432 defines periodic streams for the cases where they are the right choice, such as imitating voice traffic.

## Worked examples

> [!info] Illustrative
> All values were made for this file. The packets and the capture file were built offline with scapy from documentation addresses, and the latency figures come from a small script. Nothing was sent or captured.

### 1. A capture file, byte by byte

A 166-byte Ethernet frame (14 Ethernet + 20 IP + 32 TCP + 100 data) is stored after being cut to 54 bytes. The file is 94 bytes long. These are the first 64:

```text
0000  d4 c3 b2 a1 02 00 04 00 00 00 00 00 00 00 00 00
0010  00 00 04 00 01 00 00 00 40 09 2d 6b 90 d0 03 00
0020  36 00 00 00 a6 00 00 00 02 00 00 00 00 02 02 00
0030  00 00 00 01 08 00 45 00 00 98 1c 46 40 00 40 06
```

| Offset | Bytes | Value |
| --- | --- | --- |
| 0 | `d4 c3 b2 a1` | Magic `0xa1b2c3d4` with the bytes reversed: little-endian file, microseconds |
| 4 | `02 00 04 00` | Version 2.4 |
| 8 | eight zero bytes | Reserved |
| 16 | `00 00 04 00` | SnapLen `0x00040000` = 262,144. The capture was shortened later, by another tool |
| 20 | `01 00 00 00` | Link type 1, Ethernet |
| 24 | `40 09 2d 6b` | `0x6b2d0940` = 1,798,113,600 s = 2026-12-24 12:00:00 UTC |
| 28 | `90 d0 03 00` | `0x0003d090` = 250,000 microseconds |
| 32 | `36 00 00 00` | Captured length 54 |
| 36 | `a6 00 00 00` | Original length 166 |
| 40 | `02 00 00 00 00 02` | The frame begins: destination MAC address |

Two byte orders meet here. The file's own fields are little-endian. The packet inside is untouched, so its IP total length at offset 0x38, `00 98` = 152, is big-endian. The two lengths also show at once that 112 bytes were cut off.

The next record starts at 24 + 16 + 54 = 94. Nothing marks it. If one length is corrupted, everything after it is lost.

### 2. A filter that computes the payload length

This filter, from the libpcap manual, matches IPv4 packets on port 80 that carry data and skips bare ACKs:

```text
tcp port 80 and (((ip[2:2] - ((ip[0]&0xf)<<2)) - ((tcp[12]&0xf0)>>2)) != 0)
```

- `ip[2:2]` is the IP total length.
- `(ip[0]&0xf)<<2` is the IP header length: the low 4 bits count 32-bit words, and shifting by 2 multiplies by 4.
- `(tcp[12]&0xf0)>>2` is the TCP header length. The count is in the high 4 bits. Shifting right by 4 and left by 2 is the same as right by 2.

| Packet | `ip[2:2]` | `ip[0]` | `tcp[12]` | Payload |
| --- | --- | --- | --- | --- |
| Bare ACK with time stamps | 52 | `0x45`, so 20 | `0x80`, so 32 | 52 - 20 - 32 = 0, skipped |
| Same with 100 data bytes | 152 | `0x45`, so 20 | `0x80`, so 32 | 152 - 20 - 32 = 100, matched |

### 3. Two captures and two clocks

The same handshake was captured at both ends. The two clocks do not agree.

| Event | Client clock, ms | Server clock, ms |
| --- | --- | --- |
| SYN | 0.0 (sent) | 26.2 (received) |
| SYN/ACK | 40.0 (received) | 26.5 (sent) |

Client view: 40.0 ms from SYN to SYN/ACK. The server took 26.5 - 26.2 = 0.3 ms. So the network took 40.0 - 0.3 = 39.7 ms in both directions together. No clock agreement was needed, because each subtraction used one clock only.

To compare the two files, estimate the clock offset the way NTP does (RFC 5905 section 8):

```text
offset = ((26.2 - 0.0) + (26.5 - 40.0)) / 2 = (26.2 - 13.5) / 2 = 6.35 ms
one way = 39.7 / 2 = 19.85 ms
```

The server clock is about 6.35 ms ahead, **if** both directions take the same time. If all the delay were in one direction, the offset would be wrong by 19.85 ms. That is the most you can learn from one exchange: half the RTT is the bound on the error.

The method also separates network from server for a request. Take the time from the last request byte to the first response byte at the server. That is server time. The rest of what the client sees is network.

### 4. Reading a slow transfer in ss

A copy runs at 46 Mbit/s over a 1 Gbit/s path. On the sender, `ss -tin` shows, shortened:

```text
cubic wscale:7,7 rtt:45/2.1 mss:1448 cwnd:420 busy:9800ms rwnd_limited:9100ms(92.9%) unacked:181 minrtt:44.2 snd_wnd:262144
```

1. `rtt` 45 is close to `minrtt` 44.2. There is no standing queue, so the network is not congested.
2. `cwnd` allows 420 segments, but only 181 are in flight. The congestion window is not the limit.
3. 181 segments x 1448 = 262,088 bytes, which is the peer's window of 262,144 less a fraction of a segment.
4. 262,144 bytes x 8 / 0.045 s = 46.6 Mbit/s. The arithmetic explains the observed speed.
5. `rwnd_limited` confirms it: 9100 / 9800 = 92.9% of the busy time.

The path needs 1 Gbit/s x 0.045 s / 8 = 5.6 MB in flight. The fix is on the **receiver**: its buffer limit or its reading speed. Changing the congestion control algorithm would have done nothing.

### 5. The netem limit

You emulate 1 Gbit/s with 50 ms one-way delay and leave the limit at its default of 1000 packets, with offloads off and full-size frames of 1514 bytes.

```text
needed:  1e9 bit/s x 0.050 s / 8 = 6,250,000 bytes = 4,129 packets
allowed: 1,000 packets
cap:     1,000 x 1514 x 8 bit / 0.050 s = 242 Mbit/s
```

The test would show loss and at best a quarter of the rate, and you might blame your protocol. Set `limit` above 4,129 plus the queue you want to emulate.

### 6. How coordinated omission hides a stall

A test runs for 100 s and intends one request every 10 ms. The server answers in 1 ms, except that it freezes for 5 s in the middle.

| | Closed loop: wait, then send | Open loop: measured from the intended time |
| --- | --- | --- |
| Samples | 9,500 | 10,000 |
| Slow samples | 1 | 500 |
| Mean | 1.5 ms | 126 ms |
| 99th percentile | 1 ms | 4,001 ms |
| 99.9th percentile | 1 ms | 4,901 ms |
| Maximum | 5,001 ms | 5,001 ms |

Both ran against the same server. In the open loop, 500 requests fell into the freeze and waited between 11 and 5,001 ms. That is 5% of all requests, so the slowest 1% are those that waited longer than 4 s.

A quick check for this fault: compare the maximum with the 99.9th percentile. A maximum of 5 s beside a 99.9th percentile of 1 ms is suspicious.

### 7. How many probes for a loss rate?

You send n probes and lose none. How high could the true loss rate p still be? With independent losses, the chance of seeing none is (1 - p)^n. Setting this to 5% gives the 95% upper bound:

| Probes, none lost | Loss rate could still be up to | At one probe per second |
| --- | --- | --- |
| 10 | 26% | 10 seconds |
| 100 | 3.0% | under 2 minutes |
| 1,000 | 0.30% | 17 minutes |
| 10,000 | 0.030% | 2.8 hours |

For large n, the bound is close to 3/n. Real losses come in bursts, so the true uncertainty is larger. This is why counters on real traffic, such as `TcpRetransSegs` against segments sent, find small loss rates much sooner than `ping` does.

## Design lessons

### Log decisions, not only packets

- **Decision:** define a structured event log as part of the protocol: state changes, loss declarations with the rule that triggered them, window and timer values.
- **Trade-off:** it costs CPU and storage, and the logs are sensitive. It needs levels of detail and access control.
- **Evidence:** the qlog draft names encrypted protocols as its main reason to exist, and defines a `trigger` for lost packets and three importance levels. A common format also lets one analysis tool serve every implementation.

### Decide on purpose what the path may see

- **Decision:** list each fact that an on-path observer can learn, and choose it deliberately. RFC 8546 calls this the wire image.
- **Trade-off:** visible fields help operators find faults, but middleboxes start to depend on them and they can no longer change. Hidden fields protect privacy and evolution, but operators lose their measurements.
- **Evidence:** RFC 9065 discusses both sides at length. QUIC hid almost everything and added back one optional bit with one purpose. RFC 9312 records the cost: loss cannot be measured passively.

### If you expose a signal, keep it narrow and sometimes absent

- **Decision:** give a measurement signal one meaning, make it independent of protocol operation, and switch it off at random on some connections.
- **Trade-off:** measurements are incomplete, so observers have to work statistically.
- **Evidence:** RFC 9000 requires the spin bit to be disabled on at least one in 16 paths or connection IDs, so that connections without it remain common on the network.

### Never reuse a packet number

- **Decision:** give every transmission its own number, including retransmissions.
- **Trade-off:** the receiver needs another field, such as a stream offset, to put data in order.
- **Evidence:** in TCP a retransmission repeats the sequence number, so the sender cannot tell which copy was acknowledged, and tools must infer what happened. QUIC packet numbers are never reused within a packet number space (RFC 9000 section 12.3), and RFC 9002 section 4.2 names the removal of this ambiguity as a benefit. Logs from both ends then match packet by packet.

### Make your log and file formats skippable

- **Decision:** begin with a magic number that also shows the byte order and version, give every block a type and a length at a fixed place, and let readers skip what they do not know.
- **Trade-off:** more bytes per record. For a 54-byte capture, pcap uses 70 bytes and a pcapng Enhanced Packet Block at least 88.
- **Evidence:** pcap could not add interface names, comments or drop counts without a new format. In pcapng these are blocks and options. The subject continues in [[38 - Serialization and Wire Formats]].

### Report loss of measurement data

- **Decision:** every measuring component counts what it failed to record, and puts that number in its output.
- **Trade-off:** a little more state.
- **Evidence:** a plain pcap file cannot say that packets were dropped by the capture, so a hole looks like network loss. The pcapng draft has per-interface drop counters and a per-packet drop count.

### Test against bursts, reordering and offloads from the start

- **Decision:** the test plan covers burst loss, reordering, duplication and a small bottleneck queue, not only uniform random loss.
- **Trade-off:** more test cases, and more care with the emulator.
- **Evidence:** netem offers a burst-loss model beside the random one, and its manual warns about its own limits with TCP. The staged test plan is in [[53 - Specifying, Testing and Deploying a Protocol]].

## Failure modes

These are the ways in which the **measurement** goes wrong.

| Symptom | Cause | Fix |
| --- | --- | --- |
| Capture shows packets larger than the MTU | TSO or GRO, seen inside the host | Normal. Capture off the host to see wire sizes |
| All outgoing checksums look wrong | Checksum offload | Normal. Use `tcpdump -K`, or a Wireshark version that knows partial checksums |
| Capture shows loss, but the peers report no retransmissions | The capture itself dropped packets | Check "dropped by kernel", use `-s`, `-B`, a tighter filter, and `-w` |
| Filter on IPv6 traffic returns nothing | Byte offsets such as `tcp[13]` do not match IPv6 | Filter by host or port, then use display filters |
| Request is in the server's capture, but the application never sees it | The tap comes before netfilter and the socket | Check firewall counters, `nstat`, and drop reasons |
| Capture stays empty although traffic flows | Wrong interface or namespace, native XDP, or hardware offload of the flow | Try `-i any`, the right namespace, and look for XDP programs in `ip link` |
| `mtr` shows 60% loss at hop 4, 0% at the end | ICMP rate limit on that router | Ignore it |
| Small packets work, large ones vanish | Path MTU black hole | See [[11 - ICMP, Path MTU and Fragmentation]] |
| `iperf3` slower than the link with one CPU at 100% | The host is the limit | More streams, larger packets, check offloads |
| netem test shows unexpected loss | Queue limit of 1000 packets | Raise `limit`, read `tc -s qdisc` |
| netem shows rare but very large losses | One decision per GSO packet | Turn off TSO and GSO for the test |
| Dashboard is green while users complain | Averages, dropped timeouts, or coordinated omission | Percentiles with N, count failures, open-loop load |
| One-way delay is negative or drifts | Clocks disagree | Synchronise clocks, or use RTT |

## Debugging

A compact order of work for an unknown problem. Each step either finds the fault or narrows the region.

```bash
# 1. local link, route and neighbour
ip -br link; ip route get 198.51.100.20; ip neigh show
ip -s -s link show dev eth0

# 2. what moved in the last 10 seconds?
nstat -n; sleep 10; nstat

# 3. the flow itself
ss -tinem dst 198.51.100.20

# 4. the path, with the port that fails
mtr -n --report --report-cycles 100 --tcp --port 443 198.51.100.20

# 5. evidence from both ends at the same time
tcpdump -i eth0 -n -s 128 -w /var/tmp/side-a.pcap 'host 198.51.100.20'
```

If step 2 shows a drop but not its cause, trace the drop reason as shown in [[18 - The Linux Packet Path]].

When you compare the two captures, look for these in order:

1. Is each packet in both files? Missing ones give the direction of the loss.
2. Did the headers change on the way? A lower MSS, missing options, a changed port or a cleared congestion mark show a middlebox. See [[15 - NAT, Firewalls and Middleboxes]].
3. Where are the silent gaps? Decide for each gap who was expected to speak next. That side, or the path towards it, holds the delay.

A pause close to a well-known timer value is a strong hint. A gap of about 200 ms suggests the minimum TCP retransmission timeout on Linux, a gap of about 1 s a lost SYN, and a gap of 5 s a DNS resolver timeout.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
| --- | --- | --- | --- |
| Packet time stamp | Delay metrics are defined on wire time, and the difference to host time must be accounted for as an error (RFC 2330 section 10.2, RFC 7679 section 3.7.2) | Linux stamps received packets in software in the core receive code (`net/core/dev.c`) | Do not derive microsecond spacing from software captures |
| Duplicates in loss and reordering tests | Duplicates must be noted, and only the first copy is analysed (RFC 4737 section 3.6) | iperf3 3.22.2 counts a duplicate datagram as out of order and, if any loss was counted, subtracts one from it (`src/iperf_udp.c`) | On a path that duplicates packets, UDP loss is reported too low |
| RTT variation and timeout | The timeout is computed from SRTT and RTTVAR (RFC 6298 section 2) | The second value of `rtt:` in `ss` is the kernel's `mdev_us`. The timer uses a separate value, `rttvar_us`, which has a floor (`net/ipv4/tcp.c`, `net/ipv4/tcp_input.c`) | You cannot compute the retransmission timeout from the two `rtt` values. Read `rto` |
| Loss detection | RACK-TLP detects loss by time (RFC 8985) | The Wireshark manual says RFC 8985 is not taken into account in its analysis | Labels such as "Fast Retransmission" are hints. Trust the sender's counters |

## Checklist

- [ ] The problem is written down as a number, a scope and a start time.
- [ ] I wrote down the expected path, MTU, RTT and rate before looking at output.
- [ ] I read counters twice and used the difference.
- [ ] I tested with the failing protocol, port and packet size, in both directions.
- [ ] I captured at two points, and "dropped by kernel" is zero at both.
- [ ] I know which offloads were active during the capture.
- [ ] Throughput results state streams, duration, direction, CPU load and RTT during the test.
- [ ] Emulated paths were measured before use, and the netem limit is large enough.
- [ ] Latency is reported as percentiles with the sample count, and failures are included.
- [ ] The load generator is open-loop, or its results are marked as closed-loop.
- [ ] Captures, key logs and qlog files are protected and will be deleted.

## Try it yourself

Use network namespaces joined by veth pairs, on a machine where experiments are safe.

1. **Catch the capture lying.** Run a bulk TCP transfer and capture on both ends, first with offloads on, then off. Observe packet sizes, checksums and the number of ACKs.
2. **Find the bottleneck blind.** Ask someone to apply one netem impairment or one small socket buffer without telling you which. Use only `ss`, `nstat` and `ping` to name it. Observe which field gave it away.
3. **Hide a stall.** Write a tiny server that freezes for a few seconds once per minute. Measure it with a closed-loop and an open-loop client. Observe the 99th percentile of each.
4. **Break the emulator.** Emulate a long, fast path with the default netem limit and run a transfer. Observe the drop counter of the qdisc and the throughput as you raise the limit.

## Sources

Standards and other RFCs:

- RFC 2330, Framework for IP Performance Metrics, sections 10.2, 11.1 and 11.3.
- RFC 7679, A One-Way Delay Metric for IP Performance Metrics (IPPM). RFC 2681, A Round-trip Delay Metric for IPPM.
- RFC 5481, Packet Delay Variation Applicability Statement. RFC 4737, Packet Reordering Metrics. RFC 3432, Network performance measurement with periodic streams.
- RFC 7799, Active and Passive Metrics and Methods (with Hybrid Types In-Between). RFC 8762, Simple Two-Way Active Measurement Protocol.
- RFC 6349, Framework for TCP Throughput Testing. RFC 9097, Metrics and Methods for One-Way IP Capacity.
- RFC 2544, Benchmarking Methodology for Network Interconnect Devices. RFC 6815, Applicability Statement for RFC 2544: Use on Production Networks Considered Harmful.
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport, sections 12.3, 17.2 and 17.4. RFC 9001, Using TLS to Secure QUIC, section 5.2. RFC 9002, QUIC Loss Detection and Congestion Control, section 4.2.
- RFC 9312, Manageability of the QUIC Transport Protocol. RFC 9506, Explicit Host-to-Network Flow Measurements Techniques.
- RFC 8546, The Wire Image of a Network Protocol. RFC 9065, Considerations around Transport Header Confidentiality, Network Operations, and the Evolution of Internet Transport Protocols.
- RFC 9850, The SSLKEYLOGFILE Format for TLS.
- RFC 3550, RTP: A Transport Protocol for Real-Time Applications, for the jitter estimator. RFC 5905, Network Time Protocol Version 4, section 8.
- RFC 6298, Computing TCP's Retransmission Timer. RFC 8985, The RACK-TLP Loss Detection Algorithm for TCP.
- RFC 4443, Internet Control Message Protocol (ICMPv6), section 2.4. RFC 1812, Requirements for IP Version 4 Routers, section 4.3.2.8.

Internet-Drafts, not standards, status read 2026-12-24:

- draft-ietf-opsawg-pcap-09, draft-ietf-opsawg-pcapng-06.
- draft-ietf-quic-qlog-main-schema-16, draft-ietf-quic-qlog-quic-events-16, draft-ietf-quic-qlog-h3-events-16.
- draft-ietf-ippm-responsiveness-09.

Linux v7.4:

- `Documentation/networking/statistics.rst`, `Documentation/networking/ip-sysctl.rst`.
- `net/core/dev.c`, `net/packet/af_packet.c`, `net/sched/sch_netem.c`, `net/ipv4/tcp.c`, `net/ipv4/proc.c`, `include/uapi/linux/tcp.h`, `include/trace/events/tcp.h`.

Tools:

- iproute2 v7.4.0: `man/man8/tc-netem.8`, `man/man8/rtacct.8` (which documents `nstat`), `misc/ss.c`, `tc/q_netem.c`.
- tcpdump and libpcap manual pages on tcpdump.org: `tcpdump(1)`, `pcap-filter(7)`, `pcap-tstamp(7)`, read 2026-12-24. The GitHub repository `the-tcpdump-group/libpcap` at tag libpcap-1.11.1.
- Wireshark User's Guide, "TCP Analysis" and "Checksums", the Wireshark wiki page "CaptureSetup/Offloading", and the `editcap(1)` manual page, read 2026-12-24.
- The GitHub repository `esnet/iperf` at tag 3.22.2, and the iperf3 documentation at software.es.net, read 2026-12-24.
- The GitHub repositories `iovisor/bcc` at tag v0.37.0 and `bpftrace/bpftrace` at tag v0.27.1.
- `ping(8)`, `traceroute(8)` and `ethtool(8)` on man7.org, and `mtr(8)` from the GitHub repository `traviscross/mtr`, read 2026-12-24.
- HdrHistogram README, the GitHub repository `HdrHistogram/HdrHistogram`, read 2026-12-24.

## Self-check questions

1. A packet dropped by an nftables input rule: does `tcpdump` on that host show it? What about an outgoing packet dropped by an output rule?
2. Why can `tcpdump` report "0 packets dropped by kernel" while the NIC loses packets?
3. `ss -ti` shows `rtt` much larger than `minrtt`, a growing `retrans` total, and no `rwnd_limited`. What limits the flow, and where would you look?
4. `mtr` shows 40% loss at hop 6 and none at hops 7 to 10. What do you conclude?
5. Why does a netem loss of 1% behave differently with and without segmentation offload?
6. A closed-loop benchmark reports a 99.9th percentile of 2 ms and a maximum of 8 s. What should you suspect?
7. Why is a decrypted QUIC capture still less useful than a qlog from the sender for a throughput problem?
8. You sent 300 pings and lost none. What can you say about the loss rate?

> [!success]- Answers
> 1. The incoming packet is shown, because the receive tap comes before netfilter. The outgoing one is not, because the transmit tap comes after it.
> 2. That number counts copies lost because the capture buffer was full. Packets lost in the NIC never reached the tap. Look at `ip -s -s link` and `ethtool -S`.
> 3. The network limits it, through the congestion window. A raised RTT with loss points to a full queue at a bottleneck. Look at shared links, shapers and policers on the path.
> 4. Nothing is wrong with forwarding. The router at hop 6 limits the ICMP errors it sends. Real loss would continue at the later hops.
> 5. netem decides once per kernel packet. With offload, one decision can remove dozens of segments at once, so losses are rarer but arrive in large bursts.
> 6. Coordinated omission. The client waited during the 8 s stall and recorded one slow sample. Repeat with an open-loop generator.
> 7. The capture shows which packets were sent, but not the congestion window, RTT estimate, pacing rate or the rule that declared a loss. The qlog can record them.
> 8. With independent losses, the 95% upper bound is about 3/300 = 1%. You cannot exclude a loss rate below that, and one percent already hurts many transports.

**Next:** [[47 - State Replication, Consensus and Storage Protocols]]
