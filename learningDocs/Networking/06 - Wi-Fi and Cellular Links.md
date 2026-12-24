#networking #l2

# Wi-Fi and Cellular Links

> [!abstract] What you will learn
> - Why a radio link hides loss from upper layers and hands them delay and jitter instead.
> - What an 802.11 frame looks like in outline, and why it carries three or four addresses.
> - How Wi-Fi shares the air (CSMA/CA), and why aggregation is what makes fast Wi-Fi fast.
> - Why broadcast and multicast are expensive and unreliable on Wi-Fi.
> - How a 4G or 5G packet travels: radio layers, bearers and QoS flows, GTP-U tunnels, the user-plane anchor, and often a carrier NAT.
> - Where the well-known 1358-byte cellular MTU comes from, byte by byte.
> - What roaming, handover and power save do to a transport's timers.
> - What to build into a new protocol so that it survives the last hop being a radio.

## Summary

This is an overview file. It does not teach radio engineering. It answers one question: if you design a protocol at layer 3 or above, what will a wireless first or last hop do to your packets?

A wired Ethernet link loses very few frames and adds almost constant delay. A radio link is different in four ways. The channel is shared, so a sender must wait for its turn. The channel is noisy, so frames are lost and the link repairs them itself by retransmitting. The usable bit rate changes from moment to moment. The device moves, so the point where it attaches to the network changes too.

The link layer hides most of this. It turns a lossy, variable channel into something that looks to IP like an ordinary link. The hiding has a price, and the price is paid in time:

| Property | Wired Ethernet | Wi-Fi | Cellular (4G, 5G) |
| --- | --- | --- | --- |
| Access to the medium | Own full-duplex link to a switch | Each sender contends for a shared channel | The base station schedules every transmission |
| Link-layer retransmission | None | Yes for unicast, none for ordinary multicast | Two layers: HARQ, then optionally RLC |
| Loss seen by IP | Mostly queue drops | Queue drops, plus what is left after retries | Queue drops, plus what is left after retries, plus some handovers |
| Delay variation | Mostly queueing | Contention, retries, aggregation, power save | Scheduling grants, retries, sleep cycles, handover |
| Reordering | Rare, from parallel paths | Repaired in a receive buffer, up to a timeout | Repaired in a receive buffer, up to a configured timer |
| IP MTU | 1500 by default | 1500 by default | Often smaller than 1500, because of tunnels |
| Address on movement | Not applicable | Kept inside one subnet, lost when changing network | Usually kept, because the anchor stays fixed |

The most useful sentence in this file: **on a wireless path, delay is a poor signal of congestion, silence is a poor signal of failure, and an IP address is a poor name for a peer.**

Ethernet framing is in [[03 - Ethernet Frames and MAC Addressing]]. Bit errors and line rates are in [[02 - Bits, Signals and the Physical Link]].

Two later files go further: [[08 - Constrained-Device Networking]] covers low-power links and header compression, and [[17 - Carrier and WAN Networks]] covers broadband and satellite access.

## Why radio links retransmit locally

*ARQ* (Automatic Repeat reQuest) means detecting a damaged or missing frame and sending it again. *FEC* (Forward Error Correction) means sending extra redundant bits so the receiver can repair damage without asking.

In the Internet architecture the end hosts are responsible for reliability. RFC 3819 section 8 (BCP 89) says that error recovery inside a link is justified only where it improves performance, and that it should be "good enough", not perfect. On a radio link it improves performance a lot, for two reasons:

- A local repair takes about one link round trip. An end-to-end repair takes a full path round trip.
- Classic loss-based congestion control treats loss as congestion and slows down. Loss from radio noise would slow it for no reason. The first worked example puts numbers on this.

RFC 3819 section 11 states the trade plainly. ARQ lowers loss but raises delay *variation*. FEC does not raise variation, but it often raises the *mean* delay, even on a good channel.

There is a limit to how hard a link should try. RFC 3366 section 2 (BCP 62) calls this **persistence**: how long the link keeps trying before it gives up on a frame.

| Persistence | Benefit | Cost |
| --- | --- | --- |
| Perfect (never give up) | No loss while the link exists | Unbounded delay; can trigger end-to-end timers; blocks what is queued behind |
| High | Rides out short outages | Added delay hurts real-time flows |
| Low (RFC 3366 section 2.4 mentions about 2 to 5 attempts) | Bounded delay, little interaction with TCP timers | Some loss is left for the transport |

If both the link and the transport retransmit the same data, two control loops react to the same event without coordination. RFC 3819 section 8.1 describes the result: the link latency rises, the transport timer fires early, and the link then carries several copies of the same packet. This wastes capacity but does not break correctness.

## Wi-Fi in outline

Wi-Fi is the common name for the IEEE 802.11 family. A *station* (STA) is any 802.11 device. An *access point* (AP) is a station that connects the others to a wired network. One AP and its stations form a *basic service set* (BSS), identified by a *BSSID* that has the form of a MAC address.

Linux names the generations by their standard's short name: HT (802.11n), VHT (802.11ac), HE (802.11ax) and EHT (802.11be).

### Frame types

Unlike Ethernet, 802.11 has three main classes of frame. The code points below are the ones in Linux v7.4 `include/linux/ieee80211.h`.

| Type | Used for | Examples |
| --- | --- | --- |
| Management | Finding, joining and leaving a network | Beacon, probe request and response, authentication, association, reassociation, deauthentication, action |
| Control | Sharing the medium and confirming frames | ACK, block ACK, block ACK request, RTS, CTS, PS-Poll, trigger |
| Data | Carrying packets | Data, QoS data, null function (no payload, used to signal power state) |

RTS and CTS are "request to send" and "clear to send". They are short frames that reserve the channel before a long transmission.

### Data frame layout and the address fields

This is the header of a QoS data frame, the usual kind. Multi-byte fields are sent least significant byte first, which is the opposite of the IP family. The kernel marks them `__le16`.

| Field | Bytes | Meaning |
| --- | --- | --- |
| Frame control | 2 | Version, type, subtype, and flags: to DS, from DS, more fragments, retry, power management, more data, protected, order |
| Duration/ID | 2 | How long the exchange will occupy the medium, so others stay quiet |
| Address 1 | 6 | Receiver on this radio hop |
| Address 2 | 6 | Transmitter on this radio hop |
| Address 3 | 6 | Depends on direction, see below |
| Sequence control | 2 | Fragment number (4 bits) and sequence number (12 bits) |
| Address 4 | 6 | Only present when both DS flags are set |
| QoS control | 2 | Traffic identifier (4 bits), acknowledgement policy, A-MSDU flag, and more |

The *distribution system* (DS) is whatever joins the APs together, normally wired Ethernet. The frame has to name both the endpoints of the packet's layer 2 journey and the endpoints of this one radio hop. That is why two addresses are not enough.

| To DS | From DS | Direction | Address 1 | Address 2 | Address 3 | Address 4 |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 0 | Station to station directly | Destination | Source | BSSID | Absent |
| 1 | 0 | Station to AP | BSSID | Source | Destination | Absent |
| 0 | 1 | AP to station | Destination | BSSID | Source | Absent |
| 1 | 1 | Wireless bridge or mesh | Receiver | Transmitter | Destination | Source |

