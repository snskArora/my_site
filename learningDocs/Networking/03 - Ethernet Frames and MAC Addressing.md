#networking #l2

# Ethernet Frames and MAC Addressing

> [!abstract] What you will learn
> - The layout of an Ethernet frame, byte by byte, in the Ethernet II form and in the older IEEE 802.3 length form.
> - How one 16-bit field came to mean two things, and how receivers tell them apart.
> - What the bits of a MAC address mean, who assigns them, and why phones and virtual machines make up their own.
> - Why a frame is at least 64 bytes and normally at most 1518, and what jumbo frames change.
> - What a frame costs on the wire, including the bytes that no capture shows.
> - How broadcast and multicast work at layer 2, and what a network card filters before the kernel sees anything.
> - What pause frames, priority flow control and LLDP do, and the risk that comes with a link that can be told to stop.
> - What a protocol designer should copy from Ethernet, and what to avoid.

## Summary

Ethernet moves blocks of bytes, called frames, between devices on one link. Each frame names its destination and its source with a 48-bit MAC (media access control) address, says what it carries with a 16-bit EtherType, and ends with a 32-bit check value. That is almost the whole protocol. There is no acknowledgement, no sequence number, no version field and no hop count.

Three ideas explain most of the rest:

- **Addresses are flat.** A MAC address identifies an interface but says nothing about where it is. That makes Ethernet easy to plug together and hard to grow, because switches must learn every address separately.
- **Sizes are historical but permanent.** The 64-byte minimum comes from collision detection on a 10 Mbit/s shared cable. The 1500-byte maximum payload comes from the same specification. Collisions are gone from switched networks, but both numbers still shape every protocol above.
- **Errors are detected, not repaired.** A damaged frame is dropped silently. Recovery is the job of somebody higher up.

A new protocol can sit directly on Ethernet by using its own EtherType. It then saves the IP and UDP headers, but it can reach only the devices on the same layer 2 network.

## The frame

### Ethernet II

This is the form that nearly all IP traffic uses. It comes from the 1982 specification by Digital, Intel and Xerox, so it is also called DIX Ethernet. RFC 894 defines how IPv4 uses it and RFC 2464 does the same for IPv6.

```text
 not in captures                  what "a frame" means                       not in captures
+-----------------+----------+----------+-----------+------------------+-----+----------------+
| preamble + SFD  | dest MAC | src MAC  | EtherType | data and padding | FCS | interframe gap |
|     8 bytes     | 6 bytes  | 6 bytes  |  2 bytes  | 46 to 1500 bytes |  4  | 12 byte-times  |
+-----------------+----------+----------+-----------+------------------+-----+----------------+
                  |<---------------- 64 to 1518 bytes ---------------------->|
```

| Field | Bits | Meaning |
|---|---|---|
| Preamble | 64 | A fixed pattern that lets the receiver lock on to the signal. Its last two bits mark the start of the frame. IEEE documents name the last byte separately, as the start frame delimiter (SFD). |
| Destination address | 48 | The interface or group that should receive the frame |
| Source address | 48 | The interface that sent the frame |
| EtherType | 16 | The protocol in the data field, for example `0x0800` for IPv4 |
| Data | 368 to 12000 | The payload, padded to at least 46 bytes |
| FCS (frame check sequence) | 32 | A CRC-32 over the addresses, EtherType and data |
| Interframe gap | 96 bit-times | Silence before the next frame may start |

The order of the fields is useful. The destination comes first, so a switch can begin its lookup before the rest of the frame has arrived. The FCS comes last, so a sender can compute it while the bytes are going out.

The FCS covers everything from the destination address to the end of the padding. It does not cover the preamble. [[02 - Bits, Signals and the Physical Link]] explains the CRC mathematics and which errors it can miss.

> [!tip] What your capture leaves out
> Captures normally show neither the preamble, nor the gap, nor the FCS. A full-size frame therefore appears as 1514 bytes, not 1518. The Linux constants follow the same habit: `ETH_FRAME_LEN` is 1514 and `ETH_ZLEN`, the minimum, is 60, both without the FCS (`include/uapi/linux/if_ether.h`).

### The 802.3 length form

When IEEE standardised Ethernet, it first used the 16-bit field after the source address as a **length** instead of a type. The payload then had to say for itself which protocol it was. That job went to a second header, LLC (Logical Link Control), and to an extension of it called SNAP (Subnetwork Access Protocol).

```text
+----------+----------+--------+------+------+------+----------+-----------+------------+
| dest MAC | src MAC  | length | DSAP | SSAP | ctrl |   OUI    | EtherType |   data     |
|    6     |    6     |   2    |  AA  |  AA  |  03  | 00 00 00 |     2     | up to 1492 |
+----------+----------+--------+------+------+------+----------+-----------+------------+
                               |<----- LLC 3 ------>|<------ SNAP 5 ------>|
```

DSAP and SSAP are one-byte protocol numbers for the destination and the source side. The value `AA` in both means "a SNAP header follows". The OUI (Organizationally Unique Identifier, a 24-bit number that IEEE assigns to an organisation) says who defined the next two bytes, and all zeros means that they are an ordinary EtherType (RFC 1042; RFC 9542, section 3).

The 8 extra bytes come out of the payload, so IP over this form has an MTU (maximum transmission unit, the largest IP packet a link carries) of 1492 instead of 1500 (RFC 1042). You will still meet the length form in spanning tree messages, which use LLC directly, and an LLC/SNAP header appears in Wi-Fi data frames. For IP on Ethernet, Ethernet II won.

### One field, two meanings

Both forms can share a cable because of a numeric trick. A length can never be larger than 1500, and EtherTypes start at 1536.

| Value of the field | Meaning |
|---|---|
| `0x0000` to `0x05DC` (0 to 1500) | Length of the payload, and an LLC header follows |
| `0x05DD` to `0x05FF` (1501 to 1535) | Neither. Do not use. |
| `0x0600` to `0xFFFF` (1536 and above) | EtherType |

The trick worked, but it closed a door: the length form cannot describe a payload above 1500 bytes. IEEE later assigned EtherType `0x8870`, which stands in place of the length and says that an LLC header follows (RFC 9542, section 3).

