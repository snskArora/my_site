#networking

# Networking

> [!abstract] What you will learn
> - How a packet moves from one program to another, hop by hop, and what each layer adds and changes
> - How Ethernet, switching, IP, routing, NAT and tunnels work, and where they limit what a protocol can do
> - How the Linux host receives, queues and sends packets, and which counters record each drop
> - How UDP, TCP, congestion control and QUIC work, and why each was designed the way it was
> - How cryptography, TLS, DNS, HTTP and other application protocols are built on top
> - How load balancers, datacenter fabrics, containers and clouds treat your packets
> - How to design, specify, test and deploy a new protocol, using what the earlier files establish

This series is an informational, book-style set of notes on computer networking from layer 2 to layer 7. It exists for one purpose: to give you fundamentals solid enough to design a new, efficient protocol. So each file explains not only what a protocol does but why it was built that way and what it costs, and each has a "Design lessons" section that states what a protocol designer should take from the topic.

Nothing here asks you to run anything. The worked examples are there to be read. Every file ends with a short "Try it yourself" section of two to four small exercises for your own Linux machine. They state a goal and what to observe, and give no solutions or steps.

The series does not assume where your protocol will sit. It covers every layer evenly, with the Linux host as the base and both the datacenter and the public internet in scope. Ethernet is covered in depth and wireless in one overview file.

## Versions and sources

Checked on 2026-12-24.

| Source | Version | Note |
| --- | --- | --- |
| RFCs | Current on 2026-12-24 | Each file cites the RFC that is current, and names an obsoleted one only as history |
| Linux kernel | v7.4 | The reference implementation throughout |
| iproute2 | v7.4.0 | The `ip`, `tc`, `ss` and `bridge` tools |
| Other implementations | Pinned in each file | For example FRRouting, quic-go, OpenSSL, nginx, HAProxy and Go, each named with its tag |

Several standards changed recently, and the files use the new ones. TLS 1.3 is RFC 9846, which replaced RFC 8446. TCP is RFC 9293. DHCPv6 is RFC 9915. Internet-Drafts are named with their version and labelled as drafts, because they can change or expire.

Your own hosts may run an older kernel. Where a behaviour changed recently, the file says so. For example, [[05 - ARP and Neighbor Discovery]] explains that the neighbour table is per network namespace in v7.4 and was shared in earlier kernels.

## How these notes treat standards and implementations

The main text follows the standard: the current RFC, or another standards document that was actually read. Official project documentation comes next, then source code. Where an implementation differs from the standard, the difference is logged in a table called "Where standards and implementations differ", inside the "Debugging" section of the file that covers it. Across the series there are about 270 such rows. Where a difference could lose data, break connectivity or weaken security, a warning also sits beside the main text.

Three limits apply to every file:

- **IEEE and ISO standards were mostly not read**, because they are not freely available. This affects Ethernet, VLANs, spanning tree, link aggregation, Wi-Fi, priority flow control, PTP and IS-IS. Those files say so in their Sources section and rely on RFCs, kernel code and documentation, and vendor pages instead.
- **Implementation behaviour comes from reading source and documentation.** Nothing was run on a network, so timings in the worked examples are calculated, not measured. The files mark them as illustrative.
- **Packet bytes in the examples were built offline** and checked with a packet library or against test vectors in the RFCs. No packet was sent or captured.

Advice is labelled in one of two ways:

- **Documented** means a standard, an official page or the source says it, and the note cites it. You can check it yourself.
- **Rule of thumb** means experience-based guidance that no standard states. The note says why it is reasonable and how to test it before you rely on it.

## Files

Files marked ★ are the protocol design and implementation files, which the rest of the series builds towards.

### Foundations

| File | What it covers |
| --- | --- |
| [[01 - How a Packet Travels]] | Layering, encapsulation and one HTTPS request traced hop by hop. Sets the vocabulary for every other file. |
| [[02 - Bits, Signals and the Physical Link]] | Just enough of layer 1: bit errors, CRC and checksum strength, and the parts of delay. |

### Layer 2

