#networking #haulpass #protocol-design #nat-traversal

A design note for a new transport protocol for haulpass: two machines find each other, punch through NAT and CGNAT without a server in the data path, and move files as fast as the link allows, with encryption as a switch and tamper-protection always on. It lays out every option at every layer with pros, cons and trade-offs, so that the choices can be made one at a time.

How to use this note:

- Sections 1 and 2 state the problem, the fixed points and what the speed figures do and do not say.
- Section 3 is the mental model: where transfer time goes, and the five separate decisions the protocol is made of.
- Sections 4 to 8 are the options, one layer per section: transport, data-plane details, protection, reachability and rendezvous, first trust.
- Section 9 puts the layers together into three complete candidate designs.
- Section 10 is a recommendation. It is a proposal, not a recorded decision.
- Sections 11 to 14 are the decision status, risks, the measurement plan and references.

Written on 2026-12-26 from general knowledge of the protocols named. Nothing here was measured on the lab, and the references in section 14 were not re-checked on that day. Figures that would need measuring are left out on purpose.

## Table of contents

- [1. The problem and the fixed points](#1.%20The%20problem%20and%20the%20fixed%20points)
- [2. What the speed figures say](#2.%20What%20the%20speed%20figures%20say)
- [3. The mental model](#3.%20The%20mental%20model)
- [4. Transport: what carries the bytes](#4.%20Transport:%20what%20carries%20the%20bytes)
- [5. Data-plane details of an own datagram protocol](#5.%20Data-plane%20details%20of%20an%20own%20datagram%20protocol)
- [6. Protection: handshake, encryption and integrity](#6.%20Protection:%20handshake,%20encryption%20and%20integrity)
- [7. Reachability and rendezvous on IPv4](#7.%20Reachability%20and%20rendezvous%20on%20IPv4)
- [8. First trust between two machines](#8.%20First%20trust%20between%20two%20machines)
- [9. Three complete candidate designs](#9.%20Three%20complete%20candidate%20designs)
- [10. Recommendation](#10.%20Recommendation)
- [11. Decision status](#11.%20Decision%20status)
- [12. Risks and open questions](#12.%20Risks%20and%20open%20questions)
- [13. Measurement plan](#13.%20Measurement%20plan)
- [14. References](#14.%20References)

## 1. The problem and the fixed points

haulpass v1 sends over several parallel SSH connections. That has two costs. The first is speed: a haul over Wi-Fi on the home network runs at about 6 Mbit/s. The second is reachability: SSH needs the target to be addressable, so from outside the house every haul first needs the Cloudflare One VPN.

The goal is a protocol of our own that removes both: try the target's known address, and if haulpass does not answer there, traverse the NATs and build a direct link with parallel transfer.

Fixed points (recorded as decision 37 in the haulpass `decision.md`):

| Point | What was fixed |
|---|---|
| Order of work | The protocol is designed on its own first. Its fit into haulpass comes afterwards. |
| Speed | As fast as possible with the least overhead on each platform. Uneven results across Linux, macOS and Windows are accepted. No target figure. |
| Data path | No server between the two machines. |
| Coordinator | Allowed for the handshake if the design needs one. It can run on the home Kubernetes cluster behind a Cloudflare Tunnel. |
| Network | IPv4 only. Home is behind CGNAT. Port forwarding is ruled out. |
| Listening side | An always-running haulpass with an open port on the target is accepted. |
| Exposure | The protocol must not open either machine to attack. |
| Encryption | A switch per transfer. With it off, data may be readable on the path but must not be alterable. |
| Reuse | Existing building blocks are used where they exist. Only what is missing is designed new. |
| Fallback | SSH stays. |

## 2. What the speed figures say

| Path | Figure | Source |
|---|---|---|
| Loopback SSH, 1 stream | 44 MiB/s | haulpass `pad.md` P33 |
| Loopback SSH, 8 streams | 122 MiB/s | haulpass `pad.md` P33 |
| LAN, parallel sessions | about 100 Mbit/s | remembered, not measured |
| Wi-Fi, same network | about 6 Mbit/s (unit not certain) | remembered, not measured |
| Cloudflare One VPN | slow, figure forgotten | remembered |

The loopback figures show that SSH itself, cipher included, moves roughly ten times what the LAN figure shows. So the LAN and Wi-Fi figures are not SSH's ceiling. A flat 100 Mbit/s is the signature of a 100 Mbit Ethernet link somewhere on the path (a port, a cable with a broken pair, a switch). 6 Mbit/s on Wi-Fi points at the radio link: distance, a crowded channel, an old standard, or a client roaming between bands.

A protocol cannot go faster than the link. What it can change:

- **Reachability.** No VPN when outside. This is a functional gain and does not depend on any measurement.
- **Behaviour under loss.** Wi-Fi and mobile links drop packets for reasons that are not congestion. Classic TCP congestion control treats every loss as congestion and slows down. A transport that paces by measured bandwidth holds its rate.
- **Waiting.** Today each stream sends a 16 MiB chunk and waits for the reply before the next (`pad.md`, pipelining was left "to revisit"). On a path with a long round trip that idle time adds up.
- **Head-of-line blocking.** In a TCP stream one lost packet stalls everything behind it until the retransmission arrives.

Which of these matters is a measurement question. Section 13 has the commands.

## 3. The mental model

### Where transfer time goes

| Cost | What it is | Who can reduce it |
|---|---|---|
| The link | Bandwidth, loss and round-trip time of the path | Nobody. It is the ceiling. |
| Congestion control | How close to the ceiling the sender dares to go, and how it reacts to loss | The transport |
| Recovery | Time lost when a packet is dropped | The transport |
| Protocol waits | Round trips spent waiting for replies | The framing |
| Per-byte work | Encryption, authentication, hashing, compression | The protection layer |
| Per-packet work | System calls and copies for each packet | OS-specific fast paths |
| Disk | Reading the source, writing the target | Outside the protocol, but the protocol must not overrun it |

"Least overhead" therefore means different things at different speeds. At 6 to 100 Mbit/s the per-byte and per-packet costs are invisible and congestion behaviour is everything. At 1 Gbit/s and above the per-packet cost of UDP in user space becomes the limit, and kernel TCP is hard to beat.

### Five separate decisions

The protocol is not one design. It is five layers that can be chosen almost independently:

1. **Transport.** What carries bytes once two machines can exchange packets (section 4, details in 5).
2. **Protection.** How the two ends prove who they are, and what is done to each packet (section 6).
3. **Reachability.** How packets get from one machine to the other through NAT (section 7).
4. **Rendezvous.** Who tells each machine the other's current address (section 7).
5. **First trust.** How two machines get each other's keys the very first time (section 8).

One constraint links them: NAT traversal works reliably only over UDP, so whatever is chosen in 1 must run over UDP at least on traversed paths.

## 4. Transport: what carries the bytes

### 4.1 Kernel TCP, several connections

What haulpass has now, minus SSH: plain TCP sockets, one per stream.

| Pros | Cons |
|---|---|
| The fastest path on a clean link: the kernel does segmentation, checksums and acknowledgements, and network cards offload much of it. | Does not traverse CGNAT. TCP hole punching (simultaneous open) exists but fails on many NATs. |
| Loss recovery and congestion control are done and tuned. | A lost packet stalls its stream. Several connections soften this but do not remove it. |
| Unencrypted data can go from file to socket without passing through user space (`sendfile`, `splice`). | Congestion control is the OS's choice. The sender can pick it on Linux; not portably. |
| Works everywhere. | Useful only when the target's address answers directly. |

### 4.2 QUIC with streams

QUIC (RFC 9000) is a reliable, multiplexed transport over UDP, with mature libraries in Go, Rust and C.

| Pros | Cons |
|---|---|
| Loss recovery, congestion control, path MTU discovery and connection migration are written and proven. | Encryption is mandatory (RFC 9001). There is no null cipher, so the "off" switch cannot exist. |
| Runs over UDP, so it can be hole-punched. | Streams are ordered. haulpass chunks name their own file and offset and do not need ordering, so that work is wasted, and a lost packet still stalls its stream. |
| Many streams on one connection, no blocking between streams. | User-space UDP: per-packet cost is higher than kernel TCP. It shows at gigabit speeds. |
| Authentication comes with it (TLS 1.3, certificates or pinned keys). | Congestion control and packet layout are the library's. Tuning for bulk transfer means working against it or forking it. |
| Least work by a wide margin. | |

### 4.3 QUIC datagrams with own reliability

QUIC has an unreliable datagram extension (RFC 9221). The idea: use QUIC for the handshake and control messages, and send file data as datagrams with our own retransmission.

| Pros | Cons |
|---|---|
| No ordering, no head-of-line blocking for data. | Still always encrypted. |
| Handshake, keys and control channel come for free. | Datagrams remain under the library's congestion control, so the sending rate is still not ours. |
| | We write retransmission anyway, and gain little over 4.5 except the handshake. |

### 4.4 An existing UDP bulk protocol

| Protocol | What it is | Fit |
|---|---|---|
| UDT | Reliable UDP transport built for bulk data on fast long links. Its own congestion control. SRT (video) descends from it. | Proven idea, but the reference implementation is C++ and largely unmaintained. No authentication of its own. |
| Tsunami UDP | TCP control channel, UDP data at a fixed rate, the receiver lists missing blocks. | Very simple and fast on clean paths. No congestion control at all, which is unsafe on shared links. Needs a TCP channel, so no NAT traversal as designed. |
| Aspera FASP | Commercial rate-based UDP transfer. | Proprietary. Useful only as proof that the approach works. |
| KCP | A reliable-UDP layer that trades bandwidth for low latency. | Built for games and tunnels, not bulk throughput. |
| SCTP over UDP | Message-oriented, multi-stream transport (RFC 6951). WebRTC data channels use it. | Capable, but user-space implementations are slow for bulk data. |

| Pros | Cons |
|---|---|
| Someone else's design work. | None meets all fixed points: authentication, optional encryption and NAT traversal would all have to be added around it. |
| | The good ones are not in Go or not maintained. |

Their ideas are worth taking. The code is not.

### 4.5 An own datagram protocol for bulk data

Every data packet carries a file id and an offset. The receiver checks the packet and writes the payload straight to that offset in the part file. There are no streams and no ordering. The receiver reports what it has, the sender resends what is missing.

| Pros | Cons |
|---|---|
| Fits haulpass exactly: chunks are already addressed by file and offset, and part files already accept writes at any offset. | Loss recovery and congestion control are ours to write. This is the hard part of any transport, and mistakes show up only on bad networks. |
| A lost packet delays only itself. Nothing stalls. | A sender that paces badly can flood the home network or be unfair to other traffic. |
| Encryption can be a switch (section 6). | A new protocol facing the internet needs a careful security design and review. |
| The sending rate is ours: it can be paced to the measured bandwidth and capped by the user's limit exactly. | Fast UDP needs a different fast path on each OS (section 5.6), so speed will be uneven. That was accepted. |
| Lowest overhead per byte and per round trip. | The most work of all options. |
| "Parallel streams" stop being a setting. One flow uses the whole path. | |

### 4.6 Hybrid: own datagram protocol, plus TCP when the address answers

Use 4.5 on traversed paths and 4.1 when the target is directly reachable. The haulpass protocol already assumes only "a set of reliable byte streams", so the TCP leg is close to what exists.

| Pros | Cons |
|---|---|
| Each path gets its fastest transport. | Two transports to build, secure and test. |
| The TCP leg is a small step from today's code. | Two sets of behaviour to explain when something is slow. |
| | Whether TCP really beats the datagram protocol on the LAN is unknown until measured. |

### 4.7 Side by side

| | TCP | QUIC streams | QUIC datagrams | Own datagram | Hybrid |
|---|---|---|---|---|---|
| Traverses CGNAT | no | yes | yes | yes | yes |
| Encryption can be off | yes | no | no | yes | yes |
| Stall on a lost packet | per stream | per stream | none | none | depends on leg |
| Rate control is ours | no | no | no | yes | on the UDP leg |
| Clean gigabit LAN | best | fair | fair | fair to good, per OS | best |
| Lossy Wi-Fi or mobile | weakest | good | good | best, if done well | best, if done well |
| Work | least | little | medium | most | most plus a little |

## 5. Data-plane details of an own datagram protocol

These choices exist only if 4.5 or 4.6 is taken. Each is its own small decision.

### 5.1 Packet layout

A data packet needs: a connection id (so the receiver finds the session without trusting the source address, which lets a session survive an address change), a packet number (unique, never reused, also the nonce for protection), a file id, an offset, and the payload. Control packets (acknowledgements, file open and close, rate reports) share the header and differ by type.

| Choice | Options | Note |
|---|---|---|
| Control messages | Same UDP flow, own reliable sub-channel; or a separate TCP or QUIC connection | A separate TCP channel is simpler but will not traverse CGNAT. Same flow is the consistent choice. |
| Header encoding | Fixed binary layout; or protobuf as in the current wire format | Fixed is cheaper per packet and can be authenticated in place. Protobuf suits the rare control messages. |

### 5.2 Telling the sender what arrived

| Option | How | Pros | Cons |
|---|---|---|---|
| Acknowledged ranges of packet numbers | As QUIC does: "I have 1 to 500, 502 to 900" | Well understood; gives the timing samples congestion control needs | Retransmitted data gets a new packet number, so the sender keeps a map from packet number to file and offset |
| Missing list (NACK) | The receiver reports only gaps | Almost no traffic on a clean link | A lost report is itself a problem; no timing samples |
| Bitmap per chunk | For each chunk, a bitmap of received blocks | Matches how haulpass already resumes; state is tiny and exact | Coarser timing; needs ranges or samples as well for congestion control |

A common combination is ranges for timing and loss detection, with the per-chunk state as the source of truth for what to resend.

### 5.3 Congestion control

The component that decides the speed on a real link.

| Option | How | Pros | Cons |
|---|---|---|---|
| Fixed rate | Send at the rate the user sets | Trivial; perfect on a link you own | Floods anything slower than the setting. Not safe as a default. |
| Loss-based (CUBIC, RFC 9438) | Raise the rate until packets drop, then cut | Standard, fair to TCP | Random loss on Wi-Fi reads as congestion, which is the weakness being escaped |
| Model-based (BBR) | Measure delivery rate and minimum round trip, pace at the measured bandwidth | Holds its rate through random loss; keeps queues short | Complex; the algorithm has had three versions and fairness issues; needs careful pacing |
| Delay-based (LEDBAT, RFC 6817) | Back off when the round trip rises | Yields to everything else, a good "background" mode | Loses to any other traffic by design |

The fixed point "reuse what exists" applies to the algorithm: BBR and CUBIC are published and can be implemented from their documents rather than invented.

A user bandwidth limit becomes simple under any of them: it is a cap on the pacing rate.

### 5.4 Packet size

A packet larger than the path's MTU is fragmented or dropped, and fragments rarely survive NAT. Options: a conservative fixed size (about 1200 bytes of UDP payload, the floor QUIC assumes), or probing upwards to find the real path MTU (RFC 8899). Fixed is safe and costs some per-packet overhead; probing gains about a fifth on a plain 1500-byte path and matters more on LANs with jumbo frames. VPNs and tunnels lower the usable size, which is why a fixed 1472 is not safe.

### 5.5 Forward error correction

Send repair packets so that some losses are healed without a round trip. It helps on paths with a long round trip and steady random loss. It costs bandwidth all the time. For a file transfer, where a late packet costs nothing but time, retransmission is nearly always the better trade. Best left out of the first design and revisited with measurements.

### 5.6 Per-packet cost on each OS

At about 1200 bytes a packet, a gigabit is on the order of a hundred thousand packets a second. One system call per packet is the main cost.

| OS | Fast path | State |
|---|---|---|
| Linux | `sendmmsg` and `recvmmsg` send and receive many packets per call. UDP segmentation offload (GSO, kernel 4.18 and later) hands the kernel one large buffer to split; receive offload (GRO, 5.0 and later) does the reverse. | The best supported. |
| Windows | Send and receive offloads for UDP exist in recent versions. | Less used, less documented. |
| macOS | No public equivalent of segmentation offload. | The slowest of the three for UDP. |

Several sockets and several cores are a further step. This is where "uneven across platforms" will show.

### 5.7 Flow control

The network can be faster than the target's disk. The receiver must be able to say "slow down" before its memory fills. Options: a receive window in bytes (as TCP and QUIC do), or a rate report the sender adds to its pacing. With direct writes at offsets the buffer is small, so a simple window suffices.

### 5.8 Zero copy

With encryption off and compression off, TCP can move file data to the socket without it entering user space. A datagram protocol cannot do the same in a portable way, and any integrity pass has to read the bytes anyway. This is the one place where the TCP leg of the hybrid has a structural advantage, and it only matters at multi-gigabit speeds.

## 6. Protection: handshake, encryption and integrity

Two questions that are often mixed up. Authentication: is the other end who it claims to be. Packet protection: what is done to each packet afterwards. Authentication is never optional, since an open port that takes files from anyone is the exposure the fixed points forbid. Only packet protection has a switch.

### 6.1 The handshake

Both machines hold a long-term key pair. The handshake proves possession of the private keys and derives fresh session keys.

| Option | What it is | Pros | Cons |
|---|---|---|---|
| Noise framework, IK or KK pattern | A published framework for building handshakes from Diffie-Hellman operations. WireGuard is built on Noise IK. | Small, fits in one round trip, well analysed, has Go libraries. Both sides already know each other's key, which these patterns assume. | We choose the pattern and bind it to our packets ourselves. |
| Noise XX | The pattern where keys are exchanged during the handshake | Works before the keys are known | Needs a separate check of the key afterwards. Not needed once machines are paired. |
| TLS 1.3 with pinned keys | The handshake QUIC uses | Ubiquitous; comes with QUIC | Heavy for this use; certificates to generate and pin; ties the design to a TLS record or QUIC layer |
| Session key handed over SSH each time | Open SSH, agree a key, then switch to UDP | No long-term keys of our own | Needs SSH reachability for every haul, which is the VPN problem again |

### 6.2 What is done to each packet

| Option | What | Pros | Cons |
|---|---|---|---|
| A. Encrypt and authenticate everything, always | One authenticated cipher (AEAD) on every packet | One code path; nothing to get wrong; with hardware AES the cost is small next to the other costs in section 3 | No switch. Contradicts the fixed point. |
| B. Switch between AEAD and a tag on every packet | Off mode computes only an authentication tag over each whole packet | A forged or altered packet is dropped on arrival; nothing bad reaches the disk | The tag still passes over every byte, so off saves only part of the work |
| C. Switch between AEAD and "header tag plus keyed chunk hash" | Off mode authenticates only each packet's header. The payload is covered by a keyed hash of the whole chunk, checked when the chunk is complete. | The chunk hash can replace haulpass's existing chunk checksum, so off mode adds no pass over the data. The only option where off is a real saving. | An altered payload is detected at the end of the chunk, which is discarded and resent. An attacker on the path can force resends (but can also just drop packets, so this gives them nothing new). |
| D. Nothing when off | Plain packets | Fastest | Alterable. Ruled out by the fixed point. |

Notes on C. The hash must be a keyed cryptographic one (keyed BLAKE3 or an HMAC). xxh3, one of haulpass's ledger hashes, is not cryptographic and cannot serve here. And the saving exists only if this hash takes the place of the current per-chunk checksum instead of being added beside it.

### 6.3 Which cipher

AES-GCM is fastest where the CPU has AES instructions (nearly every x86 and recent ARM machine). ChaCha20-Poly1305 (RFC 8439) is faster where it does not, and is constant-time in plain software. Options: fix one, or negotiate at the handshake with a preference based on the CPUs. Negotiating two is cheap and well trodden.

### 6.4 Not exposing the machines

A listening UDP port on the internet side of a punched hole needs these properties:

| Property | Meaning | Prior art |
|---|---|---|
| Silence to strangers | A packet that does not prove knowledge of the listener's public key gets no reply at all. A port scan sees nothing. | WireGuard's first-message check |
| No amplification | Never answer an unproven address with more bytes than it sent | QUIC's limit of three times |
| Cheap rejection | Dropping a bad packet must cost far less than making it. A cookie exchange under load keeps handshake floods from burning CPU. | WireGuard's cookie reply |
| Replay protection | A recorded packet sent again is ignored. Packet numbers with a sliding window do this. | IPsec, WireGuard, QUIC |
| Key separation | Fresh session keys per connection, so a stolen session key reveals nothing else | Any modern handshake |
| Narrow authority | A paired key allows exactly what the agent allows today: writes inside the configured root, nothing else. The transport must not add a shell or arbitrary paths. | haulpass agent's existing path rules |
| Small parser | Fixed-layout headers, lengths checked before use, fuzz tests on every packet type | General practice |

## 7. Reachability and rendezvous on IPv4

### 7.1 How NAT behaves

A NAT rewrites the source address and port of outgoing packets and keeps a mapping so that replies find their way back. Two properties decide whether two NATed machines can meet (RFC 4787):

| Property | Kinds | Effect |
|---|---|---|
| Mapping | Endpoint-independent: the same inside port gets the same outside port whatever the destination. Or dependent on destination address, or address and port ("symmetric"). | With endpoint-independent mapping, the outside port learned by asking one server is the port every other peer can use. With symmetric mapping it is not. |
| Filtering | Who may send in through a mapping: anyone, only addresses the inside has sent to, or only exact address and port pairs. | Decides whether the inside must send first. Hole punching always sends first from both sides, so filtering alone rarely blocks it. |

Mappings for UDP expire when idle, often after about 30 seconds on consumer devices, so a keepalive packet every 20 to 25 seconds holds them open.

### 7.2 What CGNAT adds

With carrier-grade NAT the home router's "public" side is itself a private address (often in 100.64.0.0/10, RFC 6598), and the carrier translates again. Consequences:

- Two NATs in a row. The path behaves like the stricter of the two.
- No inbound port can ever be opened, by forwarding or by UPnP, NAT-PMP or PCP on the home router. Those reach only the first NAT.
- The standard for carrier NATs (RFC 6888) asks for endpoint-independent mapping, and many fixed-line carriers follow it. Mobile carriers more often use symmetric mapping. What the home carrier does is unknown until tested (section 13).
- Two machines behind the same carrier NAT may need it to route a packet back in on itself (hairpinning), which not all do.

### 7.3 Hole punching, step by step

1. Each machine opens one UDP socket and learns that socket's public address and port by asking a reflector on the internet (STUN, RFC 8489).
2. Each machine gathers its candidates: its LAN addresses, and the public address from step 1.
3. Through the rendezvous channel, the two exchange candidates.
4. Both send packets to each of the other's candidates at about the same time. Each outgoing packet opens a mapping in its own NATs. The first packets may be dropped by the far side; within a few tries, packets from each side arrive through the hole the other opened.
5. Each candidate pair that answers is a working path. The best is chosen (LAN address first, then public), and the handshake of section 6 runs on it.
6. Keepalives hold the path. If the address changes, the pair is found again.

This is what ICE (RFC 8445) standardises for WebRTC. A reduced version, with a fixed candidate list and no relay step, is enough here.

Where it fails: when both sides have symmetric mapping, neither can predict the other's port. A partial fix exists (one side opens many ports, the other probes many random ports, and the odds favour a match within a few hundred to a few thousand packets) but it is slow and not certain. When one side is symmetric and the other endpoint-independent, plain punching usually still works.

### 7.4 The ladder

| Step | Try | Needs |
|---|---|---|
| 1 | The configured address and port | Nothing. Works on the LAN and over any VPN. |
| 2 | LAN discovery (broadcast or mDNS) | Optional. Useful when the laptop is at home and the address has changed. |
| 3 | Hole punching through the rendezvous | A reflector and a coordinator |
| 4 | What to do when 3 fails | Open: fail, fall back to SSH, or a relay. Deferred to the haulpass-fit stage. |

### 7.5 Who learns the public address: reflector options

The Cloudflare Tunnel carries HTTP and WebSocket traffic to the cluster. It does not carry inbound UDP, and a reflector must be reached over UDP, on the same socket that will carry the data. So the coordinator behind the tunnel cannot be the reflector.

| Option | Pros | Cons |
|---|---|---|
| Public STUN servers (run by Google, Cloudflare and others) | Free; nothing to run; they see one small packet with an IP and port | Third-party availability; no promise of service. Using two also reveals whether the mapping is symmetric. |
| Own reflector on a small VPS | Under our control | A machine and a cost, for a few bytes per haul |
| The peer itself | No third party | Only works if one side is publicly reachable, which is not the case here |

### 7.6 Who introduces the peers: rendezvous options

Two machines that are both behind NAT cannot exchange their first message without a third party both can reach. For the traversal case some rendezvous is unavoidable. For the direct-address case none is needed, and the design should keep it that way so that a coordinator outage does not stop hauls at home.

| Option | Pros | Cons |
|---|---|---|
| A. Own coordinator on the cluster behind Cloudflare Tunnel, WebSocket or HTTPS | Self-hosted, no cost; outbound-only from both peers, so it works from any network; the tunnel hides the home address | Depends on the cluster and the tunnel being up; needs a public reflector beside it (7.5) |
| B. Own coordinator on a VPS with a public IP | Can be coordinator and reflector in one, and a relay later | Cost; one more machine to keep patched |
| C. No coordinator | Nothing to run | No traversal. Home behind CGNAT is then reachable only by VPN, which is today's state. |
| D. Someone else's network (libp2p, iroh, or an overlay such as Tailscale) | Rendezvous, traversal and relays already exist and are maintained | The transport and trust model become theirs; defeats the aim of an own protocol, though the overlay is worth a measurement as a baseline |
| E. A mailbox on any shared store (peers post and poll sealed messages) | No always-connected service; could even be a plain key-value endpoint | Polling delay on the target; the target must still poll constantly to be reachable |

### 7.7 What the coordinator does and does not do

The target's daemon keeps one outbound connection to the coordinator and waits. The client connects when it wants to haul. The coordinator passes messages between them. That is all.

To keep it untrusted:

- Each peer is known to the coordinator only by a public key or its hash. The peers already hold each other's keys from pairing (section 8), so the coordinator is not a key directory and cannot substitute a key.
- The candidate lists the peers exchange are sealed to each other's keys. The coordinator sees who talks to whom and from which IP, nothing more.
- A coordinator that lies can only cause a failed connection, since the handshake of section 6 will not complete with a wrong peer.

Who may use it:

| Option | Pros | Cons |
|---|---|---|
| Any key that signs its registration | Open to other haulpass users with no setup | Anyone can register and hold connections; needs rate limits |
| An allowlist of keys | Only your machines | A list to maintain |
| Cloudflare Access service token in front | Strangers never reach the service at all | A shared secret to distribute to each machine; ties the design to Cloudflare |

For other haulpass users, the coordinator address is simply a setting: they run their own.

### 7.8 When punching fails

Only relevant for step 4 of the ladder, and deferred, but the options are fixed by the constraints:

| Option | Pros | Cons |
|---|---|---|
| Fail with a clear message naming both NAT types | Honest; nothing to run | No haul from that network |
| Fall back to SSH over the VPN | Exists today | The slow path this work is meant to leave |
| A relay that forwards sealed packets (TURN, RFC 8656, or our own) | Always works | A server in the data path, which the fixed points exclude; needs a public IP, so not the cluster |

## 8. First trust between two machines

The handshake assumes each machine already holds the other's public key. Getting it there the first time is the pairing step.

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Over SSH, once | `agent install` already logs in over SSH. It can write the client's public key on the target and read the target's back. | No new steps; inherits SSH's host key check; fits the existing flow | Needs SSH once per pair |
| B. Pairing code | One side shows a short code, the other types it. A password-authenticated key exchange (as magic-wormhole does with SPAKE2) turns the code into a safe exchange of keys through the coordinator. | No SSH; friendly for other users | More protocol to design; needs the coordinator; a short code allows one guess per attempt, which must be enforced |
| C. By hand | Print the public key, paste it into the other side's config | Always possible; no moving parts | Manual, error-prone |
| D. Trust on first contact | Accept the first key seen, pin it | No steps at all | Unsafe through an untrusted coordinator: whoever answers first is trusted |
| E. Coordinator as key directory | The coordinator hands out keys | Easy | Makes the coordinator trusted, which 7.7 avoids |

Around it: keys are stored with file permissions like SSH's, and removing a key from the target's list revokes that client.

## 9. Three complete candidate designs

| | 1. QUIC throughout | 2. Own datagram protocol | 3. Hybrid |
|---|---|---|---|
| Transport | QUIC streams (4.2) | Own datagram protocol (4.5) | 4.5 on traversed paths, TCP (4.1) when direct |
| Handshake | TLS 1.3 inside QUIC, pinned keys | Noise IK | Noise IK on both legs |
| Packet protection | Always encrypted | Switch (6.2 B or C) | Switch |
| Reachability | Ladder with hole punching | Same | Same |
| Rendezvous | Coordinator on the cluster, public reflectors | Same | Same |
| First trust | Over SSH, by hand as backup | Same | Same |
| Meets "encryption optional" | no | yes | yes |
| Meets "least overhead" | partly | yes | yes |
| Work | weeks less than the others | the most that matters | the most |
| Main risk | Hits the fixed points it cannot meet | Congestion control done badly | The same, plus two code paths |

Design 1 is the pragmatic baseline and is what the haulpass roadmap already listed for v3. Its one hard conflict is the encryption switch. Everything in sections 7 and 8 is identical across all three, so that work is not wasted whichever transport is chosen, and it could be built and proven first.

## 10. Recommendation

A proposal for discussion. Nothing in this section is decided.

- **Transport:** design 2, the own datagram protocol, as the one transport. Add the TCP leg only if measurement shows UDP is the limit on the LAN.
- **Data plane:** fixed binary headers; acknowledged ranges plus per-chunk state; BBR-style pacing implemented from the published description, with the user's limit as a cap; a fixed conservative packet size first, probing later; no error correction.
- **Handshake:** Noise IK, with the silence, cookie and replay properties of 6.4.
- **Packet protection:** option C of 6.2. Encryption on by default whenever the path was traversed, with the switch available.
- **Reachability:** the ladder of 7.4, steps 1 and 3 first.
- **Rendezvous:** option A, own coordinator behind the tunnel, untrusted, with public reflectors.
- **First trust:** over SSH, with by-hand as the backup. Pairing codes later.
- **Order of building:** rendezvous and punching first (they are transport-independent and give the "no VPN" gain at once), then the transport.

Why not QUIC: it cannot meet the encryption switch, and its ordered streams are work that haulpass's addressed chunks do not need. Why it stays on the table: it is the cheapest way to find out how much a UDP transport really gains on these links, and a prototype on it would test the whole of sections 7 and 8.

## 11. Decision status

| # | Decision | State |
|---|---|---|
| | Fixed points of section 1 | Decided (haulpass decision 37) |
| | IPv4 only | Decided 2026-12-26 |
| D1 | Transport (section 4) | Open |
| D2 | Packet protection when encryption is off (6.2) | Open. Fixed: off must still be non-alterable. |
| D3 | Rendezvous and reflector (7.5, 7.6) | Open |
| D4 | First trust (section 8) | Open |
| | Handshake (6.1), cipher (6.3) | Open, follows D1 |
| | Data-plane details (section 5) | Open, only if D1 is own datagram or hybrid |
| | Coordinator access (7.7) | Open, follows D3 |
| | Behaviour when punching fails (7.8) | Deferred to the haulpass-fit stage |
| | Service type on the target, protocol's place in haulpass versions | Deferred |

## 12. Risks and open questions

- **The link may be the whole problem.** If the Wi-Fi link itself gives 6 Mbit/s, the new transport will give about 6 Mbit/s at home. The traversal gain stands either way.
- **The home carrier's NAT type is unknown.** If it maps symmetrically, punching from another symmetric network (many mobile carriers) will fail, and step 4 of the ladder becomes important.
- **Congestion control is easy to get subtly wrong.** A sender that is too aggressive hurts every other device on the network. It needs testing against real loss and real competing traffic, and a conservative fallback.
- **A new internet-facing protocol is a security surface.** The properties of 6.4 have to be designed in from the first packet and tested with fuzzing.
- **Third-party reflectors can vanish.** The list should be configurable and hold more than one.
- **Some networks block UDP outright** (certain offices and hotels). There the only answers are SSH or TCP through a relay.
- **Per-OS fast paths triple the testing.** Only Linux amd64 is tested today.
- **Open:** does the off mode of 6.2 C replace the existing per-chunk checksum in the haulpass wire format, and with which hash?
- **Open:** is one flow enough, or do very fast links need several sockets and cores from the start?

## 13. Measurement plan

Nothing below has been run. Each item answers one question from this note.

| Question | How |
|---|---|
| What does each path give, without haulpass? | `iperf3 -s` on the target; `iperf3 -c <target> -P 4` from the laptop, on LAN, on Wi-Fi and over the VPN. Add `-R` for the other direction. |
| Is the LAN limited to 100 Mbit? | `ethtool <interface>` on both ends shows the negotiated link speed. |
| How does UDP fare on the same path? | `iperf3 -c <target> -u -b 0` shows the rate and the loss. |
| What is the Wi-Fi link rate? | `iw dev <interface> link` on the laptop shows the bitrate and signal. |
| Does the home carrier map endpoint-independently? | From one UDP socket, query two different public STUN servers and compare the reported ports. Same port: endpoint-independent. Different: symmetric. |
| Is the first NAT a CGNAT? | The router's WAN address falls in 100.64.0.0/10 or another private range. Already known to be the case. |
| How long do UDP mappings live? | Send one packet out, then have the far side reply after growing pauses. |
| What does an existing overlay achieve on these links? | A haul over a WireGuard-based overlay between the same two machines is a free baseline for a punched UDP path. |

## 14. References

Not re-checked on the day of writing.

| Topic | Reference |
|---|---|
| NAT behaviour for UDP | RFC 4787 |
| Carrier-grade NAT requirements | RFC 6888 |
| Shared address space 100.64.0.0/10 | RFC 6598 |
| State of peer-to-peer across NATs | RFC 5128 |
| STUN, TURN, ICE | RFC 8489, RFC 8656, RFC 8445 |
| Port mapping protocols | RFC 6886 (NAT-PMP), RFC 6887 (PCP) |
| QUIC, its TLS use, loss recovery, datagrams | RFC 9000, RFC 9001, RFC 9002, RFC 9221 |
| CUBIC, LEDBAT | RFC 9438, RFC 6817 |
| BBR | IETF draft `draft-ietf-ccwg-bbr` |
| Path MTU discovery for datagram transports | RFC 8899 |
| ChaCha20-Poly1305 | RFC 8439 |
| SCTP over UDP | RFC 6951 |
| Noise protocol framework | noiseprotocol.org |
| WireGuard protocol (Noise IK, cookies, silence) | wireguard.com/protocol |
| NAT traversal in practice | Tailscale blog, "How NAT traversal works" |
| Pairing codes | magic-wormhole documentation (SPAKE2) |
| UDT | udt.sourceforge.io |
| Hole punching in other projects | libp2p DCUtR specification; iroh documentation |
| Related notes in this vault | Networking: 15 (NAT, Firewalls and Middleboxes), 22 (UDP and Datagram Transport), 25 (Congestion Control), 27 (QUIC) |
