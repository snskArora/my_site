#networking #fundamentals

# How a Packet Travels

> [!abstract] What you will learn
> - What a layer is in practice, how the OSI model differs from the Internet model, and which protocols refuse to fit either.
> - The name of the unit at each layer (frame, packet, segment, datagram, message) and the kind of address each layer uses.
> - How a receiver finds the right handler for each packet, one "what comes next" field at a time.
> - One HTTPS request followed hop by hop: host, switch, router, NAT, internet, load balancer, server, with every header field that changes.
> - Why the internet's end-to-end path is really several nested conversations of different lengths, and where each one ends.
> - How to read a header diagram, a hex dump, network byte order and the bit numbering used in RFCs.
> - What this structure means for someone designing a new protocol.

## Summary

A network moves independent blocks of bytes called packets. Each packet carries its own destination address, and each router along the way looks at that address and picks the next hop. No router needs to know the whole path, and the network does not promise delivery. RFC 1122 says it directly: packets "may arrive at the destination host damaged, duplicated, out of order, or not at all" (section 1.1.3). Everything stronger than that, such as reliability, ordering and secrecy, is built by the two ends.

The work is split into layers. The sender starts with application data. Each layer below adds its own header in front, which is called encapsulation. The receiver removes the headers in the opposite order. Different devices read to different depths: a switch reads the Ethernet header, a router reads the IP header, a NAT (Network Address Translation, a device that rewrites addresses) also reads the ports, and a layer 7 load balancer reads the whole HTTP request.

The most useful idea in this file is **scope**: how far each header travels before something replaces it.

- The Ethernet header lives for one link. Every router throws it away and writes a new one.
- The IP header lives for the whole IP path, but routers change a few fields in it, and a NAT changes its addresses.
- The TCP header lives from one TCP endpoint to the other, which may be a load balancer rather than the server.
- The TLS encryption lives between the two holders of the keys, and nothing between them can read or change it unnoticed.

If you know the scope of a header, you know who can read it, who can change it, and who will break if you change its format. That is why scope is the first question for a protocol designer. The principles are developed in [[50 - Protocol Design - Principles]]; this file supplies the vocabulary for the whole series.

## Vocabulary for the whole series

| Term | Meaning in this series | Deeper in |
|---|---|---|
| Host | A device that runs applications and sends or receives packets for itself. | this file |
| Router | A device that forwards IP packets not addressed to itself. | [[12 - IP Forwarding and Route Lookup]] |
| Switch | A device that forwards Ethernet frames by MAC address, without changing the IP packet inside. | [[04 - Switching, VLANs and Loop Prevention]] |
| Middlebox | A device on the path that does more than standard IP forwarding, such as a NAT, a firewall or a load balancer (RFC 3234). | [[15 - NAT, Firewalls and Middleboxes]] |
| Link | One layer 2 network: the set of devices reachable without passing through a router. | [[03 - Ethernet Frames and MAC Addressing]] |
| Hop | One step from one IP device to the next. | this file |
| Path | The sequence of routers that packets from one host to another cross at a given moment. It is one-directional (RFC 1122, section 1.3.3). | [[14 - BGP and How the Internet Is Wired]] |
| Header | Bytes a layer puts in front of its payload to do its job. | this file |
| Trailer | Bytes a layer puts after its payload, such as Ethernet's frame check sequence. | [[03 - Ethernet Frames and MAC Addressing]] |
| Payload | What a layer carries without interpreting it. One layer's payload is the next layer's header plus payload. | this file |
| MTU (maximum transmission unit) | The largest packet, IP header included, that a link can carry. It does not count the Ethernet header. | [[11 - ICMP, Path MTU and Fragmentation]] |
| Path MTU | The smallest MTU of all links on a path. | [[11 - ICMP, Path MTU and Fragmentation]] |
| 5-tuple | Protocol, source address, source port, destination address, destination port. | this file |
| Flow | Packets sharing the same 5-tuple. | this file |
| RTT (round-trip time) | The time for a packet to reach the other end and an answer to come back. | [[24 - TCP Reliability and Flow Control]] |
| Wire image | What a protocol looks like to an observer who does not take part in it. | [[50 - Protocol Design - Principles]] |

### Names of the unit at each layer

| Layer | Unit | Example |
|---|---|---|
| Link (L2) | Frame | Ethernet frame |
| Internet (L3) | Packet | IPv4 or IPv6 packet |
| Transport (L4) | Segment for TCP, datagram for UDP | TCP segment |
| Application (L7) | Message | HTTP request |

Older texts use these words slightly differently, so be ready to translate. RFC 1122 (section 1.3.3) calls the complete IP unit a "datagram" and uses "packet" for what is passed to the link layer, which may be a whole datagram or one fragment of it. It also uses "message" for a transport unit. In this series "message" means an application unit, and "datagram" is used at the IP layer only where the difference between a whole datagram and a fragment matters. Newer protocols add their own names: QUIC (a UDP-based transport, see [[27 - QUIC]]) has QUIC packets, and one UDP datagram can hold several of them (RFC 9000, section 12). HTTP/2 calls its internal units "frames" too, and those have nothing to do with Ethernet frames.

## Layers in theory and in practice

### Two models

The OSI (Open Systems Interconnection) reference model is published as ITU-T Recommendation X.200 and has seven layers. The Internet model is described in RFC 1122 and has four. The protocols you use every day were built to the Internet model. The OSI model survives mainly as a numbering scheme: when people say "layer 2", "layer 4" or "layer 7" they are using OSI numbers.

| OSI number and name | Internet model (RFC 1122) | Typical protocols | Job |
|---|---|---|---|
| 7 Application | Application | HTTP, DNS, SSH | Meaning of the data |
| 6 Presentation | Application | Usually a library: encodings, compression | Representation of the data |
| 5 Session | Application | Usually part of the application protocol | Long-lived dialogue and its state |
| 4 Transport | Transport | TCP, UDP, SCTP | Conversation between processes on two hosts |
| 3 Network | Internet | IPv4, IPv6, ICMP | Reaching any host across many links |
| 2 Data link | Link | Ethernet, Wi-Fi | Reaching a neighbour on one link |
| 1 Physical | Link (below what the RFC specifies) | Copper, fibre, radio | Bits as signals |

RFC 1122 folds OSI's presentation and application layers into one application layer. In real software the session and presentation jobs exist, but they are solved inside each application protocol. This series uses "L2" to "L7" as shorthand and does not use L5 and L6.

