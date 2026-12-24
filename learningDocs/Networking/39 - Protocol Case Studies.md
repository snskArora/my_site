#networking #design

# Protocol Case Studies

> [!abstract] What you will learn
> - Ten design histories, each told the same way: problem, constraints, decision, outcome, lesson.
> - Why some parts of TCP changed easily and others are still stuck, and how to predict which will happen to your design.
> - How HTTP moved one problem down the stack twice, and what it threw away on the way.
> - What QUIC and TLS 1.3 had to do to get past devices that nobody controls, and what that cost.
> - Why good technology (SCTP, IPv6) can wait decades, and what finally moves it.
> - How WireGuard, MQTT, CoAP and DCTCP gained by refusing to solve everyone's problem.
> - Why Quick-Start, a careful and lightweight design, was never deployed.
> - A set of questions, drawn from this evidence, to ask of your own protocol.

## Summary

A specification tells you what a protocol does. Its history tells you which decisions mattered. This file reads ten histories and looks for the decision that settled each one. The mechanisms themselves are explained in the files linked from each case.

| Case | Main decision | What happened | Lesson in one line |
|---|---|---|---|
| TCP | Small fixed header, 40 bytes of options, everything visible | Sender-only changes spread; changes the network can see got stuck | Count who must change before you count the benefit |
| HTTP | Keep the semantics, replace the framing and then the transport | Three wire formats, one set of semantics | Separate meaning from wire format |
| QUIC | Encrypt almost everything, run over UDP, live in user space | Deployed at scale without network upgrades, but needs a TCP fallback | Hide what you want to change later |
| TLS 1.3 | Remove weak options, then disguise the result as TLS 1.2 | Deployed after the wire image was changed to suit middleboxes | An unused extension point is a broken one |
| SCTP | A better transport directly over IP | Strong in niches, blocked by NATs, reborn inside UDP | The substrate decides reach |
| IPv6 | A new header, not compatible with IPv4 | About half of Google's users, 31 years after the first specification | Early adopters need a benefit of their own |
| WireGuard | One set of algorithms, no negotiation | Small enough to read in full, and in the Linux kernel | Less choice is a feature if you control both ends |
| MQTT and CoAP | Fit small devices, in two different ways | Both in use, on different substrates | Name the scarcest resource first |
| DCTCP | Use a one-bit signal better, inside one administrative domain | Shipped in Linux, not safe on the public internet | A narrow scope buys freedom |
| Quick-Start | Ask every router for permission to start fast | No known deployment | If everyone must act first, nobody does |

Three patterns run through all ten, and the "Design lessons" section develops them:

1. **Deployment decides more than elegance.** The Internet Architecture Board (IAB, the body that looks after the architecture of the internet) studied past protocols and concluded that filling a real need and being incrementally deployable matter most at the start. Technical quality "was not a primary factor in initial success" (RFC 5218, section 3).
2. **What the network can see, the network will depend on.** This is called ossification: a field that never changes in practice becomes impossible to change, whatever the specification says.
3. **Every success narrowed something**: the audience, the options, the scope, or the number of parties who had to agree.

The principles behind these stories are in [[37 - Protocol Design - Principles]], and the engineering choices are in [[38 - Protocol Design - Reliability, Performance and Security]].

> [!info] How to use the evidence here
> Protocol rules are cited from current RFCs. Measurements come from named papers or pages with their dates, and they describe that place and time only. Sentences that begin "Lesson" are this file's reading of the evidence, not a quotation.

## Case 1: TCP, or what proved hard to change

**Problem.** TCP (Transmission Control Protocol) must give any two hosts a reliable byte stream over any network. It has had to grow from the networks of 1981 (RFC 793) to today's, without a day on which everyone upgrades. The current specification is RFC 9293.

**Constraints.** TCP has no version field. New features fit only into reserved header bits and into options, and the 4-bit Data Offset field limits the header to 60 bytes, so options get 40 bytes at most. The header is not encrypted, so any middlebox (a device on the path that does more than forward packets) can read and rewrite it.

**Decision.** Extend TCP through options negotiated on the SYN (the segment that opens a connection), and tell receivers to ignore options they do not know. The rule is right, and it is why TCP still works. But the result depended on who had to cooperate.

| Change | Who had to change | What happened |
|---|---|---|
| Larger initial window, 10 segments (RFC 6928) | Sender only | It spread: "most modern TCP stacks have increased their default initial window" (RFC 9049, section 6.3.2) |
| CUBIC congestion control (RFC 9438) | Sender only | It spread, and is now on the Standards Track; see [[22 - Congestion Control]] |
| Window scaling (RFC 7323) | Both ends, agreed on the SYN | Works, but the scale is stated only once, so a device or capture that misses the SYN misreads every later window |
| Multipath TCP (RFC 8684) | Both ends, and options must survive the path | Can be deployed opportunistically, because it falls back to plain TCP (RFC 9170, appendix A.5) |
| TCP Fast Open (RFC 7413) | Both ends, and data on the SYN must survive the path | Few paths were intolerant, yet it "could not be deployed as a result" (RFC 9170, appendix A.5) |
| Explicit Congestion Notification, ECN (RFC 3168) | Both ends and the routers | Some early home routers crashed on ECN bits, so hosts shipped with it off for years (RFC 9049, section 6.9) |
| Urgent data | Already in the first design | New applications SHOULD NOT use it, because implementations differ and middleboxes interfere (RFC 9293, section 3.8.5) |

**Outcome.** A 2011 measurement study (Honda and others, "Is it Still Possible to Extend TCP?") found that at least 25% of the paths it tested interfered with TCP beyond basic firewalling. Options passed on 96% of paths to an unusual port, but on only 80% of paths to port 80. The authors concluded that TCP can still be extended, but only by designs that expect interference.

ECN shows how slow recovery is. Linux and Windows servers began to accept ECN when asked, without asking for it themselves. That was almost free of risk, and support among the top million web servers grew from near zero in 2008 to 65% in late 2014 (RFC 8170, appendix A.1). Linux v7.4 still has that passive setting as its default:

```properties
net.ipv4.tcp_ecn = 2
net.ipv4.tcp_fastopen = 1
```

The second line is the same story: `1` enables Fast Open for clients that ask for it, and leaves server support off.

