#networking #design

# Protocol Design - Principles

> [!abstract] What you will learn
> - How to decide where a function belongs, using the end-to-end argument, and what the argument does not say.
> - What layering gives you, what it costs, and how to break it on purpose instead of by accident.
> - How to choose framing and how to write a state machine that has no blank cells.
> - The known ways to negotiate versions and features, how each one failed in practice, and what replaced it.
> - Why extension points stop working, and what invariants, active use and greasing do about it.
> - What the robustness principle says, why the IETF's own guidance now limits it, and what to write in a specification instead.
> - What an observer on the path sees of your protocol (its wire image), and how to design for middleboxes you will never meet.
> - Why some protocols are adopted and better ones are not.

## Summary

A protocol is an agreement between programs written by people who may never talk to each other, running over a network that belongs to others, for longer than anyone plans. Most protocol design advice follows from those three facts. The packet format is the easy part. The hard part is deciding what happens when the peer is older, newer, broken or hostile, and what happens when something in the middle has opinions about your packets.

The IETF (Internet Engineering Task Force, the body that publishes most internet protocol standards) and the IAB (Internet Architecture Board, its architecture committee) have written these lessons down. This file reads those documents directly and turns them into decisions. The short version is this table.

| Question | Default answer | Main source |
|---|---|---|
| Where does this function go? | At the ends. The network may help with performance, not with correctness | RFC 1958 section 2.3, RFC 3724 |
| How does a receiver find message boundaries? | An explicit length, with a maximum | RFC 3117 section 3.1 |
| What if an event arrives in the wrong state? | The specification says, for every state | RFC 9293 section 3.10.7 as a model |
| How do peers agree on a version? | One side offers a list, the other picks, and the choice is authenticated | RFC 9846 section 4.3.1, RFC 9368 |
| What does a receiver do with something unknown? | A rule is written for each kind of field: ignore, reject, or let the sender say | RFC 6709 section 4.7 |
| How do extension points stay usable? | Use them from the first day, and grease the rest | RFC 9170, RFC 8701 |
| What about faulty input? | Defined errors, not silent repair | RFC 9413 |
| What may the path see? | Only what you chose to show it | RFC 8546, RFC 8558 |
| Will anyone deploy it? | Only if the party that pays for the change also gains from it, early | RFC 5218 |

> [!info] How much authority these documents have
> Most of the RFCs cited here are Informational. They record experience and advice, not requirements. The rules of a concrete protocol (marked with MUST in its own RFC) come from its standards-track document. In this file, advice with an RFC reference is **Documented**. Advice without one is a **Rule of thumb**: test it against your own case.

The protocols that serve as evidence below, each in one line:

| Name | What it is |
|---|---|
| TCP, UDP | The two common transports: a reliable byte stream, and single datagrams without guarantees |
| QUIC | An encrypted transport on top of UDP, used by HTTP/3 |
| SCTP (Stream Control Transmission Protocol) | A transport with messages and several streams, rarely seen on the internet |
| TLS (Transport Layer Security) | The encryption layer used by HTTPS |
| ICMP (Internet Control Message Protocol) | IP's error and diagnostic messages |
| ECN (Explicit Congestion Notification) | Two bits in the IP header that let a router signal congestion without dropping |
| DNS (Domain Name System) | The internet's name lookup |
| SMTP, FTP, SNMP | Older protocols for mail, file transfer and device management |
| VXLAN, Geneve, GRE | Tunnel formats that carry frames or packets inside other packets |

This file covers principles. [[38 - Protocol Design - Reliability, Performance and Security]] covers the engineering choices (acknowledgements, timers, congestion control, handshakes). [[39 - Protocol Case Studies]] tells the design histories. [[40 - Specifying, Testing and Deploying a Protocol]] covers writing it down and shipping it.

## Before the first header: the questions

RFC 4101 says a protocol model must answer three questions: what problem the protocol is trying to solve, what messages are sent and what they mean, and what the important but unobvious features are (section 2). It suggests writing this model first, as an aid to the design itself (section 1). If you cannot answer the first question in a paragraph, no later choice can be judged.

RFC 3426 adds a list of questions for the design (section 3). A selection, shortened:

- Why this solution, and not an existing protocol?
- Why at this layer, and not another one?
- How does it behave with drops, corruption, reordering and asymmetric routing?
- Does it still perform well if everyone uses it?
- Does it offer so many choices that interoperability suffers?
- Can it be deployed?

RFC 1958 section 3.2 is blunt about the first question: if a previous design has successfully solved the same problem, choose the same solution unless there is a good technical reason not to.

Then settle one more thing, because it changes most of the answers below: **who controls the two ends and the path?**

| Environment | What you control | What becomes possible | What does not change |
|---|---|---|---|
| Public internet | Your endpoint software, perhaps both ends | Fast updates of your own ends | Unknown NATs, firewalls, old peers, hostile traffic |
| One datacenter or cluster | Both ends, switches, MTU, drop policy | New header fields, assumptions about loss and delay, one version at a time | Rolling upgrades still mix versions, hardware still parses only what it knows |
| Embedded or long-lived devices | Little after shipping | Very small and fixed designs | Peers that will never be updated |

RFC 8799 calls the second kind a **limited domain**. It concludes that protocols for such domains are reasonable if the document says how the domain is defined and what happens at its edge (section 5). It also warns that boundaries made only of filter rules leak through human error, and that leaks are much less likely when nodes must be explicitly configured to handle the protocol (section 2). In short: make your private protocol fail closed when it meets a host that was not set up for it.

## The end-to-end argument

### What it says

The argument comes from the paper "End-to-End Arguments in System Design" by Saltzer, Reed and Clark (1984). Its example is a file transfer from host A to host B. Damage can happen on the disk, in the file system, in memory copies, in the network, or through a crash. Suppose the network becomes perfectly reliable. Only one of these threats is gone. The application must still compare a checksum of the file read back from B's disk with the original. And once it does that, the network's perfection was not needed for correctness.

So a function that needs knowledge held by the endpoints can only be completed at the endpoints. Doing part of it lower down can be useful, but, in the paper's words, "only as performance enhancements".

### What it does not say

It does not say the network must be dumb, or that local help is wrong. The paper has a section on performance. If a network loses 1 message in 100, checking only the whole file gets rapidly worse as the file grows. The first worked example below puts numbers on it. Local recovery is then worth having. It is just not something correctness may depend on.

It also does not say what an "end" is. The paper calls identifying the ends a matter of analysing the application. For live voice, the ends are two people, and they would rather lose a syllable than wait for it. For a recorded message, the end is the storage, and every byte matters. The same bits need a different design. **Rule of thumb**: name the end for each guarantee in your protocol. To test it, ask which component would notice if the guarantee were broken, and check that this component is the one that verifies it.

### Fate-sharing: where to keep state

RFC 1958 section 2.3 draws a second conclusion. State about an end-to-end conversation should live only in the endpoints, "in such a way that the state can only be destroyed when the endpoint itself breaks". This is called **fate-sharing**: the conversation dies with a participant and with nothing else.

The network still holds state: routes, for example. RFC 3724 section 2.2 separates two kinds:

| Kind | Meaning | Example | Loss of it costs |
|---|---|---|---|
| **Soft state** | Can be dropped and rebuilt, or expires unless refreshed | A route, a learned MAC address | A short disturbance |
| **Hard state** | The conversation cannot work without it | TCP sequence numbers in an endpoint | The conversation |

A NAT (Network Address Translation, a device that rewrites addresses and ports) breaks this neat picture. Its mapping is state in the middle that a TCP connection cannot live without, so the connection shares fate with a box neither end chose. Connection identifiers that survive a new address or port turn that hard state back into soft state. See [[13 - NAT, Firewalls and Middleboxes]] and [[24 - QUIC]].

### Trust has moved the ends

RFC 3724 section 3.1 names the largest change since the original paper: users no longer trust each other. The same document says trust must become "as firm an architectural principle in protocol design" as end-to-end, and that trust relationships must be defined *before* the protocol is designed, not patched on afterwards (section 4.1.2). A useful first drawing for a new protocol therefore has two kinds of lines: which parties exchange messages, and which parties believe each other.

## Layering and breaking it

Layers promise that you can replace one part without touching the rest. [[01 - How a Packet Travels]] introduces the model and its basic costs. For a designer, three points from RFC 3439 matter:

- **Layers hide information that others need.** Multiplexing and segmentation hide facts that lower layers could use to do better (section 3). HTTP/2 streams inside one TCP byte stream are the best-known case: TCP cannot know that a lost segment matters to only one of them.
- **Layers repeat each other.** Error recovery per hop and again end to end is the example given. Two control loops that solve the same problem at different layers also tend to fight, which is the trouble with TCP inside TCP ([[14 - Tunnels and Overlays]]).
- **Tight coupling makes failures travel.** Section 2.2 describes two effects of size: *amplification*, where a small change causes a large event, and *coupling*, where more simultaneous events mean more unexpected interactions. Its advice is to keep the effect of local changes local, and to add randomness to break up synchronisation. In protocol terms: add jitter to every periodic timer.

### Violations that worked and violations that hurt