> [!tip] Why you cannot simply bridge a Wi-Fi client
> With three addresses, a normal client can only send frames whose source is its own radio address. A bridge must forward frames from *other* sources, which needs the four-address format on both ends. This is why putting a Wi-Fi client interface into a Linux bridge for virtual machines usually fails. See [[04 - Switching, VLANs and Loop Prevention]].

An 802.11 data frame has no EtherType in its header. The payload normally starts with an 8-byte LLC/SNAP header (Logical Link Control with Subnetwork Access Protocol), whose last two bytes carry the EtherType. The AP converts between this and Ethernet framing. IP does not see the difference.

### Taking turns: CSMA/CA

*CSMA/CA* means Carrier Sense Multiple Access with Collision Avoidance. Old shared Ethernet could detect a collision while sending. RFC 8325 section 6.1 explains why radio cannot: a collision is not reliably visible to the transmitter. So 802.11 avoids collisions before they happen, and uses an acknowledgement to learn whether a frame arrived.

The basic procedure, as restated in RFC 8325 sections 6.1.1 to 6.1.3 for 5 GHz 802.11a/n/ac:

1. Listen. The channel must be idle for a fixed time, `DIFS = SIFS + 2 x slot`. With SIFS = 16 microseconds and slot = 9 microseconds, that is 34 microseconds.
2. Choose a random number of slots between 0 and the *contention window* (CW). The first window is 15.
3. Wait that many slots, then send.
4. The receiver answers an individually addressed frame with an ACK after SIFS. If no ACK comes, assume a loss or a collision.
5. Approximately double CW and try again, up to a maximum of 1023.

Two consequences matter to upper layers. First, each access costs time that does not shrink when the bit rate grows. Second, the waiting time is random and grows after failure. RFC 8325 section 6.1.3 notes that a single attempt at the maximum window can add about 9 ms of jitter.

### Priority on Wi-Fi is statistical

802.11 defines four *access categories* with different waiting times. These defaults are restated in RFC 8325 figures 2 to 4, and match `ieee80211_set_wmm_default()` in Linux.

| Access category | User priority values | AIFS (slots) | CWmin | CWmax |
| --- | --- | --- | --- | --- |
| Voice (AC_VO) | 6, 7 | 2 | 3 | 7 |
| Video (AC_VI) | 4, 5 | 2 | 7 | 15 |
| Best effort (AC_BE) | 0, 3 | 3 | 15 | 1023 |
| Background (AC_BK) | 1, 2 | 7 | 15 | 1023 |

*AIFS* (Arbitration Interframe Space) is the fixed part of the wait. Shorter waits win more often, but not always. RFC 8325 section 2 says that 802.11 therefore cannot provide strict priority or a guaranteed bandwidth. The small windows also mean that many voice-class senders collide more.

The category is normally chosen from the DSCP field of the IP header (the six-bit traffic class, see [[21 - Queues, Scheduling and QoS]]). A common default takes the top three bits of the DSCP. RFC 8325 recommends a better mapping, because with the simple default, voice traffic marked EF lands in the video category. Linux v7.4 special-cases EF (DSCP 46) and gives it user priority 6, voice, in `cfg80211_classify8021d()`.

### Rate adaptation

The sender picks a modulation and coding scheme for each transmission. A dense scheme carries more bits but needs a cleaner signal. The sender adapts from the success or failure of recent frames. In Linux, software-rate drivers use the `minstrel_ht` algorithm in `net/mac80211/rc80211_minstrel_ht.c`; many other devices do this in firmware.

For upper layers this means the capacity of the link can change by a large factor within a flow's lifetime, with no notification. A queue sized for the fast rate becomes a long delay at the slow rate.

### Aggregation and block acknowledgement

The fixed cost of each channel access makes small transmissions wasteful. So since 802.11n, a sender packs many frames into one channel access:

- **A-MPDU** joins complete MAC frames. Each has its own checksum, so the receiver can accept some and reject others. One *block ACK* reports which arrived. Only the missing ones are sent again.
- **A-MSDU** joins several packets inside one MAC frame. Overhead is lower, but one error loses all of them.

The number of frames that a block acknowledgement window can cover has grown: 64 for HT, 256 for HE and 1024 for EHT (Linux v7.4 `include/linux/ieee80211-ht.h`).

Aggregation affects traffic in three ways:

- **Bursts.** Packets sent evenly arrive in clumps. ACKs return in clumps too.
- **A small standing queue.** Something has to be waiting for an aggregate to form. RFC 9330 section 6.3 says that no sender behaviour can remove this buffering, so queue management should not count it as congestion.
- **Holes.** If frame 3 of an aggregate fails, frames 4 and later have already arrived. The receiver must hold them or deliver them out of order.

Linux mac80211 holds them in a reorder buffer. If the hole is not filled, the buffer is released after a timeout of `HZ / 10`, which is 100 ms (`HT_RX_REORDER_BUF_TIMEOUT` in `net/mac80211/rx.c`). So a single frame that is never repaired can stall later packets by about that long. Those later packets may belong to unrelated flows.

> [!warning] Link-layer head-of-line blocking
> Your protocol may have independent streams and still see them all stall together. The reorder buffer works per station and traffic identifier. It knows nothing about your streams.

### Queues and airtime

A slow station can harm a fast one, because sending 1500 bytes at a low rate occupies the channel for much longer. If stations share the *number of packets* equally, the slow one takes most of the *time*.

Linux addresses both this and excess queueing inside mac80211, for drivers that use its queues:

- Separate queues per station and traffic identifier, with flow queueing and the CoDel algorithm. The defaults are a 20 ms target and a 100 ms interval, with ECN marking on (`ieee80211_txq_setup_flows()` in `net/mac80211/tx.c`). The usual wired CoDel target is 5 ms.
- Airtime fairness: a scheduler charges each station for the time it uses, not for bytes.
- Airtime queue limits, for drivers that declare support: the amount waiting in the hardware is limited by estimated airtime. The per-station defaults are 5000 and 12000 microseconds (`include/net/cfg80211.h`).

A 2017 paper by the authors of this design, "Ending the Anomaly: Achieving Low Latency and Airtime Fairness in WiFi", reports an order of magnitude lower latency under load in their testbed. This work lives in the wireless stack, so mac80211 interfaces are created without a normal queueing discipline (`IFF_NO_QUEUE`).

### Broadcast and multicast

RFC 9119 collects the problems. They are severe enough that a protocol designer should treat Wi-Fi multicast as a different service from unicast.

| Aspect | Unicast frame | Multicast or broadcast frame |
| --- | --- | --- |
| Acknowledged | Yes | No, so no retransmission and no backoff on loss |
| Bit rate | Adapted to the receiver | Low rate that all receivers can decode |
| Sleeping receivers | Buffered by the AP for that station | If any station sleeps, buffered for everyone until the next DTIM beacon |