Having two ways to carry IP on one cable caused trouble for years. RFC 1122 (section 2.3.3) had to settle it: a host on 10 Mbit/s Ethernet MUST support the RFC 894 form, SHOULD be able to receive the RFC 1042 form, and if it can send both, MUST default to RFC 894. RFC 4840 collects the lessons under the title "Multiple Encapsulation Methods Considered Harmful". Two hosts on the same cable that chose different forms could not talk directly, and one broadcast did not reach everyone.

### Ethernet II does not carry its own length

An Ethernet II header has no length field. The receiver learns where the frame ends from the physical layer. That creates a small problem with padding. A payload shorter than 46 bytes is padded, and the receiver cannot tell padding from data by looking at the Ethernet header.

So the protocol inside must carry its own length. IPv4 has Total Length, and RFC 894 states that the padding is not part of the IP packet. Linux trims the buffer to the IP length for exactly this reason (`net/ipv4/ip_input.c`: "Our transport medium may have padded the buffer out").

> [!warning] Padding must be zeroed
> RFC 894 says to pad with zeros. Some old drivers padded with whatever was in memory and leaked parts of earlier packets. This was published as CVE-2003-0001, known as "Etherleak". The rule for any protocol: define the content of every padding and reserved byte, and make the sender clear it.

## EtherTypes

An EtherType is the first step in the demultiplexing chain described in [[01 - How a Packet Travels]]. IEEE assigns the values. IANA (the Internet Assigned Numbers Authority) keeps an informational copy of the important ones and does not assign them (RFC 9542, section 3).

| EtherType | Protocol | Covered in |
|---|---|---|
| `0x0800` | IPv4 | [[09 - IPv4]] |
| `0x0806` | ARP | [[05 - ARP and Neighbor Discovery]] |
| `0x86DD` | IPv6 | [[10 - IPv6]] |
| `0x8100` | VLAN tag, customer (C-Tag) | [[04 - Switching, VLANs and Loop Prevention]] |
| `0x88A8` | VLAN tag, service provider (S-Tag) | [[04 - Switching, VLANs and Loop Prevention]] |
| `0x8847`, `0x8848` | MPLS | [[16 - Tunnels and Overlays]] |
| `0x8808` | MAC control, including pause frames | this file |
| `0x8809` | Slow protocols, including link aggregation control | [[04 - Switching, VLANs and Loop Prevention]] |
| `0x8863`, `0x8864` | PPPoE discovery and session | not covered |
| `0x88CC` | LLDP | this file |
| `0x88E5` | MACsec, encryption for one link | not covered |
| `0x88F7` | PTP, precise time | [[34 - DHCP, NTP and PTP]] |
| `0x88B5`, `0x88B6` | Local experiments | this file |
| `0x88B7` | OUI Extended: an OUI and a 16-bit protocol number follow | this file |

### Tags are a chain, and the chain cannot be skipped

A VLAN tag is not an option inside the header. It is an EtherType (`0x8100`) followed by two bytes of tag, followed by the real EtherType. Tags are normally of fixed length and do not carry that length. RFC 9542 (section 3) states the consequence: a device cannot, in general, safely process anything past an EtherType that it does not understand. It has no way to know how many bytes to skip.

A tag adds 4 bytes and moves the largest frame from 1518 to 1522 bytes. The payload stays at 1500. Linux documentation tells drivers to allow for those 4 bytes (`Documentation/networking/netdevices.rst`).

### Getting a number for a new protocol

- **For experiments:** use `0x88B5` or `0x88B6`. They are set aside for local use, so never ship them in a product.
- **For a vendor protocol:** use `0x88B7` and your own OUI, at the cost of 5 more bytes. The IEEE tutorial recommends considering this before asking for a new EtherType.
- **For a real EtherType:** apply to the IEEE Registration Authority. The space is small, so the applicant is expected to ask for one value and to put a **subtype field** in the protocol for later uses. IEEE does not accept requests for a particular value.
- **For an IETF protocol:** IEEE will normally not assign the number until the specification has been approved for publication (IESG statement of May 2023, copied in RFC 9542, appendix B.1).

> [!warning] Do not pick a free-looking value
> The Linux header lists several EtherTypes marked "NOT AN OFFICIALLY REGISTERED ID". Each of them could collide with a future assignment. Registration is described further in [[53 - Specifying, Testing and Deploying a Protocol]].

## MAC addresses

### Structure

A MAC address is 6 bytes. In a globally assigned address, the first part is a prefix that IEEE assigned to an organisation, and the rest is chosen by that organisation.

| Assignment | Prefix bits | Bits left | Addresses in the block |
|---|---|---|---|
| MA-L (large) | 24 | 24 | 16,777,216 |
| MA-M (medium) | 28 | 20 | 1,048,576 |
| MA-S (small) | 36 | 12 | 4,096 |

Only the 24-bit MA-L prefix comes with an OUI of its own. So a tool that looks up the vendor from the first 3 bytes alone can be wrong for the medium and small blocks, because many organisations share those 3 bytes.

### The special bits of the first byte

```text
first byte:   b7 b6 b5 b4 b3 b2 b1 b0
                          Z  Y  X  M
```

| Bit | Mask | Common name | 0 means | 1 means |
|---|---|---|---|---|
| M | `0x01` | I/G, group or multicast bit | One interface (unicast) | A group (multicast or broadcast) |
| X | `0x02` | U/L, universal/local bit | Assigned through IEEE | Chosen locally |
| Y, Z | `0x04`, `0x08` | SLAP quadrant | Used only if X is 1 | Used only if X is 1 |

A quick reading rule: look at the **second hex digit**. If it is odd, the address is a group. If it is 2, 3, 6, 7, a, b, e or f, the address is local.

The group bit is the lowest bit of the first byte because classic Ethernet sends each byte lowest bit first. The group bit is therefore the very first bit of the address on the wire, and a receiver can classify the frame at once.

SLAP, the Structured Local Address Plan, is an **optional** IEEE scheme that divides the local space into four quarters (RFC 9542, section 2.1.1):

| Y | Z | Second hex digit, unicast | Quadrant | Purpose |
|---|---|---|---|---|
| 0 | 0 | 2 | Administratively assigned | Free local use, including random addresses |
| 0 | 1 | a | Extended local | Belongs to the holder of a CID (Company Identifier) |
| 1 | 0 | 6 | Reserved | Future use |
| 1 | 1 | e | Standard assigned | Assigned by a protocol from an IEEE 802 standard |