**Lesson.** Rank every feature by the number of independent parties that must act before anyone benefits. One party: it can spread. Two parties: it needs negotiation and a safe fallback. Two parties plus the path: assume decades, or hide it from the path. The full header and options are in [[20 - TCP Connections and State]].

## Case 2: HTTP/1.1 to HTTP/2 to HTTP/3

**Problem.** A web page needs many objects. HTTP/1.1 must return responses in the order the requests arrived, even when requests are pipelined (sent without waiting) (RFC 9112, section 9.3.2). One slow response holds up everything behind it. This is head-of-line blocking: work that is ready must wait for work in front of it. Browsers worked around it by opening several connections, which costs server resources and can itself cause congestion (RFC 9112, section 9.4).

**Constraints.** There were already countless servers, proxies and applications. Methods, status codes and header fields could not change meaning.

**Decision 1: HTTP/2 (2015, now RFC 9113).** Keep the semantics and replace the text framing with binary frames that belong to numbered streams, all on one TCP connection. Compress the headers. Because the wire format is wholly incompatible with HTTP/1.1, choose it before the first byte of HTTP, inside the TLS handshake, with ALPN (Application-Layer Protocol Negotiation, a TLS extension that names the application protocol).

**Outcome 1.** Blocking inside HTTP went away, and blocking inside TCP was exposed. TCP sees one byte stream and delivers it in order. RFC 9114 section 1.1 states the result: a lost or reordered packet "causes all active transactions to experience a stall regardless of whether that transaction was directly impacted by the lost packet".

**Decision 2: HTTP/3 (2022, RFC 9114).** Move streams down into the transport. QUIC knows about streams, so a lost packet delays only the streams whose data it carried. HTTP/3 then hands stream lifetime and flow control to QUIC.

```mermaid
flowchart TB
  subgraph A["HTTP/1.1"]
    A1["Semantics"] --> A2["Text framing, ordered responses"] --> A3["TCP: one ordered stream"]
  end
  subgraph B["HTTP/2"]
    B1["Semantics"] --> B2["Binary frames and streams"] --> B3["TCP: one ordered stream"]
  end
  subgraph C["HTTP/3"]
    C1["Semantics"] --> C2["Thin framing"] --> C3["QUIC: many independent streams"]
  end
```

**What was thrown away.** Three features of the first HTTP/2 specification (RFC 7540) did not last:

| Feature | Idea | Why it failed | Now |
|---|---|---|---|
| Priority tree | Clients describe dependencies and weights between streams | Complex, limited deployment, and many servers ignored it (RFC 9218, section 2) | Deprecated in RFC 9113. RFC 9218 replaces it with an urgency number and an incremental flag |
| Server push | The server sends what the client will ask for next | The server must guess, and does not know what the client has cached (RFC 9113, section 8.4) | Still specified. Chrome disabled it by default from version 106, noting that only 1.25% of HTTP/2 sites used it |
| Upgrade from cleartext HTTP/1.1 (`h2c`) | Switch protocol in the middle of a connection | This usage "was never widely deployed" (RFC 9113, section 3.1) | Deprecated |

**Lesson.** Because semantics were separate from framing, HTTP could replace its wire format twice without breaking applications. Also, fixing a bottleneck at one layer reveals the next one below, so find out where ordering is really imposed before you add multiplexing. Finally, features that need one side to guess the other side's state tend not to survive. Details are in [[29 - HTTP Semantics and HTTP 1.1]] and [[30 - HTTP 2 and HTTP 3]].

## Case 3: QUIC's design decisions

**Problem.** Google wanted faster secure web connections. TCP plus TLS (Transport Layer Security) needed several round trips to start, suffered head-of-line blocking, and could change only as fast as operating systems and middleboxes were upgraded.

**Constraints.** Firewalls block unfamiliar protocols, and NATs (network address translators) understand mostly TCP and UDP. So a new transport had to look like something that already passes.

**Decisions.** The 2017 SIGCOMM paper by Langley and others describes the Google version, and RFC 9000, 9001 and 9002 specify the standard one. Each choice answers a specific failing of TCP.

| Decision | What it fixes | What it costs |
|---|---|---|
| Run over UDP | Passes existing NATs; can be implemented in user space (RFC 9308, section 2) | Some networks block UDP; NATs forget UDP flows quickly |
| Combine transport and crypto handshakes | One round trip to set up, zero on resumption | The two layers can no longer be replaced separately |
| Never reuse a packet number | An acknowledgement always names one transmission, so round-trip samples are not ambiguous | Needs a separate stream offset for ordering |
| Independent streams | Loss on one does not block others | More state and two levels of flow control |
| Connection ID | The connection survives an address change | Load balancers must understand it, and it can link a user across networks if reused |
| Encrypt most of the header | Middleboxes cannot depend on it | Operators lose measurement signals (RFC 9065) |
| Fix a tiny set of invariants (RFC 8999) | Everything else may change between versions | Those few fields can never change |

**Outcome.** The paper reports mean Google Search latency down 8.0% on desktop and 3.6% on mobile, and YouTube rebuffering down 18.0% and 15.3%. It also reports the price: after optimisation, serving QUIC used about twice the CPU of TLS over TCP. In November 2016, 95.3% of video clients that tried QUIC used it successfully, 4.4% could not, and 0.3% seemed to be rate limited. RFC 9308 therefore makes fallback, or accepting failure, a condition of using QUIC at all.

Two failures inside the project are worth more than the successes:

- **Forward error correction was built, measured and removed.** This means sending redundant data so that a receiver can rebuild a lost packet. It lowered retransmissions, but had no significant effect on search latency and made video worse. A single-loss code could help in fewer than 30% of loss episodes. It was removed in early 2016.
- **A one-bit change broke a firewall.** In October 2016 the team changed one bit in the unencrypted flags. One brand of firewall used those flags to recognise and block QUIC. After the change it let the first packets through and dropped the rest, which defeated the fallback to TCP. The change had to be reverted.

The paper draws the conclusion that shaped the standard: encryption is "the only means available to ensure that bits that ought not be used by a middlebox are in fact not used by one".

The standard goes further than the Google version. It also protects the packet number and other header bits (RFC 9001, section 5.4), reserves version numbers that exist only to exercise version negotiation (RFC 9000, section 15), and has a second version, published mainly to stop middleboxes from assuming that the version is always 1 (RFC 9369, section 1).