RFC 9119 section 3.1.1 calls packet loss of 5% or more "not uncommon". Section 3.1.2 says the rate gap to the best unicast can exceed three orders of magnitude. This hits discovery protocols directly: ARP, IPv6 Neighbor Discovery, DHCP and multicast DNS (see [[05 - ARP and Neighbor Discovery]]).

Common mitigations are for the AP to answer ARP and Neighbor Discovery itself (proxy ARP), and to convert multicast into unicast copies for each station. The Linux bridge and mac80211 can both do the second. It is off by default, and `hostapd` warns that it can confuse receivers that treat unicast and multicast delivery differently.

### Power save

A battery-powered station turns its receiver off when idle. It tells the AP, and the AP stores its frames. Each *beacon* (a periodic announcement) carries a traffic map, so a station can wake briefly, check whether something is waiting, and sleep again. Every few beacons, a *DTIM* beacon announces stored multicast.

With the `hostapd` defaults (beacon interval 100, DTIM period 2, one time unit is 1.024 ms), beacons are 102.4 ms apart and DTIM beacons are 204.8 ms apart. The first packet to an idle phone or laptop can therefore wait tens to hundreds of milliseconds. Later packets, while the device is awake, do not. Linux enables client power save by default (`CFG80211_DEFAULT_PS`).

### Roaming

Several APs can share one network name. The station normally decides when to move. It scans in the background, picks a better AP, and reassociates. `wpa_supplicant` calls the background part `bgscan` and can trigger it by signal strength.

- If both APs lead to the same IP subnet, the station keeps its address. The wired switches must learn that its MAC address is now behind another port. Transports see a gap and sometimes a burst of loss.
- If the new AP is a different network, or the device moves from Wi-Fi to cellular, the address changes. A TCP connection bound to the old address cannot continue on the new one.

Joining a protected network takes several exchanges. Fast BSS transition (802.11r) shortens this by preparing keys in advance; `hostapd` supports it as an option. No single gap length is guaranteed, so measure it on your own network.

Devices also change their MAC address between networks for privacy (RFC 9724, RFC 9797). Do not use a MAC address as a stable device identity.

## Cellular in outline

The specifications come from 3GPP, the body that standardises mobile networks. This section uses the Release 19 texts published by ETSI. The names differ between generations but the shape is the same.

| Role | 4G (EPS) | 5G (5GS) |
| --- | --- | --- |
| Device | UE (user equipment) | UE |
| Base station | eNodeB | gNB |
| User-plane gateway | Serving gateway and PDN gateway | UPF (User Plane Function), one or more |
| Session to a data network | PDN connection | PDU session |
| Unit of quality of service | EPS bearer | QoS flow, mapped onto a radio bearer |
| Tunnel protocol for user packets | GTP-U | GTP-U |

### The path of one packet

```mermaid
flowchart LR
  A["App and IP stack on the UE"] --> B["Radio: SDAP, PDCP, RLC, MAC, PHY"]
  B --> C["gNB"]
  C -->|"GTP-U over UDP 2152 (N3)"| D["UPF: session anchor"]
  D -->|"plain IP (N6)"| E["Firewall and often carrier NAT"]
  E --> F["Internet"]
  F --> G["Server"]
```

To the UE this is a link with one router behind it. RFC 6459 describes the 4G link as resembling a point-to-point link without link-layer addresses. There is no ARP. Each default bearer gets its own /64 IPv6 prefix, an IPv4 address, or both. Traceroute does not show the base station, because the operator's tunnel is one IP hop to the inner packet.

### The radio layers and what each does to a packet

| Layer | Job | Effect seen by IP |
| --- | --- | --- |
| SDAP (5G only) | Maps QoS flows to radio bearers | Chooses which queue you are in |
| PDCP | Encrypts, numbers, optionally compresses headers, reorders, removes duplicates, discards old packets | Hides reordering, at the cost of waiting |
| RLC | Splits packets to fit; in acknowledged mode, retransmits | Second-line loss repair |
| MAC | Schedules, multiplexes, runs HARQ | Waiting for a grant; fast loss repair |
| PHY | Modulation, coding, transmission in slots | Rate changes with signal quality |

*HARQ* (hybrid ARQ) combines FEC with retransmission: the receiver keeps the damaged copy and combines it with the next one. It works per *transport block*, the unit that the MAC layer hands to the physical layer. A slot, the basic scheduling interval, is 14 symbols, and its length depends on the subcarrier spacing: 1 ms at 15 kHz, 0.5 ms at 30 kHz (TS 38.300 clause 5.1).

RLC then offers a choice. *Acknowledged mode* (AM) retransmits. *Unacknowledged mode* (UM) does not, and suits voice. User data bearers use one or the other.

All these limits are configured by the operator. You cannot rely on one value, but the permitted ranges in TS 38.331 show the scale:

| Parameter | Meaning | Permitted range |
| --- | --- | --- |
| `maxRetxThreshold` | RLC retransmission count at which the sender reports failure to upper layers | 1 to 32 |
| `t-Reassembly` | How long RLC waits before treating a piece as lost | 0 to 200 ms |
| `t-Reordering` | How long PDCP holds later packets for a missing one | 0 to 3000 ms |
| `discardTimer` | How long a packet may wait to be sent | 10 to 1500 ms, or infinity (base list) |

PDCP delivers in order by default. The network can configure `outOfOrderDelivery` for a bearer instead.

### Scheduling: you may not send until told

In cellular the base station decides who transmits, and when. For uplink, a UE with new data and no grant has to ask. It sends a *scheduling request*, receives a grant, and reports how much data is buffered. RFC 3819 section 7 calls this kind of network "bandwidth on demand".

So the first packet after silence pays a request-and-grant exchange that later packets do not. For regular small traffic, the network can give a *configured grant*, which skips the request (TS 38.300 clause 10.3). The network decides that, not your protocol.

The downlink queue sits in the base station, and is mostly per device or per bearer. Your packets rarely share a queue with a stranger, but they do share one with your user's other traffic. A video download can delay your control messages on the same bearer. Capacity also varies quickly, so base stations tend to hold a standing queue to use sudden increases (RFC 9330 section 6.3).

### Bearers, QoS flows and delay budgets

Unless someone arranged otherwise, all traffic uses the default bearer, which is always non-guaranteed (RFC 6459 section 4.3). Each QoS flow has a 5QI, a number that stands for a set of targets. Some rows from TS 23.501 table 5.7.4-1:

| 5QI | Type | Packet delay budget | Packet error rate | Example use |
| --- | --- | --- | --- | --- |
| 1 | Guaranteed | 100 ms | 10^-2 | Conversational voice |
| 3 | Guaranteed | 50 ms | 10^-3 | Real-time gaming |
| 7 | Non-guaranteed | 100 ms | 10^-3 | Voice, live video, interactive gaming |
| 9 | Non-guaranteed | 300 ms | 10^-6 | Web, email, file transfer |
| 85 | Delay-critical | 5 ms | 10^-5 | Remote driving, electricity distribution |