A host cannot find out automatically whether a network follows SLAP. **Rule of thumb:** if you generate addresses, use a second hex digit of 2. That is correct with SLAP and without it. To test it, print a few thousand generated addresses and check that digit.

### Well-known addresses

| Address | Use |
|---|---|
| `ff:ff:ff:ff:ff:ff` | Broadcast: every device in the broadcast domain |
| `01:00:5e:00:00:00` to `01:00:5e:7f:ff:ff` | IPv4 multicast (RFC 1112) |
| `33:33:xx:xx:xx:xx` | IPv6 multicast (RFC 2464) |
| `01:80:c2:00:00:00` to `01:80:c2:00:00:0f` | Reserved for link protocols such as spanning tree, pause and LLDP. Bridges do not forward them normally. |
| `00:00:5e:00:01:xx`, `00:00:5e:00:02:xx` | VRRP virtual routers, IPv4 and IPv6 |
| `00:00:5e:00:53:xx` | Documentation, unicast. Used in this series. |
| `01:00:5e:90:10:xx` | Documentation, multicast |

### Who really chooses the address

"Burned into the card" is only the default. On Linux, the file `/sys/class/net/<iface>/addr_assign_type` shows where the current address came from: 0 is permanent, 1 is random, 2 is copied from another device and 3 was set by software.

- **Virtual devices** such as bridges have no hardware address, so the kernel generates one. The function `eth_random_addr` fills 6 random bytes, clears the group bit and sets the local bit.
- **systemd** can replace a random kernel address with one that is stable for the machine and the device (`MACAddressPolicy=persistent`), so that it survives a reboot.
- **Phones and laptops** randomise Wi-Fi addresses to make tracking harder. RFC 9724 describes the policies: one address per network, per connection, per day, and so on.

Randomised addresses break anything that treats a MAC address as a device identity. RFC 9797 lists the effects: DHCPv4 pools can run out of addresses, switch tables fill faster, and access rules based on MAC addresses stop working.

> [!danger] A MAC address is not a credential
> Any device can send any source address. The original specification says that the data link layer does not interpret the source field at all. Use MAC addresses to deliver frames, not to decide who is trusted.

## Frame sizes and why they are what they are

### The minimum: 64 bytes

The original Ethernet was one shared cable. Two stations could start sending at the same moment and destroy each other's frames. A sender detected this by listening while it was transmitting. That works only if the sender is **still transmitting** when the news of the collision comes back from the far end of the cable.

The 1982 specification does the sum in bit-times, where one bit-time is the time to send one bit:

```text
round-trip propagation   less than 464 bit-times
maximum jam signal                  48 bit-times
slot time                          512 bit-times = 64 bytes
at 10 Mbit/s                       512 x 0.1 us  = 51.2 us
```

So every frame must be at least 64 bytes, which leaves 64 - 18 = 46 bytes for data. A receiver could also discard anything shorter as a collision fragment.

A modern link connects exactly two devices and has a separate channel in each direction (full duplex), so collisions cannot happen. The minimum stayed, because every device already expects it. Linux still offers drivers a helper that pads to 60 bytes, plus 4 of FCS (`eth_skb_pad`). A one-byte message costs the same as a 46-byte one.

### The maximum: 1500 bytes of data

The 1982 specification sets the limit of 1500 bytes of data, and so 1518 bytes per frame, without explaining the number. The trade-off behind any maximum is clear, though:

- **Larger frames** spread the fixed cost per frame over more data.
- **Smaller frames** occupy the link for less time, so others wait less, and they need smaller buffers. RFC 3819 (section 2.1) discusses this for slow links. At 10 Mbit/s a full frame with its overhead occupies the link for 1538 x 8 / 10,000,000 s = 1.23 ms. At 10 Gbit/s it is 1.23 microseconds.

The delay argument has faded with speed, but the number has not. The IP layer inherited 1500 as the Ethernet MTU, and the internet inherited it from there. RFC 3819 (section 2) notes that few internet paths have a larger MTU because Ethernet is everywhere.

### Jumbo frames

A jumbo frame carries more than 1500 bytes of data. An MTU of 9000 is the common choice, but no IEEE standard defines it. According to a 2009 paper by the Ethernet Alliance, an industry group, IEEE decided not to define jumbo frames because of concerns about interoperability. The same paper says that IEEE raised the size of the frame **envelope** to 2000 bytes to make room for tags, while the payload stayed at 1500.

The limits therefore depend on the hardware. The Linux `ixgbe` driver documents a maximum MTU of 9710, and the `igb` driver sets 9216. Always check your own device.

| MTU | Bytes on the wire | Share that is IP packet | Frames per second at 10 Gbit/s | At 100 Gbit/s |
|---|---|---|---|---|
| 46 (minimum) | 84 | 54.8 % | 14,880,952 | 148,809,524 |
| 1500 | 1538 | 97.5 % | 812,743 | 8,127,438 |
| 9000 | 9038 | 99.6 % | 138,305 | 1,383,049 |

The gain in efficiency is only about 2 percentage points. The real gain is six times fewer packets to process. Much of it is already available at MTU 1500, because the kernel and the card handle groups of packets as one large unit (see [[18 - The Linux Packet Path]]).

> [!warning] Every device in one layer 2 network needs the same MTU
> Ethernet has no way to report "frame too big". A switch or a receiver that cannot take the frame drops it, and the sender hears nothing. Routers can send an ICMP message, but only at layer 3. Set the MTU on the hosts only after every switch port between them supports it. See [[11 - ICMP, Path MTU and Fragmentation]].

### The gap and the preamble

After each frame, a sender must leave the link idle for 96 bit-times, which is 9.6 microseconds at 10 Mbit/s. The specification says that this gives other controllers and the channel time to recover. The gap and the preamble cost 12 + 8 = 20 byte-times per frame. The full fixed cost is then:

```text
preamble 8 + header 14 + FCS 4 + gap 12 = 38 bytes per frame
```

Always include these 38 bytes when you calculate the maximum packet rate of a link. A test tool that reports throughput at the IP or application layer does not count them.

## Broadcast and multicast at layer 2

A frame to `ff:ff:ff:ff:ff:ff` goes to every device in the broadcast domain, which is the set of devices that a broadcast reaches without crossing a router. Every host must receive it and look at it, even when it has no interest. That is a cost that grows with the size of the network, and it is one reason to keep layer 2 networks small.