**Lesson.** Encrypt by default and expose only what the path truly needs. Ship with measurement and an off switch, because the only way to know that a feature helps is to remove it for some users. The protocol itself is in [[24 - QUIC]].

## Case 4: TLS 1.3's redesign

**Problem.** TLS 1.2 had collected many algorithms and options, some of them weak. A full handshake took two round trips on top of TCP's one.

**Constraints.** TLS carries most of the web. Failing for even a small share of users is not acceptable to a browser, because users blame the browser.

**Decision 1: remove things.** RFC 9846 (July 2026, which replaced RFC 8446) lists the differences in section 1.3. Only authenticated encryption remains. Static RSA and static Diffie-Hellman key exchange are gone, so every public-key exchange gives forward secrecy (a stolen long-term key does not reveal old sessions). Compression and custom Diffie-Hellman groups are gone. Everything after the ServerHello is encrypted.

**Decision 2: guess to save a round trip.** The client sends key shares for the groups it expects the server to accept. A right guess saves a round trip, and a wrong guess costs one extra through a HelloRetryRequest. The optional 0-RTT mode sends data at once, but that data has no forward secrecy and can be replayed (section 2.3).

**What went wrong.** The original negotiation rule was correct on paper: the client states its highest version, and the server answers with the highest that both support. Many servers instead rejected any version they did not know. A Cloudflare article from December 2017 gives failure rates above 3% in many measurements. Then trials in browsers found middleboxes that broke connections because familiar TLS 1.2 fields had gone.

**Decision 3: disguise.**

- The version field is frozen at 0x0303, which means TLS 1.2. The real version list moved to a new extension, `supported_versions` (section 4.3.1).
- In middlebox compatibility mode, the client sends a non-empty session ID and both sides send a meaningless `change_cipher_spec` record, so that the handshake resembles TLS 1.2 resumption (appendix E.4).
- Clients may advertise random reserved values, so that peers which reject unknown values are found early. This is GREASE (Generate Random Extensions And Sustain Extensibility, RFC 8701).

**Outcome.** TLS 1.3 deployed, and it is also the handshake inside QUIC. The scars are permanent: every TLS 1.3 ClientHello still says "version 1.2" in the field that was meant for versions.

**Lesson.** An extension point works only if it is used all the time. RFC 9170 calls this active use. Design one joint, keep it moving, and test against the deployed world before you freeze the wire format. Also notice that removing choices was itself the security improvement. See [[26 - TLS 1.3, Certificates and DTLS]].

## Case 5: SCTP, a better transport on the wrong substrate

**Problem.** Telephone signalling over IP needed message boundaries, independent ordering, several addresses per host, and resistance to connection floods. RFC 9260 section 1.1 lists exactly these as TCP's limits.

**Constraints.** The first users were operators of controlled networks, where the path could be arranged to suit.

**Decision.** SCTP (Stream Control Transmission Protocol, first published in 2000) runs directly over IP with its own protocol number, 132 (`IPPROTO_SCTP` in Linux). It offers streams, messages, several addresses per association, and a four-way handshake with an authenticated cookie, so that a server stores nothing for an unproven client.

**Outcome.** Much of QUIC's feature list was available in SCTP many years earlier. But NATs that know only TCP and UDP cannot translate it, and many hosts have no way for an ordinary application to send it. RFC 6951 gives those two reasons for wrapping SCTP in UDP. Its widest reach came that way: WebRTC data channels, used between browsers, run SCTP inside DTLS (TLS for datagrams) inside UDP (RFC 8831). There, several addresses per association, one of its headline features, is not supported at all (section 5).

**Lesson.** A new IP protocol number is a decision to be deployable only where you control the path. If you want the open internet, use UDP from the first day rather than as a repair. Then check which features survive the wrapping. Details are in [[23 - SCTP, MPTCP and Other Transports]].

## Case 6: IPv6, or the cost of an incompatible change

**Problem.** IPv4 has 32-bit addresses, which are too few.

**Constraints.** A longer address cannot fit in the IPv4 header, so old hosts could never understand new packets. Every host, router, firewall and application that handles addresses had to change.

**Decision.** Define a new network protocol (RFC 1883 in 1995, now RFC 8200), clean up the header at the same time, and expect both protocols to run side by side until IPv4 could be "quietly retired" (the expectation as described in RFC 8170, appendix A.3).

**Outcome.** RFC 8170 explains the delay in terms of incentives. A content provider or an internet provider that deployed IPv6 alone gained nothing, because everyone already had IPv4. Meanwhile NAT gave immediate relief to whoever installed it. Growth came only some years after regional registries ran out of IPv4 addresses, helped by coordinated events: World IPv6 Day and World IPv6 Launch. Competitors moved together, with metrics and contingency plans announced in advance.

Google's public statistics (read 2026-12-24) show between 48.4% and 52.2% of its users reaching it over IPv6 on the days from 16 to 22 December 2026. That is 31 years after RFC 1883.

Clients also had to hide failures. Happy Eyeballs (RFC 8305) tries both protocols with a small delay between them, so a broken IPv6 path costs the user little. And the flexible part of the new header met the old problem: in measurements published in 2016, between 39% and 54% of packets with an 8-byte Hop-by-Hop Options header were dropped, depending on the set of servers tested (RFC 7872, tables 1 and 2).

**Lesson.** If a change is not backward compatible, the plan for living together is the real design. Work out what the first adopter gains on the first day, when nobody else has moved. A race with a quick fallback removes the risk for that adopter. See [[08 - IPv6]].

## Case 7: WireGuard's minimalism

**Problem.** Secure tunnels were complex. The WireGuard paper (Donenfeld, NDSS 2017, revision of June 2020) describes IPsec as correct in its layering but hard to use and to implement safely, and TLS-based tunnels as slow, with a very large state machine.

**Constraints.** The code had to run inside the Linux kernel, be small enough for one person to audit, and reveal nothing to a scanner.

**Decisions.**

| Decision | What it removes | What it costs |
|---|---|---|
| One fixed set of algorithms | Negotiation, downgrade attacks, configuration mistakes | If a primitive breaks, "all endpoints will be required to update" |
| A public key is the identity, bound to a list of allowed addresses | Certificates, usernames, separate policy tables | Key distribution is left to someone else |
| Never answer an unauthenticated packet | Scanning, and most state-exhaustion attacks | It is harder to tell a wrong key from a dead host |
| Four message types with fixed layouts, except for the data | Parsers for variable structures | Little room to extend |
| Timers handle all session state | Connect and disconnect commands | Rekeying rules must be exactly right |