Read these with care. The budget covers only the part between the UE and the UPF's exit, not the path to your server. For non-guaranteed flows, clause 5.7.3.4 says only that 98% of packets *should* stay within the budget when there is no congestion. The error rate excludes congestion loss. For many rows, notes to the table allow the first packets of a burst to exceed the budget, so that the device can save battery.

The contrast between rows 1 and 9 is the lesson. Voice accepts 1% loss for less delay. Bulk data accepts delay for almost no loss. This is the persistence trade from RFC 3366, expressed as a product.

### GTP-U: how the network moves your packet

*GTP-U* (GPRS Tunnelling Protocol, user plane) carries the user's IP packet inside UDP, destination port 2152. The outer addresses belong to the base station and the gateway. The inner addresses belong to the user and never change as the outer ones do.

| Field | Bits | Meaning (TS 29.281 clause 5.1) |
| --- | --- | --- |
| Version | 3 | 1 |
| PT | 1 | 1 for GTP |
| Spare | 1 | Sent as 0, ignored on receipt |
| E, S, PN | 1 each | Extension header, sequence number, N-PDU number present |
| Message type | 8 | 255 for a user packet (G-PDU) |
| Length | 16 | Bytes after the first 8 |
| TEID | 32 | Tunnel endpoint identifier, chosen by the *receiver* |
| Sequence number | 16 | Optional group: these last three fields |
| N-PDU number | 8 | appear together if any of E, S or PN is set |
| Next extension header type | 8 | 0 means none |

The TEID is the important idea. The receiver chooses it, and it alone identifies the tunnel. The kernel's `Documentation/networking/gtp.rst` stresses that the source IP address and port have no meaning for finding the tunnel. This lets the far end change during handover without breaking the session. The same idea appears in QUIC connection IDs ([[27 - QUIC]]).

GTP-U has no authentication or encryption of its own, as the field list shows. Operators protect it with separate means such as IPsec. More on tunnels is in [[16 - Tunnels and Overlays]].

### Handover

When the UE moves to another cell, the network moves its session. In outline, from TS 38.300 clause 9.2.3:

```mermaid
sequenceDiagram
  participant U as UE
  participant S as Source gNB
  participant T as Target gNB
  participant P as UPF
  S->>T: Handover request
  T-->>S: Acknowledge, with new radio settings
  S->>U: Reconfigure and move
  S->>T: Forward buffered downlink packets
  U->>T: Attach to the target cell, confirm
  Note over U,T: Radio gap ends here
  T->>P: Path switch (through the control plane)
  P->>S: End marker on the old tunnel
  S->>T: Forwarded end marker
  P->>T: New packets on the new tunnel
```

What a transport may notice:

- **A gap.** In a normal handover, the UE leaves one cell before it uses the next. *DAPS* handover keeps both active for a while to avoid this, but it is optional.
- **Delay instead of loss.** The source cell forwards what it had buffered. For acknowledged-mode bearers, packet numbers continue across cells, so the receiver can restore order and drop duplicates. For unacknowledged mode, nothing is retransmitted in the new cell.
- **A step change.** The new cell may have a different rate, load and delay. Your estimates are now wrong.
- **An unchanged IP address.** The anchor UPF stays fixed in *SSC mode 1*, one of the session and service continuity modes. Modes 2 and 3 allow the anchor, and so the address, to change (TS 23.501 clause 5.6.9.2). Moving between cellular and Wi-Fi normally changes the address too.

The *end marker* is a neat design. It is a message that says "nothing more will come on this path". The target can then send the forwarded old packets before the new ones, without guessing with a timer.

### Sleep and idle states

A connected UE can use *DRX* (discontinuous reception): it listens in short windows and sleeps in between. A downlink packet that arrives during sleep waits for the next window. After longer silence, the network moves the UE to an inactive or idle state. Then a downlink packet must first *page* the UE, and the radio connection must be resumed or set up again.

So the round-trip time after silence is not the round-trip time during a transfer. An estimate that was kept from an active period will be too low for the first packet of the next one.

### Addresses and carrier NAT

IPv4 addresses are scarce, so many operators share public ones among subscribers with *CGN* (carrier-grade NAT). RFC 6598 reserves 100.64.0.0/10 for the space between the subscriber and the CGN. RFC 6888 (BCP 127) sets requirements, including a per-subscriber limit on ports. IPv6-only access with translation to IPv4 is also common; see [[10 - IPv6]].

The 3GPP architecture does not require a NAT. Whether one exists is a deployment choice (RFC 6459 section 8.4). Assume there is one, plus a stateful firewall that drops unsolicited inbound packets. Behaviour and timeouts are covered in [[15 - NAT, Firewalls and Middleboxes]].

## MTU on wireless links

**Wi-Fi.** The largest packet that an ordinary 802.11 frame carries is 2304 bytes, according to the constant and comment in Linux `include/linux/ieee80211.h`. Interfaces still default to 1500, because the traffic has to cross Ethernet. In practice, Wi-Fi rarely limits the path MTU.

**Cellular.** The radio does not limit the MTU either, since RLC splits packets into pieces. The limit comes from tunnels between the base station and the core. TS 23.501 annex J calculates 1358 bytes for one of the worst cases on a 1500-byte transport network. Networks that use jumbo frames internally can offer more. The value reaches the UE by session signalling for IPv4 and by Router Advertisement for IPv6.

A UE might not use the value. Clause 5.6.10.4 gives the case where the radio modem and the host are separate devices, such as a laptop behind a phone. And oversized packets may not fail visibly: TS 29.281 clause 4.2.4 requires the tunnel sender to fragment the *outer* packet when needed. Your packet is then carried as two fragments, and losing either one loses the whole packet.

Path MTU discovery is in [[11 - ICMP, Path MTU and Fragmentation]].

## Low-power links, briefly

These links make the same trades at a much smaller scale. They matter if your protocol may run on sensors.

| Technology | Frame or rate constraint | How IPv6 fits |
| --- | --- | --- |
| IEEE 802.15.4 | 127-byte physical packet, as little as 81 bytes for the layer above | Header compression and link fragmentation (6LoWPAN: RFC 4944, RFC 6282) |
| Bluetooth Low Energy | 27-byte default link packet, including a 4-byte header | Segmentation below IP, 1280-byte MTU recommended (RFC 7668) |
| LoRaWAN | From 59 bytes at 250 bit/s in the EU 868 MHz band; duty cycle limits in some bands | Static context header compression (SCHC, RFC 8724) |
| NB-IoT | Peak 60 kbit/s up, 30 kbit/s down; 1600-byte MTU | Ordinary IP is possible |

IPv6 requires a link to carry 1280-byte packets, so small-frame links need a layer below IP that splits and rejoins them (RFC 3819 section 2). The LoRaWAN and NB-IoT figures are from RFC 8376 (2018).

## What wireless does to each transport assumption