Multicast is the refinement. A frame goes to a group address, and only interested hosts should process it. IP groups map to MAC groups by fixed rules, so no lookup protocol is needed:

- **IPv4:** copy the low 23 bits of the group address into `01:00:5e:00:00:00` (RFC 1112, section 6.4). A group address has 28 significant bits, so 5 bits are lost, and 2^5 = 32 groups share each MAC address.
- **IPv6:** put the last 4 bytes of the address after `33:33` (RFC 2464, section 7). For example, `ff02::1` becomes `33:33:00:00:00:01`.

Because several groups can share one MAC address, the IP layer must check the group again. The layer 2 filter only reduces the load.

An IPv6 multicast packet may also arrive in a frame with a **unicast** MAC address. RFC 6085 says that the receiver must not drop it for that reason. Wi-Fi access points can use the same idea and convert multicast to unicast, because multicast is much less reliable there (RFC 9119, sections 3 and 4.6.2; see [[06 - Wi-Fi and Cellular Links]]).

How switches limit multicast to the ports that need it (IGMP and MLD snooping) is in [[04 - Switching, VLANs and Loop Prevention]].

## What the network card filters

On a busy network, a host should not spend CPU time on frames for others. The card checks each frame before it reaches memory.

```mermaid
flowchart TD
  A["Frame arrives"] --> B{"FCS correct?"}
  B -->|no| X["Drop and count rx_crc_errors"]
  B -->|yes| C{"Promiscuous mode?"}
  C -->|yes| K["Pass to the kernel"]
  C -->|no| D{"Destination"}
  D -->|"own unicast address"| K
  D -->|"broadcast"| K
  D -->|"group address"| E{"Multicast filter match?"}
  E -->|yes| K
  E -->|no| Y["Drop in hardware"]
  D -->|"another unicast address"| Y
  K --> F["Kernel compares the destination again and sets the packet type"]
```

- **Unicast:** the card holds a small table of exact addresses. If more addresses are needed than fit, the driver must accept all unicast frames. The `igb` driver, for example, turns on unicast promiscuous mode in that case.
- **Multicast:** many cards use a **hash filter** instead of an exact list. The `igb` driver hashes the address to one bit in a table (4096 bits on the hardware described in its code). Different groups can hit the same bit, so unwanted frames get through. That is safe, because the kernel checks again.
- **All-multicast mode** accepts every group.
- **Promiscuous mode** accepts everything. Packet capture tools and bridge ports use it.

The kernel then marks each frame as addressed to this host, broadcast, multicast or "other host" (`PACKET_OTHERHOST`). IPv4 and IPv6 drop "other host" frames. This is why promiscuous mode does not make a machine answer traffic for others.

Two facts often surprise people:

- Promiscuous mode shows only what **reaches** the port. On a switched network, that is your own traffic, plus broadcast, flooded multicast and unknown unicast. To see more, you need a mirror port or a tap.
- A frame with a bad FCS is usually dropped by the card, so a capture does not show it. Some cards can pass such frames up if you turn on the `rx-all` and `rx-fcs` features (`Documentation/networking/netdev-features.rst`).

## Flow control: pause and PFC

Plain Ethernet drops frames when a buffer is full. Flow control is an optional extra that lets a receiver ask its direct neighbour to stop sending.

### Pause frames (IEEE 802.3x)

A pause frame is a minimum-size frame sent to the reserved address `01:80:c2:00:00:01`, with EtherType `0x8808`.

| Field | Bytes | Value |
|---|---|---|
| Destination | 6 | `01:80:c2:00:00:01` |
| Source | 6 | The sender's address |
| EtherType | 2 | `0x8808` |
| Opcode | 2 | `0x0001` |
| Pause time | 2 | 0 to 65535, in units of 512 bit-times |
| Padding | 42 | Zeros |

The neighbour stops sending data frames for the given time. A new pause frame replaces the timer, and a time of 0 means "continue now". Pause works on full-duplex links only (RFC 3635 requires the mode to read as disabled on half-duplex links), and the two sides normally agree on it during autonegotiation.

The unit scales with link speed: 512 bit-times is always 64 bytes of data. The longest pause is therefore a fixed amount of data, not a fixed time:

```text
65535 x 512 bits = 33,553,920 bits = about 4.19 MB of line rate
at  10 Gbit/s:  3.36 ms
at 100 Gbit/s:  0.336 ms
```

### Priority flow control (IEEE 802.1Qbb)

Pause stops **all** traffic on the link, including traffic that had nothing to do with the full buffer. PFC (priority flow control) is the refinement. The frame has opcode `0x0101`, a 16-bit field with one enable bit for each of 8 priorities, and eight 16-bit timers. Each priority can stop alone. The priority normally comes from the VLAN tag.

PFC exists mainly for RDMA (remote direct memory access) over Ethernet, where loss is expensive. See [[20 - Kernel Bypass and Programmable Data Planes]] and [[42 - Datacenter Networks]].

### The hazards

- **Congestion spreads.** A paused switch fills its own buffers and then pauses its neighbours. One slow receiver can stop traffic between hosts that never talk to it. This is head-of-line blocking at the level of links.
- **A broken device can stop a network.** A host that has crashed but keeps sending pause frames blocks its switch port, and then more. Linux has a counter for this case, `tx-pause-storm-events`: the card noticed that it had been asserting pause for too long and disabled its own pause function "to protect the network from itself" (`Documentation/netlink/specs/ethtool.yaml`).
- **Pause needs spare buffer.** After a receiver asks for silence, data already on its way still arrives. The buffer kept free for it is called headroom, and it grows with speed and cable length.
- **It works on one hop only.** Pause tells the neighbour, not the source of the traffic. Slowing the source is the job of end-to-end congestion control ([[25 - Congestion Control]]).

**Rule of thumb:** leave link flow control off for ordinary TCP traffic, unless your vendor or storage design needs it. TCP handles a short burst of loss, while a spreading pause is hard to diagnose. To test it on your network, watch the pause counters under load and compare tail latency with it on and off. Note that some drivers enable it by default: the `ixgbe` documentation says so.

## LLDP: asking the wire who is on the other end

LLDP (Link Layer Discovery Protocol, IEEE 802.1AB) answers the question "which switch port is this cable plugged into?". Each device periodically sends one frame that describes itself. Nobody replies and nobody acknowledges (RFC 8520, section 12).