**Outcome.** The paper claims fewer than 4,000 lines of code, not counting cryptography. It is part of the Linux kernel: the driver's `.c` and `.h` files in v7.4 total 6,069 lines, including comments. In the paper's own test on gigabit Ethernet it reached 1,011 Mbit/s, against 258 for OpenVPN and 825 and 881 for two IPsec configurations. Treat that as the author's own result between two laptop processors, and as approximate: 1,011 Mbit/s is slightly more than the link's nominal rate.

The project publishes its limits openly: no disguise of its traffic, no TCP mode, and no post-quantum key exchange by default, although an optional pre-shared key can add protection (Known Limitations page, read 2026-12-24).

**Lesson.** Negotiation is a cost that you pay for unknown peers. When one administrator configures both ends, you can replace it with a new version of the whole protocol. This is the opposite of what TLS needs, because a browser must talk to strangers. Decide which situation you are in. The packet format is in [[14 - Tunnels and Overlays]], and the handshake pattern is in [[25 - Cryptography for Protocol Designers]].

## Case 8: MQTT and CoAP for constrained devices

**Problem.** Small devices have little memory, little energy and poor links. HTTP/1.1 text headers and a connection for each exchange are expensive for them.

**Decision, twice.** The two protocols began from different scarce resources.

| | MQTT | CoAP |
|---|---|---|
| Specification | OASIS Standard, 3.1.1 (2014) and 5.0 (2019) | RFC 7252 (2014) |
| Pattern | Publish and subscribe through a server | Request and response, like HTTP |
| Substrate | An ordered, lossless byte stream, normally TCP | UDP, one message per datagram |
| Smallest header | 2 bytes | 4 bytes |
| Reliability | TCP, plus three quality of service levels between client and server | An optional acknowledgement per message, with exponential back-off |
| Long-lived state | One connection and a session on the server | Almost none |
| What it optimises | Devices behind NATs, and senders that do not know the receivers | RAM, code size and avoiding fragmentation on tiny links |

**Outcome.** Each met the cost of its choice.

- CoAP assumed that UDP passes everywhere. It does not, so RFC 8323 added CoAP over TCP, TLS and WebSockets. It gives the reason: between about 2% and 4% of terrestrial access networks block UDP completely. It also cites mean NAT timeouts of 386 minutes for TCP and 160 seconds for UDP, so a device on UDP must wake more often to keep a mapping alive.
- MQTT 3.1.1 had no general extension mechanism. Version 5.0 added a properties field to most packets, along with reason codes, flow control, message expiry and a maximum packet size. Each of these is something that a larger deployment needs and a minimal design leaves out. The packets changed, so a 3.1.1 server refuses a version 5 client.
- CoAP had left itself a little room. Token lengths 9 to 15 were reserved and treated as errors. RFC 8974 later gave 9 to 14 a meaning, for longer tokens.

**Lesson.** Being small is not one goal. Say whether bytes, RAM, energy or connections are scarce, because the answers differ. And even the smallest protocol needs one extension point and a way to report why something failed. More in [[31 - RPC, Messaging and Real-Time Protocols]].

## Case 9: DCTCP, a datacenter transport

**Problem.** Datacenter switches with small buffers carry short requests and long bulk flows together. Long flows fill the queue, so short flows wait. When many servers answer one request at once (incast), the burst overflows the buffer. The 2010 SIGCOMM paper by Alizadeh and others measured this in a production cluster of 6,000 servers.

**Constraints.** Cheap commodity switches, existing applications, and existing TCP stacks. But also a rare freedom: one organisation owns every host and every switch.

**Decision.** Use the ECN mark that switches already had, and change only its interpretation. Standard TCP treats one mark like a loss and halves its window. DCTCP estimates the *fraction* of bytes marked, called alpha, and reduces the window in proportion (RFC 8257, section 3.3):

```text
alpha = alpha * (1 - g) + g * M        M = fraction of bytes marked in the last window
cwnd  = cwnd * (1 - alpha / 2)
```

If everything is marked, alpha is 1 and the window halves, as in standard TCP. If 10% is marked, the window shrinks by 5%. The switch can therefore mark early, and the queue stays short.

**Outcome.** The paper reports the same or better throughput than TCP with 90% less buffer space. DCTCP is in Linux as a loadable congestion control module, and RFC 8257 documents it as Informational. The RFC is frank about the limits:

- It does not share fairly with standard TCP. It backs off less, so it takes more. The RFC recommends keeping the two kinds of traffic apart (section 5).
- It has no negotiation. Both ends must be configured by other means, because the receiver must also report marks differently (sections 4.1 and 5).
- It MUST NOT be used on the public internet without additional measures (section 1).

> [!warning] Linux does not enforce the scope
> Linux checks that ECN was negotiated, but not that the peer is in the same datacenter or that it runs DCTCP. Selecting DCTCP as the default for a host that also talks to the internet applies it there too. See the section "Where standards and implementations differ" below.

**The clean-slate alternative.** Homa (Montazeri and others, SIGCOMM 2018) removes connections and byte streams altogether. It sends messages, lets the receiver schedule the senders, and uses switch priority queues. The paper reports 99th percentile round trips below 15 microseconds for short messages on a 10 Gbit/s network at 80% load. It also states its assumptions: a datacenter network, little congestion in the core, and one Homa implementation per host link. Homa is not in the Linux v7.4 source tree. DCTCP asked for much less, and it shipped.

**Lesson.** One administrative domain removes the hardest deployment problem, so you may change hosts and switches together. In return, build a fence, because the protocol will leak. And look for a signal that already exists and is being used badly before you invent a new one. See [[34 - Datacenter Networks]] and [[18 - Queues, Scheduling and QoS]].

## Case 10: Quick-Start, a failure

**Problem.** A new TCP connection does not know the capacity of the path, so slow start begins small and doubles each round trip. On a long, fast and idle path that wastes many round trips.

**Constraints.** The network must stay safe, routers cannot keep state for every flow, and senders and receivers may cheat.

**Decision.** Ask the network (RFC 4782, Experimental, 2007). A packet, such as the SYN, carries an IP option with a desired rate. Every router on the path may approve it, lower it or ignore it. The receiver echoes the result, and the sender starts at the approved rate. Two neat mechanisms make it safe:

- Each approving router lowers a separate "QS TTL" field by the same amount as the IP TTL. If the difference between the two has changed at the far end, some router did not take part, and the request fails.
- A 30-bit nonce (a random number used once) lets the sender detect a receiver that claims a higher rate than the routers approved.

**Outcome.** RFC 9049 is a published catalogue of path-aware techniques that were not deployed, or not widely. It says of Quick-Start that there is "no known deployment" of it. It was not a bad design. It was studied by simulation, implemented fully in Linux, and prototyped on a network processor with limited extra complexity. It failed for other reasons:

1. **All or nothing.** One router that does not take part cancels the benefit, so the first operator to deploy gains nothing.
2. **It was awkward at full speed.** Fast routers process many packets in parallel and independently. Quick-Start needed information to be synchronised between those packets.
3. **The application had to know its rate.** How a sender should choose the request was "still a largely unsolved problem".
4. **The answer could be out of date** by the time it arrived.
5. **A simpler rival was good enough.** Raising the initial window to 10 segments needs only a sender change, and gives much of the gain for many transfers.

**Lesson.** The rival to your protocol is not the old protocol. It is the smallest change to the old protocol that solves most of the problem. RFC 9049 section 4 turns this and eight other cases into a list of lessons, and it is worth reading in full before you design anything that needs help from routers.

## What the cases have in common

### Who had to act, and who gained first

```mermaid
flowchart TD
  Q1{"Who must change before anyone benefits?"}
  Q1 -->|"One end"| R1["Spreads: larger initial window, CUBIC"]
  Q1 -->|"Both ends, one owner"| R2["Works well: WireGuard, early QUIC between Chrome and Google"]
  Q1 -->|"Both ends, strangers"| R3["Needs negotiation and fallback: HTTP/2, TLS 1.3, MPTCP"]
  Q1 -->|"Both ends and the path, one owner"| R4["Possible inside a fence: DCTCP"]
  Q1 -->|"Both ends and the path, many owners"| R5["Decades or never: IPv6, ECN, Quick-Start"]
```

This is this file's summary of the cases, not a rule from a standard. It agrees with RFC 5218 section 2.1.2, which says that protocols deployable by a single team, or useful when only one end changes, have a greater chance of success.

### How each design planned for change

| Protocol | How it can change | Did it work? |
|---|---|---|
| TCP | Options, reserved bits | Partly: 40 bytes, visible to middleboxes |
| HTTP | New version chosen by ALPN or advertised by the server; extensible fields | Yes, twice |
| TLS | Version field, extensions | The version field failed; extensions worked, with GREASE to keep them working |
| QUIC | Version number, transport parameters and frame types, with most of them hidden from the path | Designed from the failures above |
| IPv6 | Extension headers | Poorly on the open internet |
| WireGuard | Replace the protocol | Untested so far; acceptable by design |
| MQTT | A new protocol version | Yes, but old and new packets differ |
| DCTCP | Configuration | Only inside one domain |

## Worked examples

> [!info] These examples are illustrative
> The byte sequences and sums were produced offline with a short Python script from the field layouts in the cited documents. No packet was sent or captured. Names and values are invented.

### Counting round trips to the first response byte

Count one round trip (RTT, the time to the other end and back) for each wait, including the wait for the response. Assume no loss, no server delay, and messages that fit in the first flight.

| Stack | TCP | Security handshake | Request and response | Total |
|---|---|---|---|---|
| TCP + TLS 1.2, full handshake | 1 | 2 | 1 | 4 RTT |
| TCP + TLS 1.3 | 1 | 1 | 1 | 3 RTT |
| TCP + TLS 1.3 with 0-RTT | 1 | 0 | 1 | 2 RTT |
| QUIC | 0 | 1 (combined) | 1 | 2 RTT |
| QUIC with 0-RTT | 0 | 0 | 1 | 1 RTT |

At an RTT of 100 ms, the change from the first row to the fourth saves 4 x 100 - 2 x 100 = 200 ms on each new connection. At a datacenter RTT of 0.1 ms, it saves 0.2 ms. The same design decision is worth a thousand times more in one place than in the other, so state your RTT before you spend complexity on the handshake.

### The space left in a TCP SYN

The Data Offset field is 4 bits and counts 32-bit words, so the header is at most 15 x 4 = 60 bytes. Subtract the fixed 20, and 40 bytes remain for options.

| Option on the SYN | Bytes | Running total |
|---|---|---|
| Maximum Segment Size | 4 | 4 |
| SACK Permitted | 2 | 6 |
| Timestamps | 10 | 16 |
| Window Scale | 3 | 19 |
| One byte of padding | 1 | 20 |
| Multipath TCP, MP_CAPABLE on the SYN (RFC 8684, section 3.1) | 4 | 24 |
| Fast Open with an 8-byte cookie (2 + 8) | 10 | 34 |
| TCP-AO, an authentication option, with a 12-byte code (RFC 5925) | 16 | 50 |

The last row does not fit. Features that are each reasonable cannot all be used on one SYN, and the space cannot be extended there because the peer has not yet agreed to anything. A new protocol should leave its first packet room to grow: QUIC requires client datagrams with Initial packets to carry at least 1200 bytes (RFC 9000, section 14.1).

### How TLS 1.3 says "I am 1.3"

These are the interesting bytes of a ClientHello:

```text
16 03 01 xx xx            record: handshake, legacy version 0x0301 (allowed on the first ClientHello)
   01 xx xx xx            message type 1, ClientHello
   03 03                  legacy_version = 0x0303, "TLS 1.2"
   ...
   00 2b                  extension type 43, supported_versions
   00 07                  extension length: 7 bytes
   06                     list length: 6 bytes, so 3 versions
   1a 1a                  a GREASE value; the peer must ignore it
   03 04                  TLS 1.3
   03 03                  TLS 1.2
```

Check the lengths: three versions of 2 bytes are 6 bytes, plus the 1-byte list length makes 7. The version appears three times, and only the last place is true. The first two are there for devices that never learned to ignore what they do not understand.

### One sensor reading in three protocols

A client reads the value `22.5` from the resource `temp`. CoAP request, 10 bytes:

```text
41         version 1 (01), type Confirmable (00), token length 1 (0001)
01         code 0.01 = GET
7d 34      message ID
71         token
b4         option delta 11 (Uri-Path), length 4
74 65 6d 70   "temp"
```