### What the layer rule actually promises

A layer offers a service to the layer above and uses the service of the layer below. The benefit is independent replacement. IP does not care whether the link is Ethernet or Wi-Fi, so a new kind of link needs only one new "IP over X" specification and every existing application works on it. RFC 1958 (section 2.2) gives this as a requirement: the internet-level protocol must be independent of the hardware medium and hardware addressing.

This is why the Internet model is drawn as an hourglass. There are many link types at the bottom, many applications at the top, and one thing in the middle, IP, that all of them share. The narrow middle gives the internet its reach. It also makes the middle very hard to change, because everything depends on it.

### Protocols that do not fit

The layer numbers describe roles, not a law. Many successful protocols straddle layers.

| Protocol | Why it does not fit cleanly | Covered in |
|---|---|---|
| ARP (Address Resolution Protocol, finds the MAC address for an IPv4 address) | Carried directly in Ethernet frames like an L3 protocol, but it only serves the link. | [[05 - ARP and Neighbor Discovery]] |
| ICMP (Internet Control Message Protocol, IP's error reporting) | Carried inside IP like a transport, but RFC 1122 calls it an integral part of IP. | [[11 - ICMP, Path MTU and Fragmentation]] |
| TLS (Transport Layer Security) | Runs above TCP but below HTTP. It serves the application and is not one. | [[31 - TLS 1.3, Certificates and DTLS]] |
| QUIC | A full transport with encryption built in, carried inside another transport, UDP. | [[27 - QUIC]] |
| VXLAN (Virtual Extensible LAN) | Puts an Ethernet frame inside a UDP datagram, so L2 runs above L4. | [[16 - Tunnels and Overlays]] |

> [!tip] Ask about scope, not about the layer number
> "Which layer is it?" often has no clean answer. "Between which two points does this header survive, and who reads it on the way?" always does.

### The cost of layering

Layering is not free. RFC 3439 (section 3) lists the costs: strict layering makes each layer finish its work before the next one starts, layers repeat each other's work (such as error recovery per hop and again end to end), and a layer often needs information that another layer hides, such as packet sizes or timestamps. You can see each cost in the stack today.

- **Bytes.** Every layer adds a header. A small request can be more than half overhead, as the worked example below shows.
- **Round trips.** Separate handshakes at separate layers run one after another. TCP and TLS 1.3 each need one round trip before the request can leave. QUIC joins them into one.
- **Hidden information.** TCP sees one ordered byte stream and does not know that HTTP/2 has placed several independent requests in it. One lost segment therefore delays all of them. See [[36 - HTTP 2 and HTTP 3]].

## Addresses and identifiers at each layer

Each layer names things in its own way because each layer reaches a different distance.

| Layer | Identifier | Size | Names what | Scope |
|---|---|---|---|---|
| L2 | MAC (media access control) address | 48 bits | A network interface | One link |
| L3 | IPv4 address | 32 bits | An interface on a network | Global, or one private network |
| L3 | IPv6 address | 128 bits | An interface on a network | Depends on the address type, see [[10 - IPv6]] |
| L4 | Port | 16 bits | An application endpoint on a host | One IP address and one transport protocol |
| L7 | Domain name | Variable | A service, by a name people can use | Global, through DNS |

A MAC address says **who** on this link. An IP address says **where** in the network, and it has structure: the leading bits, called the prefix, identify a network, so a router can hold one entry for a whole block of addresses. MAC addresses have no such location structure, which is the main reason a worldwide layer 2 network would not scale.

An IP address is doing two jobs: it says where the host is, and transports also use it to say which conversation this is. RFC 9293 identifies a TCP connection by its two address and port pairs. So when a phone moves from Wi-Fi to mobile data and its address changes, its TCP connections cannot follow. QUIC separates the two jobs by giving each connection its own connection IDs, so that address changes below do not break it (RFC 9000, section 5.1).

### How the receiver knows what comes next

Each header contains a field that tells the receiver how to interpret the payload. Choosing the handler this way is called demultiplexing. An HTTPS request passes through a chain of these fields:

| Step | Field that is read | Value here | Meaning |
|---|---|---|---|
| Ethernet to IP | EtherType, 16 bits | `0x0800` | IPv4 (`0x86DD` is IPv6, `0x0806` is ARP) |
| IPv4 to TCP | Protocol, 8 bits | `6` | TCP (`17` is UDP, `1` is ICMP). IPv6 calls the field Next Header. |
| TCP to a process | Ports, with the addresses | `443` | The socket that owns this connection, or the one listening on this port |
| TLS to a site | SNI (Server Name Indication) | `www.example.com` | Which certificate and configuration to use |
| TLS to a protocol | ALPN (Application-Layer Protocol Negotiation) | `http/1.1` or `h2` | Which application protocol follows the handshake |
| HTTP to an application | Host field, method and path | `GET /status` | Which site and which code handles the request |

The EtherType values come from the IANA (Internet Assigned Numbers Authority) IEEE 802 Numbers registry and the protocol values from the IANA Protocol Numbers registry. Both are small, shared number spaces. A new protocol has to enter this chain somewhere, and the position it picks decides which devices can handle it. [[53 - Specifying, Testing and Deploying a Protocol]] explains how to obtain a number.

### Who may choose a port

A server listens on a known port so that clients can find it. A client normally lets its operating system pick any free port, called an ephemeral port. Linux picks from this range by default:

```properties
net.ipv4.ip_local_port_range = 32768 60999
```

Ports are the only thing that separates two connections from the same client address to the same server address and port. This matters when a NAT puts many clients behind one address, because they then share one pool of ports.

## Encapsulation

This is one full-size Ethernet frame carrying part of an HTTPS response over IPv4:

```text
+----------+--------+--------+------------------------------+-------+
| Ethernet |  IPv4  |  TCP   |  TLS records (HTTP inside)   |  FCS  |
| 14 bytes |20 bytes|32 bytes|  up to 1448 bytes            |4 bytes|
+----------+--------+--------+------------------------------+-------+
           |<-------------- packet: up to 1500 bytes ------>|
                    |<---------- segment ------------------>|
|<------------------------- frame: up to 1518 bytes --------------->|
```

- The 32-byte TCP header is the 20-byte minimum plus 12 bytes of options. Linux enables TCP timestamps by default, and they take 10 bytes plus 2 bytes of padding on each segment.
- The FCS (frame check sequence) is a checksum over the frame. The sender's hardware normally adds it and the receiver's hardware checks it, so packet captures usually do not show it.
- The sizes are for untagged Ethernet with a 1500-byte MTU. A VLAN tag (virtual LAN, see [[04 - Switching, VLANs and Loop Prevention]]) adds 4 bytes to the frame. It does not reduce the 1500 bytes available to IP.

TCP does not preserve message boundaries. RFC 9293 (section 3.7) says that TCP guarantees no correlation between segment boundaries and the boundaries of the application's reads and writes. One TLS record can span many segments, and one segment can hold several records. Any protocol placed on TCP needs its own way to mark where a message starts and ends. UDP does keep boundaries: one send produces one datagram, and one receive returns it.

## The journey of one HTTPS request

> [!info] Illustrative network
> The topology, addresses and timings in this section were made up for the example. All addresses come from documentation ranges (RFC 5737 for IPv4, RFC 9542 for MAC). In a real network the left side would normally use private addresses from RFC 1918 such as 10.0.0.0/8. Here 192.0.2.0/24 plays that role.

```mermaid
flowchart LR
  H["Client host<br/>192.0.2.10"] --> S1["Switch"]
  S1 --> R["Router R<br/>192.0.2.1"]
  R --> N["NAT<br/>outside 203.0.113.7"]
  N --> I1["ISP router"]
  I1 --> I2["Transit router"]
  I2 --> E["Edge router"]
  E --> L["L7 load balancer<br/>198.51.100.80"]
  L --> S2["Switch"]
  S2 --> W["Server<br/>198.51.100.140"]
```

The client fetches `https://www.example.com/status`. The example uses IPv4 and HTTP/1.1 over TCP because every byte is easy to show.

### Step 1: before the first packet leaves

1. **Name to address.** The application asks the resolver for `www.example.com` and gets 198.51.100.80. If the answer is not cached, this step is a network exchange of its own, with the same journey as the one described here. See [[33 - DNS]].
2. **Socket and route.** The application calls `connect()`. The kernel looks up the destination in its routing table and learns the outgoing interface, the next hop (192.0.2.1) and the source address to use (192.0.2.10). Because 198.51.100.80 is not inside a directly connected prefix, the packet must go to a router (RFC 1122, section 3.3.1.1).
3. **Port.** The kernel picks an ephemeral port, 51514 here. The 5-tuple is now complete.
4. **Next hop to MAC.** The kernel needs the MAC address of the **router**, not of the server. It looks in its neighbour table and sends an ARP request if the entry is missing. See [[05 - ARP and Neighbor Discovery]].

> [!tip] The rule behind most of this section
> The destination IP address names the final target. The destination MAC address names the next hop. They belong to the same device only on the last link.

The kernel then builds the first segment, a TCP SYN (the "synchronize" segment that opens a connection), adds the IP and Ethernet headers, and hands the frame to the network card. [[18 - The Linux Packet Path]] follows this inside the kernel.

### Step 2: the switch

The switch reads the destination MAC address, finds the port where it last saw that address, and sends the frame out of that port. If it does not know the address, it sends the frame out of all other ports in the same VLAN. It does not change the MAC addresses, and it does not touch the IP packet. A switch does not appear in a traceroute, because it does not decrement the TTL (time to live, the hop counter in the IPv4 header).

### Step 3: the router

The router accepts the frame because the destination MAC address is its own. RFC 1812 (section 5.2.1) defines what happens next. In short:

1. Remove the Ethernet header and validate the IP header, including its checksum.
2. Decide whether the packet is for the router itself.
3. If not, look up the destination address and choose the next hop and outgoing interface.
4. Check that forwarding is allowed.
5. Decrease the TTL by at least one. If it reaches zero, discard the packet and send an ICMP Time Exceeded message to the source.
6. Fragment if the packet is too big and fragmentation is allowed. If it is not allowed, drop the packet and report the problem with ICMP.
7. Find the link-layer address of the next hop, write a new link header, and queue the packet.

Because the TTL changed, the IPv4 header checksum must change too. IPv6 dropped the header checksum, so an IPv6 router only decrements the Hop Limit. A router may also mark the ECN bits (Explicit Congestion Notification, two bits that signal congestion without dropping) and may rewrite the DSCP bits (Differentiated Services Code Point, six bits that request a kind of treatment). See [[21 - Queues, Scheduling and QoS]].

The router does not need the TCP header to do this. Many routers look at the ports anyway, to spread flows over several equal paths. This is ECMP (equal-cost multipath): the router hashes header fields and uses the result to pick a path, so all packets of one flow stay on one path and stay in order.

### Step 4: the NAT

The NAT forwards like a router and also rewrites the source, so that many inside hosts can share one outside address. RFC 3022 calls the usual form NAPT (network address port translation), because the port changes as well. For the first packet of the flow the NAT creates a mapping:

```text
inside 192.0.2.10:51514  <->  outside 203.0.113.7:62001   (TCP)
```

It replaces the source address and source port, then corrects two checksums. The IPv4 header checksum covers the address. The TCP checksum covers the port, and it also covers the IP addresses, through a "pseudo-header" that TCP includes in its sum (RFC 9293, section 3.1).

Three facts follow from this step, and all of them matter for new protocols:

- **The NAT holds state.** The mapping lives in the memory of a device that neither endpoint controls. If it expires or the device restarts, the flow breaks, or appears to come from a new port.
- **The NAT must understand the transport.** It knows where TCP and UDP keep their ports and checksums. With an unknown IP protocol it has no port to rewrite, so it cannot share one address between several inside hosts in the same way.
- **Inbound packets need a mapping first.** A packet from outside with no matching mapping has no inside destination.

> [!warning] Idle UDP mappings can disappear quickly
> RFC 4787 (REQ-5) says a NAT must keep a UDP mapping for at least two minutes, with an exception for ports 0 to 1023. Linux connection tracking uses 30 seconds by default until a flow has been answered and has stayed active beyond two seconds. See "Where standards and implementations differ" below.

### Step 5: across the internet

The packet now crosses networks run by different organisations. Each router repeats step 3 on its own. Three things about this part of the path matter to an endpoint:

- **The path can change at any time.** BGP (Border Gateway Protocol) and internal routing protocols react to failures and policy. The RTT, the path MTU and the TTL seen by the receiver can all change during a connection.
- **The two directions can differ.** RFC 1122 (section 1.3.3) notes that different paths in the two directions are not unusual. A one-way delay cannot be derived by halving the RTT.
- **Links are not all Ethernet, and packets may be tunnelled.** A tunnel adds outer headers and so lowers the MTU left for your packet. See [[16 - Tunnels and Overlays]].

### Step 6: the load balancer

This load balancer works at layer 7, which means it is a TCP and TLS endpoint. The client's connection **ends here**. The load balancer completes the TCP handshake, proves its identity with the certificate for `www.example.com`, decrypts the request, reads it, and chooses a server.

It then sends the request on a second, separate TCP connection. HTTP calls such a device a gateway or reverse proxy (RFC 9110, section 3.7). Nothing in the second connection's headers comes from the first: new addresses, new ports, new sequence numbers, new TLS keys, and a TTL that starts again at the load balancer's own default.

The server therefore sees the load balancer's address as the source. If it needs the client's address, that address must travel inside the application data. The standard field is `Forwarded` (RFC 7239), while many products use the older non-standard `X-Forwarded-For`. RFC 7239 (section 8.1) warns that the field can be modified by every node on the way, including the client, so a server should trust only what its own proxies added.

A layer 4 load balancer behaves differently. It forwards packets of the client's connection without ending it, so the TLS session reaches the server. [[41 - Load Balancing and Proxies]] compares the types.

### Step 7: the server

The frame arrives at the server's network card. The kernel removes the headers in order: the EtherType selects IPv4, the protocol number selects TCP, and the 5-tuple selects the socket. TCP puts the bytes in order and wakes the process. The TLS library decrypts the records, and the HTTP server parses the request and calls the application. The response makes the same trip in the other direction, with a new set of headers at each step and quite possibly over different routers.

### What changed at each hop

This is the same TCP SYN observed at four points, then the new connection behind the load balancer. MAC addresses are shortened to their last byte; the full form is `00:00:5e:00:53:xx`.

| Where | Source MAC, destination MAC | Source IP and port | Destination IP and port | TTL | IP checksum | TCP checksum |
|---|---|---|---|---|---|---|
| Client to R (through the switch) | `10`, `01` | 192.0.2.10:51514 | 198.51.100.80:443 | 64 | `31e8` | `28fb` |
| R to NAT | `02`, `03` | 192.0.2.10:51514 | 198.51.100.80:443 | 63 | `32e8` | `28fb` |
| NAT to ISP router | `04`, `05` | **203.0.113.7:62001** | 198.51.100.80:443 | 62 | `b9ea` | **`8606`** |
| Edge router to load balancer | `0f`, `80` | 203.0.113.7:62001 | 198.51.100.80:443 | 59 | `bcea` | `8606` |
| Load balancer to server | `81`, `8c` | 198.51.100.130:41836 | 198.51.100.140:8443 | 64 | new | new |

The TTL falls by one at each of five routers: R, the NAT, the ISP router, the transit router and the edge router. 64 minus 5 is 59. The switch does not count.

### Who sees and who changes what

| Device | Reads | Changes | Keeps state per flow |
|---|---|---|---|
| Switch | Ethernet header | Nothing (may add or remove a VLAN tag) | No, only a table of MAC addresses |
| Router | IP header, often ports for ECMP | Ethernet header, TTL, IPv4 checksum, sometimes ECN and DSCP | No |
| NAT | IP and transport headers | All of the above plus addresses, ports and the transport checksum | Yes |
| Stateful firewall | IP and transport headers, sometimes more | Usually nothing, or drops the packet | Yes |
| L4 load balancer | IP and transport headers | Depends on the mode | Often |
| L7 load balancer | Everything, after decryption | Everything: it creates a new connection | Yes, as a full endpoint |

### The nested conversations

```mermaid
sequenceDiagram
  participant C as Client
  participant N as NAT
  participant L as Load balancer
  participant S as Server
  C->>L: TCP SYN
  Note over N: creates a mapping and rewrites the source
  L->>C: TCP SYN-ACK
  C->>L: TCP ACK, then TLS ClientHello
  L->>C: TLS ServerHello to Finished
  C->>L: TLS Finished, then HTTP request (encrypted)
  Note over L: decrypts, picks a server
  L->>S: HTTP request on another connection
  S->>L: HTTP response
  L->>C: HTTP response (encrypted)
```

| Conversation | Its two ends in this example |
|---|---|
| Ethernet | Each device and its next hop |
| IP | Client and load balancer, with the source rewritten in the middle. A second pair behind it. |
| TCP | Client and load balancer. A second connection behind it. |
| TLS | Client and load balancer. A second session behind it, if the operator encrypts that part. |
| HTTP | Client and server, through an intermediary that may read and change the message |

"End to end" is therefore a claim that needs a named end. The TLS session in this example does not protect the data inside the load balancer, and a TCP acknowledgement received by the client proves only that the load balancer's kernel has the bytes. It does not prove that the server processed them.

### What is different with IPv6 or HTTP/3

| Point | IPv6 | HTTP/3 (over QUIC) |
|---|---|---|
| Address resolution | Neighbor Discovery instead of ARP | No difference |
| Hop counter and checksum | Hop Limit, and no header checksum to update | No difference |
| NAT | Often absent, but stateful firewalls are still common | UDP mapping, often with shorter timeouts than TCP |
| Fragmentation | Only the source may fragment | QUIC forbids fragmentation of its packets and sizes them itself |
| Handshakes before the request | No difference | One round trip that covers transport and TLS |
| Visible to a middlebox | No difference | UDP header, a few QUIC header fields, and little else |

## Reading headers: byte order, bit numbers and diagrams

### Byte order

A number larger than one byte can be stored with its most significant byte first (big-endian) or its least significant byte first (little-endian). The names were brought into computing by Danny Cohen's 1980 note "On Holy Wars and a Plea for Peace" (IEN 137). RFC 791 (Appendix B) fixes the rule for IP: the most significant byte is transmitted first. This is called **network byte order**, and it is big-endian. RFC 8200 keeps the same rule for IPv6, and TLS 1.3 and QUIC also state big-endian.

Most hosts today, including x86-64 machines, are little-endian. Port 443 is `0x01BB`. On the wire it is the bytes `01 bb`. If a little-endian program copies those two bytes straight into an integer and forgets to convert, it reads `0xBB01`, which is 47873. A mysterious port 47873 is a missing byte swap. C programs convert with `htons`, `htonl`, `ntohs` and `ntohl` (host to network short, and so on). The Linux kernel marks such fields with the types `__be16` and `__be32` so that a static checker can find missing conversions.

Byte order applies to **numbers**. It does not apply to byte strings. A MAC address, a TLS record body or a text field is sent in the order it is written.

### Bit numbering

RFC diagrams number bits from the left, starting at 0, and bit 0 is the **most significant** bit (RFC 791, Appendix B). This is the opposite of the usual programming habit, where bit 0 is the least significant. To avoid confusion, turn a bit position into a mask. In an 8-bit field, RFC bit 0 is mask `0x80` and RFC bit 7 is mask `0x01`. QUIC's specification does this in its own text and refers to single-bit fields by mask value (RFC 9000, section 1.3).

Ethernet adds one more trap. On classic Ethernet each byte is sent least significant bit first, so the bit that marks a group address is the first on the wire and yet is the lowest bit of the first byte in memory (RFC 2469, section 2). You only need this when reading about the physical layer. In software, the group bit is mask `0x01` of the first byte.

### How to read a header diagram

This is the IPv4 header in the style of RFC 791:

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|Version|  IHL  |Type of Service|          Total Length         |  bytes 0-3
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|         Identification        |Flags|     Fragment Offset     |  bytes 4-7
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|  Time to Live |    Protocol   |        Header Checksum        |  bytes 8-11
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                         Source Address                        |  bytes 12-15
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                      Destination Address                      |  bytes 16-19
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

1. Each row is 32 bits, which is 4 bytes. Read left to right, then down. That is also the order on the wire.
2. The top number row counts tens and the second row counts units. One bit is two characters wide.
3. To find a field's byte offset, take the row number times 4 and add the starting bit divided by 8. Protocol is in row 2 and starts at bit 8, so its offset is 2 x 4 + 1 = 9.
4. Check the **unit** of every length field. IHL (Internet Header Length) counts 32-bit words. Total Length counts bytes and includes the header. Fragment Offset counts units of 8 bytes.
5. Two hex digits are one byte, and one hex digit is 4 bits. The first byte `45` means version 4 and IHL 5, so the header is 5 x 4 = 20 bytes.
6. For fields that share bytes, combine the bytes first and then mask. Flags and Fragment Offset share 16 bits. The value `4000` has only the DF (Don't Fragment) bit set, because DF is mask `0x4000` and the offset is mask `0x1fff`.

The second byte is drawn as "Type of Service" in RFC 791. It has since been redefined as 6 bits of DSCP and 2 bits of ECN (RFC 2474 and RFC 3168). An old diagram can be right about position and out of date about meaning, so check the "Updated by" line in the RFC index.

### Other notations

Protocols whose fields do not fall on 32-bit rows use other notations. RFC 9000 (section 1.3) lists fields with their length in bits, for example `Length (24)`. Its symbol `(i)` means a variable-length integer, `(..)` means any length, and square brackets mean an optional field. HTTP/2 uses the same style (RFC 9113). TLS uses its own C-like description, in which `uint16 length` means two bytes in network order. Text protocols such as HTTP/1.1 use ABNF, a grammar notation. [[38 - Serialization and Wire Formats]] and [[53 - Specifying, Testing and Deploying a Protocol]] compare them.

## Worked examples

### Decode a SYN by hand

> [!info] Illustrative bytes
> This frame was built offline with scapy and was never sent. The option order follows what Linux v7.4 writes in `net/ipv4/tcp_output.c`. Sequence number, ID and timestamp are invented. A real Linux v7.4 host writes an ID of 0 in a packet with DF set, as [[09 - IPv4]] explains; a non-zero value is used here so the field is visible in the sums. The FCS is not shown.

This is the SYN between the client and router R, 74 bytes:

```text
0000  00 00 5e 00 53 01 00 00 5e 00 53 10 08 00 45 00
0010  00 3c 1c 46 40 00 40 06 31 e8 c0 00 02 0a c6 33
0020  64 50 c9 3a 01 bb 1a 2b 3c 4d 00 00 00 00 a0 02
0030  fa f0 28 fb 00 00 02 04 05 b4 04 02 08 0a 0a 0b
0040  0c 0d 00 00 00 00 01 03 03 07
```

| Bytes | Field | Meaning |
|---|---|---|
| `00 00 5e 00 53 01` | Destination MAC | Router R, the next hop |
| `00 00 5e 00 53 10` | Source MAC | The client |
| `08 00` | EtherType | IPv4 |
| `45` | Version, IHL | Version 4, header 5 x 4 = 20 bytes |
| `00` | DSCP, ECN | Default treatment, not ECN-capable |
| `00 3c` | Total Length | 60 bytes = 20 (IP) + 40 (TCP) + 0 (data) |
| `1c 46` | Identification | Not used by anyone here, because the packet may not be fragmented |
| `40 00` | Flags, Fragment Offset | DF set, offset 0 |
| `40` | TTL | 64, the Linux default |
| `06` | Protocol | TCP |
| `31 e8` | Header Checksum | Computed below |
| `c0 00 02 0a` | Source Address | 192.0.2.10 |
| `c6 33 64 50` | Destination Address | 198.51.100.80 |
| `c9 3a` | Source Port | 51514 |
| `01 bb` | Destination Port | 443 |
| `1a 2b 3c 4d` | Sequence Number | Initial sequence number of the client |
| `00 00 00 00` | Acknowledgment Number | Not valid yet, because the ACK flag is not set |
| `a0 02` | Data Offset, flags | Offset 10, so 10 x 4 = 40 bytes of header. Flag `0x02` is SYN. |
| `fa f0` | Window | 64240 |
| `28 fb` | Checksum | Covers the pseudo-header and the whole segment |
| `00 00` | Urgent Pointer | Unused |
| `02 04 05 b4` | Option: MSS (maximum segment size) | 1460 = 1500 - 20 - 20 |
| `04 02` | Option: SACK permitted | The sender supports selective acknowledgement |
| `08 0a` and 8 bytes | Option: timestamps | Own value, and 0 for the echo |
| `01` | Option: no-operation | One byte of padding |
| `03 03 07` | Option: window scale | Later window values are multiplied by 2^7 = 128 |

The options are 4 + 2 + 10 + 1 + 3 = 20 bytes, which matches 40 - 20. File [[23 - TCP Connections and State]] explains what each option does.

### Compute the IPv4 header checksum

The Internet checksum adds the header as 16-bit numbers, adds any carry back in at the bottom, and inverts the result. The checksum field counts as zero while computing (RFC 791, section 3.1; RFC 1071).

```text
4500 + 003c + 1c46 + 4000 + 4006 + 0000 + c000 + 020a + c633 + 6450 = 2ce15
fold the carry:  ce15 + 2 = ce17
invert:          ~ce17    = 31e8
```

The receiver adds all ten words including `31e8`, folds the carry, and gets `ffff` if no error is detected.

### Update a checksum without reading the packet

Router R changes only the TTL, so only the word that holds TTL and Protocol changes, from `4006` to `3f06`. RFC 1624 gives the update, where HC is the old checksum, m the old word and m' the new word:

```text
HC' = ~(~HC + ~m + m')
~31e8 = ce17,  ~4006 = bff9
ce17 + bff9 + 3f06 = 1cd16  ->  cd16 + 1 = cd17  ->  ~cd17 = 32e8
```

The new checksum is `32e8`, exactly the old value plus `0100`. The Linux function `ip_decrease_ttl` uses this shortcut: it adds `0x0100` and folds the carry.

The NAT applies the same formula to the TCP checksum for three changed words: `c000` to `cb00` and `020a` to `7107` (the source address), and `c93a` to `f231` (the source port, 51514 to 62001).

```text
~28fb = d704
d704 + (3fff + cb00) + (fdf5 + 7107) + (36c5 + f231) = 479f5
79f5 + 4 = 79f9  ->  ~79f9 = 8606
```

The NAT never needs to read the payload. An incremental update also preserves the end-to-end check: if the payload was damaged before the NAT, the checksum is still wrong after it. A full recomputation at the NAT would hide that damage.

### Count the overhead of a small request

> [!info] Illustrative sizes
> The request below is counted by hand. The TLS sizes follow RFC 9846, section 5.2, with an AEAD (authenticated encryption with associated data) cipher that has a 16-byte tag, such as AES-GCM.

```text
GET /status HTTP/1.1\r\n        22 bytes
Host: www.example.com\r\n       23
User-Agent: demo/1.0\r\n        22
Accept: */*\r\n                 13
\r\n                             2
                               ---
HTTP request                    82
+ inner content type             1
+ AEAD tag                      16   -> record body 99 = 0x0063
+ TLS record header              5   -> 17 03 03 00 63, total 104
+ TCP header with timestamps    32   -> 136
+ IPv4 header                   20   -> packet of 156 bytes
+ Ethernet header and FCS       18   -> frame of 174 bytes
+ preamble and interframe gap   20   -> 194 byte-times on the wire
```

82 of 194 byte-times carry the request, which is 42 percent. For a full-size segment, 1448 of 1538 is 94.1 percent. With 9000-byte jumbo frames, 8948 of 9038 is 99.0 percent. Overhead per packet is roughly fixed, so small messages pay most. The preamble and interframe gap are explained in [[03 - Ethernet Frames and MAC Addressing]].

The packet rate matters as well as the efficiency. Many per-packet costs in hosts and routers do not depend on the packet size, so halving the packet size at the same bit rate roughly doubles that work.

### Add up the time to the first byte

> [!info] Illustrative timings
> Assumptions: DNS answer already cached, 40 ms RTT between client and load balancer, 1 ms RTT between load balancer and server on an open connection, 5 ms of server work, no loss, and transmission time ignored.

| Time | Event |
|---|---|
| 0 ms | Client sends SYN |
| 40 ms | SYN-ACK arrives, client sends ACK and TLS ClientHello |
| 80 ms | Server side of the TLS handshake arrives, client sends Finished and the HTTP request |
| 100 ms | Request reaches the load balancer |
| 106 ms | Response is back at the load balancer (1 ms RTT + 5 ms work) |
| 126 ms | First response byte reaches the client |

The total is 3 x 40 + 6 = 126 ms, and only 6 ms of it is behind the load balancer. The same request on a connection that is already open takes 40 + 6 = 46 ms. With QUIC, which combines the transport and TLS handshakes, a new connection takes 2 x 40 + 6 = 86 ms. More bandwidth changes none of these numbers. Removing a round trip does, and so does moving the endpoint closer to the client.

## Design lessons

1. **Decide the scope of every field first.**
   - *Decision:* for each header field, write down who must read it, who may change it, and where it ends.
   - *Trade-off:* a visible field lets the network help, but the network then comes to depend on it. A hidden field stays under your control, but operators and devices can no longer use it.
   - *Evidence:* RFC 8558 (section 4) recommends encrypting signals meant only for the endpoints, exposing information to the path only on purpose, and protecting its integrity.

2. **Put guarantees at the ends and keep the path simple.**
   - *Decision:* let the endpoints handle correctness, and use help from the network only as an optimisation.
   - *Trade-off:* an end-to-end retry costs a full round trip, while a local one is faster. That is why some links with high loss, such as Wi-Fi, also retransmit locally ([[06 - Wi-Fi and Cellular Links]]).
   - *Evidence:* RFC 1958 (section 2.3) says that end-to-end functions are best realised by end-to-end protocols, and that a design should not rely on connection state inside the network.

3. **Your position in the demultiplexing chain decides your reach.**
   - *Decision:* choose between a new EtherType, a new IP protocol number, UDP, TCP, or an existing application protocol.
   - *Trade-off:* lower positions save bytes and give control, but need support from more devices. A new EtherType is not forwarded by IP routers at all. A new IP protocol number gives a NAPT no port to rewrite. UDP costs 8 bytes and crosses most of the existing equipment.
   - *Evidence:* RFC 3022 (section 4.1) defines NAPT in terms of TCP ports, UDP ports and ICMP query identifiers only. QUIC, a complete transport, was specified on top of UDP (RFC 9000).

4. **Do not use an address as an identity.**
   - *Decision:* give the connection its own identifier if it should survive a NAT timeout or a move between networks.
   - *Trade-off:* the identifier costs bytes in every packet, and it can let an observer link a user's activity across networks.
   - *Evidence:* TCP is bound to its addresses and ports. QUIC uses connection IDs so that address changes do not misdirect packets, and requires that an outside observer cannot link several IDs of one connection (RFC 9000, section 5.1).

5. **Count round trips before you count bytes.**
   - *Decision:* combine handshakes, and let the first flight carry as much as is safe.
   - *Trade-off:* merging layers gives up independent replacement. Data sent in the very first flight also raises replay and amplification problems ([[51 - Protocol Design - Reliability, Performance and Security]]).
   - *Evidence:* in the timing example, one round trip is 40 ms, while the full header overhead of the small request is 112 byte-times, which is less than one microsecond at 1 Gbit/s.

6. **Avoid making routers do per-packet work.**
   - *Decision:* keep fields that routers must change to a minimum, and avoid checksums that cover them.
   - *Trade-off:* without a header checksum, detecting a damaged header is left to the link and to the transport.
   - *Evidence:* the IPv4 checksum must be updated at each hop because it covers the TTL. IPv6 removed it (RFC 8200). Transport checksums that cover the IP addresses force every NAT to understand each transport it translates (RFC 3022, section 4.1).

7. **Keep one notation and one byte order.**
   - *Decision:* use big-endian numbers, byte-aligned fields where possible, explicit units, and one diagram style throughout.
   - *Trade-off:* little-endian would save a byte swap on common processors, but it surprises every tool and reader.
   - *Evidence:* RFC 1958 (section 3.13) asks for one common bit and byte order convention. The Linux definition of the IPv4 header (`struct iphdr`) needs two versions of its first byte, one per host endianness, only because Version and IHL share that byte.

8. **State in a middlebox has a timeout that you do not control.**
   - *Decision:* plan for the mapping to vanish, using keepalives, quick reconnection, or an identifier that survives a new port.
   - *Trade-off:* keepalives cost battery and traffic, while silence costs reachability.
   - *Evidence:* minimum timeouts are 2 hours 4 minutes for established TCP connections (RFC 5382, REQ-5) and 2 minutes for UDP (RFC 4787, REQ-5), and Linux defaults go lower than the UDP value.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Hosts on the same subnet work, everything else fails | Missing or wrong default route, or the router's MAC address cannot be resolved | Check the route and the neighbour entry for the next hop, not for the final target |
| Small requests work, large transfers or TLS handshakes hang | Path MTU smaller than the packets, with the ICMP errors filtered | Allow ICMP "fragmentation needed" and "packet too big", and see [[11 - ICMP, Path MTU and Fragmentation]] |
| Idle connection hangs on the next write | NAT or firewall dropped its state while the connection was quiet | Send keepalives more often than the shortest timeout on the path, or reconnect quickly |
| Server logs show one client address for everyone | A proxy or NAT is in front | Use `Forwarded` or the PROXY protocol, and accept them only from trusted proxies |
| Packets reach the target, but no answer comes back | The return path is different or missing, or a stateful firewall saw only one direction | Check routing from the server's side, and capture at both ends |
| ICMP Time Exceeded for ordinary traffic | Routing loop, or a TTL set too low by the sender | Trace the path and look for repeating routers |
| Port or length has an absurd value in your own code | Missing conversion between network and host byte order | Convert once, at the edge of the parser |
| The service name works, but another site or certificate is returned | Missing or wrong SNI or Host value | Test with the correct name, not with the bare IP address |

## Debugging

Work up the layers and ask one question at each. Stop at the first one that fails. [[46 - Measuring and Debugging Networks]] gives the full method.

| Layer | Question | Command |
|---|---|---|
| L1, L2 | Is the link up, and are there errors? | `ip -s link show dev eth0` |
| L2 to L3 | Do I have the next hop's MAC address? | `ip neigh show` |
| L3 | Which route, source address and interface would be used? | `ip route get 198.51.100.80` |
| L3 | Does the IP layer drop or reject packets? | `nstat -az 'Ip*'` |
| L4 | Does a connection exist, and in what state? | `ss -tnp dst 198.51.100.80` |
| All | What is really on this interface? | `tcpdump -eni eth0 host 198.51.100.80` |

**Rule of thumb:** three habits prevent most wrong conclusions. They follow from what this file shows each device changing, and you can test them by comparing captures on both sides of a device in network namespaces.

- **Capture in two places.** One capture shows what one host saw. Comparing both sides of a device shows what the device did.
- **Match flows across a NAT by content.** The addresses and ports differ on each side. For TCP, the sequence numbers normally stay the same through a simple NAT, so use them to match packets. This does not work across a proxy.
- **Do not trust sizes and checksums in a capture on the sending host.** Linux can hand the network card one large segment to split and an unfinished checksum to complete (segmentation and checksum offload). The capture is taken before that happens. See [[18 - The Linux Packet Path]].

These are the Linux defaults that shaped the trace above:

```properties
net.ipv4.ip_default_ttl = 64
net.ipv4.ip_forward = 0
net.ipv4.tcp_timestamps = 1
net.ipv4.tcp_window_scaling = 1
net.ipv4.tcp_ecn = 2
net.ipv4.fib_multipath_hash_policy = 0
```

A Linux machine does not forward packets until `ip_forward` is 1. The value 2 for `tcp_ecn` means that Linux accepts ECN on incoming connections but does not request it on outgoing ones, which is why the example SYN has no ECN flags. The value 0 for `fib_multipath_hash_policy` means that a Linux router chooses among equal paths by addresses only, so all connections between two hosts take the same path unless you select the layer 4 policy.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| UDP mapping lifetime in a NAT | At least 2 minutes, with an exception for destination ports 0 to 1023 (RFC 4787, REQ-5, section 4.3) | Linux v7.4 uses 30 s, and 120 s only after a reply was seen and the flow is active more than two seconds after it began (`net/netfilter/nf_conntrack_proto_udp.c`, `Documentation/networking/nf_conntrack-sysctl.rst`) | A UDP protocol behind a Linux NAT can lose its mapping after 30 quiet seconds. **Rule of thumb:** send keepalives more often than that, or survive a new port. Test by staying silent for longer than the timeout and then sending from the outside. |
| Reserved bits in the TCP header | RFC 9293 (section 3.1) shows 4 reserved bits. The newer RFC 9768 assigns one of them as the AE flag for more accurate ECN feedback. | Linux v7.4 follows RFC 9768: `struct tcphdr` has 3 reserved bits and `ae` (`include/uapi/linux/tcp.h`) | Old diagrams and tools may show a set AE flag as a "reserved bit" error. |

The second row is a case of a newer standard and an older one, and Linux is on the newer side.

## Checklist

- [ ] I can name the unit and the address type at L2, L3, L4 and L7.
- [ ] For a given packet, I can say which device wrote each header and where that header ends.
- [ ] I know that the destination MAC address is the next hop and the destination IP address is the target.
- [ ] I can list what a router changes (link header, TTL, checksum) and what a NAT changes in addition.
- [ ] I know which device terminates TCP and TLS in my system, and I do not assume it is the server.
- [ ] I check the unit of every length field: bits, bytes, 32-bit words or 8-byte blocks.
- [ ] I convert byte order in exactly one place in my parser.
- [ ] Before I add a field to a protocol, I decide who reads it, who may change it and who must not see it.

## Try it yourself

1. **See the next hop.** Build three network namespaces in a row, with the middle one forwarding. Goal: capture the same packet on both sides of the middle namespace and list every byte that differs.
2. **Find the end of TCP.** Put any reverse proxy between a client and a server on loopback. Goal: compare ports and sequence numbers on both sides, and observe which connection the server really sees.
3. **Break the byte order.** Write a small parser for the SYN bytes in this file and leave out the byte swap. Goal: predict the wrong values for port, length and window before you run it.

## Sources

Standards (read from the RFC text; status checked in the RFC index):

- RFC 791, Internet Protocol (section 3.1, Appendix B). Updated by RFC 1349, RFC 2474 and RFC 6864.
- RFC 894, A Standard for the Transmission of IP Datagrams over Ethernet Networks.
- RFC 1071, Computing the Internet Checksum, and RFC 1624, Computation of the Internet Checksum via Incremental Update.
- RFC 1122, Requirements for Internet Hosts - Communication Layers (sections 1.1.3, 1.3.3, 3.3.1.1).
- RFC 1812, Requirements for IP Version 4 Routers (sections 4.2.2.5, 5.2.1, 5.3.1).
- RFC 1918, Address Allocation for Private Internets; RFC 5737, IPv4 Address Blocks Reserved for Documentation; RFC 9542, IANA Considerations and IETF Protocol and Documentation Usage for IEEE 802 Parameters.
- RFC 1958, Architectural Principles of the Internet, and RFC 3439, Some Internet Architectural Guidelines and Philosophy.
- RFC 2469, A Caution On The Canonical Ordering Of Link-Layer Addresses.
- RFC 2474, Definition of the Differentiated Services Field, and RFC 3168, The Addition of Explicit Congestion Notification (ECN) to IP.
- RFC 3022, Traditional IP Network Address Translator; RFC 4787, NAT Behavioral Requirements for Unicast UDP; RFC 5382, NAT Behavioral Requirements for TCP.
- RFC 3234, Middleboxes: Taxonomy and Issues.
- RFC 6066, TLS Extensions: Extension Definitions (section 3, SNI), and RFC 7301, TLS Application-Layer Protocol Negotiation Extension.
- RFC 6864, Updated Specification of the IPv4 ID Field.
- RFC 7239, Forwarded HTTP Extension.
- RFC 8200, Internet Protocol, Version 6 (IPv6) Specification.
- RFC 8558, Transport Protocol Path Signals.
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport.
- RFC 9110, HTTP Semantics, and RFC 9113, HTTP/2.
- RFC 9293, Transmission Control Protocol (TCP), which replaced RFC 793.
- RFC 9768, More Accurate Explicit Congestion Notification (AccECN) Feedback in TCP.
- RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3, which replaced RFC 8446 in July 2026.

Implementation and registries:

- Linux v7.4 `Documentation/networking/ip-sysctl.rst`, `Documentation/networking/nf_conntrack-sysctl.rst`, `net/ipv4/ip_forward.c`, `net/ipv4/tcp_output.c`, `net/netfilter/nf_conntrack_proto_udp.c`, `include/net/ip.h`, `include/uapi/linux/ip.h`, `include/uapi/linux/tcp.h`, `include/uapi/linux/if_ether.h`.
- iproute2 v7.4.0 `man/man8/tc-cake.8`, for the 38 bytes of Ethernet overhead per packet (header, FCS, preamble and interframe gap).
- IANA Protocol Numbers and IEEE 802 Numbers registries, read 2026-12-24.

History and models:

- Danny Cohen, "On Holy Wars and a Plea for Peace", IEN 137, 1980.
- ITU-T Recommendation X.200 (07/94), Open Systems Interconnection Basic Reference Model. Only the catalogue page was read (2026-12-24), not the text, so this file uses it only for the title and status, and gives the seven layer names as common knowledge.
- The IEEE 802.3 text was not read. Ethernet sizes come from RFC 894, the Linux headers and the iproute2 manual page above.

## Self-check questions

1. A client sends a packet to a server three routers away. Whose MAC address is in the destination field when the frame leaves the client?
2. Which header fields does a plain IPv4 router change, and why does one of the changes force another?
3. Why must a NAT change the TCP checksum even if it changes only the IP address and not the port?
4. The client receives a TCP acknowledgement for its HTTPS request. An L7 load balancer is in the path. What does the acknowledgement prove?
5. The first byte of an IPv4 header is `46`. How long is the header, and how much of it is options?
6. A program prints port 47873 when the peer uses 443. What happened?
7. Why does a new transport protocol with its own IP protocol number have trouble behind a home NAT?
8. In the timing example, would a link with ten times the bandwidth reduce the 126 ms noticeably? What would?

> [!success]- Answers
> 1. The MAC address of the first router, because the MAC address names the next hop on this link.
> 2. The TTL (at least one lower) and the header checksum, because the checksum covers the TTL. It may also change the ECN or DSCP bits. The link header is replaced completely.
> 3. The TCP checksum includes a pseudo-header that contains the source and destination IP addresses.
> 4. Only that the load balancer's TCP received the bytes. The server may not have seen the request yet. Only an application response shows that it was processed.
> 5. IHL is 6, so the header is 6 x 4 = 24 bytes, with 4 bytes of options.
> 6. The two bytes `01 bb` were read as a little-endian number, `0xBB01`. The conversion from network byte order is missing.
> 7. The NAT shares one address by rewriting TCP and UDP ports (and ICMP query identifiers). It does not know where an unknown protocol keeps an equivalent field or how its checksum works, so it cannot tell several inside hosts apart.
> 8. No. The packets are small and the time is almost all round trips. An open connection, a combined handshake or a closer endpoint would reduce it.

**Next:** [[02 - Bits, Signals and the Physical Link]]