An LLDP frame has EtherType `0x88CC` and a list of TLVs (type, length, value). Each TLV starts with 16 bits: 7 bits of type and 9 bits of length, so a value can be up to 511 bytes.

| Type | TLV | Required |
|---|---|---|
| 1 | Chassis ID | Yes, first |
| 2 | Port ID | Yes, second |
| 3 | Time to live, in seconds | Yes, third |
| 4 to 8 | Port description, system name, system description, capabilities, management address | No |
| 127 | Organisation-specific: OUI, subtype, then data | No |
| 0 | End of the list | See the note in Sources |

The destination address selects how far the frame travels. All three are in the reserved range:

| Address | Passes through |
|---|---|
| `01:80:c2:00:00:0e` | Nothing: it stops at the nearest bridge. This is the usual choice. |
| `01:80:c2:00:00:03` | Two-port relays only |
| `01:80:c2:00:00:00` | Everything up to the nearest customer bridge |

Both `lldpd` and systemd send every 30 seconds and give a time to live of 120 seconds, which is 4 intervals. A neighbour that disappears is forgotten after that time, and up to three lost frames do no harm.

LLDP has no authentication, and it tells the neighbour names, versions and addresses. systemd's manual advises against sending it on untrusted networks. Receive it on servers, and send it only where you trust the link.

## Worked examples

### A 4-byte message in a 64-byte frame

> [!info] Illustrative bytes
> All frames in this section were built offline with scapy and never sent. The FCS was computed with the CRC-32 function in Python's `zlib`. Addresses come from the documentation ranges.

The application sends the 4 bytes `ping` over UDP.

```text
0000  00 00 5e 00 53 02 00 00 5e 00 53 01 08 00 45 00
0010  00 20 00 01 00 00 40 11 f6 c8 c0 00 02 01 c0 00
0020  02 02 9c 40 13 88 00 0c ed 38 70 69 6e 67 00 00
0030  00 00 00 00 00 00 00 00 00 00 00 00 5f 99 cc a8
```

| Offset | Bytes | Meaning |
|---|---|---|
| 0 | `00 00 5e 00 53 02` | Destination MAC |
| 6 | `00 00 5e 00 53 01` | Source MAC |
| 12 | `08 00` | EtherType IPv4 |
| 14 | `45 00 00 20 ...` | IPv4 header, 20 bytes. Total Length `0x0020` = 32. |
| 34 | `9c 40 13 88 00 0c ed 38` | UDP header, 8 bytes. Length `0x000c` = 12. |
| 42 | `70 69 6e 67` | `ping` |
| 46 | 14 zero bytes | Padding |
| 60 | `5f 99 cc a8` | FCS |

```text
IP packet:    20 + 8 + 4 = 32 bytes
padding:      46 - 32    = 14 bytes
frame:        14 + 46 + 4 = 64 bytes
on the wire:  64 + 8 + 12 = 84 byte-times
useful share: 4 / 84      = 4.8 percent
```

The receiver finds the end of the packet with 14 + 32 = 46. Everything from offset 46 to 59 is padding. Nothing in the Ethernet header says so.

The CRC-32 value is `0xa8cc995f`, but the bytes in the frame are `5f 99 cc a8`. The FCS is the one field here that looks little-endian. The specification sends the highest-order term of the CRC first, while each byte goes out lowest bit first. Software CRC-32 libraries therefore work with the bits mirrored, and the low byte of their result is the first FCS byte.

If the lowest bit of the last letter flips (`67` becomes `66`), the correct FCS would be `b7 42 37 11`. It no longer matches the value in the frame, so the card drops the frame.

### The same message in the 802.3 form

```text
0000  00 00 5e 00 53 02 00 00 5e 00 53 01 00 28 aa aa
0010  03 00 00 00 08 00 45 00 00 20 00 01 00 00 40 11
0020  f6 c8 c0 00 02 01 c0 00 02 02 9c 40 13 88 00 0c
0030  ed 38 70 69 6e 67 00 00 00 00 00 00 ab 17 1f f0
```

1. Bytes 12 and 13 are `00 28`, which is 40. That is below 1536, so it is a length.
2. 40 = 8 (LLC and SNAP) + 32 (IP packet). The padding is 46 - 40 = 6 bytes, and this time the Ethernet header does reveal it.
3. `aa aa 03` is LLC announcing SNAP. `00 00 00` is the OUI. `08 00` is the EtherType, 8 bytes later than before.
4. The IP header starts at offset 22, not 14. A filter with fixed offsets would read the wrong bytes.

### Reading addresses

| Address | First byte in binary | M | X | Reading |
|---|---|---|---|---|
| `00:00:5e:00:53:01` | `00000000` | 0 | 0 | Unicast, global. The OUI is `00-00-5E`, which belongs to IANA. |
| `02:1a:4b:00:00:01` | `00000010` | 0 | 1 | Unicast, local, administratively assigned |
| `aa:de:48:00:00:01` | `10101010` | 0 | 1 | Unicast, local, Y=0 and Z=1: the extended local quadrant |
| `33:33:00:00:00:01` | `00110011` | 1 | 1 | Group, IPv6 all nodes |
| `01:80:c2:00:00:0e` | `00000001` | 1 | 0 | Group, LLDP nearest bridge |

### Two groups on one MAC address

Take the IPv4 group 233.252.0.1, from the documentation range for multicast.

```text
233.252.0.1       = e9 fc 00 01
low 23 bits       = 7c 00 01        (fc with the top bit cleared is 7c)
MAC address       = 01:00:5e:7c:00:01
```

The first byte and the top bit of the second byte do not matter. Any group that ends in `.252.0.1` or `.124.0.1` gives the same MAC address: 16 possible first bytes (224 to 239) x 2 = 32 groups.

### How likely is a clash of random addresses?

A random local address has 48 - 2 = 46 free bits. For n devices on one link, the chance of at least one clash is about n² / 2^47.

| Devices on the link | Chance of a clash |
|---|---|
| 1,000 | 0.0000007 percent |
| 10,000 | 0.00007 percent |
| 100,000 | 0.007 percent |

This assumes good randomness. In practice, clashes come from cloned virtual machine images that share an address or a seed, not from bad luck.

### A pause frame and a PFC frame