A layer violation is a dependency on something another layer did not promise. Some were good trades. Others froze a protocol.

| Violation | What it bought | What it cost |
|---|---|---|
| The TCP and UDP checksums cover IP addresses (the pseudo-header) | Detection of misdelivered packets | Every address translator must also rewrite the transport checksum |
| NICs (network interface cards) understand TCP to segment and merge packets ([[15 - The Linux Packet Path]]) | Far less CPU work per byte | A new transport starts without this help, and hardware must learn it |
| Routers mark congestion in the IP header, and TCP reports it back (ECN) | Congestion signals without loss | Needs changes at both ends and on the path. Deployment took well over a decade (RFC 8170, appendix A.1) |
| NATs and firewalls read transport ports and flags | Address sharing, stateful filtering | New transports on their own IP protocol number do not pass |
| QUIC merges the transport and TLS handshakes | A round trip saved, encrypted transport headers | Cryptography cannot be swapped out as a separate layer, and kernel and NIC help is harder |

The pattern is that a violation between two layers *inside one endpoint* can be undone by shipping new endpoint software. A violation *by something in the path* cannot be undone by you at all. RFC 1958 section 3.6 says "Modularity is good. If you can keep things separate, do so." **Rule of thumb**: merge layers when you own both sides of the seam and can measure the gain. To test it, write down which party would need an update to separate them again. If that party is not you, do not merge.

## Framing

**Framing** is how a receiver finds where one message ends and the next begins. Over UDP or raw IP, each datagram already has edges. Over TCP you get an ordered stream of bytes with no edges at all: one `send()` can arrive as several reads, and several sends as one read. A protocol over TCP must bring its own framing.

RFC 3117 section 3.1 names three approaches:

| Approach | How the end is found | Example given | Good at | Bad at |
|---|---|---|---|---|
| Octet-counting | A length comes first | HTTP bodies with a length | Arbitrary binary data, cheap to process | The sender must know the size before starting |
| Octet-stuffing | A special mark ends the message, and the same mark inside the data is escaped | SMTP, a line with one dot | The sender can start before the message is complete | Both ends must scan every byte |
| Connection-blasting | Closing the connection ends the message | FTP data connections | Simplicity | A new connection per message, and a cut connection looks like a complete message unless something else tells them apart |

RFC 3117 section 3.4 also shows how to remove the weakness of counting: split a message into segments, each with its own length. The sender only needs to know the size of the next segment. HTTP/1.1 chunks, HTTP/2 frames and QUIC STREAM frames all do this, and it is the normal choice today.

### What a good frame header contains

Look at the HTTP/2 frame header (RFC 9113 section 4.1). It is nine bytes and every field answers a design question.

| Field | Bits | Question it answers |
|---|---|---|
| Length | 24 | Where does this frame end? |
| Type | 8 | How do I read the payload? |
| Flags | 8 | Which variations of this type apply? Meaning depends on the type |
| Reserved | 1 | Sent as zero and ignored on receipt |
| Stream Identifier | 31 | Which conversation does it belong to? |

Three details are worth copying:

1. **The length comes first and does not depend on the type.** A receiver can skip a frame it does not understand. Without this, there is no safe extension by new types.
2. **The maximum is negotiated, with a floor everyone supports.** The field allows 2^24 - 1 bytes, but a sender may not exceed 16,384 until the receiver has allowed more. Without a limit, a 24-bit field lets a stranger ask you to buffer 16 MiB.
3. **The specification says what unknown means.** Unknown types are ignored and discarded. Unused flags are sent as zero and ignored.

Also define the length precisely: does it include the header, or not? HTTP/2 excludes its nine bytes. SCTP's chunk length *includes* its four-byte chunk header but not the padding (RFC 9260 section 3.2). Both work. Leaving it unclear does not.

> [!danger] Two ways to find the end means two answers
> If a message carries two indications of its length, two implementations can disagree about which one counts. When one of them is a proxy and the other is a server, the disagreement becomes an attack. HTTP request smuggling is exactly this failure, described in [[29 - HTTP Semantics and HTTP 1.1]]. Have one source of truth for the length, and make any contradiction a fatal error.

Encodings, integer formats and schema rules are the subject of [[32 - Serialization and Wire Formats]].

## State machines

A **state machine** lists the states a participant can be in, the events that can happen, and for each pair the action and the next state. Protocols have one at each end, and they are never perfectly in step, because messages take time and get lost.

The events include more than incoming messages. RFC 9293 section 3.3.2 names three groups for TCP: user calls, incoming segments, and timeouts. A design that lists only messages has forgotten two of them. For a new protocol, add a fourth: signals from below, such as an ICMP error or a changed local address.

### A diagram is not a specification

The TCP state diagram is probably the most copied picture in networking. The RFC warns the reader about it: "This diagram is only a summary and must not be taken as the total specification." It says the diagram covers neither error conditions nor actions without a state change. The real rules are in section 3.10.7, which goes through what to do with an arriving segment state by state.

Interoperability problems live in the blanks. The method is simple: draw the table with states as columns and events as rows, and fill **every** cell with an action, "ignore", "error", or "cannot happen, because...". The third worked example does it for a tiny handshake and shows how a single wrong cell makes the protocol hang forever.

### Rules that keep state machines small

These are rules of thumb. The references show where the idea has been used. To test your own machine, count its cells before and after applying a rule.

- **Give independent things separate machines.** QUIC models the sending part and the receiving part of a stream as two small machines (RFC 9000 sections 3.1 and 3.2). A combined machine would need a state for each combination.
- **Make messages safe to receive twice.** If a lost reply causes a repeated request, the receiver will see duplicates. RFC 9000 section 12.4 states that all frames in that version of QUIC are idempotent, meaning that a second copy of a valid frame causes no undesirable side effects or errors.
- **Every waiting state needs a timer or an owner.** If a state is left only when a message arrives, a lost message or a dead peer makes it permanent. TCP's half-closed states show the cost ([[20 - TCP Connections and State]]).
- **Decide who remembers after the end.** Late packets arrive after a close. Either somebody keeps state for a while, as in TCP's TIME-WAIT, or identifiers are never reused.
- **Create no state for strangers.** RFC 3724 section 4.1.2 notes that a protocol might need to minimise state in the recipient before the sender's credentials have been checked, to avoid memory exhaustion attacks. Details are in [[38 - Protocol Design - Reliability, Performance and Security]].

## Negotiation

Two peers built in different years must find something both can do. There are three separate choices, and it helps to keep them apart: which **protocol**, which **version** of it, and which optional **features**.

### Ways to agree on a version

RFC 6709 section 4.1 lists the strategies that protocols have used.

| Strategy | How it works | Where it breaks |
|---|---|---|
| None | The protocol has no version field | The need for change shows up in other ways |
| Highest mutually supported version | Each side names its highest version, and the lower one wins | Assumes that supporting 5 means supporting 1 to 4 |
| Assumed backward compatibility | Just send the newer version, and old peers read it as the old one | Old peers must really accept it, and new features can never be required |
| Major and minor | Same major means compatible, minor may differ | Old peers must safely ignore what a newer minor adds |
| Minimum and maximum | The client sends the lowest and highest version it speaks, and the server picks | Assumes no gaps in the range |

The same section says a protocol generally needs nothing more complicated than these. The reason is practical: negotiation code gets no real-world test until a second version exists, and by then the first version is everywhere. So it must be simple enough that every implementer of version 1 got it right without a test.

That advice turned out to be necessary but not sufficient. TLS up to version 1.2 used "highest mutually supported version", just as described. The specification was sound. But many servers rejected any higher number instead of answering with their own, and TLS 1.3 could not be offered in that field without breaking connections (RFC 9170 appendix A.6; RFC 9846 section 4.2.2, which calls it "version intolerance").

### The pattern that survived: offer a list, choose one

TLS 1.3 (RFC 9846) moved version negotiation to a different mechanism. The old field is frozen at 0x0303, the number of TLS 1.2. The real versions travel in an extension, `supported_versions`, as a list in order of preference. The server picks one from the list and MUST ignore any it does not know (section 4.3.1).

This is better for three reasons:

1. **It allows gaps.** A client that supports versions 1, 2 and 4 of something can say exactly that.
2. **It allows experiments.** A test version is one more entry in the list, not a number that sorts above everything else.
3. **It can be exercised today.** The client can add a meaningless entry to check that servers ignore unknown ones. RFC 9170 section 3.3 points out that a single "highest version" number cannot be greased in this way.

ALPN (Application-Layer Protocol Negotiation, a TLS extension that selects the protocol inside the connection) has the same shape: a client list, one server choice, and a fatal alert if nothing matches (RFC 7301 sections 3.1 and 3.2). It costs no extra round trip because it travels inside the TLS hello messages.

### Let a lower layer choose

RFC 9170 section 3.2 describes one relatively successful approach: use the selection mechanism of the layer below, because other protocols keep it exercised. IP is the example. Every IP header starts with a four-bit version number, so IPv6 could have used it. In practice that failed, partly because layer 2 devices assumed the IPv4 layout, and IPv6 over Ethernet received its own EtherType, 0x86DD.