| Assumption in a transport | What wireless does | What helps |
| --- | --- | --- |
| Loss means congestion | Mostly still true above the link, because the link repairs noise. Not true for multicast, outages or some handovers | Judge loss together with delay and delivery rate; use ECN where offered |
| Rising delay means a growing queue | Contention, retries and scheduling also raise it | Filter with a minimum over time; do not react to one sample |
| RTT varies smoothly | It jumps after silence, during handover and during retries | Spurious timeout detection, such as F-RTO (RFC 5682) |
| Later packet arrived, so the earlier one is lost | It may still be in link-layer repair | Time-based reordering window, such as RACK (RFC 8985) |
| ACKs arrive evenly | They arrive in clumps | Pace by a timer, not only by ACK arrival |
| Capacity is stable | It changes with signal and with other users | Short queues, fast adaptation, application-level rate control |
| The peer's address is constant | It changes when the network changes, or when a NAT mapping expires | Connection identifiers and path validation |

## Worked examples

> [!info] Illustrative
> The numbers in these examples are chosen to show the method. They are not measurements. Packet bytes and checksums were built offline with scapy using documentation addresses. Nothing was sent or captured.

### 1. What local retransmission buys

Suppose each radio frame is lost with probability 1%, independently, and the link tries up to 4 times.

- Loss left after 4 tries: `0.01^4 = 10^-8`.

RFC 3819 section 8.5.1 gives a simple upper bound for one Reno-style TCP flow: `BW = 0.93 x MSS / (RTT x sqrt(p))`. With MSS 1460 bytes and RTT 50 ms:

| Loss seen by TCP | Calculation | Upper bound |
| --- | --- | --- |
| 10^-2 (no link repair) | `0.93 x 11680 / (0.05 x 0.1)` | about 2.2 Mbit/s |
| 10^-8 (after link repair) | `0.93 x 11680 / (0.05 x 0.0001)` | about 2170 Mbit/s |

The cost is that about 1 packet in 100 is late by at least one link retry. Real radio loss comes in bursts, not independently, so real links do worse than this. Newer congestion controllers follow different formulas ([[25 - Congestion Control]]).

### 2. Why aggregation exists

One 1500-byte IP packet on Wi-Fi becomes this frame:

| Part | Bytes |
| --- | --- |
| QoS data header | 26 |
| CCMP header (encryption) | 8 |
| LLC/SNAP | 8 |
| IP packet | 1500 |
| CCMP integrity value | 8 |
| Frame check sequence | 4 |
| **Total** | **1554** |

At a 600 Mbit/s radio rate, that takes `1554 x 8 / 600 = 20.7` microseconds. Before it, the sender waits DIFS (34) plus an average backoff of 7.5 slots (67.5), so 101.5 microseconds. After it comes SIFS (16) and an ACK.

- One packet per access: `12000 bits / (101.5 + 20.7 + 16) = about 87 Mbit/s`.
- 32 packets per access: `384000 bits / (101.5 + 663 + 16) = about 492 Mbit/s`.

Both figures are optimistic, since they leave out physical-layer preambles, the ACK itself, aggregate delimiters and all contention. The point is the ratio. Fixed cost per access takes most of the time unless many packets share it.

The same 1554 bytes sent as multicast at 6 Mbit/s take 2072 microseconds, which is 100 times longer than at 600 Mbit/s.

### 3. How long can one frame take?

If every attempt fails, the windows are 15, 31, 63, 127, 255, 511 and 1023 slots, for 7 attempts. The sum is 2025 slots. At 9 microseconds each:

- Worst case backoff: `2025 x 9 = 18.2 ms`.
- Average backoff: half of that, about 9.1 ms.

This is only the *idle* waiting time. The countdown pauses while others transmit, so on a busy channel the real time is longer. Seven is the default short retry limit in Linux `net/wireless/core.c`; drivers and firmware may use other values.

### 4. A handover against two timers

A flow has a smoothed RTT of 50 ms and an RTT variation of 5 ms. A handover holds packets for 400 ms, then delivers all of them. Nothing is lost.

| | RFC 6298 | Linux default |
| --- | --- | --- |
| Formula | `SRTT + 4 x RTTVAR = 70 ms`, then raise to at least 1 s | `SRTT + max(4 x RTTVAR, 200 ms)` |
| Timeout | 1000 ms | 250 ms |
| ACK arrives at | about 450 ms | about 450 ms |
| Timeout fires? | No | Yes, wrongly |

```mermaid
sequenceDiagram
  participant S as Sender
  participant L as Radio link
  participant R as Receiver
  S->>L: Data 1..10
  Note over L: 400 ms gap, packets held
  Note over S: 250 ms: Linux timeout fires
  S->>L: Data 1 again
  L->>R: Data 1..10, then the copy of 1
  R-->>S: ACK 10
  Note over S: F-RTO: the ACK covers data never resent, so the timeout was false
```

Linux may also send a tail loss probe before the timeout. The lower timer recovers faster from real loss, and Linux depends on detecting the false alarm afterwards.

After the 450 ms sample, RFC 6298 section 2.3 updates the estimate:

- `RTTVAR = 0.75 x 5 + 0.25 x |50 - 450| = 103.75 ms`
- `SRTT = 0.875 x 50 + 0.125 x 450 = 100 ms`
- `SRTT + 4 x RTTVAR = 515 ms`

Before any floor is applied, one event has raised the timer from 70 ms to 515 ms, about seven times. It takes many normal samples to shrink again.

### 5. Late or lost?

A packet is repaired by the link and arrives 20 ms after its neighbours. The RTT is 50 ms. When does the sender give up on it, looking only at the time rules?

| Rule | Threshold | Late packet's ACK at 70 ms |
| --- | --- | --- |
| QUIC, RFC 9002 section 6.1.2: `9/8 x RTT` | 56.25 ms | Already declared lost |
| RACK, starting window: `RTT + min_RTT / 4` | 62.5 ms | Already declared lost |
| RACK, after one round with a DSACK: `RTT + 2 x min_RTT / 4` | 75 ms | Tolerated |

RACK learns. A DSACK (duplicate selective acknowledgement) tells the sender that the retransmission was not needed, and it widens the window, up to one smoothed RTT. RFC 9002 permits adaptive thresholds too, but does not require them. Both protocols also have a rule that counts packets, which can fire sooner. RACK stops using its counting rule once it has seen reordering on the connection.

### 6. The 1358-byte cellular MTU

TS 23.501 annex J adds the overhead of GTP-U inside an IPsec tunnel, with IPv6 for both outer headers:

| Part | Bytes |
| --- | --- |
| Outer IPv6 header (IPsec tunnel) | 40 |
| IPsec SPI and sequence number | 8 |
| Initialization vector | 16 |
| Inner transport IPv6 header | 40 |
| UDP header | 8 |
| GTP-U header with one extension | 16 |
| Pad length and next header | 2 |
| Integrity check value | 12 |
| **Total overhead** | **142** |

`1500 - 142 = 1358`. The encrypted part is `40 + 8 + 16 + 1358 + 2 = 1424 = 89 x 16`, so no padding is needed.

For TCP inside a 1358-byte MTU, the MSS is `1358 - 40 = 1318` over IPv4 and `1358 - 60 = 1298` over IPv6. A 1200-byte QUIC payload over IPv6 makes a packet of `1200 + 8 + 40 = 1248` bytes, which fits.