```text
pause:  01 80 c2 00 00 01 00 00 5e 00 53 01 88 08 00 01 ff ff  + 42 zero bytes + FCS
PFC:    01 80 c2 00 00 01 00 00 5e 00 53 01 88 08 01 01 00 08
        00 00 00 00 00 00 ff ff 00 00 00 00 00 00 00 00        + 26 zero bytes + FCS
```

In the PFC frame, `01 01` is the opcode. `00 08` is the enable field: binary `00001000` means that only priority 3 is valid. Then follow eight timers for priorities 0 to 7. The fourth one is `ff ff`, so priority 3 stops for the longest time and the others continue. The sizes add up: 14 + 2 + 2 + 16 = 34, and 34 + 26 = 60, plus 4 of FCS.

### How much still arrives after a pause

> [!info] Illustrative calculation
> Assumptions: 100 Gbit/s, 100 m of fibre at 5 ns per metre, MTU 9000, and no processing delay. Real devices add their own response time.

```text
pause frame waits behind a frame being sent:   9038 bytes
cable, there and back: 2 x 500 ns x 12.5 bytes/ns = 12500 bytes
neighbour finishes the frame it has started:   9038 bytes
total still arriving:                          about 30.6 kB
```

A lossless queue must keep at least this much free, per port and per lossless priority. That is why lossless Ethernet is limited to short distances and few priorities.

### Decode an LLDP frame

```text
0000  01 80 c2 00 00 0e 00 00 5e 00 53 01 88 cc 02 07
0010  04 00 00 5e 00 53 01 04 05 05 65 74 68 30 06 02
0020  00 78 0a 0f 73 77 31 2e 65 78 61 6d 70 6c 65 2e
0030  63 6f 6d 00 00 00 00 00 00 00 00 00 2a 3b 6d 72
```

| Bytes | First 16 bits | Type | Length | Value |
|---|---|---|---|---|
| `02 07` | `0000001 000000111` | 1 | 7 | Chassis ID, subtype 4 (MAC address): `00:00:5e:00:53:01` |
| `04 05` | `0000010 000000101` | 2 | 5 | Port ID, subtype 5 (interface name): `eth0` |
| `06 02` | `0000011 000000010` | 3 | 2 | Time to live `0x0078` = 120 s |
| `0a 0f` | `0000101 000001111` | 5 | 15 | System name `sw1.example.com` |
| `00 00` | all zero | 0 | 0 | End |

To split the header by hand, halve the first byte to get the type. The lowest bit of the first byte is the top bit of the length. The end marker being all zeros is a neat detail: it is made of the same bytes as the padding after it.

## Design lessons

1. **Put the field that is needed first at the front, and the check at the end.**
   - *Decision:* destination first, FCS last.
   - *Trade-off:* a switch can start its lookup early and can even start forwarding before the frame is complete. In that case it has already sent a damaged frame when it finds the error.
   - *Evidence:* the layout in the 1982 specification, section 6.2.

2. **Do not define two encodings for the same thing.**
   - *Decision:* one encapsulation, or one mandatory default.
   - *Trade-off:* a second form may suit a special need, but every receiver must then support both, and discovery and broadcast can split into two groups.
   - *Evidence:* RFC 1122, section 2.3.3 had to choose a default for IP on Ethernet, and RFC 4840 documents the damage.

3. **Leave room to tell versions apart, because someone will reuse your field.**
   - *Decision:* include a version or subtype field at a fixed offset from the start.
   - *Trade-off:* it costs a few bits per packet. Ethernet has none, and it could combine its length and type fields only because the two number ranges happened not to overlap.
   - *Evidence:* RFC 9542 (section 3.1) requires a version field at a fixed offset, or an equivalent marking, for new protocol numbers under the IANA OUI. The IEEE tutorial asks for a subtype field.

4. **Make extensions skippable.**
   - *Decision:* give every extension a length that a parser can read without knowing the type.
   - *Trade-off:* a length costs bytes and adds a check that parsers can get wrong. Fixed-size tags are cheaper in hardware.
   - *Evidence:* a device cannot safely go past an unknown EtherType (RFC 9542, section 3). LLDP, designed later, uses TLVs, so an unknown entry can be skipped.

5. **Carry your own length, and define the padding.**
   - *Decision:* state the exact payload length in your header, and require padding to be zero.
   - *Trade-off:* two bytes per packet, partly redundant with lower layers.
   - *Evidence:* Ethernet II cannot separate data from padding, so IP needs Total Length (RFC 894). RFC 3819 (section 2) notes that this becomes a real problem for IP header compression, which removes that field. CVE-2003-0001 shows the cost of undefined padding.

6. **Limits chosen for today's hardware outlive the hardware.**
   - *Decision:* let size limits be negotiated or discovered, and report when they are exceeded.
   - *Trade-off:* discovery adds messages and state. A constant is simple but permanent.
   - *Evidence:* the 64-byte minimum exists for collisions that no longer happen, and 1500 bytes is still the practical limit of the internet. Ethernet has no "too big" signal, so jumbo frames depend on correct manual configuration.

7. **Flat identifiers give easy setup but no aggregation.**
   - *Decision:* use flat, self-chosen identifiers for identity, and structured addresses for location.
   - *Trade-off:* 46 random bits are enough to avoid a central registry on one link. But a forwarding table needs one entry for each flat address, while one IP prefix covers many hosts.
   - *Evidence:* SLAP reserves a quadrant for free local use, random addresses included. Switch tables are finite, and RFC 9797 warns that fast address changes can exhaust them.

8. **A stable identifier in clear text becomes a tracking tool.**
   - *Decision:* make identifiers temporary unless there is a strong reason not to.
   - *Trade-off:* operators lose a handle that they used for access rules and troubleshooting.
   - *Evidence:* RFC 9724 reports that IEEE Std 802E-2020 recommends temporary identifiers, and that phones moved to randomised addresses.

9. **Be careful with "stop" signals.**
   - *Decision:* if a receiver can stop a sender, make the stop expire, limit it to one flow or class, and detect a peer that never lets go.
   - *Trade-off:* no loss at the full buffer, but congestion moves backwards to innocent traffic.
   - *Evidence:* pause has a timer in every frame, PFC added classes, and Linux had to add a pause storm counter.