ALPN is now the usual choice for application protocols, and the UDP or TCP port selects the protocol below it. Ports should not select *versions*: RFC 7605 section 7.5 says new services SHOULD support versions in-band instead of asking for another port number.

### What negotiation costs

If the client's first message is useful to the server only when the version guess is right, a wrong guess costs a round trip. QUIC shows both cases (RFC 9368 section 2). With *incompatible* versions the server answers with a list and the client starts again. With *compatible* versions the server can convert the first flight and carry on with no extra round trip. The design lesson is to keep the first message's outline stable across versions. RFC 9368 section 2.5 adds that a client should pick its first version to maximise the chance that no restart is needed.

### Protect the choice

Negotiation usually happens before keys exist, so an attacker on the path can edit it and push both sides to something weaker. This is a **downgrade attack**. The defence is to confirm the negotiation afterwards, with keys:

- RFC 7696 section 2.4 says cryptographic algorithm selection SHOULD be integrity protected, and names the downgrade attack that follows if it is not.
- TLS 1.3 authenticates the whole handshake. A TLS 1.3 server that ends up at TLS 1.2 also places a fixed marker in the last eight bytes of its random value: `44 4F 57 4E 47 52 44 01`, which is "DOWNGRD" and a 1 (RFC 9846 section 4.2.3). A TLS 1.3 client that sees it aborts.
- In QUIC, a client that acted on a Version Negotiation packet MUST later check the server's authenticated list and confirm that it would have made the same choice (RFC 9368 section 4).

Falling back outside the protocol undoes all of this. Clients that met version-intolerant TLS servers simply retried with an older version, and RFC 6709 appendix A.3 notes that the rollback protection was then effectively gone. If you must fall back, for example from UDP to TCP, RFC 9308 section 2 requires care: the fallback must not silently violate what the application expects about confidentiality and integrity. The cryptographic side is in [[25 - Cryptography for Protocol Designers]].

### Fewer choices

RFC 1958 section 3.8 says to avoid options and parameters whenever possible. RFC 5321, quoted in RFC 6709 section 1, gives the observed result: "protocols with few options tend towards ubiquity, whereas protocols with many options tend towards obscurity."

Cryptography has the sharpest form of this trade-off, and RFC 7696 argues both sides. Too many algorithms cause harm, because weak ones stay forever (section 3.2). A single fixed suite also causes harm if nothing in the design plans for its replacement (section 3.3). Even then, "the most simple protocol needs a version number to signal which algorithm is being used". So there are two workable designs: negotiate among a few suites, or fix one suite per protocol version and replace the version. WireGuard took the second path ([[39 - Protocol Case Studies]]).

## Versioning and extensibility

A version change replaces rules. An extension adds to them. Extensions are cheaper because old and new peers can mix, so most protocols evolve by extension and change version rarely.

### Routine and major extensions

RFC 6709 section 2 draws the line. An extension is **routine** if the protocol itself does not notice: existing implementations need no change and can ignore it without harm. It is **major** if it changes the protocol's assumptions, message patterns, syntax, extension model, security model or performance. Major extensions need wide review, and often a new version is more honest.

The document also gives the opposite warning: protocols "should not be made more extensible than clearly necessary at inception" (section 3.1). Each extension point is code that must be written, tested and kept working. RFC 9170 section 4.1 adds a reason to have *few* points of wide use instead of many special ones: heavy use of a shared point protects the rare uses of it.

### What to do with the unknown

This is the most important rule in an extensible protocol, and it must be written before the first extension exists. There are four answers.

| Rule | When it fits | Risk | Used by |
|---|---|---|---|
| Ignore | The sender loses nothing if the peer does not take part | The sender does not know it was ignored. Dangerous for security functions | HTTP/2 and HTTP/3 frame types (RFC 9113 section 5.5, RFC 9114 section 9) |
| Reject | Going on without understanding would be wrong | Any new value breaks old peers, so it must be negotiated first | QUIC frame types: an unknown one is a connection error (RFC 9000 section 12.4) |
| Sender decides, by a bit in the type | The receiver cannot judge, but the sender can | Senders may mark too much as critical | SCTP chunks, IPv6 options, Geneve options |
| Ask first | The extension changes the meaning of existing parts | One more thing to negotiate | QUIC transport parameters, HTTP/3 SETTINGS |

QUIC combines two of these. Frames are strict, so an endpoint may send a new frame type only after the peer has announced support in its transport parameters. Transport parameters are lenient: an endpoint MUST ignore those it does not support, and absence means the feature is off (RFC 9000 section 7.4.2). The result is precise. There is one tolerant place to announce things, and no doubt anywhere else. HTTP/3 is lenient for additions, but an extension that changes the meaning of existing components MUST be negotiated first (RFC 9114 section 9).

The sender-decides design deserves a closer look because it solves a real problem. RADIUS (a protocol for authenticating network access) had no such bit. RFC 6709 appendix A.2 describes the effect: a client could receive a vendor attribute carrying, for example, a filter, not understand it, and ignore it. The connection worked and the filter did not. SCTP uses the top two bits of each chunk type to say whether to continue and whether to report (RFC 9260 section 3.2). The fourth worked example decodes them.

A rule of this kind binds only those who find it cheap to obey. IPv6 options carry the same kind of action bits, and routers were told to act on them. RFC 9673 section 5.2 later relaxed this for the Hop-by-Hop header: routers now MAY discard, if so configured, and nodes should not rely on it.

### Reserved fields

Reserved bits are usually labelled "MBZ". RFC 6709 section 4.2 explains that it means "Must Be Zero on transmission, Must Be Ignored on reception", and that a common mistake is to check for zero on receipt and drop the packet. Such a receiver breaks on the first future use.

Protocols can also be more precise. GRE (Generic Routing Encapsulation) splits its reserved bits (RFC 2784 section 2.3). A receiver MUST discard the packet if any of bits 1 to 5 is set, because in an older version they meant that more header follows. Bits 6 to 12 MUST be ignored. That is the right question to ask of each reserved bit: *if a future sender sets this, can an old receiver still parse the packet correctly?* If not, it must reject.

> [!warning] Implementations do not always follow the "ignore" rule
> The Linux VXLAN driver drops packets with reserved bits set, although RFC 7348 says to ignore them. A peer that uses a new VXLAN flag gets silence, not a degraded tunnel. See the table under "Where standards and implementations differ" in the Debugging section.

### Sizing the number space

RFC 6709 section 4.4 names two common mistakes: a version field of two bits or less, and a small parameter space (eight bits or less) that is given out first come, first served with no room for vendors. The method types of EAP (Extensible Authentication Protocol, used for network login) were heading for exhaustion a few years after publication, and the allocation rules had to change.

Leave a way for others to experiment without asking. The old way was a name prefix such as `X-`. BCP 178 (RFC 6648) deprecates it, because successful experiments leak into general use and then need two names forever. Use a space large enough that anyone can pick or register a value cheaply. Numbers set aside for experiments are for experiments: RFC 6709 section 3.2.2 says packets carrying them must not leave the domain where they have meaning. Registries and how to obtain code points are covered in [[40 - Specifying, Testing and Deploying a Protocol]].

## Ossification, and how to resist it

**Ossification** means that a protocol can no longer change, although its specification says it can, because deployed software and devices assume it will look as it always has.

RFC 9170 collects the evidence. The common cause is simple: "Mechanisms that aren't used are the ones that fail most often" (section 2.1). An implementation that rejects unknown values works perfectly until an unknown value appears. Nobody notices the bug, it spreads, and years later a new value fails for a few percent of users. That is enough to stop a deployment.

| Protocol | Extension point | What happened | RFC 9170 |
|---|---|---|---|
| IP | Version field | Unusable over Ethernet, so IPv6 needed a new EtherType | A.3 |
| IPv4 | Reserved addresses 240.0.0.0/4 | Never successfully reclaimed | A.3 |
| DNS | New record types | Hard to deploy for years, so TXT was overloaded | A.1 |
| TCP | New options | Difficult because of middleboxes | A.5 |
| TLS | Version field, server name types | Both abandoned as extension points | A.6 |
| HTTP | Header fields | Work well, because every message uses them | 3.4 |
| SNMP | Version number | Worked: old agents discarded unknown versions, as specified | A.4 |

The last two rows matter as much as the failures. HTTP header fields have an unremarkable design, but implementations meet unknown ones all the time. SNMP's rule was not clever, but it was clear and easy to implement.

### Four defences

**1. Active use.** RFC 9170 section 3 states that extension ability is assured only by using it. The strongest form is dependency: build the basic functions of the protocol on the extension mechanism itself, so that nobody can ship without it (section 3.1). In QUIC, for example, basic limits such as flow control are transport parameters, carried in the same list that later extensions use.

**2. Greasing.** GREASE stands for "Generate Random Extensions And Sustain Extensibility" (RFC 8701). Some values are reserved forever and mean nothing. Endpoints send them at random, and correct peers ignore them. An intolerant peer fails at once, while it is still new and fixable.