The annex goes one step further. It suggests that a user's own tunnel should still have at least the transport MTU minus 220 bytes. With 1500 that is 1280, the IPv6 minimum.

### 7. A GTP-U packet, byte by byte

A downlink packet between a UPF (192.0.2.1) and a gNB (192.0.2.2). Inside is a UDP datagram with the 5-byte payload `HELLO` for a UE at 100.64.10.20.

```text
0000  45 00 00 4d 00 07 00 00 40 11 f6 95 c0 00 02 01
0010  c0 00 02 02 c7 38 08 68 00 39 59 0d 34 ff 00 29
0020  00 00 ab cd 00 00 00 85 01 00 09 00 45 00 00 21
0030  00 01 00 00 3f 11 e3 39 c6 33 64 0a 64 40 0a 14
0040  11 51 9c 40 00 0d d6 1e 48 45 4c 4c 4f
```

| Offset | Bytes | Meaning |
| --- | --- | --- |
| 0x00 | `45 00 00 4d` ... | Outer IPv4 header, total length 0x4d = 77, protocol 17 (UDP) |
| 0x14 | `c7 38 08 68` | Source port 51000, destination port 0x0868 = 2152 |
| 0x18 | `00 39 59 0d` | UDP length 57, checksum |
| 0x1c | `34` | Binary 0011 0100: version 1, PT 1, E flag set |
| 0x1d | `ff` | Message type 255, a user packet |
| 0x1e | `00 29` | Length 41 = 4 optional bytes + 4 extension bytes + 33 inner bytes |
| 0x20 | `00 00 ab cd` | TEID |
| 0x24 | `00 00 00 85` | Sequence and N-PDU unused, next extension 0x85 = PDU Session Container |
| 0x28 | `01 00 09 00` | Extension length 1 x 4 bytes, downlink type, QoS flow 9, no more extensions |
| 0x2c | `45 00 00 21` ... | Inner IPv4 header, total length 33, from 198.51.100.10 to 100.64.10.20 |
| 0x40 | `11 51 9c 40 00 0d d6 1e` | Inner UDP: source port 4433, destination port 40000, length 13, checksum |
| 0x48 | `48 45 4c 4c 4f` | `HELLO` |

The GTP-U part is 8 + 4 + 4 = 16 bytes, which is the 16 in example 6. Total check: `20 + 8 + 16 + 33 = 77`.

### 8. An 802.11 header, byte by byte

A protected QoS data frame from a station to an AP, header only:

```text
88 41 2c 00 02 00 00 00 00 0a 02 00 00 00 00 0b
02 00 00 00 00 0c 30 12 06 00
```

| Bytes | Decode |
| --- | --- |
| `88 41` | Little-endian 0x4188. Mask 0x000c gives 0x0008, data. Mask 0x00f0 gives 0x0080, QoS data. 0x0100 is to DS, 0x4000 is protected |
| `2c 00` | Duration 44 microseconds |
| `02 00 00 00 00 0a` | Address 1: the AP (BSSID) |
| `02 00 00 00 00 0b` | Address 2: the station, also the source |
| `02 00 00 00 00 0c` | Address 3: the final destination, for example the router |
| `30 12` | Little-endian 0x1230: fragment 0, sequence number 0x123 = 291 |
| `06 00` | Traffic identifier 6, which maps to the voice category |

## Design lessons

1. **Repair loss close to where it happens, but bound the effort.** Decision: the link retransmits, and gives up after a limit. Trade-off: less loss for more jitter. Evidence: RFC 3366 section 2 and RFC 3819 section 8.1. If your protocol runs over links it controls, choose the limit from the end-to-end timer, not from the link's own view.

2. **Let traffic say how long it is worth keeping.** Decision: cellular offers acknowledged and unacknowledged modes, per-flow error targets and a discard timer. Trade-off: more signalling and more classes to manage. Evidence: 5QI 1 accepts 10^-2 loss, while 5QI 9 asks for 10^-6 (TS 23.501 table 5.7.4-1). A message with a deadline should be dropped at the sender once it is too late, not delivered uselessly.

3. **Measure reordering tolerance in time, not in packets.** Decision: RACK waits for a time window. Trade-off: a slightly later response to real loss. Evidence: RFC 8985 section 3.3.1 names wireless retransmission as a cause of reordering whose packet distance is highly variable, but whose duration is usually within one RTT. RFC 9331 section 4.3 recommends the same for L4S senders.

4. **Make timeouts reversible.** Decision: detect afterwards that a timeout was false, and undo the reaction. Trade-off: extra state, and an ACK format that can tell the original from the copy. Evidence: RFC 5682 section 1 lists handover delay spikes and persistent links as causes. If every transmission has its own number, as in QUIC, the ambiguity disappears.

5. **Name the session, not the location.** Decision: a GTP-U receiver finds the tunnel by TEID and ignores the source address. QUIC uses connection IDs in the same way. Trade-off: the identifier must be protected, or it becomes a way to hijack or track sessions. Evidence: TS 29.281 clause 5.1 (receiver assigns the TEID, non-predictably on some interfaces), RFC 9000 section 9.5 (use a new ID on a new path).

6. **After a path change, forget what you learned.** Decision: QUIC resets congestion control and RTT estimates on migration, unless only the port changed. Trade-off: a slow restart for safety. Evidence: RFC 9000 section 9.4. A handover inside one operator is *not* visible as an address change, so estimates must also adapt quickly without a signal.

7. **Send an explicit end marker when you switch paths.** Decision: the old path carries a "nothing more follows" message. Trade-off: one more message, which can itself be lost, so a timer is still needed as a fallback. Evidence: TS 23.501 clause 5.8.2.9.

8. **Send in batches, and then be quiet.** Decision: group small messages where latency allows. Trade-off: added delay against fewer channel accesses, fewer grants and longer sleep. Evidence: example 2 for Wi-Fi. For keepalives, RFC 8085 section 3.5 says no more often than every 15 seconds, and longer when possible. RFC 9308 section 3.2 discusses 30 seconds for the public Internet and warns about power use below that.

9. **Do not build on multicast for the critical path.** Decision: use multicast to discover, then unicast to work. Trade-off: more state per peer. Evidence: RFC 9119 sections 3.1 and 4.6. If you must use multicast, add your own loss recovery, such as repetition or FEC, and expect sleeping receivers.

10. **Assume a path MTU below 1500, and start low.** Decision: begin at a size that fits 1280-byte packets, and probe upwards. Trade-off: some header overhead at first. Evidence: annex J of TS 23.501, and the 1200-byte minimum datagram in RFC 9000 section 14.

11. **Accept congestion signals that are not loss or delay.** Decision: support ECN feedback. Trade-off: it needs support in the network and in the receiver. Evidence: 5G specifies ECN marking for L4S at the gNB or the UPF, per QoS flow (TS 23.501 clause 5.37.3). It is optional ("may be supported"), so do not depend on it. L4S is covered in [[21 - Queues, Scheduling and QoS]].