| File | What it covers |
| --- | --- |
| [[03 - Ethernet Frames and MAC Addressing]] | Frame layouts, EtherType, MAC addresses, frame size limits, pause frames and LLDP. |
| [[04 - Switching, VLANs and Loop Prevention]] | Learning and flooding, VLAN tags, spanning tree, link aggregation and the Linux bridge. |
| [[05 - ARP and Neighbor Discovery]] | How IP finds a MAC address in IPv4 and IPv6, and the Linux neighbour table. |
| [[06 - Wi-Fi and Cellular Links]] | Overview of how wireless links change loss, delay, reordering and MTU for upper layers. |

### Layer 3

| File | What it covers |
| --- | --- |
| [[07 - IPv4]] | The header field by field, addressing, fragmentation fields, options and why they are dead. |
| [[08 - IPv6]] | The fixed header, extension headers and how the internet treats them, addressing and transition. |
| [[09 - ICMP, Path MTU and Fragmentation]] | The ICMP messages that matter, path MTU discovery and its black holes, and why fragmentation is fragile. |
| [[10 - IP Forwarding and Route Lookup]] | Longest prefix match, the Linux route lookup, policy routing, and ECMP flow hashing. |
| [[11 - Routing Inside a Network - OSPF, IS-IS and BFD]] | Link-state routing, convergence and fast failure detection. |
| [[12 - BGP and How the Internet Is Wired]] | Autonomous systems, path selection, route security and what internet paths look like end to end. |
| [[13 - NAT, Firewalls and Middleboxes]] | Connection tracking, NAT behaviour and timeouts, NAT traversal, and protocol ossification. |
| [[14 - Tunnels and Overlays]] | GRE, VXLAN, Geneve, MPLS, WireGuard and IPsec, with the overhead and MTU arithmetic. |

### The Linux host

| File | What it covers |
| --- | --- |
| [[15 - The Linux Packet Path]] | A packet's path through the kernel on receive and transmit, the offloads, and where drops are counted. |
| [[16 - Sockets and IO Models]] | The socket API, readiness and completion I/O, batching, zero copy and buffer sizing. |
| [[17 - Kernel Bypass and Programmable Data Planes]] | eBPF, XDP, AF_XDP, DPDK and RDMA, and where a new protocol can be implemented. |
| [[18 - Queues, Scheduling and QoS]] | Why queues exist, bufferbloat, active queue management, pacing and DiffServ in practice. |

### Layer 4

| File | What it covers |
| --- | --- |
| [[19 - UDP and Datagram Transport]] | The header and checksum, what UDP leaves to the application, and how to do that safely. |
| [[20 - TCP Connections and State]] | The header, handshake, state machine, close and reset, and the SYN and accept queues. |
| [[21 - TCP Reliability and Flow Control]] | Acknowledgements, retransmission timers, SACK, RACK-TLP, windows and Nagle. |
| [[22 - Congestion Control]] | Why it exists, Reno, CUBIC, BBR, ECN, DCTCP and L4S, and the requirements for a new controller. |
| [[23 - SCTP, MPTCP and Other Transports]] | What other transports tried, and why they did or did not deploy. |
| [[24 - QUIC]] | Packets, connection IDs, the handshake with TLS, streams, loss recovery, migration and extensions. |

### Security

| File | What it covers |
| --- | --- |
| [[25 - Cryptography for Protocol Designers]] | What each primitive guarantees and requires, nonce and key limits, and post-quantum status. |
| [[26 - TLS 1.3, Certificates and DTLS]] | The handshake and key schedule, the record layer, resumption, certificates and DTLS 1.3. |

### Layer 7

| File | What it covers |
| --- | --- |
| [[27 - DNS]] | Delegation and resolution, the message format, size limits, DNSSEC, encrypted DNS and the Linux resolver. |
| [[28 - DHCP, NTP and PTP]] | How a host gets configured and gets the time, and why clocks matter to protocol design. |
| [[29 - HTTP Semantics and HTTP 1.1]] | The semantics all versions share, caching, HTTP/1.1 framing and request smuggling as a framing lesson. |
| [[30 - HTTP 2 and HTTP 3]] | Framing, streams, flow control, header compression, known attack classes and HTTP over QUIC. |
| [[31 - RPC, Messaging and Real-Time Protocols]] | How gRPC, WebSocket, MQTT, CoAP, SSH and RTP solve framing, multiplexing and liveness. |
| [[32 - Serialization and Wire Formats]] | Fixed layouts, TLV and self-describing formats, schema evolution and parsing safety. |