| Protocol | Reserved pattern | Used in |
|---|---|---|
| TLS | 0x0A0A, 0x1A1A, up to 0xFAFA | Extensions, groups, versions and signature algorithms. Cipher suites and ALPN use the same byte pairs (RFC 8701 section 2) |
| QUIC versions | 0x?a?a?a?a | Forces version negotiation (RFC 9000 section 15) |
| QUIC transport parameters | 31 * N + 27 | RFC 9000 section 18.1 |
| HTTP/3 | 0x1f * N + 0x21 | Frame types, stream types, settings and error codes (RFC 9114) |

The values are spread out to discourage implementers from treating them as special cases instead of ignoring everything unknown. RFC 8701 section 5 adds a subtle point about randomness. If the client varies its behaviour on every connection, a broken server fails only sometimes and an automatic retry hides it. Keeping the choice fixed for a period, such as one software release, makes failures repeat and get noticed.

Greasing has limits. It tests that unknown values are *ignored*, not that a real extension *works*. RFC 9170 section 3.3 calls it superficial for this reason, and says its success is not proven beyond some cases with TLS. It also needs someone to collect the errors (section 4.4).

**3. Invariants.** Say what will never change, so that everything else is free to. QUIC does it in a separate document, RFC 8999. The fixed part is tiny: one header-form bit, the version, and the connection IDs with their lengths in long headers. Its appendix A is just as useful. It lists plausible assumptions about QUIC that are wrong, such as "QUIC packet numbers increase by one for every packet sent". TLS states its invariants in RFC 9846 section 9.3, and there they are mainly rules of behaviour for servers and middleboxes.

**4. Encryption.** What an outsider cannot read, it cannot come to depend on. RFC 9170 section 4.3 calls this limiting participation. It works against the path. It does not work against a sloppy peer, which holds the keys.

> [!example] The bit that taught the lesson twice
> QUIC version 1 sets the second bit of the first byte to 1 in most packets, and endpoints MUST discard packets where it is 0, except for Version Negotiation (RFC 9000 section 17.2). It helps to tell QUIC apart from other protocols on a shared port. But a bit that never varies will be assumed to never vary. RFC 9287 therefore lets an endpoint announce that it accepts either value, and the peer should then set it unpredictably. QUIC's designers knew all about ossification and still needed a later RFC to free one bit.

### Undoing ossification

It is possible, and expensive. DNS extensions (EDNS) met servers that mishandled them, so resolvers added a fallback, and the fallback let the broken servers live on. In 2019 a coordinated "flag day" removed the workaround (RFC 9170 section 3.5). ECN is another recovery: servers were first made willing to accept it but not to ask for it, which carried little risk. Support among the top million web servers rose from near zero in 2008 to 11% in 2011 and 65% in late 2014 (RFC 8170 appendix A.1). The Linux default for `tcp_ecn` still has this shape: accept ECN on incoming connections, do not request it on outgoing ones.

## The robustness principle and its critique

### The principle

The first RFC form is in the IP specification of January 1980 (RFC 760): "an implementation should be conservative in its sending behavior, and liberal in its receiving behavior." The TCP specification of the same month (RFC 761 section 2.10) gave it its name and the wording people remember: "be conservative in what you do, be liberal in what you accept from others." RFC 1122 section 1.2.2 repeats it for hosts, and it is often called Postel's law after the editor of the early RFCs.

RFC 760 gives the reason in the sentence before: the specification tries to be explicit, but "there is the possibility of differing interpretations". It was advice for getting several young implementations of an imperfect text to work together at all.

### The critique

RFC 9413, "Maintaining Robust Protocols" (IAB, 2023), separates three things that hide behind the word "robust" (section 2):

| Meaning | Still good advice? |
|---|---|
| Survive software defects without collapsing | Yes |
| Survive hostile input | Yes |
| Accept input the specification does not allow, and guess what was meant | No longer considered best practice in all scenarios |

The third kind has a cost that grows with time, which section 4.1 calls **protocol decay**:

1. A sender has a small bug. Receivers tolerate it, so nobody tells the sender.
2. The bug spreads, because everything appears to work.
3. Now every new receiver *must* tolerate it. The bug has become part of the protocol, but it is not in the document.
4. New implementers must discover these unwritten rules by testing against everyone else.

The document's example is TLS. Some servers closed the connection if the ClientHello ended with an empty extension. Clients had to learn to put a non-empty one last.

Section 4.2 describes two stable outcomes. If most implementations are strict, a new faulty one fails on its first day and gets fixed. If most are lenient, faults accumulate. Early implementations decide which way it goes, so strictness is cheapest at the start and nearly impossible to add later.

### What to do instead

**Documented** advice from RFC 9413:

- **Define the handling of bad input in the specification** (sections 2.2 and 5.1). Tolerance that is written down is not guessing. It is part of the protocol.
- **Prefer a fatal error for conditions the document does not cover** (section 5.1, "virtuous intolerance"), so that the fault gets attention.
- **Send an error that explains itself.** QUIC's error frames are named as a mechanism that helped implementers improve their software. Watch out for one exception: an endpoint without state that answers every bad packet from strangers can be used for denial of service, so there silence may be right.
- **Maintain the protocol.** Fix the specification or the implementation instead of working around either.

Ignoring an unknown extension is not a use of the robustness principle. It is following a rule, and the two are often confused (section 2.2).

### Strict does not mean fragile

The size of the reaction matters. BGP (Border Gateway Protocol) required a session reset for any malformed UPDATE message. The rule was strict and clear, but the blast radius was wrong: resetting a session removes all of its routes, including the good ones. Worse, routers pass on optional attributes they do not understand, so the router that reset its session was often far from the one that made the mistake. RFC 7606 replaced the reset in most cases with "treat-as-withdraw": only the routes in the faulty message are removed, and the session lives.

So for each error, decide its **scope**: the message, the stream, or the connection. HTTP/2 and QUIC both define separate stream errors and connection errors. A good rule is the smallest scope at which both sides still agree about the state. If a length field is wrong, framing is lost and the connection must go. If one request is malformed but its frame is intact, only that stream needs to end.

### Where the advice does not apply

RFC 9413 section 3 limits itself: its approach depends on the ability to update implementations. If you ship devices that will never be updated, some tolerance is the only option left, and it should be written down as such.

## Wire image and path signals

The **wire image** of a protocol is everything an observer can learn who does not take part in it. RFC 8546 section 2 defines it as the sequence of packets, their contents, and the time and place of observation. Two consequences are easy to miss:

- **It is more than the cleartext header bits.** Packet sizes and timing are part of it, and encryption does not hide them (section 3).
- **It is what the path reacts to, not your specification** (section 1).

The key observation, from section 4, is that "all observable parts of a protocol's wire image will eventually be used by devices on path". Whatever is visible will be used by someone, and then it is hard to change.

### Three levels of protection

| Field is | The path can | Example |
|---|---|---|
| Clear and unprotected | Read and change it | Most of the TCP header |
| Clear but integrity protected | Read it. A change is detected by the receiver | The version and connection ID in protected QUIC packets |
| Encrypted | Learn only that it exists | QUIC packet numbers and frames |

Timing, loss and order can never be fully protected, because the network itself changes them (section 3.3).

### Implicit and explicit signals

TCP was not designed to talk to the path, but the path listens. Firewalls open a pinhole on a handshake and close it after a FIN or RST. Operators compute delay from sequence numbers and acknowledgements. RFC 8558 calls these **implicit signals**: messages meant for the peer, used by others.

Its recommendation in section 4 is the core rule for new designs:

- Encrypt and authenticate the signalling meant for the endpoints' state machines.
- Expose something only with the intent that the path uses it, and integrity-protect it.
- Keep exposed signals separate from the signals that drive the endpoints.

The QUIC **spin bit** is a small example of an explicit signal. The client flips it once per round trip and the server reflects it, so an observer can measure the round-trip time (RFC 9000 section 17.4). It is optional. It has no effect on the endpoints. And it is protected against its own ossification: even endpoints that support it MUST switch it off on at least one in 16 paths or connection IDs, so that observers cannot assume it is always there.

RFC 9419 turns this into questions to answer for each signal (section 1): which entities must consent, what is the minimum information each needs, what effect should it have, what is the smallest set of entities involved, and which mechanism and trust level fits? Section 2.5 adds a limit in the other direction. A signal *from* the path should have limited impact. An ICMP message may change the packet size used on that path, but it should not be able to close a connection that can use another path.

### The honest cost of hiding everything

Encryption has a price, and RFC 9065 is devoted to it. Operators use transport headers to locate faults, plan capacity and detect attacks. With encrypted headers a network team can no longer see retransmissions in a capture. If you design an encrypted protocol, you must provide the replacement: good endpoint logs, counters, and perhaps a deliberate signal. See [[36 - Measuring and Debugging Networks]].

Hiding also has a limit set by forwarding. Load balancers need something stable to hash, or packets of one flow will scatter. If you hide the flow, give the path an opaque value to use instead ([[33 - Load Balancing and Proxies]]).

> [!tip] Signals cannot be trusted by the path either
> When a visible signal is separate from the real protocol state, an endpoint can lie in it without its peer noticing (RFC 8546 section 4.2, RFC 8558 section 6). Never design a signal that gives better treatment to whoever sets a bit.

## Designing for middleboxes