12. **Keep transport streams independent, but expect shared stalls.** Decision: independent streams avoid blocking caused by your own retransmissions. Trade-off: they cannot avoid blocking in a link reorder buffer below you. Evidence: the 100 ms release timeout in mac80211 and the `t-Reordering` range in TS 38.331.

**Rule of thumb** for a new protocol: test it with 1% random loss, a 500 ms total freeze, a tenfold drop in rate, an address change in mid-transfer, and a 1280-byte path. These five cover most of this file. They can be emulated on one machine; see [[46 - Measuring and Debugging Networks]].

## Failure modes

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Ping to an idle phone or laptop varies from a few ms to hundreds | Power save: the AP or cell holds the packet until the device wakes | Test with steady traffic to compare. Do not judge the path by isolated pings. Disable power save only if the latency matters more than battery |
| Good signal, poor throughput, many retries | Contention or interference on the channel | Change channel or band, reduce channel width, add wired backhaul |
| One slow client makes everyone slow | Airtime is not shared fairly | Use an AP with airtime fairness; disable the lowest rates where clients allow it |
| Discovery (mDNS, Neighbor Discovery, DHCP) fails now and then on Wi-Fi only | Unacknowledged low-rate multicast, or multicast filtering | Proxy ARP and Neighbor Discovery on the AP, multicast-to-unicast conversion, retries in the protocol |
| Small requests work, large transfers hang on cellular | Path MTU smaller than assumed, with ICMP blocked | Honour the advertised MTU, use packetization-layer discovery, clamp MSS on tunnels |
| A VPN works on Wi-Fi but not on cellular | Tunnel overhead on top of a reduced MTU | Lower the tunnel MTU; 1280 is the usual safe floor for IPv6 inside |
| Connections die after a period of silence on cellular | NAT or firewall state expired | Resume quickly, or keep alive at a sensible interval |
| All connections break when leaving the house | Address change from Wi-Fi to cellular | A transport with migration (QUIC) or multiple paths (Multipath TCP), or fast application-level reconnect |
| Retransmissions rise during movement, but the data was not lost | Spurious timeouts from delay spikes | Check F-RTO and RACK are enabled; compare spurious and total timeouts |
| A Linux bridge with a Wi-Fi client port passes no guest traffic | Three-address frames cannot carry foreign source addresses | Route or use NAT, or use four-address mode on both ends |

## Debugging

Start by separating the radio hop from the rest of the path. Measure to the first router and to the server at the same time. If both show the same jitter, the first hop is the source.

**Wi-Fi link state on Linux.** `iw dev wlan0 link` and `iw dev wlan0 station dump` show signal, bit rates, and the retry and failure counts that the kernel reports as `NL80211_STA_INFO_TX_RETRIES` and `NL80211_STA_INFO_TX_FAILED`. A high retry count with few failures means the link is hiding loss as delay. A rising failure count means loss is reaching IP. `iw dev wlan0 get power_save` shows the power save setting.

**What a capture shows.** A normal capture on a Wi-Fi interface shows Ethernet-style frames, after the driver has converted them. Retries, ACKs, beacons and aggregation are invisible. Seeing them needs a separate interface in monitor mode, and the payload is still encrypted. On cellular, the host sees only IP packets.

**Transport counters.** `nstat -az` shows these (names from `net/ipv4/proc.c`):

| Counter | What a rise suggests |
| --- | --- |
| `TcpExtTCPSpuriousRTOs` | Timeouts that F-RTO judged false: delay spikes |
| `TcpExtTCPTimeouts` | All retransmission timeouts, for comparison |
| `TcpExtTCPDSACKRecv` | The peer received duplicates, so some retransmissions were unnecessary |
| `TcpExtTCPSACKReorder` | Reordering detected from selective acknowledgements |

**Relevant settings.** These are the kernel defaults documented in `ip-sysctl.rst`, except that `accept_ra_mtu` follows `accept_ra`:

```properties
net.ipv4.tcp_frto = 2
net.ipv4.tcp_early_retrans = 3
net.ipv4.tcp_rto_min_us = 200000
net.ipv4.tcp_reordering = 3
net.ipv6.conf.all.accept_ra_mtu = 1
```

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
| --- | --- | --- | --- |
| Minimum retransmission timeout | RFC 6298 section 2.4: round up to 1 second (SHOULD) | Linux uses 200 ms by default (`tcp_rto_min_us`, `TCP_RTO_MIN`) | Linux repairs real loss sooner but has more false timeouts on delay spikes, so it relies on F-RTO |
| Lower-effort traffic on Wi-Fi | RFC 8622 section 11 updates RFC 8325: map the LE codepoint (DSCP 1) to user priority 1, background | Linux `cfg80211_classify8021d()` has no case for DSCP 1. It uses the top three bits, giving priority 0, best effort, unless the AP supplies a QoS map | Traffic marked LE does not yield on Wi-Fi as intended |
| Non-queue-building traffic on Wi-Fi | RFC 9956 section 7.3: give DSCP 45 a separate queue in best effort (priority 0, SHOULD); priority 3, also best effort, if a separate queue is not possible (MAY). Section 7.3.1 describes existing equipment whose default mapping puts it in priority 5 (video) | Linux has no case for DSCP 45, so the top three bits give priority 5 | This is the existing-equipment behaviour of section 7.3.1, not the mapping section 7.3 asks for. The traffic gets a separate queue, but shorter channel waits than best effort |
| GTP-U source port | TS 29.281 clause 4.4.2.0: set the UDP source port (or the IPv6 flow label) dynamically, to help load balancing (should) | The Linux `gtp` driver sends from port 2152 to port 2152 | All tunnels between two endpoints may hash to one path in the operator's network |
| IPv6 in GTP-U | TS 29.281 clause 4.2.3: outer IPv6 should be supported | `gtp.rst` says the module supports IPv6 neither inside nor outside, but v7.4 `drivers/net/gtp.c` has code for both | The document is out of date; trust the code |
| GTP-U port number | TS 29.281 clause 4.4.2: 2152 | `gtp.rst` says 2151 in one place and 2152 in another; `include/net/gtp.h` uses 2152 | A typing error in the document. Use 2152 |
| Meaning of the DTIM period | RFC 9119 section 4.3 (informational) describes a DTIM of 3 as a multicast "every 3 packets" | `hostapd.conf` defines it as the number of *beacons* between DTIMs | Calculate with beacons, as in this file |
| Time threshold for loss | RFC 8985 (TCP): RTT plus an adaptive window from min_RTT/4. RFC 9002 (QUIC): 9/8 of RTT | Two standards, different on purpose; RFC 9002 notes the difference | QUIC starts less tolerant of link-layer reordering than TCP with RACK |

## Checklist

- [ ] Loss detection tolerates reordering by time, and the tolerance adapts.
- [ ] A false timeout can be detected and undone.
- [ ] RTT estimates are not trusted after a long silence.
- [ ] Sessions survive an address or port change, with the new path validated.
- [ ] Congestion state is reset after a real path change.
- [ ] Packets fit a 1280-byte path at the start, and larger sizes are probed.
- [ ] Keepalives are off by default, or no more frequent than needed.
- [ ] Small messages are grouped where the latency budget allows.
- [ ] Nothing critical depends on a single multicast packet.
- [ ] Messages can expire at the sender.
- [ ] Priority marks are treated as hints, never as guarantees.
- [ ] The design was tested with freezes and rate drops, not only with random loss.