CoAP response, 10 bytes:

```text
61         version 1 (01), type Acknowledgement (10), token length 1
45         code 2.05 = Content   (2 x 32 + 5 = 69 = 0x45)
7d 34      same message ID
71         same token
ff         payload marker
32 32 2e 35   "22.5"
```

The response travels inside the acknowledgement, so two datagrams complete the exchange. A minimal HTTP/1.1 version of the same exchange (`GET /temp HTTP/1.1` with `Host: sensor.example.com`, answered by `200 OK` with a `Content-Length`) takes 48 + 42 = 90 bytes, before TCP's own handshake and acknowledgements.

MQTT 3.1.1 sends the value as a PUBLISH at quality of service 0, 12 bytes on an open connection:

```text
30         packet type 3 (PUBLISH), flags 0
0a         remaining length 10
00 04      topic name length 4
74 65 6d 70   "temp"
32 32 2e 35   "22.5"
```

In MQTT 5.0 the same message is 13 bytes: `30 0b 00 04 74 65 6d 70 00 32 32 2e 35`. The added `00` is an empty property list. One byte per message is the price of the extension point that 3.1.1 lacked.

### How long a CoAP sender tries

With the default parameters (RFC 7252, section 4.8), the first timeout is random between 2 and 2 x 1.5 = 3 seconds, and it doubles for each of 4 retransmissions. In the slowest case the message is sent at 0, 3, 9, 21 and 45 seconds, and the sender gives up at 45 + 48 = 93 seconds. These match MAX_TRANSMIT_SPAN (45 s) and MAX_TRANSMIT_WAIT (93 s) in the RFC. The scheme needs one timer and one counter per message and no RTT estimate. That is the simplicity a small device needs, bought with slow recovery.

### WireGuard sizes

From the structures in Linux v7.4 `drivers/net/wireguard/messages.h`:

| Message | Sum | Bytes |
|---|---|---|
| Handshake initiation | type 4 + sender 4 + ephemeral key 32 + encrypted static key (32 + 16) + encrypted timestamp (12 + 16) + two MACs (16 + 16) | 148 |
| Handshake response | 4 + 4 + 4 + 32 + (0 + 16) + (16 + 16) | 92 |
| Data overhead | type 4 + receiver 4 + counter 8 + tag 16 | 32 |

The response is smaller than the initiation, so a forged source address cannot turn a WireGuard host into an amplifier. The interface MTU follows from the last row. With an outer IPv6 header, 1500 - 40 - 8 - 32 = 1420 bytes, which is the default that the driver computes. There is no version field anywhere, because the algorithms are fixed and a name containing "v1" is hashed into every handshake.

### DCTCP against a halving sender

Two senders each have a window of 100 segments. In one round trip, 10% of the bytes are marked, and alpha was already 0.2.

- Standard ECN response as in RFC 3168: any mark halves the window, 100 to 50.
- DCTCP with g = 1/16: alpha = 0.2 x 15/16 + 0.1 x 1/16 = 0.1875 + 0.00625 = 0.19375. The window becomes 100 x (1 - 0.19375 / 2) = 90.3.

The two now share the path at 90 to 50. Repeat this a few times, and it is clear why RFC 8257 wants them in separate queues.

### Checking a Quick-Start approval

A sender uses IP TTL 64 and a random QS TTL of 197. It stores TTL Diff = (64 - 197) mod 256 = 123. The path has 5 routers.

- All 5 approve: the IP TTL arrives as 59 and the QS TTL as 192. (59 - 192) mod 256 = 123, which matches.
- One ignores the option: the IP TTL is 59 and the QS TTL is 193. (59 - 193) mod 256 = 122. This does not match, so the sender uses normal slow start.

The rate is encoded as 40,000 x 2^N bits per second. For N = 9 that is 20.48 Mbit/s. At an RTT of 100 ms, with 1460-byte segments and 40 bytes of headers, the window is (2,560,000 bytes/s x 0.1 s) / 1500 = 170 segments, against 10 with the larger initial window. The gain was real. It just depended on five routers.

## Design lessons

| # | Decision to make | Trade-off | Evidence |
|---|---|---|---|
| 1 | Give the first adopter a benefit alone | You may have to drop features that need everyone | RFC 5218 section 2.1.2; IPv6 in RFC 8170 appendix A.3; Quick-Start in RFC 9049 section 6.3 |
| 2 | Compare yourself with the smallest patch to the old protocol | You may discover that you do not need a new protocol | The 10-segment window against Quick-Start, RFC 9049 section 6.3.2 |
| 3 | Encrypt or authenticate every field that the path does not need | Operators lose visibility, and debugging needs endpoint logs | QUIC's flag-bit incident (Langley 2017, section 7.5); RFC 9065 |
| 4 | Have one version mechanism, and exercise it from the first day | Reserved values and extra tests look like waste | TLS version intolerance, RFC 9170 appendix A.6; RFC 8701 |
| 5 | Choose the substrate for its reach, not its elegance | UDP costs 8 bytes, NAT keepalives and a fallback path | SCTP in RFC 6951 section 1; QUIC in RFC 9308 section 2; CoAP in RFC 8323 section 1 |
| 6 | Separate meaning from wire format | One more abstraction to specify | HTTP semantics in RFC 9110, with three framings below it |
| 7 | Remove options, and add one only when peers are strangers | A fixed suite needs a planned replacement | WireGuard paper, section 1; TLS 1.3 removals, RFC 9846 section 1.3 |
| 8 | State where the protocol is allowed to run, and enforce it | Extra checks and configuration | DCTCP, RFC 8257 sections 1, 4.1 and 5 |
| 9 | Keep separate jobs in separate fields | A few more bytes per packet | TCP's sequence number does both ordering and loss detection; QUIC splits them (Langley 2017, section 3.4) |
| 10 | Measure each feature with an off switch, and delete what does not pay | You will delete work you like | QUIC's error correction; HTTP/2 push and priorities |
| 11 | Plan for the failure of your first release | Fallback code that you hope never runs | ECN, "you get one chance to get it right", RFC 9049 section 6.9.2 |

Three of these deserve more words.

**Lessons 3 and 4 work together.** Encryption protects a field from the path, but it does not protect it from lazy peers. A server can still reject an unknown version inside an encrypted packet. Greasing deals with peers, and encryption deals with the path. TLS 1.3 needed a remedy for both problems, and QUIC took both.