A **middlebox** is any device on the path that does more than normal IP forwarding: NATs, firewalls, load balancers, proxies and others. RFC 3234 section 2 lists 22 kinds. [[13 - NAT, Firewalls and Middleboxes]] explains how they behave. For the designer, they mean that the path has an opinion about every packet format, and that you cannot ask it in advance.

| Fact about paths | Design consequence |
|---|---|
| Some middleboxes support only TCP and UDP (RFC 8085 section 3) | On the internet, build on UDP or TCP. A new IP protocol number is for networks you control |
| Studies found that 3% to 5% of networks block all UDP (RFC 9308 section 2, citing measurements from 2016) | Have a fallback, or accept failing there |
| State for UDP flows is kept for a much shorter idle time than for TCP. A 2010 study cited in RFC 9308 section 3.2 found that it can expire after 30 seconds | Send keepalives, or be able to recover when the mapping has changed |
| Per-flow state is normally created by a packet from the inside (RFC 8085 section 3.5) | The side behind the NAT must speak first |
| Unknown TCP options meet interference (RFC 9170 appendix A.5) | An extension of an existing protocol must survive being ignored or removed |
| Devices apply policies that block unknown things on purpose (RFC 9170 section 2) | No technical trick makes every path work. Report the failure clearly |

### Fail softly or do not depend on it

RFC 9170 appendix A.5 compares two TCP extensions. Multipath TCP falls back to plain TCP if the path removes its options, so a bad path costs only the benefit. TCP Fast Open put data into the first packet and depended on the extension working. The RFC says that "very few network paths" were intolerant, and that it still could not be deployed as a result. **The share of paths that break matters less than what happens to a user on such a path.**

Linux shows what living with this looks like. The kernel has settings whose only purpose is to notice that the path mishandled an extension and to stop using it:

```properties
# documented defaults in Linux v7.4, Documentation/networking/ip-sysctl.rst
# accept ECN when asked, do not request it
net.ipv4.tcp_ecn = 2
# fall back to non-ECN if an ECN connection misbehaves
net.ipv4.tcp_ecn_fallback = 1
# client side of TCP Fast Open is on
net.ipv4.tcp_fastopen = 1
# pause Fast Open after a suspected firewall black hole (0 = detection off)
net.ipv4.tcp_fastopen_blackhole_timeout_sec = 0
```

**Rule of thumb**: write the fallback at the same time as the feature, and give it a counter. To test it, run your protocol in a network namespace with a rule that drops, one at a time, each new thing it does, and check that a user notices only a delay.

### Look like something, or look like nothing

TLS 1.3 includes a **compatibility mode**. The client sends a session ID it does not need, and both sides may send a `change_cipher_spec` record that means nothing, so that the handshake resembles a TLS 1.2 resumption (RFC 9846 appendix E.4). It exists because measurements found that many middleboxes misbehave when TLS 1.3 is negotiated. It is the price of evolving *in place* on a protocol that others learned to read.

The alternative is QUIC's: a new protocol on UDP that shows almost nothing from the beginning. The cost is losing the good treatment and long timeouts that TCP receives. A third way is to use an existing protocol as the carrier. HTTP passes almost everywhere, and RFC 9205 describes how to build on it properly. Substrates are compared in [[38 - Protocol Design - Reliability, Performance and Security]].

### Asking the network for help

Many designs needed cooperation from routers. RFC 9049 studies a set of them, most of which were not widely deployed, and the reasons repeat (section 4). Operators had to pay while others benefited. Every router on the path had to be upgraded before anyone gained. State was needed per connection. Packets left the fast path (the hardware route through a router) for a slow processor. And ends and routers had no reason to trust each other. The document sorts its lessons by whether they always apply. Benefits for early adopters, benefits during partial deployment, and a plan for failure are in the "Invariant" group (section 3).

If your idea needs the network, first check whether an endpoint could learn the same thing from a few round trips of measurement. Section 3 says that in this case implementers are unlikely to be eager to add the complexity.

## Simplicity

RFC 1958 section 3.5 says: "Keep it simple. When in doubt during design, choose the simplest solution." RFC 1925, an April 1st RFC that engineers quote seriously, says that perfection in protocol design is reached "not when there is nothing left to add, but when there is nothing left to take away".

Simplicity needs a measure, or it is only a matter of taste. **Rule of thumb** measures, each of which can be counted during design:

- The number of cells in the state table.
- The number of optional features, and the number of combinations they allow. With *n* independent options there are 2^n variants to test.
- The number of ways to express the same thing. Each extra way is a chance for two parsers to disagree.
- The number of timers, and the pairs of timers that affect each other.
- The number of round trips and messages before the first useful byte.

RFC 3439 section 2 states the simplicity principle for networks: complexity is the primary mechanism that impedes efficient scaling. Section 3.1 warns that optimisation itself adds complexity and couples parts more tightly. That is a warning to a reader who wants an *efficient* protocol: find the one cost that dominates in your use case, remove it, and leave the rest plain.

Simple does not mean naive. Moving complexity out of the document often moves it into the implementations, where each one solves it differently. A protocol that says nothing about congestion, retries or closing has not become simpler. It has passed on the work. File [[19 - UDP and Datagram Transport]] shows what that looks like.

## What makes a protocol succeed

RFC 5218 studied successful and failed protocols. It calls a protocol **successful** if it meets its goals and is widely deployed, and **wildly successful** if it goes far beyond its original purpose or scale (sections 1.1 and 1.2).

| Stage | Factor | Section |
|---|---|---|
| Initial success | Positive net value: it meets a real need, and benefits exceed costs *for each party that must change* | 2.1.1 |
| | Incremental deployability: early adopters gain before others join | 2.1.2 |
| | Open code | 2.1.3 |
| | Freedom from usage restrictions | 2.1.4 |
| | Open specification | 2.1.5 |
| | Open maintenance | 2.1.6 |
| | Good technical design | 2.1.7 |
| Wild success | Extensible | 2.2.1 |
| | No hard scalability bound | 2.2.2 |
| | Threats sufficiently mitigated | 2.2.3 |

The conclusions in section 3 are uncomfortable. The most important initial factors are filling a real need and being incrementally deployable. Technical quality was in most cases not a primary factor. It matters later, for *staying* successful.

Some of its cases:

| Case | Reading | Appendix |
|---|---|---|
| NAT | One party installs it, and that party benefits at once | A.8 |
| Multicast between domains | Every router on the path must change, while applications get the benefit. Application overlays won | A.4 |
| WEP, the first Wi-Fi encryption | Poor cryptography, but incrementally deployable and without an alternative. Widely deployed anyway | A.6 |
| IPv4 against IPX | IPX was arguably better at first. IPv4 had open code | A.2 |
| SSH | Costs and benefits were with the same people, and no key infrastructure was needed first | A.3 |

RFC 8170 adds the plan. A transition plan should cover what is deployed today, the incentives of each party, phases with criteria for moving on, a way to measure success, a contingency plan, and communication (section 5). It also tells you to prepare for the end at the start: a protocol that plans for its own replacement makes later transitions easier (section 2).

> [!tip] A one-line test for adoption
> Fill in this sentence: "If only *one* party installs this, that party gains *this*, on the first day." If you cannot, you need either both ends under your control, a fallback that costs nothing, or a different design.

## Worked examples

> [!info] How these examples were built
> All bytes and numbers are illustrative. They were constructed offline from the field definitions in the cited RFCs and checked with a short Python script. No packet was sent or captured.

### 1. End-to-end check with and without local help

This follows the paper's own scenario: a file is sent as *n* messages, and the network loses 1 in 100. Assume independent losses.

**Design A**: no local recovery. Send everything, compare one checksum at the end, and start again if it fails. The chance that one attempt is complete is 0.99^n, and the expected number of attempts is 1 / 0.99^n.

| Messages | Chance that all arrive | Expected full attempts |
|---|---|---|
| 10 | 0.904 | 1.1 |
| 100 | 0.366 | 2.7 |
| 1000 | 0.0000432 | about 23,000 |

**Design B**: retransmit each lost message separately. Each message needs 1 / 0.99 = 1.01 transmissions on average, so 1000 messages need about 1010, plus one final check.

Both designs are *correct*, because both compare the checksum at the end. Only B is *usable* for large files. This is the paper's point in numbers: lower-level recovery is a performance tool. And if B is used without the final check, it is fast and no longer correct, because damage on the disk or in memory goes unnoticed.

### 2. What framing costs

A sender has one message of *n* bytes and frames it in three ways:

- a fixed 32-bit length,
- HTTP/2 DATA frames, with nine bytes each and at most 16,384 bytes of payload by default,
- one HTTP/3 frame, with a one-byte type and a QUIC variable-length integer for the length (RFC 9114 section 7.1).

The variable-length integer uses 1 byte up to 63, 2 bytes up to 16,383 and 4 bytes up to 1,073,741,823 (RFC 9000 section 16).

| Message | Fixed 32-bit length | HTTP/2 | HTTP/3 |
|---|---|---|---|
| 40 bytes | 4 (10%) | 9 (22.5%) | 1 + 1 = 2 (5%) |
| 1,000 bytes | 4 (0.4%) | 9 (0.9%) | 1 + 2 = 3 (0.3%) |
| 100,000 bytes | 4 (0.004%) | 7 frames, 7 * 9 = 63 (0.063%) | 1 + 4 = 5 (0.005%) |