### Systems

| File | What it covers |
| --- | --- |
| [[33 - Load Balancing and Proxies]] | Layer 4 and layer 7 balancing, consistent hashing, PROXY protocol and QUIC-aware routing. |
| [[34 - Datacenter Networks]] | Leaf-spine fabrics, ECMP at scale, EVPN-VXLAN, lossless Ethernet and incast. |
| [[35 - Container and Cloud Networking]] | Namespaces and veth pairs, Kubernetes networking, and AWS VPC as the cloud example. |
| [[36 - Measuring and Debugging Networks]] | A method by layer, packet capture and where it lies, counters, emulation and latency measurement. |

### Protocol design

| File | What it covers |
| --- | --- |
| ★ [[37 - Protocol Design - Principles]] | The end-to-end argument, framing, state machines, versioning, greasing and the robustness debate. |
| ★ [[38 - Protocol Design - Reliability, Performance and Security]] | Acknowledgements, timers, error correction, MTU strategy, handshakes, DoS resistance and substrate choice. |
| ★ [[39 - Protocol Case Studies]] | Ten design histories read as problem, constraints, decision, outcome and lesson. |
| ★ [[40 - Specifying, Testing and Deploying a Protocol]] | Writing a specification, code points, test vectors, fuzzing, interoperability and staged deployment. |
| ★ [[41 - Implementing a Protocol]] | Turning a specification into code: structure, state machines, timers, buffers, the application API, observability and simulation testing. |

### Going further

These files were added after the main series. Each goes as deep as its topic needs for a protocol designer; 47 is a short overview.

| File | What it covers |
| --- | --- |
| [[42 - State Replication, Consensus and Storage Protocols]] | Quorums, Paxos and Raft, log replication and membership change, and how NFS, iSCSI, NVMe over TCP, Kafka and etcd move replicated data. |
| [[43 - Forward Error Correction and Network Coding]] | Repair codes and what they cost, where FEC sits, its interaction with congestion control, and when it pays. |
| [[44 - Peer-to-Peer and Overlay Networks]] | Discovery, distributed hash tables, gossip, swarming and NAT traversal at scale, for protocols with no fixed server. |
| [[45 - Constrained-Device Networking]] | Low-power links, 6LoWPAN and SCHC header compression, and security at low byte cost. |
| [[46 - Datacenter Transports]] | Delay-based, receiver-driven and RDMA transports built for the datacenter, compared. |
| [[47 - Carrier and WAN Networks]] | A short overview of operator networks: MPLS, optical transport, broadband and satellite access, and what they do to an end-to-end protocol. |

## Reading paths

### From zero, in order

Read 01 to 47 in order. Each file ends with a link to the next, and the last links back here. Files 01 and 02 set the terms, so read them first whatever path you take.

### The shortest path to designing a protocol

1. [[01 - How a Packet Travels]]
2. [[09 - ICMP, Path MTU and Fragmentation]]
3. [[13 - NAT, Firewalls and Middleboxes]]
4. [[19 - UDP and Datagram Transport]]
5. [[21 - TCP Reliability and Flow Control]]
6. [[22 - Congestion Control]]
7. [[24 - QUIC]]
8. [[25 - Cryptography for Protocol Designers]]
9. [[32 - Serialization and Wire Formats]]
10. [[37 - Protocol Design - Principles]] to [[41 - Implementing a Protocol]]

### If your protocol runs over UDP

1. [[19 - UDP and Datagram Transport]]
2. [[13 - NAT, Firewalls and Middleboxes]]
3. [[09 - ICMP, Path MTU and Fragmentation]]
4. [[16 - Sockets and IO Models]]
5. [[22 - Congestion Control]]
6. [[24 - QUIC]]
7. [[33 - Load Balancing and Proxies]]
8. [[38 - Protocol Design - Reliability, Performance and Security]]
9. [[43 - Forward Error Correction and Network Coding]], if the path is lossy