**Lesson 7 is a choice, not a virtue.** WireGuard and TLS 1.3 both removed options, yet TLS kept negotiation and WireGuard did not. The difference is the peer. Ask: can one party upgrade both ends in the same month? If so, a fixed design with a clean replacement is simpler and safer. If not, you need negotiation, protected against downgrade.

**Lesson 5 hides a second decision.** Once you are on UDP you must supply what UDP lacks, including congestion control. The obligations are listed in [[38 - Protocol Design - Reliability, Performance and Security]] and [[19 - UDP and Datagram Transport]].

> [!tip] A one-page exercise for your own design
> **Rule of thumb.** Write five lines before any packet format: problem, constraints, decision, expected outcome, and what would prove you wrong. If the last line is empty, you have no way to decide whether a feature should stay. Test the page by giving it to someone who will implement the protocol, and ask them who has to change first.

## Failure modes

These are failures of designs, seen in the cases above.

| Symptom | Cause | Fix |
|---|---|---|
| Connections fail only when a new version or option is offered | Peers or middleboxes reject values they have never seen | Move the signal to a place that is greased; fall back and retry; measure by network, not only in total |
| The first packets pass and later ones vanish | A middlebox half recognises the protocol, as with QUIC in 2016 | Detect the black hole during the connection as well as at the start; keep a fallback available |
| Works on the company network, fails for some home or office users | UDP or an unknown IP protocol is blocked or rate limited | Provide a TCP path; race the two instead of waiting for a timeout |
| The feature is implemented everywhere and used nowhere | No benefit for the first adopter, or applications cannot supply the input it needs | Narrow it until one party can gain alone; supply a default |
| One stream stalls when another loses data | Multiplexing sits above an ordered transport | Put streams where loss recovery happens, or use separate connections |
| New traffic starves old traffic | A different response to the same congestion signal | Isolate it by queue, or match the behaviour of existing traffic |
| Devices lose their connection when idle | The NAT mapping expired sooner than the keepalive interval | Shorten the interval, use a connection ID, or make reconnection cheap |
| A small protocol grows incompatible dialects | No extension point and no error reasons | Add one general extension field and machine-readable error codes in version 1 |
| A security option is attacked long after it stopped being useful | Old algorithms remain negotiable | Remove them in the new version; bind the negotiation to the handshake keys |

## Debugging

You can see several of these histories on a live Linux host. The first four commands only read local state. The last two open a connection to the named server.

| Question | Command | What to look for |
|---|---|---|
| Is Fast Open used, and does it fail? | `nstat -az 'TcpExtTCPFastOpen*'` | `TCPFastOpenActiveFail` and `TCPFastOpenBlackhole` rising |
| Does Multipath TCP fall back to TCP? | `nstat -az 'MPTcpExtMPCapable*'` | The `Fallback` counters against `SYNTX` and `SYNRX` |
| What does DCTCP believe? | `ss -tin` | `dctcp:(ce_state:...,alpha:...)`; alpha runs from 0 to 1024, where 1024 means 100% |
| Which congestion controls exist, and which may ordinary users select? | `sysctl net.ipv4.tcp_available_congestion_control net.ipv4.tcp_allowed_congestion_control` | DCTCP appears in the first list once loaded |
| Which TLS version did we really get? | `openssl s_client -connect example.com:443` | The reported protocol. In a capture, read `supported_versions`, not the version field |
| Which HTTP version was used? | `curl -sI -o /dev/null -w '%{http_version}\n' https://example.com` | `1.1`, `2` or `3` |

**A method for "it works here but not there".** Compare the same exchange on a good and a bad path, and change one visible thing at a time: port, then substrate (UDP or TCP), then packet size, then version, then options. The last change that turns success into failure names the field that something on the path depends on. This is how the QUIC and TLS teams found their middleboxes, only at larger scale. Tools are in [[36 - Measuring and Debugging Networks]].

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| DCTCP marking fraction | The sender estimates the fraction of *bytes* that met congestion (RFC 8257, section 3.3) | Linux v7.4 uses the ratio of delivered *packets* (`delivered_ce / delivered` in `net/ipv4/tcp_dctcp.c`) | The same for full-sized segments; it can differ when segment sizes are mixed |
| DCTCP scope | MUST NOT be deployed over the public internet without additional measures; management is needed to avoid non-DCTCP peers (RFC 8257, sections 1 and 4.1) | Linux v7.4 falls back to Reno if ECN was not negotiated, but has no check on the peer's location or on its use of DCTCP (`dctcp_init` in the same file) | You must build the fence: set it per route or per socket, and separate the queues |
| Server push | An optional part of HTTP/2, which a client can turn off (RFC 9113, section 8.4) | Chrome disables it by default from version 106 (Chrome for Developers page, read 2026-12-24) | Do not depend on push; this is permitted behaviour, not a violation |

WireGuard has no standards document. Its paper and the kernel are nearly identical, with one harmless difference: the paper refuses a key after 2^64 - 2^13 - 1 messages, while the kernel constant works out as 2^64 - 8130. Both ask for a new key after 2^60.

## Checklist

- [ ] I can name the first adopter and say what they gain on the first day, alone.
- [ ] I have listed every party that must change, and I know who owns each one.
- [ ] I have compared the design with the smallest possible change to an existing protocol.
- [ ] Every field that the path does not need is encrypted, or at least authenticated.
- [ ] There is one version mechanism, and unknown values are sent in normal operation.
- [ ] Unknown extensions are ignored, and a test proves it.
- [ ] The first packet has room to grow.
- [ ] There is a fallback, and it also triggers when a path fails after the first few packets.
- [ ] Ordering, loss detection and identity use separate fields.
- [ ] The scope (one domain or the open internet) is written down and enforced.
- [ ] Each optional feature has a measurement and a date for deciding whether to delete it.
- [ ] Errors carry a reason that a machine can read.

## Try it yourself

1. **Feel head-of-line blocking.** Between two network namespaces, add delay and a little loss. Fetch many small objects over one HTTP/2 connection, and then over several HTTP/1.1 connections. Observe how the slowest objects change as loss rises.
2. **Read a disguise.** Capture a TLS 1.3 handshake to a local test server on loopback. Find every place where a version number appears, and the record that exists only for middleboxes. Observe which one the endpoints really use.
3. **Break an extension.** In a namespace, use a firewall rule set that strips or drops a TCP option on SYN segments. Observe which features disappear silently and which connections fail.
4. **Write your own case.** Take a protocol that you run every day and describe it in five lines: problem, constraints, decision, outcome, lesson. Observe which line is hardest to support with evidence.