## Try it yourself

1. Emulate a handover: between two network namespaces, freeze all traffic for 400 ms during a bulk TCP transfer. Goal: see whether the timeout fires falsely. Observe the spurious timeout counter and the smoothed RTT before and after.
2. Emulate link-layer repair: delay about 1% of packets by 20 ms on a 50 ms path, so that they arrive out of order. Goal: watch TCP learn to tolerate this. Observe reordering and DSACK counters over time.
3. On a Wi-Fi laptop, compare pings sent once per second with pings sent every 20 ms to your own router. Goal: see the effect of power save and wake-up. Observe the spread, not only the average.

## Sources

IEEE 802.11 text is not cited directly, because it was not read for this file. 802.11 behaviour is taken from RFCs that restate it (RFC 8325, RFC 9119), and from Linux and hostap constants and comments.

RFCs:

- RFC 3366, Advice to link designers on link Automatic Repeat reQuest (ARQ) (BCP 62)
- RFC 3819, Advice for Internet Subnetwork Designers (BCP 89, updated by RFC 9599)
- RFC 4944, Transmission of IPv6 Packets over IEEE 802.15.4 Networks; RFC 6282, Compression Format for IPv6 Datagrams over IEEE 802.15.4-Based Networks
- RFC 5682, Forward RTO-Recovery (F-RTO)
- RFC 6298, Computing TCP's Retransmission Timer
- RFC 6459, IPv6 in 3rd Generation Partnership Project (3GPP) Evolved Packet System (EPS)
- RFC 6598, IANA-Reserved IPv4 Prefix for Shared Address Space; RFC 6888, Common Requirements for Carrier-Grade NATs (CGNs)
- RFC 7668, IPv6 over BLUETOOTH(R) Low Energy
- RFC 8085, UDP Usage Guidelines
- RFC 8325, Mapping Diffserv to IEEE 802.11 (updated by RFC 8622 and RFC 9956)
- RFC 8376, Low-Power Wide Area Network (LPWAN) Overview; RFC 8724, SCHC: Generic Framework for Static Context Header Compression and Fragmentation
- RFC 8622, A Lower-Effort Per-Hop Behavior (LE PHB); RFC 9956, A Non-Queue-Building Per-Hop Behavior (NQB PHB)
- RFC 8985, The RACK-TLP Loss Detection Algorithm for TCP
- RFC 9000, QUIC; RFC 9002, QUIC Loss Detection and Congestion Control; RFC 9308, Applicability of the QUIC Transport Protocol
- RFC 9119, Multicast Considerations over IEEE 802 Wireless Media
- RFC 9330, L4S architecture; RFC 9331, the ECN protocol for L4S
- RFC 9724 and RFC 9797, on randomized and changing MAC addresses

3GPP Release 19, as published by ETSI (read 2026-12-24):

- TS 23.501 v19.9.0, System architecture for the 5G System: clauses 5.6.9.2, 5.6.10.4, 5.7.3.4, 5.7.4, 5.8.2.9, 5.37.3 and annex J
- TS 29.281 v19.2.0, GTPv1-U: clauses 4.2, 4.4.2 and 5
- TS 38.300 v19.4.0, NR and NG-RAN overall description: clauses 5.1, 6, 9.2.3, 10, 11 and 16.16
- TS 38.321 v19.4.0 (MAC), TS 38.322 v19.3.0 (RLC), TS 38.323 v19.1.0 (PDCP), TS 38.331 v19.4.0 (RRC), TS 38.415 v19.1.0 (PDU session user plane protocol)
- TS 36.300 v19.2.0, E-UTRAN overall description (4G bearers)

Software:

- Linux v7.4 `include/linux/ieee80211.h`, `include/linux/ieee80211-ht.h`, `include/net/cfg80211.h`, `net/mac80211/` (`rx.c`, `tx.c`, `main.c`, `util.c`, `rc80211_minstrel_ht.c`), `net/wireless/util.c`, `net/wireless/core.c`, `net/wireless/Kconfig`
- Linux v7.4 `drivers/net/gtp.c`, `include/net/gtp.h`, `Documentation/networking/gtp.rst`, `Documentation/networking/ip-sysctl.rst`, `include/net/tcp.h`, `net/ipv4/tcp_input.c`, `net/ipv4/proc.c`
- hostapd 2.12.2 `hostapd.conf` and wpa_supplicant 2.12.2 `wpa_supplicant.conf`, from w1.fi

Paper (measurement only): T. Høiland-Jørgensen, M. Kazior, D. Täht, P. Hurtig, A. Brunstrom, "Ending the Anomaly: Achieving Low Latency and Airtime Fairness in WiFi", 2017, arXiv 1703.00064 (abstract read).

## Self-check questions

1. A radio link loses 1% of its frames, yet TCP across it sees almost no loss. Where did the loss go, and what does TCP see instead?
2. Why does an 802.11 data frame need more than two addresses?
3. Why does raising the radio bit rate alone not raise Wi-Fi throughput in proportion?
4. Give three reasons why a multicast packet on Wi-Fi is worse off than a unicast one.
5. A phone keeps its IP address while moving between cells. What makes this possible, and which identifier finds the session at the gateway?
6. Where does the 1358-byte MTU come from, and is it a limit of the radio?
7. Why is a time-based reordering window better suited to wireless paths than a count of three later packets?
8. Your server pings a phone once a minute and sees 300 ms. During a download, the same phone shows 40 ms. What is a likely explanation?

> [!success]- Answers
> 1. The link retransmitted the lost frames. TCP sees extra delay and jitter for the repaired packets, and possibly short stalls while later packets wait in a reorder buffer.
> 2. It must name the two ends of this radio hop as well as the original source and final destination of the layer 2 journey. The AP is a middle point, so up to four different addresses exist.
> 3. Each channel access has a fixed cost in time (interframe space, backoff, acknowledgement). A faster rate shortens only the data part. Aggregation spreads the fixed cost over many packets.
> 4. It is not acknowledged, so it is not retransmitted. It is sent at a low rate that all receivers can decode, so it takes more airtime. If any station sleeps, it is held until the next DTIM beacon.
> 5. The gateway that anchors the session stays the same, and only the outer tunnel towards the base station changes. The receiver of a tunnel finds the session by the TEID, not by the sender's address.
> 6. From tunnel overhead between the base station and the core: 142 bytes for GTP-U inside IPsec over IPv6, taken from 1500. It is not a radio limit, since the radio layers split packets as needed.
> 7. Link repair can delay one packet while many others pass, so the count is highly variable and grows with speed. The delay itself is usually shorter than one round trip.
> 8. The phone is asleep or in an idle state between pings, so each ping waits for a wake-up or for paging and a radio connection. During a download the radio stays active.

**Next:** [[07 - Link-Layer Security]]