10. **For discovery, repeat state and let it expire.**
    - *Decision:* announce the full state periodically with a lifetime (soft state), without acknowledgements.
    - *Trade-off:* constant small traffic and slow detection of a silent failure (up to 120 seconds here), in exchange for no handshake, no session and automatic cleanup.
    - *Evidence:* LLDP frames are one-way (RFC 8520, section 12), with a lifetime of 4 intervals in both implementations checked.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Ping works, large transfers hang, both hosts are on the same subnet | One device has a smaller MTU, and it drops large frames without any message | Compare the MTU on both hosts, and check the maximum frame size on every switch port between them |
| `rx_crc_errors` grows | Damaged cable, dirty or failing optics, bad port | Clean or replace the parts one at a time. Software cannot fix this. |
| `rx_length_errors` grows | Frames larger than the device accepts, or invalid length fields | Look for an MTU mismatch, or for extra tags |
| Two hosts lose connectivity in turns | Both use the same MAC address, often after cloning a virtual machine | Give one of them a new address and check the image build |
| A new address works for a while, then the switch blocks the port | Port security or an 802.1X session is tied to the old MAC address | Register the new address, or stop randomising on this network |
| Host cannot join a group, or multicast works only while a capture runs | The card's multicast filter was not programmed. The capture turns on promiscuous mode and hides the fault. | Check `ip maddress show`, then the driver. Capture with `-p` to avoid the side effect. |
| High CPU load from traffic the host does not want | Broadcast or multicast noise, or the card is in promiscuous mode | Reduce the size of the layer 2 network, and check the promiscuity counter |
| Throughput falls on many ports together, without drops | A slow or broken device is sending pause frames and the congestion is spreading | Read the pause counters on each port, follow them towards the source, and disable flow control there |
| A custom protocol works on a direct cable but not through some switches or clouds | The network does not carry unknown EtherTypes, or your address is in the reserved `01:80:c2:00:00:0x` range | Use a normal multicast or unicast address, or carry the protocol over UDP |

## Debugging

| Question | Command |
|---|---|
| Which address, MTU and MTU limits does the interface have? | `ip -d link show dev eth0` |
| Is it promiscuous, and how many users asked for that? | `ip -d link show dev eth0`, field `promiscuity` |
| Are there CRC, length or missed-frame errors? | `ip -s -s link show dev eth0` |
| What does the hardware count? | `ethtool -S eth0` |
| Which groups has the host joined? | `ip maddress show dev eth0` |
| Is pause on, and how many pause frames were seen? | `ethtool --include-statistics -a eth0` |
| Which priorities use PFC, and how many PFC frames? | `dcb -s pfc show dev eth0` |
| Which switch port am I connected to? | `networkctl lldp`, or `lldpcli show neighbors` |
| What do the layer 2 headers look like? | `tcpdump -e -n -XX -i eth0` |

How to read the counters (`include/uapi/linux/if_link.h`):

- `rx_crc_errors`: the FCS was wrong. Suspect the physical link.
- `rx_missed_errors`: the frame was fine, but the card had no buffer space. Suspect the host, not the cable.
- `rx_otherhost_dropped`: the frame was for another MAC address. This is normal while a capture runs.
- `rx_dropped` may include frames that were dropped for an unsupported protocol. Unknown EtherTypes on the network can make it grow without any fault.

**Documented:** the statistics may be counted at the physical port on some cards with several functions, and so may include frames for other hosts (`Documentation/networking/statistics.rst`).

**Rule of thumb:** when a capture makes a problem disappear, suspect the receive filter. The capture changed the card's mode. Test it by repeating the capture with `tcpdump -p`, which does not request promiscuous mode.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Field values 1501 to 1535 | They are neither a length nor an EtherType (RFC 9542, section 3; IEEE EtherType tutorial) | Linux v7.4 treats every value below 1536 as an LLC frame (`eth_type_trans` in `net/ethernet/eth.c`). A later check only drops the frame if it holds fewer bytes than the field claims (`net/llc/llc_input.c`). | Do not expect a device to reject these values. Never use them. |
| IP in the RFC 1042 (SNAP) form | A host SHOULD be able to receive it on 10 Mbit/s Ethernet (RFC 1122, section 2.3.3) | Linux v7.4 has SNAP support code (`net/802/psnap.c`), but no code in the tree registers IP with it | Linux does not receive IP packets in this form from Ethernet. Always send Ethernet II. |
| Random local addresses | SLAP, which is optional, puts random addresses in the quadrant with Y=0 and Z=0 (RFC 9542, section 2.1.1) | `eth_random_addr` (`include/linux/etherdevice.h`) sets only the group and local bits, so Y and Z are random | About three of four kernel-generated addresses fall in another quadrant. It matters only on networks that enforce SLAP. |
| Maximum payload | 1500 bytes (RFC 894) | Linux defaults to 1500, and each driver may allow more | Jumbo frames are an agreement between devices, not a standard. |

One document also needs a correction. RFC 894 says that the **minimum** data length is 1500 bytes in the sentence that defines the maximum. Verified errata 570 and 5141 correct it to "maximum".

## Checklist

- [ ] I can draw an Ethernet II frame with the size of each field.
- [ ] I count 38 bytes of overhead per frame when I calculate packet rates.
- [ ] I can tell from the second hex digit whether a MAC address is a group and whether it is local.
- [ ] I do not use a MAC address as proof of identity.
- [ ] Every device in each layer 2 network has the same MTU, and I have tested it with full-size frames.
- [ ] I know whether pause or PFC is active on my links, and I monitor the counters.
- [ ] My protocol carries its own length and defines its padding as zero.
- [ ] My protocol has a version or subtype field at a fixed offset.
- [ ] For experiments I use EtherType `0x88B5` or `0x88B6`, and I have a plan for a registered value.

## Try it yourself

1. **See the padding.** Connect two network namespaces with a veth pair (a virtual cable) and send a UDP datagram with a 1-byte payload. Goal: compare the captured frame size with the 60-byte minimum. Decide whether a virtual link needs the rule at all.
2. **Break the MTU.** Give the two ends of a veth pair different MTU values. Goal: find the largest ping that works in each direction, and look for any error message or counter that explains the loss.
3. **Speak your own protocol.** Write a small program with a packet socket that sends a frame with EtherType `0x88B5` between two namespaces. Goal: observe how the receiver selects it, and what happens to the drop counters when no program is listening.

## Sources

Standards and registries:

- RFC 894, A Standard for the Transmission of IP Datagrams over Ethernet Networks, with errata 570 and 5141 (read 2026-12-24).
- RFC 1042, Standard for the transmission of IP datagrams over IEEE 802 networks.
- RFC 1112, Host extensions for IP multicasting (section 6.4).
- RFC 1122, Requirements for Internet Hosts - Communication Layers (section 2.3.3).
- RFC 2464, Transmission of IPv6 Packets over Ethernet Networks (sections 2, 3 and 7), updated by RFC 6085, Address Mapping of IPv6 Multicast Packets on Ethernet, and RFC 8064.
- RFC 2544, Benchmarking Methodology for Network Interconnect Devices (appendix B: preamble, gap and frame rates).
- RFC 3635, Definitions of Managed Objects for the Ethernet-like Interface Types (pause modes).
- RFC 3819, Advice for Internet Subnetwork Designers (sections 2 and 2.1).
- RFC 4840, Multiple Encapsulation Methods Considered Harmful.
- RFC 8520, Manufacturer Usage Description Specification (section 12, for the LLDP format).
- RFC 9119, Multicast Considerations over IEEE 802 Wireless Media.
- RFC 9542, IANA Considerations and IETF Protocol and Documentation Usage for IEEE 802 Parameters, which replaced RFC 7042.
- RFC 9724, State of Affairs for Randomized and Changing Media Access Control (MAC) Addresses, and RFC 9797, Randomized and Changing Media Access Control (MAC) Addresses: Context, Network Impacts, and Use Cases.
- IANA registry "IEEE 802 Numbers", read 2026-12-24.
- IEEE Registration Authority tutorials "Use of the IEEE Assigned EtherType" and "Guidelines for Use of EUI, OUI, and CID" (dated 2017-08-03), read 2026-12-24.

IEEE texts that were **not** read: 802.3, 802.1Q, 802.1Qbb and 802.1AB are not freely available without registration. This file relies on these substitutes:

- Frame layout, sizes, slot time and gap: "The Ethernet, A Local Area Network: Data Link Layer and Physical Layer Specifications", version 2.0, Digital, Intel and Xerox, November 1982 (sections 6.2 to 6.4, 7.5.1.3 and appendix B). It is the predecessor of IEEE 802.3, not the current standard.
- Pause and PFC frames: Hugh Barrass, "Definition for new PAUSE function", revision 1.0, 2007-05-30, a proposal to the IEEE 802.1 working group. The addresses, opcodes and field order were compared with the GitHub repository `wireshark/wireshark` at tag v4.6.16 (`epan/dissectors/packet-maccontrol.c`). The 512 bit-time unit and the timer refresh were compared with Linux v7.4 `drivers/net/ethernet/mellanox/mlxsw/reg.h`, and the meaning of a zero time with `drivers/net/ethernet/sun/cassini.h`.
- LLDP TLV order, addresses and timers: the GitHub repository `systemd/systemd` at tag v263 (`src/libsystemd-network/sd-lldp-tx.c`, `src/systemd/sd-lldp.h`), and the `lldpd` 1.0.23 manual. Both write an end TLV, but whether the standard requires it was not checked.

Implementations:

- Linux v7.4 `include/uapi/linux/if_ether.h`, `include/uapi/linux/if_link.h`, `include/linux/etherdevice.h`, `net/ethernet/eth.c`, `net/llc/llc_input.c`, `net/802/psnap.c`, `net/ipv4/ip_input.c`, `net/bridge/br_input.c`, `net/core/dev_addr_lists.c`, `drivers/net/ethernet/intel/igb/`.
- Linux v7.4 `Documentation/networking/netdevices.rst`, `Documentation/networking/netdev-features.rst`, `Documentation/networking/statistics.rst`, `Documentation/networking/device_drivers/ethernet/intel/ixgbe.rst`, `Documentation/netlink/specs/ethtool.yaml`, `Documentation/ABI/testing/sysfs-class-net`.
- iproute2 v7.4.0 `ip/ipaddress.c`, `man/man8/dcb-pfc.8`, `man/man8/tc-cake.8` (38 bytes of Ethernet overhead).
- Manual pages `ethtool(8)`, `packet(7)`, `systemd.link(5)` and `systemd.network(5)`, read 2026-12-24.

History and context:

- Ethernet Alliance, "Ethernet Jumbo Frames", version 0.1, 2009-11-12.
- CVE-2003-0001, NVD entry, read 2026-12-24.

## Self-check questions

1. A capture shows a frame of 60 bytes. How long was it on the cable, counting everything that kept the link busy?
2. Bytes 12 and 13 of a frame are `05 dc`. What do they mean, and what follows?
3. Is `06:11:22:33:44:55` unicast or multicast, global or local? Is it a good choice for a random address?
4. Why was the minimum frame size tied to the length of the cable?
5. Two hosts on one switch have MTU 9000. The switch supports only 1500. Which traffic works, and what does the sender learn about the rest?
6. A host has joined one IPv4 multicast group. Name two reasons why its kernel may still receive frames for other groups.
7. Why does a pause frame carry a time and not just "stop"?
8. You run a protocol directly on an EtherType. What stops it from working between two subnets?

> [!success]- Answers
> 1. 60 bytes plus 4 of FCS is 64. Add 8 of preamble and 12 of gap: 84 byte-times.
> 2. `0x05dc` is 1500, which is below 1536, so it is a length. An LLC header follows.
> 3. `06` is binary `00000110`: M is 0, so unicast, and X is 1, so local. Y is 1 and Z is 0, which is the reserved SLAP quadrant. A second hex digit of 2 is a better choice.
> 4. The sender had to be still transmitting when a collision at the far end was reported back. The frame had to last longer than the round trip plus the jam signal.
> 5. Frames with up to 1500 bytes of payload work. Larger ones are dropped by the switch, and the sender learns nothing, because Ethernet has no error message for this.
> 6. 32 IPv4 groups share each MAC address, and many cards use a hash filter in which different MAC addresses share a bit. Promiscuous or all-multicast mode is a third reason.
> 7. So that the stop expires if the receiver fails or the "continue" message is lost.
> 8. A router removes the Ethernet header and forwards only the network protocols it knows, such as IP. The frame ends at the edge of the layer 2 network.

**Next:** [[04 - Switching, VLANs and Loop Prevention]]