The number of HTTP/2 frames is 100,000 / 16,384 = 6.1, rounded up to 7.

The encoding of the length 1,000 is `43 e8`. In binary, 1000 is 0x03e8, and the top two bits `01` say "two bytes": 0x4000 + 0x03e8 = 0x43e8.

Do not read the table as "HTTP/3 is better". HTTP/2 spends its extra bytes on a stream number, which in HTTP/3 is paid for in the QUIC layer below. The real lesson is that framing overhead matters only for small messages. If your use case is many small messages, optimise it. If it is bulk transfer, choose the simplest header.

### 3. A handshake with a blank cell

A tiny protocol runs over a network that can lose messages. The client sends HELLO, the server answers ACCEPT, and both are then open.

First draft of the specification: "The client sends HELLO. On HELLO, the server opens and sends ACCEPT. On ACCEPT, the client opens. If no answer comes, the client repeats HELLO."

Here is the state table with all cells drawn:

| Event | Client IDLE | Client WAIT | Client OPEN | Server LISTEN | Server OPEN |
|---|---|---|---|---|---|
| User opens | send HELLO, go to WAIT | ignore | ignore | - | - |
| HELLO arrives | - | - | - | send ACCEPT, go to OPEN | **not specified** |
| ACCEPT arrives | ignore | go to OPEN | ignore (duplicate) | - | - |
| Timer | - | send HELLO again | - | - | - |

One cell is blank. An implementer sees a HELLO on an open connection, considers it an odd duplicate, and ignores it. That seems reasonable, and it is wrong:

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: HELLO
    Note over S: LISTEN to OPEN
    S--xC: ACCEPT (lost)
    Note over C: WAIT, timer fires
    C->>S: HELLO again
    Note over S: OPEN, not specified, ignored
    Note over C,S: repeats forever
```

The server thinks the connection is open. The client waits forever. A script explored every reachable state of three variants, where each direction holds at most one message and any message may be lost. It then counted the states from which "both open" can no longer be reached.

| Variant | Reachable states | Stuck states |
|---|---|---|
| Client never repeats HELLO | 6 | 2 |
| Client repeats, server ignores HELLO in OPEN | 9 | 2 |
| Client repeats, server answers HELLO again in OPEN | 10 | **0** |

The fix is one cell: "HELLO in OPEN: send ACCEPT again". The timer alone did not help, which is why the bug survives a quick test: with no loss, all three variants work. The method (model checking) is described in [[40 - Specifying, Testing and Deploying a Protocol]].

The model is deliberately small. The fixed variant still lets anyone create server state with one packet and cannot tell an old HELLO from a new one. [[20 - TCP Connections and State]] shows what it takes to solve those.

### 4. Reading an "unknown" rule from a type number

SCTP and IPv6 both put the action for unrecognised items in the top two bits of the type. The action therefore works for types that did not exist when the receiver was written.

| Top bits | SCTP chunk (RFC 9260 section 3.2) | IPv6 option (RFC 8200 section 4.2) |
|---|---|---|
| 00 | Stop, discard the chunk and all after it | Skip and continue |
| 01 | Same, and report it | Discard the packet |
| 10 | Skip and continue | Discard, send ICMP even if the destination was multicast |
| 11 | Skip, continue and report it | Discard, send ICMP only if the destination was not multicast |

Decode three SCTP chunk types from `include/linux/sctp.h`:

| Type | Binary | Top bits | A receiver that does not know it will |
|---|---|---|---|
| 0x40, I-DATA | 0100 0000 | 01 | stop, discard and report |
| 0x84, PAD | 1000 0100 | 10 | skip silently |
| 0xC0, FORWARD-TSN | 1100 0000 | 11 | skip and report |

The choices make sense. Padding carries nothing, so skipping it is always right. I-DATA carries user data in a new format, so quietly continuing would lose data. Linux implements this as a mask with 0xc0 and four cases (`sctp_sf_unk_chunk()`).

Now compare the two columns: the *same bits mean different things*. In SCTP, 00 is the strict end. In IPv6, 00 is the lenient end. If you copy a mechanism, copy its values too, or people who know the original will misread yours.

### 5. Greasing a version list in TLS

A client that speaks TLS 1.3 and 1.2 sends this `supported_versions` extension:

```text
00 2b  00 07  06  3a 3a  03 04  03 03
```

| Bytes | Field | Value |
|---|---|---|
| `00 2b` | Extension type | 43, supported_versions |
| `00 07` | Extension length | 7 = 1 length byte + 6 |
| `06` | List length in bytes | 6, so three versions of 2 bytes |
| `3a 3a` | First choice | A GREASE value (RFC 8701 section 2) |
| `03 04` | Second choice | TLS 1.3 |
| `03 03` | Third choice | TLS 1.2 |

- A correct server ignores `3a 3a`, although it is listed first, and picks `03 04`.
- A server that looks only at the first entry, or rejects unknown ones, fails now. Its developer finds out during the first test and not in ten years.
- A server that *selects* `3a 3a` is broken too. The client MUST fail the connection. It needs no special code, since it already rejects versions it does not support (RFC 8701 section 3.1).

How visible is a failure? Suppose a broken server trips over only some GREASE placements, and a client that randomises on every connection hits one with probability 5%. With one automatic retry, users see an error in 0.05 * 0.05 = 0.25% of attempts, and with two retries in about 0.0125%. The bug is still there, but it is now almost invisible. With a placement fixed for a whole release, the clients that hit it fail *every* time, and somebody files a report. This is the reasoning behind the advice in RFC 8701 section 5.

### 6. Version negotiation with only the invariants

A client forces version negotiation by using a reserved version. This is the start of its QUIC long header:

```text
ca  1a 2a 3a 4a  08  83 94 c8 f0 3e 51 57 08  00
```

| Bytes | Field (RFC 8999 section 5.1) | Value |
|---|---|---|
| `ca` = 1100 1010 | Header form, then seven version-specific bits | Top bit 1: long header |
| `1a 2a 3a 4a` | Version | Every low half-byte is `a`, so it is reserved |
| `08` | Destination connection ID length | 8 |
| `83 94 c8 f0 3e 51 57 08` | Destination connection ID | Chosen by the client |
| `00` | Source connection ID length | 0, so the field is empty |

That is 1 + 4 + 1 + 8 + 1 = 15 bytes that *any* QUIC endpoint of any version can parse. The rest means nothing without knowing the version. A server that does not know 0x1a2a3a4a answers:

```text
ea  00 00 00 00  00  08  83 94 c8 f0 3e 51 57 08  00 00 00 01  5a 6a 7a 8a
```

- Version 0 marks a Version Negotiation packet.
- The connection IDs are swapped. The server's destination is the client's source (empty, length `00`), and its source is the client's destination (length `08` and eight bytes). An attacker who cannot see the client's packet would have to guess these bytes.
- The list offers version 1 and one reserved value, so the client's own tolerance is tested as well.
- The size is 1 + 4 + 1 + 0 + 1 + 8 + 4 + 4 = 23 bytes.

The whole mechanism needs one bit, one number and two lengths. Everything else in QUIC may change. Its weakness is also visible: nothing here is authenticated, and that is why RFC 9368 checks the list again once keys exist.

### 7. Choosing an error message with min and max versions

RFC 6709 section 4.1 gives an algorithm for the minimum and maximum scheme that helps even when it fails. The client sends its range, and the server answers with one version.

| Client range | Server speaks | Server answers | Client can say |
|---|---|---|---|
| 2 to 4 | 1, 2, 3 | 3, the highest common version | Connected with version 3 |
| 1 to 2 | 3, 4 | 3, the lowest version above the client's maximum | "You need to upgrade to at least version 3" |
| 4 to 5 | 1, 2 | 2, the server's highest | "The server must be upgraded to at least version 4" |

The answer in the last two rows is not used for communication. It exists only so that a person gets a useful sentence. That costs nothing on the wire and saves support work for years.

## Design lessons

**1. Name the end for every guarantee.**
Decision: for each promise (delivery, order, integrity, secrecy), write down which component checks it.
Trade-off: checks at the true end cost an extra confirmation, and the layers below may repeat some of the work.
Evidence: RFC 3724 section 2.1 points out that knowing the network delivered a packet was never very useful. The sender wants to know that its peer *processed* it, and an application may need its own acknowledgement with a status.

**2. Keep conversation state where the conversation lives.**
Decision: put hard state only in the endpoints. Let anything in the middle hold state that can be rebuilt.
Trade-off: endpoints carry identifiers in packets that the middle could otherwise have remembered.
Evidence: RFC 1958 section 2.3 on fate-sharing. RFC 9049 section 4.7 lists per-connection state in routers as an obstacle to deployment.

**3. Fill every cell of the state table before you write code.**
Decision: for each state and each event (message, timer, user call, signal from below), specify the action.
Trade-off: a longer document and some dull work.
Evidence: worked example 3, where one blank cell stops a five-state protocol. RFC 9293 devotes section 3.10.7 to this and warns against using the diagram as the specification.

**4. Write the rule for the unknown first.**
Decision: for each type, flag and field, choose between ignore, reject and sender decides.
Trade-off: "ignore" is easy to deploy but hides missing security functions. "Reject" is safe but requires negotiation first.
Evidence: RADIUS had no mandatory bit, so receivers could not know what was safe to skip (RFC 6709 appendix A.2). QUIC uses strict frames together with lenient transport parameters (RFC 9000 sections 12.4 and 7.4.2).

**5. Negotiate by list, and authenticate the result.**
Decision: one side offers everything it supports, the other chooses, and both confirm the exchange under keys.
Trade-off: a few more bytes in the first message, and the offer is often readable on the path.
Evidence: TLS had to abandon "highest version wins" (RFC 9170 appendix A.6). RFC 9368 section 4 defines the later check for QUIC.

**6. Use every extension point in the first release, or remove it.**
Decision: carry your own basic parameters through the extension mechanism, and grease the values you do not use yet.
Trade-off: some useless bytes, and occasional failures with broken peers that somebody must investigate.
Evidence: RFC 9170 section 3. HTTP fields stayed usable and TLS name types did not.

**7. Be strict early, with errors that explain.**
Decision: reject what the specification forbids, at the smallest scope that is safe, and say why.
Trade-off: early users see more failures. Peers that cannot be updated may be excluded.
Evidence: RFC 9413 sections 4.2 and 5.1. RFC 7606 shows the other half: a strict rule with too wide a scope had to be corrected.

**8. Decide what the path sees, bit by bit.**
Decision: encrypt by default, expose a field only for a named reader, and publish the invariants.
Trade-off: operators lose tools, and offloads and debugging get harder. You owe them a replacement.
Evidence: RFC 8558 section 4, RFC 8546 section 4, and RFC 9065 for the cost.

**9. Assume that a small share of paths will break you.**
Decision: design each new behaviour so that its failure costs performance and not connectivity.
Trade-off: a second code path that must be tested too.
Evidence: Multipath TCP and TCP Fast Open in RFC 9170 appendix A.5. RFC 9308 section 2 requires applications over QUIC to plan for blocked UDP.

**10. Put the benefit where the cost is.**
Decision: make the first party to install the protocol gain something alone, or keep both ends under one owner.
Trade-off: the first version may solve a narrower problem than you wanted.
Evidence: RFC 5218 section 3. Its recommended question is whether a niche allows complexity to be *removed*.

**11. Spend complexity on one thing.**
Decision: choose the one cost your use case cannot accept, and design for that. Reuse proven parts for the rest.
Trade-off: you are average at everything else.
Evidence: RFC 1958 sections 3.2 and 3.5, and RFC 3439 section 3.1 on the diminishing return of optimisation.

### Where the principles conflict

These documents do not add up to one algorithm. The conflicts are where the design work is.

| Pull one way | Pull the other way | How to decide |
|---|---|---|
| Keep it simple (RFC 1958) | Make it extensible (RFC 6709) | One extension mechanism, used by the protocol itself |
| Show nothing to the path (RFC 8558) | Let operators find faults (RFC 9065) | Hide by default. Add one signal at a time, each with a named use |
| Be strict (RFC 9413) | Interoperate with what is out there | Strict when the protocol is new. Document the exceptions when it is old |
| Good design (RFC 1958) | Ship early (RFC 5218, and RFC 1958 section 3.7 itself) | Get the parts right that cannot change later: framing, identifiers, negotiation, the unknown rule |
| Allow algorithm choice (RFC 7696 section 3.3) | Avoid too many choices (RFC 7696 section 3.2) | Few suites, or one suite for each version |

The fourth row is the most useful one in practice. You can fix a bad timer in the next release. You cannot fix a missing length field.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| A new version or option fails for a few percent of peers and works in every test | Intolerance: the peer rejects unknown values instead of ignoring them | Offer a list, grease from the first release, collect errors, contact the owners of broken peers |
| The connection falls back to an old version although both ends support the new one | A downgrade: an attacker, a middlebox, or a client that retries with an older version by itself | Authenticate the negotiation, remove the silent retry, log every fallback |
| Two implementations agree in the lab and disagree in production | A blank cell in the state table, or tolerance that hid a bug | Complete the table, add the case to the test vectors, reject what is not specified |
| One side is open, the other waits forever | The last handshake message was lost, and the repeated request is ignored | Answer duplicates again, and give every waiting state a timer |
| A stream of messages turns into garbage after one error | Framing lost: wrong length, or a length whose definition is unclear | Close the connection. Say in the specification what the length includes |
| Memory grows without limit on receipt | A length field trusted without a maximum | Set a limit, announce it, and reject larger frames before allocating |
| A security feature is configured, and is not active | An unknown extension was ignored silently | Mark it as mandatory, or require confirmation from the peer |
| One malformed message removes everything | The scope of the error is too wide | Define errors for message, stream and connection separately |
| It works on most networks and not at all on some | UDP blocked, or an option removed or dropped | Fallback with the same security, a clear error, a counter for each cause |
| It breaks only after a quiet period | A NAT or firewall forgot the flow | Keepalive, or an identifier that survives a new port |
| All clients act at the same moment and overload the server | Synchronised timers | Add random jitter to periodic and retry timers |
| The protocol works well and nobody uses it | Costs and benefits fall on different parties | Find a niche where one party gains alone, or remove what it does not need |

## Debugging

Debugging a protocol *design* means finding out which assumption is wrong. Ask in this order:

1. **Does it fail with two copies of your own implementation, on one host?** Then it is a bug or a blank cell. Add loss, duplication and reordering with `tc netem` ([[36 - Measuring and Debugging Networks]]) and see which state it stops in.
2. **Does it fail only against another implementation?** Compare the bytes with the specification, not with your code. If both sides can defend their behaviour, the text is unclear. Fix the text first.
3. **Does it fail only on some paths?** Capture at both ends and compare. A packet that left one end and never arrived points at the path. A packet that arrived *changed* points at a middlebox that parses your protocol.
4. **Does it fail only for new values?** Send the same message without the extension, with a real one, and with a meaningless one. If the meaningless one also fails, the peer or path is intolerant.

Some useful starting points on Linux:

```bash
# Did TCP Fast Open attempts fail, or was a black hole suspected?
nstat -az TcpExtTCPFastOpenActiveFail TcpExtTCPFastOpenBlackhole