### If your protocol sits below IP or directly on IP

1. [[03 - Ethernet Frames and MAC Addressing]]
2. [[04 - Switching, VLANs and Loop Prevention]]
3. [[10 - IP Forwarding and Route Lookup]]
4. [[13 - NAT, Firewalls and Middleboxes]]
5. [[14 - Tunnels and Overlays]]
6. [[15 - The Linux Packet Path]]
7. [[17 - Kernel Bypass and Programmable Data Planes]]
8. [[34 - Datacenter Networks]]

### If your protocol is an application protocol

1. [[20 - TCP Connections and State]]
2. [[21 - TCP Reliability and Flow Control]]
3. [[26 - TLS 1.3, Certificates and DTLS]]
4. [[29 - HTTP Semantics and HTTP 1.1]]
5. [[30 - HTTP 2 and HTTP 3]]
6. [[31 - RPC, Messaging and Real-Time Protocols]]
7. [[32 - Serialization and Wire Formats]]

### How the Linux host handles packets

1. [[15 - The Linux Packet Path]]
2. [[16 - Sockets and IO Models]]
3. [[18 - Queues, Scheduling and QoS]]
4. [[17 - Kernel Bypass and Programmable Data Planes]]
5. [[35 - Container and Cloud Networking]]
6. [[36 - Measuring and Debugging Networks]]

### How the internet treats your packets

1. [[08 - IPv6]]
2. [[09 - ICMP, Path MTU and Fragmentation]]
3. [[12 - BGP and How the Internet Is Wired]]
4. [[13 - NAT, Firewalls and Middleboxes]]
5. [[06 - Wi-Fi and Cellular Links]]
6. [[47 - Carrier and WAN Networks]]
7. [[39 - Protocol Case Studies]]

### If your protocol replicates state

1. [[21 - TCP Reliability and Flow Control]]
2. [[28 - DHCP, NTP and PTP]], for why clocks cannot be trusted for ordering
3. [[32 - Serialization and Wire Formats]]
4. [[42 - State Replication, Consensus and Storage Protocols]]
5. [[44 - Peer-to-Peer and Overlay Networks]], for gossip and membership
6. [[46 - Datacenter Transports]]
7. [[41 - Implementing a Protocol]]

### Security of a protocol

1. [[25 - Cryptography for Protocol Designers]]
2. [[26 - TLS 1.3, Certificates and DTLS]]
3. [[24 - QUIC]]
4. [[38 - Protocol Design - Reliability, Performance and Security]]

### Debugging a network problem

1. [[36 - Measuring and Debugging Networks]]
2. [[15 - The Linux Packet Path]]
3. [[09 - ICMP, Path MTU and Fragmentation]]
4. [[13 - NAT, Firewalls and Middleboxes]]
5. The "Failure modes" and "Debugging" sections of the file for the layer involved

## Ready to design

You are ready to start a design when you can answer these without looking them up:

- [ ] What changes in a packet's headers at a switch, a router and a NAT, and what stays the same
- [ ] How large a packet you can send without relying on fragmentation, and how you would find the path MTU
- [ ] What a NAT or firewall does to a protocol it does not recognise, and how long it keeps state for an idle flow
- [ ] Which fields routers and network cards hash to spread load, and what happens to a protocol that gives them nothing to hash
- [ ] Where packets are dropped inside a Linux host, and which counter records each drop
- [ ] How a sender detects loss, sets its retransmission timer and avoids retransmitting too early
- [ ] What a congestion controller must do to be safe on the internet, and how that differs in a datacenter
- [ ] How QUIC separates what the network can see from what it cannot, and why
- [ ] What an AEAD cipher requires of its nonce, and how many packets one key may protect
- [ ] How your protocol will negotiate versions and extensions so that it can still change in ten years
- [ ] How a server proves a client's address before sending it much data
- [ ] Which code points your protocol needs and who assigns them

If any of these is unclear, the reading paths above name the file to go back to.

**Next:** [[01 - How a Packet Travels]]