## Sources

**RFCs** (status checked in the RFC index on 2026-12-24)

- RFC 9293, Transmission Control Protocol (TCP), section 3.8.5; RFC 7323, TCP Extensions for High Performance; RFC 7413, TCP Fast Open; RFC 6928, Increasing TCP's Initial Window; RFC 8684, TCP Extensions for Multipath Operation with Multiple Addresses; RFC 5925, The TCP Authentication Option; RFC 9438, CUBIC for Fast and Long-Distance Networks; RFC 3168, The Addition of Explicit Congestion Notification (ECN) to IP
- RFC 9110, HTTP Semantics; RFC 9112, HTTP/1.1; RFC 9113, HTTP/2; RFC 9114, HTTP/3; RFC 9218, Extensible Prioritization Scheme for HTTP; RFC 7540 (obsolete, for history)
- RFC 8999, Version-Independent Properties of QUIC; RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport; RFC 9001, Using TLS to Secure QUIC; RFC 9002, QUIC Loss Detection and Congestion Control; RFC 9308, Applicability of the QUIC Transport Protocol; RFC 9369, QUIC Version 2; RFC 9065, Considerations around Transport Header Confidentiality, Network Operations, and the Evolution of Internet Transport Protocols
- RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3 (obsoletes RFC 8446); RFC 8701, Applying GREASE to TLS Extensibility; RFC 9170, Long-Term Viability of Protocol Extension Mechanisms
- RFC 9260, Stream Control Transmission Protocol; RFC 6951, UDP Encapsulation of SCTP Packets; RFC 8831, WebRTC Data Channels
- RFC 8200, Internet Protocol, Version 6 (IPv6) Specification; RFC 1883 (obsolete, for history); RFC 8305, Happy Eyeballs Version 2; RFC 7872, Observations on the Dropping of Packets with IPv6 Extension Headers in the Real World
- RFC 7252, The Constrained Application Protocol (CoAP); RFC 8323, CoAP over TCP, TLS, and WebSockets; RFC 8974, Extended Tokens and Stateless Clients in CoAP
- RFC 8257, Data Center TCP (DCTCP); RFC 4782, Quick-Start for TCP and IP
- RFC 793 (obsolete, for history); RFC 5218, What Makes for a Successful Protocol?; RFC 8170, Planning for Protocol Adoption and Subsequent Transitions; RFC 9049, Path Aware Networking: Obstacles to Deployment (A Bestiary of Roads Not Taken)

**Other specifications**

- MQTT Version 3.1.1, OASIS Standard, 29 October 2014, and MQTT Version 5.0, OASIS Standard, including its appendix C (read 2026-12-24)

**Papers and pages, for history and measurements only**

- M. Honda and others, "Is it Still Possible to Extend TCP?", IMC 2011
- A. Langley and others, "The QUIC Transport Protocol: Design and Internet-Scale Deployment", SIGCOMM 2017
- M. Alizadeh and others, "Data Center TCP (DCTCP)", SIGCOMM 2010
- B. Montazeri and others, "Homa: A Receiver-Driven Low-Latency Transport Protocol Using Network Priorities", SIGCOMM 2018
- J. Donenfeld, "WireGuard: Next Generation Kernel Network Tunnel", NDSS 2017, revision of 1 June 2020; and the WireGuard Known Limitations page (read 2026-12-24)
- Cloudflare blog, "Why TLS 1.3 isn't in browsers yet", 26 December 2017
- Chrome for Developers, "Remove HTTP/2 Server Push from Chrome" (read 2026-12-24)
- Google IPv6 statistics (read 2026-12-24)

**Source code**

- Linux v7.4: `net/ipv4/tcp_dctcp.c`, `drivers/net/wireguard/messages.h`, `drivers/net/wireguard/device.c`, `net/ipv4/proc.c`, `net/mptcp/mib.c`, `include/uapi/linux/in.h`, `Documentation/networking/ip-sysctl.rst`
- iproute2 v7.4.0: `misc/ss.c`

## Self-check questions

1. Why did a larger initial window spread quickly while Quick-Start never did, although both attack the same problem?
2. HTTP/2 removed head-of-line blocking from HTTP. Why did users on lossy paths still see it, and what had to move to fix it?
3. TLS 1.3 uses both GREASE and middlebox compatibility mode. Which problem does each one address?
4. WireGuard has no algorithm negotiation and TLS 1.3 does. Why is each choice reasonable?
5. What did SCTP lose by running directly over IP, and what did it lose when it was wrapped in UDP for WebRTC?
6. Why does DCTCP take more than its share when it competes with standard TCP?
7. What gave QUIC's designers the evidence to remove forward error correction?
8. Your new protocol needs routers to set a field. Which questions should you answer first?

> [!success]- Answers
> 1. The larger window needs only the sender to change, and that sender gains at once. Quick-Start needs both ends and every router, and one router that does not take part cancels the benefit.
> 2. All HTTP/2 streams share one TCP byte stream, and TCP delivers in order, so one lost packet stalls them all. Streams had to move into the transport, where loss recovery happens. That is QUIC.
> 3. GREASE finds peers that wrongly reject unknown values. Compatibility mode gets past devices on the path that expect a handshake shaped like TLS 1.2.
> 4. One administrator normally configures both WireGuard ends and can upgrade them together. A TLS client must talk to servers it has never met, at different stages of upgrade.
> 5. Directly over IP it lost NATs that know only TCP and UDP, and hosts without native support. Inside DTLS and UDP it lost the use of several addresses per association.
> 6. It reduces its window in proportion to the fraction of marks, while standard TCP halves on any mark or loss. For the same mild congestion DCTCP gives up less.
> 7. Large controlled experiments. Search latency did not improve significantly, video got worse, and loss data showed that a single-loss code could help in fewer than 30% of loss episodes.
> 8. Who gains if only some routers do it? Can their hardware do it at full speed? Why should they trust the sender, and the sender trust them? Is the information still true when it arrives? Could the endpoints learn it by themselves?

**Next:** [[40 - Specifying, Testing and Deploying a Protocol]]