# Which options did a TCP connection really negotiate?
ss -ti dst 192.0.2.10

# VXLAN packets with any reserved bit set (all except the I flag)
tcpdump -ni any 'udp dst port 4789 and (udp[8] & 0xf7 != 0 or udp[9:2] != 0 or udp[11] != 0 or udp[15] != 0)'

# QUIC long headers whose version is not 1
tcpdump -ni any 'udp port 443 and udp[8] & 0x80 != 0 and udp[9:4] != 1'
```

In the last two filters, `udp[8]` is the first byte after the eight-byte UDP header. For VXLAN, bytes 9 to 11 and byte 15 are the reserved fields, and bytes 12 to 14 hold the network identifier. Both filters match UDP over IPv4 only. The `udp[...]` offsets did not match IPv6 packets when these filters were tested offline against hand-built packets with libpcap 1.10.5, so use another tool for IPv6.

For your own protocol, build this in from the start: a counter for each reason to discard a message, a log line for each fallback, and an error code with text on the wire. RFC 9170 section 4.4 makes the point for greasing, but it holds for everything here: without error reports, problems become permanent.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| VXLAN reserved bits | Ignored on receipt (RFC 7348 section 5) | Linux v7.4 drops the packet unless the bits are allowed with `reserved_bits`. The source comment states the divergence (`vxlan_rcv()` in `drivers/net/vxlan/vxlan_core.c`) | A new flag cannot be sent to an unprepared Linux peer. Traffic disappears, with drop reason `TUNNEL_INVALID_HDR` |
| GRE reserved bits 1 to 5 | Discard if any is set, unless RFC 1701 is implemented (RFC 2784 section 2.3). RFC 2890 later gave bits 2 and 3 back to Key and Sequence Number | `gre_parse_header()` in `net/ipv4/gre_demux.c` rejects only the Routing bit and a non-zero version. Bits 4 and 5 do not cause a discard there | The strict half of the rule is only partly enforced. Do not expect an error if you set these bits |
| TLS version negotiation | Up to TLS 1.2, a server answers a higher version with its own highest | Many servers rejected the connection (reported in RFC 9846 section 4.2.2) | The reason for `supported_versions`. A correct specification did not help |
| The QUIC fixed bit | Packets with 0 MUST be discarded (RFC 9000 section 17.2) | The newer RFC 9287 allows either value once the *receiver* has announced `grease_quic_bit` | Two documents, one negotiated exception. Never clear the bit without the announcement |
| Robustness | "Be liberal in what you accept" (RFC 1122 section 1.2.2, an Internet Standard; RFC 1958 section 3.9) | RFC 9413 (Informational, newer and more specific) limits this to defects and attacks, not to guessing at faulty input | For an existing protocol, its own rules win. For a new one, define error handling and follow RFC 9413 |
| IPv6 Hop-by-Hop action bits | RFC 8200 section 4.2 has the node discard for 01, 10 and 11 | RFC 9673 section 5.2 updates this for routers: MAY discard, if so configured | Do not rely on routers to reject your unknown option |

## Checklist

**Purpose**
- [ ] The problem, the parties and their trust relationships fit on one page.
- [ ] You can say why an existing protocol does not solve it.
- [ ] You know who controls each end and the path, and what happens if a packet leaves that domain.

**Placement**
- [ ] Each guarantee has a named end that checks it.
- [ ] Hard state is only in endpoints. State in the middle can be rebuilt.
- [ ] Each layer violation is listed, with the party that would have to undo it.

**Messages and states**
- [ ] One length field, one definition, one maximum. A receiver can skip a message it does not know.
- [ ] Every cell of the state table is filled, including timers, user calls and duplicates.
- [ ] Every waiting state has a timer.
- [ ] Every error has a scope and a code.

**Evolution**
- [ ] The version is in the first message, at a place that never moves.
- [ ] Negotiation is a list and a choice, authenticated afterwards.
- [ ] There is a written rule for unknown types, flags, fields and reserved bits.
- [ ] The base protocol uses its own extension mechanism. Unused points are greased.
- [ ] The invariants are written down, together with a list of things that are *not* invariant.

**Path**
- [ ] For every visible bit, you know who reads it and why.
- [ ] Everything else is encrypted, or you can say why not.
- [ ] Each new behaviour has a fallback with the same security, and a counter.

**Adoption**
- [ ] The first party to install it gains something alone, or both ends are yours.
- [ ] There is a second implementation, or a plan for one.
- [ ] You know how the protocol will be replaced.

## Try it yourself

1. **Find the edges.** On loopback, let a small program send ten short messages quickly over TCP, and read them with a large buffer. Do the same over UDP. Observe how many reads you need in each case, and what this says about framing.
2. **Fill in a table.** Take a protocol you operate (or an internal API with a handshake) and draw its state table with timers and duplicates. Observe how many cells the documentation answers.
3. **Meet the unknown.** In two network namespaces with a VXLAN tunnel between them, make one side send packets with a reserved bit set. Observe which counters move, and what the sending side learns about the failure.
4. **List the wire image.** Capture one TCP connection and one QUIC connection to a server of your own. Write down everything you can learn about each without keys, including sizes and timing. Compare the two lists.

## Sources

All RFCs were checked for status in the RFC index on 2026-12-24.

**Principles**
- RFC 1958 "Architectural Principles of the Internet" (updated by RFC 3439), RFC 3439 "Some Internet Architectural Guidelines and Philosophy", RFC 3724 "The Rise of the Middle and the Future of End-to-End", RFC 3426 "General Architectural and Policy Considerations", RFC 4101 "Writing Protocol Models", RFC 3117 "On the Design of Application Protocols", RFC 1925 "The Twelve Networking Truths" (published on 1 April)
- J. H. Saltzer, D. P. Reed, D. D. Clark, "End-to-End Arguments in System Design", ACM Transactions on Computer Systems 2(4), November 1984, read 2026-12-24 at web.mit.edu/Saltzer/www/publications/endtoend/endtoend.txt
- RFC 8799 "Limited Domains and Internet Protocols"

**Evolution and robustness**
- RFC 6709 "Design Considerations for Protocol Extensions", RFC 9170 "Long-Term Viability of Protocol Extension Mechanisms", RFC 8701 "Applying Generate Random Extensions And Sustain Extensibility (GREASE) to TLS Extensibility", RFC 9287 "Greasing the QUIC Bit", RFC 6648 (BCP 178) "Deprecating the "X-" Prefix and Similar Constructs in Application Protocols", RFC 7696 (BCP 201) "Guidelines for Cryptographic Algorithm Agility and Selecting Mandatory-to-Implement Algorithms", RFC 7605 (BCP 165) "Recommendations on Using Assigned Transport Port Numbers"
- RFC 9413 "Maintaining Robust Protocols", RFC 1122 "Requirements for Internet Hosts - Communication Layers", RFC 7606 "Revised Error Handling for BGP UPDATE Messages". Historical wording: RFC 760 "DoD standard Internet Protocol" and RFC 761 "DoD standard Transmission Control Protocol", both January 1980 and long replaced

**Path and deployment**
- RFC 8546 "The Wire Image of a Network Protocol", RFC 8558 "Transport Protocol Path Signals", RFC 9419 "Considerations on Application - Network Collaboration Using Path Signals", RFC 9065 "Considerations around Transport Header Confidentiality, Network Operations, and the Evolution of Internet Transport Protocols", RFC 3234 "Middleboxes: Taxonomy and Issues", RFC 9049 "Path Aware Networking: Obstacles to Deployment", RFC 8085 (BCP 145) "UDP Usage Guidelines", RFC 9308 "Applicability of the QUIC Transport Protocol", RFC 9205 (BCP 56) "Building Protocols with HTTP"
- RFC 5218 "What Makes for a Successful Protocol?", RFC 8170 "Planning for Protocol Adoption and Subsequent Transitions"

**Protocols used as evidence**
- RFC 9293 "Transmission Control Protocol (TCP)", RFC 9000 "QUIC: A UDP-Based Multiplexed and Secure Transport", RFC 8999 "Version-Independent Properties of QUIC" (updated by RFC 9368), RFC 9368 "Compatible Version Negotiation for QUIC", RFC 9846 "The Transport Layer Security (TLS) Protocol Version 1.3" (replaces RFC 8446), RFC 7301 "TLS Application-Layer Protocol Negotiation Extension", RFC 9113 "HTTP/2", RFC 9114 "HTTP/3", RFC 9260 "Stream Control Transmission Protocol", RFC 8200 "Internet Protocol, Version 6 (IPv6) Specification" (updated by RFC 9673), RFC 9673 "IPv6 Hop-by-Hop Options Processing Procedures", RFC 2464 "Transmission of IPv6 Packets over Ethernet Networks", RFC 2784 "Generic Routing Encapsulation (GRE)" (updated by RFC 2890 and RFC 9601), RFC 8926 "Geneve: Generic Network Virtualization Encapsulation", RFC 7348 "Virtual eXtensible Local Area Network (VXLAN)"
- Linux v7.4: `Documentation/networking/ip-sysctl.rst`, `drivers/net/vxlan/vxlan_core.c`, `net/ipv4/gre_demux.c`, `net/ipv4/proc.c`, `net/sctp/sm_statefuns.c`, `include/linux/sctp.h`, `include/net/dropreason-core.h`

The measurements of blocked UDP, NAT timeouts and ECN support are quoted from the RFCs named in the text. They are from 2010 to 2016, and the original studies were not read for this file.

## Self-check questions

1. A storage service sends blocks over TLS on TCP. Why might it still store and check its own checksum?
2. Your protocol's receiver finds a type number it does not know. What must already be true of the format for "ignore it" to be possible, and when is ignoring the wrong rule?
3. Why can a list of supported versions be greased, while a single "highest version" field cannot?
4. A colleague says that ignoring unknown HTTP header fields is an example of the robustness principle. What would RFC 9413 answer?
5. Your protocol encrypts everything. Name three things that an observer on the path still learns.
6. An extension fails on 0.5% of paths. What decides whether you can turn it on by default?
7. Multicast between domains was technically efficient, and NAT was not elegant. Explain the outcome with the two most important factors of RFC 5218.
8. Which parts of a protocol should you get right before the first release, and which can wait?

> [!success]- Answers
> 1. TLS and TCP protect the bytes between two processes. Damage on the disk, in memory or in the application happens outside that span. The end of the guarantee "the block is intact" is the stored block, so the check has to be made there.
> 2. The receiver must be able to find the end of the unknown item, so a length must come before it and be independent of its type. Ignoring is wrong if skipping changes the meaning or weakens security. Then reject, or let the sender mark the item as mandatory.
> 3. A meaningless entry in a list can be skipped, and the real versions are still there to choose from. In a single field, a meaningless high number would claim support for a version that does not exist, and there is nothing else to fall back to.
> 4. No. The HTTP specification defines what to do with unknown fields, so this is expected input with a defined result. The principle is about accepting input that the specification does not allow.
> 5. Addresses and ports, packet sizes, timing and direction, how much data flows, when the flow begins and ends, and often which protocol it is. Any three will do.
> 6. What a user on such a path experiences. If the connection carries on without the extension, as with Multipath TCP, you can turn it on. If it stalls or fails, as with TCP Fast Open, even a small share is enough to stop deployment, unless you detect the problem and fall back quickly.
> 7. Net value for each party: a NAT helps the one who installs it, while multicast asks routers and operators to pay for a benefit that goes to applications. Incremental deployability: a NAT needs no coordination, while multicast needs every router on the path.
> 8. First: framing, identifiers, the position of the version, negotiation, the rules for the unknown, and what is visible on the path. Peers and middleboxes will depend on these. Timers, scheduling and most algorithms inside one endpoint can change with an update of that endpoint.

**Next:** [[38 - Protocol Design - Reliability, Performance and Security]]
