#networking #security #l7

# Anonymity Overlays

> [!abstract] What you will learn
> - What an observer still learns when every byte is encrypted with TLS, and which kind of observer each design can resist.
> - How onion routing works in Tor: cells, circuits, the key exchange with each relay, the directory, guards and onion services.
> - One relay cell byte by byte, with every layer of encryption removed in turn, and what the format costs in bandwidth.
> - How mix networks trade delay and cover traffic for resistance to an observer who sees everything.
> - What published traffic analysis can and cannot do, and why false alarms matter as much as accuracy.
> - Where I2P, two-hop MASQUE proxies and Oblivious HTTP fit, and why the weaker designs are easier to deploy.
> - How to design padding, fixed-size cells and version negotiation so that a protocol does not betray its users.

## Summary

Encryption hides *what* is said. It does not hide *who* talks to *whom*, *when*, or *how much*. An **anonymity overlay** is a network of relays, built on top of the internet, whose purpose is to hide that relationship. Its users send traffic through several relays, chosen so that no single one knows both ends.

RFC 6973 (section 3.3) gives the central term. An **anonymity set** is a group of individuals who look the same to a particular observer. Two facts follow. Anonymity is always relative to an observer, and nobody can be anonymous alone. A design with perfect cryptography and three users hides very little.

There are three families, and they differ in what they pay:

| Family | Examples | Main cost | Holds against |
|---|---|---|---|
| Split-knowledge relays | Two-hop MASQUE, Oblivious HTTP | One or two extra hops | A curious server, or one curious relay |
| Low-latency onion routing | Tor, I2P | Three or more hops, padding to fixed cells | Also a local observer and a minority of bad relays, within limits |
| Mix networks | Mixminion, Loopix | Deliberate delay and constant cover traffic | Also an observer of the whole network, by design goal |

The hard problem is **timing**. If packets leave a relay in the same rhythm in which they arrived, an observer at both ends can match the flows without breaking any cipher. Tor accepts that risk to stay usable for web browsing. Mix networks remove it by delaying and by sending dummy messages. No design covered in this file gives strong anonymity, low delay and low bandwidth together (this file's own summary), so a designer must choose the observer first.

The primitives used here are explained in [[30 - Cryptography for Protocol Designers]]. How overlays find peers and resist fake identities is in [[39 - Peer-to-Peer and Overlay Networks]].

## Who is watching

### Threat models

A threat model states what the attacker can see and do. These are the usual ones, from weakest to strongest (this file's own summary of the terms used in the sources below):

| Observer | Sees | Typical position |
|---|---|---|
| Destination | Client address, application data, cookies | The web server |
| Local observer | Everything on the client's own link: addresses, sizes, times | Wi-Fi operator, access provider |
| Malicious relay | Its two neighbours, and the traffic in one layer | A volunteer relay |
| Partial network observer | Some links, perhaps both ends of some paths | A large autonomous system, an exchange point |
| Global passive adversary | All links at the same time | Mostly a tool for analysis |
| Active attacker | Can also delay, drop, change or inject traffic | A relay or a network on the path |

RFC 7624 (section 5.1) makes a related distinction: *observation* reads data directly, while *inference* derives facts from encrypted or reduced data. Encryption stops the first. Overlays are about the second.

The Tor design paper (2004, section 3.1) says plainly that Tor "does not protect against" a global passive adversary. It assumes an attacker who sees a fraction of the traffic and runs a fraction of the relays. A system that states its limits can be used correctly. One that promises "anonymity" without naming an observer cannot be evaluated.

### What TLS and ECH leave visible

| Signal | Plain TLS 1.3 | With ECH and encrypted DNS | Through an onion route, on the client's link |
|---|---|---|---|
| Payload | Hidden | Hidden | Hidden |
| Server name | Visible in SNI | Hidden within a set of names | Hidden |
| Server address | Visible | Visible | Hidden: only the first relay is visible |
| Client address, to the server | Visible | Visible | Hidden: the server sees the last relay |
| Sizes, directions, times | Visible | Visible | Visible, rounded to cells |
| Use of the tool itself | Ordinary traffic | Ordinary traffic | Often visible |

SNI (Server Name Indication) and ECH (Encrypted Client Hello) are covered in [[31 - TLS 1.3, Certificates and DTLS]]. RFC 9614 (section 5.2.2) draws the boundary: with ECH, client and server addresses still link a user to an action. With a VPN (virtual private network), one operator sees both ends. It concludes that separating "who" from "what" needs at least two more parties.

RFC 9846 (appendix F.3) says that TLS offers no specific defence against traffic analysis. It offers only a padding mechanism, and warns that robust defences will probably cost performance.

> [!info] Three different goals
> **Sender anonymity** hides who sent a message. **Unlinkability** hides that two events belong together. **Unobservability** hides that anything was sent at all. An encrypted tunnel to a known relay may give the first and still fail the third.

## Onion routing in Tor

Tor is the largest deployed example, and its specification is public. Unless another source is named, the facts in this section come from the Tor specifications at commit a4d88d3 (2026-12-14). The network had 9,989 relays and 2,534 bridges on 2026-12-22 (Tor Metrics).

### The idea

A client picks three relays and builds a **circuit** through them. It shares a separate key with each. It encrypts data three times, and each relay removes one layer.

```mermaid
flowchart LR
  C["Client"] ==>|"3 layers"| G["Guard<br/>knows the client,<br/>not the destination"]
  G ==>|"2 layers"| M["Middle<br/>knows only<br/>two relays"]
  M ==>|"1 layer"| E["Exit<br/>knows the destination,<br/>not the client"]
  E -->|"ordinary TCP,<br/>normally TLS inside"| S["Server"]
```

The picture has four layers of protocol:

| Layer | Unit | Scope |
|---|---|---|
| Channel | A TLS connection over TCP | Between two neighbours, shared by many circuits |
| Circuit | Cells with a circuit ID | From the client to any relay on the path |
| Stream | Relay messages with a stream ID | One TCP connection of the application |
| Application | Bytes, normally with their own TLS | From client to server |

> [!warning] The last hop is an ordinary connection
> Tor's layers end at the exit. If the application does not encrypt, the exit reads and can change the data. An onion route replaces neither TLS nor authentication.

### Cells

The unit on a channel is a **cell**. Most are fixed-length. With link protocol 4 or later, a fixed cell is 514 bytes:

| Field | Bytes | Meaning |
|---|---|---|
| CircID | 4 | Circuit number, valid only on this channel. Zero for the channel itself |
| Command | 1 | For example 0 PADDING, 3 RELAY, 4 DESTROY, 9 RELAY_EARLY, 10 CREATE2, 11 CREATED2 |
| Body | 509 | Filled with zero bytes if not full |

Command 7 and commands from 128 upwards are variable-length: they carry a 2-byte Length after the command. They are used while the channel is being set up. Cells may be packed into TLS records in any way, but the specification forbids record framing that leaks the type or content of a cell.

A circuit ID changes on every channel. This matters: an identifier that stays the same along the path would link the two sides of a relay for any relay that sees both.

The body of a RELAY cell carries a message for one hop. In the classic format, called *tor1* by its developers, the plain text is:

| Field | Bytes | Meaning |
|---|---|---|
| Relay command | 1 | 1 BEGIN, 2 DATA, 3 END, 4 CONNECTED, 14 EXTEND2, 15 EXTENDED2 and others |
| Recognized | 2 | Zero when all layers are removed |
| StreamID | 2 | Zero for messages about the circuit |
| Digest | 4 | First bytes of a running hash over the relay cells exchanged with this hop in this direction |
| Length | 2 | Bytes of data |
| Data | up to 498 | 509 - 11 |
| Padding | the rest | Four zero bytes, then random bytes (recommended) |

A relay decrypts its layer and looks at Recognized. If it is not zero, the cell is for somebody else, and is passed on. If it is zero, the relay checks the digest, because random data gives zero by chance once in 65,536 cells. The two-byte field is thus only a cheap filter in front of an expensive check.

No field states the position of the relay or the number of remaining hops. The header does not grow or shrink. Every cell looks the same on every link.

### Building a circuit

The client extends the path one hop at a time, a method called **telescoping**.

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Guard
  participant M as Middle
  participant E as Exit
  C->>G: TLS channel, then CREATE2 (handshake for G)
  G->>C: CREATED2
  Note over C,G: Keys with G
  C->>G: RELAY_EARLY with EXTEND2 (handshake for M)
  G->>M: CREATE2
  M->>G: CREATED2
  G->>C: RELAY with EXTENDED2
  Note over C,M: Keys with M
  C->>M: RELAY_EARLY with EXTEND2 (handshake for E)
  M->>E: CREATE2
  E->>M: CREATED2
  M->>C: RELAY with EXTENDED2
  Note over C,E: Keys with E
  C->>E: RELAY with BEGIN "www.example.com:443"
  E->>C: RELAY with CONNECTED
```

(Messages to M and E pass through the earlier relays, with one layer for each.)

The middle relay receives a handshake from the guard. It cannot tell who started it. The client, however, knows exactly with whom it shares each key.

The key exchange is called **ntor**. The client knows the relay's identity and its medium-term *onion key* `B` from the directory. It sends a fresh public key `X`. The relay answers with a fresh `Y` and an authentication value. Both compute two shared secrets, one from `X` and `Y` and one from `X` and `B`, and hash them together with all public values.

- The secret from `X` and `Y` gives **forward secrecy**: both private halves are deleted, so a later theft of `B`'s private key does not open old traffic.
- The secret from `X` and `B` authenticates the relay: only the owner of `B` can compute it.
- The client is never authenticated. That is the point.

The original ntor message is 84 bytes (20 + 32 + 32) and the reply 64 (32 + 32). The current **ntor-v3** also carries encrypted extensions, for negotiating features. The specification says that modern clients always use it. Data that the client puts in the first message is encrypted but not forward secret, because it depends only on `B`.

A mechanism for limiting path length needs care. A relay should reject an EXTEND2 that is not inside a RELAY_EARLY cell, and should close a circuit after more than eight such cells. Without a limit, very long circuits could be used to load the network. This small feature later became an attack channel, described below.

### The new relay cipher

The *tor1* format uses AES in counter mode without a check at each hop. This makes it **malleable**: flip a bit of the encrypted cell, and the same bit flips in the plain text. A bad guard can mark a cell, and a bad exit can recognise the mark. This is a **tagging attack**. Circuits that reach an honest exit simply fail, and the client retries until both ends are bad.

**Counter Galois Onion** (CGO, proposal 359) replaces it:

| | tor1 | CGO |
|---|---|---|
| Change one byte on the way | One byte changes at the end | The whole cell, and all later cells, become unreadable |
| Authenticator | 4-byte digest | 16-byte tag |
| Keys | Fixed for the life of the circuit | Updated after each message, so old cells cannot be decrypted later |
| Space in the cell body | 11 bytes of header, 498 for data | 16-byte tag + 5-byte header, 488 for data |

One tag per hop would have worked too. The Tor Project rejected that because of its size: it estimated about 15 percent of bandwidth for onion services (blog post of 2025-11-24). CGO needs one tag in total.

Status: C Tor 0.4.9 ships CGO and negotiates it as subprotocol `Relay=6`. In Arti 2.9.0, the Rust implementation, it is always compiled in. A circuit uses it only if the relay supports it. Post-quantum key exchange for circuits is still under study: proposal 355 compares options and has the status "Informational".

### The directory

Clients need a list of relays with their keys, and all clients need the *same* list. If an attacker could give one client a special list, that client's choices would stand out. This is a **partitioning** attack.

- Relays upload signed descriptors to a small set of **directory authorities**. The specification says "around 5-10", and C Tor 0.4.9.9 has ten in its built-in list, one of them only for bridges.
- The authorities vote. They publish one **consensus** document, which must be byte for byte identical on each, and which a majority signs.
- A flag such as Guard, Fast or Stable is set if more than half of the authorities voting for the relay agree.
- Ordinary relays cache and serve the consensus. Clients fetch relay descriptors by hash, so that a cache cannot hand out a version that nobody else has.

The authorities are a deliberate central element. They reduce trust from "whoever answers" to "a majority of a known group". The consensus also carries network parameters, such as padding times and windows. The operators can thus tune the whole network without a software release, and every client behaves alike.

Path selection adds rules. Relays are weighted by bandwidth. No two may belong to the same declared family, or to the same IPv4 /16 or IPv6 /32 network. The client chooses the exit first, then the guard, then the middle.

### Guards

Picking a new first relay for each circuit sounds safest. It is the opposite. Suppose an attacker has a fraction *f* of the capacity. A random circuit has a bad first *and* last relay with probability *f*². Over many circuits, the chance that this happens at least once goes to 1. The guard specification uses this argument.

So a client chooses a few **guards** and keeps them for months. By default it holds three primary guards and uses one of them. If that guard is honest, no exit can do an end-to-end match on any circuit. If it is bad, the client is unlucky, but the other clients are not affected. The calculation is in worked example 3.

This is a general lesson about repeated random choices. When one failure is fatal and tries are many, make the choice rarely.

### Onion services

An **onion service** hides the server too. Its name is its public key: 56 base32 characters followed by `.onion`. RFC 7686 reserves the domain, and ordinary DNS must never answer for it.

```mermaid
sequenceDiagram
  participant S as Service
  participant I as Introduction point
  participant D as Directory relays
  participant R as Rendezvous point
  participant C as Client
  S->>I: Build circuit, ESTABLISH_INTRO
  S->>D: Upload encrypted descriptor (lists I)
  C->>D: Fetch descriptor
  C->>R: Build circuit, ESTABLISH_RENDEZVOUS (cookie)
  C->>I: INTRODUCE1 (R, cookie, handshake)
  I->>S: INTRODUCE2
  S->>R: Build circuit, RENDEZVOUS1 (cookie, handshake)
  R->>C: RENDEZVOUS2
  Note over C,S: End-to-end encrypted through R
```

All arrows that involve the client or the service run over their own circuits. Points worth copying:

- **Both sides connect outwards.** Neither needs an open port or a public address, so this also works behind NAT (network address translation). Compare [[15 - NAT, Firewalls and Middleboxes]].
- **The introduction point carries only the request.** The data goes through a relay that the client picked, so no relay is responsible for a service.
- **The directory cannot read what it stores.** The descriptor is signed and indexed with a *blinded* key, derived from the service's key and the current period (one day by default). Only somebody who already knows the name can find and decrypt it.
- **Introductions are expensive for the service.** Tor specifies an optional proof of work, so that clients pay when the service is flooded.

Since anyone can make a service build circuits, an attacker can repeat this until one of its relays sits next to the guard. **Vanguards** answer this with fixed relays at the second hop too. The light variant must be the default for onion services and their clients.

### Pluggable transports

Hiding the *destination* is not the same as hiding the *use of Tor*. The relay list is public, so a network can block it. Tor answers with **bridges**, relays that are not in the public list, and with **pluggable transports**. These are separate programs that change how the traffic looks. The client side is a local SOCKS proxy, and the server side a reverse proxy, so a new transport needs no change to Tor.

| Transport | Approach | From |
|---|---|---|
| obfs4 | Looks like random bytes. The handshake has random padding. The server answers only a client that knows its key, so scanning does not reveal it | `lyrebird`, `doc/obfs4-spec.txt` |
| Snowflake | WebRTC to short-lived volunteer proxies in browsers | `snowflake`, `README.md` |
| WebTunnel | Imitates web browsing, using HTTP Upgrade | `webtunnel`, `README.md` |

There are two strategies here: look like *nothing* known, or look like something *too common to block*. **Rule of thumb:** the second ages better, because a rule such as "block what I cannot classify" defeats the first. To test an imitation, compare it with the real protocol in error handling and timing too, not only in the first packet.

### Flow and congestion control

A circuit crosses several TCP connections, so the end-to-end path needs its own control loop. The old design had a fixed window of 1000 data cells per circuit. That limits throughput to 498,000 bytes per round trip, whatever the network can do.

Since version 0.4.7, Tor uses a delay-based algorithm derived from TCP Vegas. The receiver acknowledges every 31 cells with a SENDME message, which gives the round-trip time and the queue estimate. SENDMEs also carry a digest of the received traffic. This proves that the receiver really got the data, so a cheating peer cannot acknowledge blindly and pull data faster than it should. See [[25 - Congestion Control]] for Vegas and its relatives.

*Conflux* (proposal 329, finished) goes further and splits one stream over two circuits that share only the exit.

Two costs remain. All circuits between two relays share one TCP connection, so one lost packet delays them all (head-of-line blocking, see [[24 - TCP Reliability and Flow Control]]). And Tor carries only TCP streams and name lookups. Proposal 339 for UDP is accepted, and the message numbers are reserved.

## Mix networks

### The idea

A **mix** (Chaum, 1981) is a relay that breaks the link between input and output. It needs to do four things:

1. **Change the appearance**: decrypt one layer, so that the bits differ.
2. **Make sizes equal**: all messages have the same length.
3. **Change the order and time**: collect messages, or delay each one.
4. **Discard duplicates**: Chaum noted that a repeated item in the input gives a repeated item in the output, and reveals the link.

Tor does the first two and leaves out the third. The 2004 paper lists "no mixing, padding, or traffic shaping (yet)" as a decision, because no practical low-latency scheme was known to help against a realistic attacker.

### How to mix

This table is this file's own summary of batching strategies in the mix literature, not a quotation from one source.

| Strategy | Rule | Trade-off |
|---|---|---|
| Threshold batch | Send everything when *n* messages are there | Delay is unbounded when traffic is low |
| Timed batch | Send everything every *t* seconds | Little protection when traffic is low |
| Pool | Send some, keep some at random | Harder to flush, longer tail |
| Poisson (continuous) | Delay each message by a random, exponential time | No rounds and no synchronisation |

A known active attack on batches, which the Loopix paper cites and defends against, is the *(n-1) attack*. The attacker fills or blocks the mix so that only one unknown message is inside, and watches where it goes. A mix needs a way to notice that its normal traffic has gone.

### Loopix

Loopix (USENIX Security 2017) is a modern design with a Poisson mix. The sender chooses an independent delay for each hop from an exponential distribution, and writes it into the packet for that hop.

Why exponential? It has no memory. How long a message has already waited says nothing about when it will leave. All messages inside the mix are equally likely to be next, whatever their arrival order. The average number inside is λ/µ, where λ is the arrival rate and 1/µ the mean delay. This gives the central trade-off as a formula: **double the traffic, and half the delay gives the same hiding**.

Other parts of the design:

- **Cover traffic.** Each client sends at random intervals all the time. If no real message is waiting, a dummy is sent. *Drop* messages end at a random provider. *Loop* messages come back to the sender.
- **Loops as an alarm.** Mixes send loops too. If they stop returning, somebody is blocking traffic, which reveals an (n-1) attack.
- **Layers.** Mixes stand in layers, and each talks only to the next layer. That gives few links, and each of them is busy.
- **Unreliable datagrams** over UDP. Reliability is left to the application.

The authors measured over 300 messages per second per mix, under 1.5 ms processing overhead, and total delays "on the order of seconds". These are the paper's own numbers.

### Sphinx: one packet format for all hops

A mix packet travels alone, with no circuit set up before. It must carry the keys and the route for every hop, without revealing the path length or the position. **Sphinx** (Danezis and Goldberg, 2009) does this compactly.

| Part | Size (128-bit security, at most *r* hops) | Purpose |
|---|---|---|
| α | 32 bytes | One public key for *all* hops |
| β | (2*r* + 1) x 16 bytes | Routing data, encrypted in layers |
| γ | 16 bytes | MAC (message authentication code) over β, checked at each hop |
| δ | message + 16 bytes and the address | Payload, encrypted in layers with a wide-block cipher |

The elegant steps are these:

- **Blinding.** Each hop computes the shared secret from α and its own private key. Then it changes α with a blinding factor derived from that secret. The next hop sees a different, unrelated-looking key, and the sender could compute all of them in advance. One key serves every hop.
- **Constant length.** A hop takes its 32 bytes (next address and next MAC) from the front of β. It has first appended 32 zero bytes at the end before decrypting. The result has the same size as before.
- **Replay table.** Each hop stores a tag of each secret it has seen, until it changes its key.
- **All-or-nothing payload.** The header has a MAC but the payload does not, because replies have a payload that the header's creator cannot know. Instead, any change to the payload turns all of it into noise.
- **Replies.** A receiver can give out a ready-made header, a *single-use reply block*. The mixes cannot tell replies from forward messages.

> [!warning] A proof covers its model
> In 2019, Kuhn, Beck and Strufe showed that properties long used to prove onion formats secure were not sufficient for the privacy they were meant to imply. They also reported a padding flaw in the Sphinx paper, which an implementation had already corrected. Build from a current specification with test vectors, not from the original paper.

## Traffic analysis

### Confirming both ends

If an attacker sees both ends of a circuit, comparing volumes and times is enough. DeepCorr (2018) reported 96 percent accuracy from about 900 packets per flow, where an earlier method reached 4 percent in the same setting. It works because the network must not delay packets much.

The attacker need not run relays:

- **Routing decides who sees what.** "Users Get Routed" (2013) modelled realistic users and found that a single autonomous system could deanonymise almost all users in some common locations within three months.
- **One direction at each end is enough.** RAPTOR (2015) used the fact that internet paths are asymmetric: TCP headers are visible, so acknowledgements in one direction reveal the data volume in the other. It also described BGP hijacks that attract the traffic of a guard. See [[14 - BGP and How the Internet Is Wired]] for the routing defences.

**A signal in the protocol is worse than statistics.** In 2014, the Tor Project removed a group of relays that had been marking circuits. Relays acting as directories sent a pattern of RELAY and RELAY_EARLY cells towards the client. Relays acting as guards read the pattern. The command byte is visible to each hop, and nobody had limited RELAY_EARLY in the backward direction. The group had about 6.4 percent of guard capacity. The fix is now a rule: a node that receives an inbound RELAY_EARLY cell must close the circuit at once.

### Website fingerprinting

A local observer sees only the client's link to the guard. Pages have characteristic patterns of sizes and directions, however, and a classifier can learn them.

| Study | Setting | Result (the papers' own) |
|---|---|---|
| Sirinam and others, 2018 (Deep Fingerprinting) | Closed set of sites, no defence | Over 98 percent accuracy |
| Same | With the WTF-PAD padding defence | Over 90 percent |
| Same | With the Walkie-Talkie defence | 49.7 percent |
| Panchenko and others, 2016 | Realistic numbers of background pages | No existing method scaled, their own included |
| Cherubin and others, 2022 | Trained on genuine Tor traffic | Above 95 percent for 5 sites, below 80 percent for 25 |

Read such tables with three questions. How many sites could the user have visited? How rare is the target? How old is the training data? Worked example 6 shows why the second question decides most cases.

The table also has a lesson about defences. WTF-PAD was published with a drop in attack accuracy from 91 to 20 percent. Two years later, a better classifier was back over 90 percent. A defence that is measured only against today's attack has an unknown lifetime.

### Defences and what they cost

| Defence | Hides | Costs | Used by |
|---|---|---|---|
| Fixed-size cells | Exact lengths | A few percent for bulk, much more for small messages | Tor, I2P, Loopix |
| Link padding when idle | Short pauses, in flow records | About 100 bytes/s for an idle link | Tor, client to guard |
| Padding during circuit setup | Which kind of circuit is being built | About 11 cells for each introduction circuit | Tor onion service clients |
| Adaptive padding | Gaps between bursts | Up to 60 percent bandwidth in the WTF-PAD paper | Research |
| Constant rate or Poisson sending | Whether anything is sent | Bandwidth all the time, delay when busy | Loopix |

Tor's link padding is a good example of a narrow, honest goal. Routers export **flow records** (see [[45 - Management and Telemetry Protocols]]) and start a new one after a pause, commonly 15 seconds and at least 10. Both sides therefore send a cell after a random idle time between 1.5 and 9.5 seconds. The short records merge into one long record with a single total. This does nothing against a full packet capture, and it does not claim to.

## I2P in outline

I2P is an overlay mainly for services *inside* the network. It shares the layered encryption and differs in structure (I2P documentation, read 2026-12-25):

| | Tor | I2P |
|---|---|---|
| Path | One circuit, both directions | Separate one-way tunnels, inbound and outbound |
| Model | Circuit-switched streams | Packet-switched messages, with streams as a library |
| Relay list | Consensus signed by authorities | Distributed database held by "floodfill" routers, using Kademlia |
| Who relays | Volunteer servers | The routers that participants run |
| Unit | 514-byte cell | 1028-byte tunnel message: 4 tunnel ID + 16 IV + 1008 data |
| Path lifetime | A used circuit takes new streams for 10 minutes by default | A tunnel lives 10 minutes |

With one-way tunnels, a request and its reply cross different relays, so each relay sees half of the exchange. The price is that more relays take part in each conversation. **Garlic encryption** wraps several messages for one destination together, so that relays cannot count them.

No directory authority means no small group to attack or trust. It also means that the problems of open peer-to-peer systems return: fake identities, and lookups that reveal interest.

## Weaker designs that are easy to deploy

Not every protocol needs a volunteer network. RFC 9614 calls the general method **privacy partitioning**: split the information so that no party holds both identity and content.

| Design | First party sees | Second party sees | Unit | Details |
|---|---|---|---|---|
| Single proxy or VPN | Client *and* destination | - | Connection | [[16 - Tunnels and Overlays]] |
| Two-hop proxy (CONNECT, MASQUE) | Client, not destination | Destination, not client | Connection | [[36 - HTTP 2 and HTTP 3]] |
| Oblivious HTTP (RFC 9458) | Client, not request | Request, not client | Single request | [[32 - Application Security Objects and Group Keys]] |
| Privacy Pass (RFC 9576) | Who qualifies for a token | A valid token, not who got it | Token | [[32 - Application Security Objects and Group Keys]] |

Compared with Tor, these have:

- **A fixed, small set of operators.** That allows contracts, good performance and support, but the user must trust that the operators do not cooperate. RFC 9614 (section 5.1) says that no technical protocol measure can currently guarantee this.
- **No defence against a network observer at both ends.** RFC 9458 (section 6.2.3) says that timing can match requests on both sides of a relay. Delay and padding help, and delay should only be added with the client's knowledge.
- **A pull towards centralisation.** A relay hides users better when it has more of them (RFC 9614, section 6).

They hide well from the *server*, which for many applications is the observer that matters. They also need only an ordinary HTTPS service on each side.

## What it costs

**Delay.** Three relays add three detours and three queues. Tor Metrics publishes daily measurements from its own test hosts. Medians for 2026-12-22, without Conflux:

| Test host (by its name) | Round trip to a public server | Round trip to an onion service |
|---|---|---|
| `op-nl9a-cc` | 100 ms | 190 ms |
| `op-us9a-cc` | 250 ms | 360 ms |
| `op-hk9a-cc` | 500 ms | 680 ms |

An onion service connection has two circuits joined together, so the higher values are expected.

**Setup.** From `op-us9a-cc`, the median times to add the first, second and third hop were 100, 130 and 160 ms on the same day. Each step goes one relay further. Clients hide this by building circuits before they are needed.

**Capacity.** Every byte crosses each relay, so *n* hops use *n* times the relay bandwidth. The relays carried about 512 Gbit/s on 2026-12-21, of about 1,329 Gbit/s advertised.

**Usability is security.** A slow system has fewer users, and so a smaller anonymity set. The Tor paper therefore calls usability "a security requirement" and not only a convenience.

## Worked examples

> [!info] How these were built
> All examples are illustrative. The cell was built offline with a Python script, OpenSSL's AES-128-CTR and SHA-1. The keys are hashes of fixed labels, not the result of a handshake. The other sums use defaults from the cited specifications, or assumed values that are marked.

### 1. One relay cell, layer by layer

The client asks the exit to open a stream to `www.example.com:443`. The data is that string plus a zero byte: 15 + 1 + 3 + 1 = 20 bytes, or `0x14`. The plain body starts like this:

```text
01                          relay command 1 = BEGIN
00 00                       Recognized = 0
1a 2b                       StreamID
c2 f8 92 70                 Digest: SHA-1(seed + body with this field zero), first 4 bytes
00 14                       Length = 20
77 77 77 2e 65 78 61 6d     "www.exam"
70 6c 65 2e 63 6f 6d 3a     "ple.com:"
34 34 33 00                 "443", then zero
00 00 00 00                 four zero bytes of padding
7e e6 ad b3 ...             random padding
```

Padding: 509 - 11 - 20 = 478 bytes, of which 4 are zero and 474 random.

The client encrypts with the exit's key, then the middle's, then the guard's, and puts the cell header in front:

```text
80 00 12 34                 CircID (top bit set: this side opened the channel)
03                          Command 3 = RELAY
ee d8 8c fe b7 f2 08 57 ... 509 encrypted bytes
```

Total: 4 + 1 + 509 = 514 bytes. Each relay now removes one layer and looks at bytes 1 and 2 of the body:

| Relay | Body after decryption | Recognized | Action |
|---|---|---|---|
| Guard | `db fb 07 51 6e c0 ...` | `fb07` | Not zero: new CircID, pass on |
| Middle | `1f c4 1a 97 9b f1 ...` | `c41a` | Not zero: new CircID, pass on |
| Exit | `01 00 00 1a 2b c2 ...` | `0000` | Zero: check the digest. It matches, so open the stream |

A second test shows the weakness of this format. One byte of the encrypted cell was inverted before the guard, at position 100. After three decryptions, exactly one byte of the body was different, at position 100. The mark survived every layer. With CGO, the whole cell would be noise.

### 2. What the cells cost

Assume 1,000,000 bytes of application data, 31 cells in each TLS record, 22 bytes of TLS 1.3 overhead for each record, 1448 bytes of TCP payload and 52 bytes of IPv4 and TCP headers with timestamps.

| | Direct TLS | tor1 cells | CGO cells |
|---|---|---|---|
| Data per unit | up to 16,384 | 498 | 488 |
| Cells | - | 2,009 | 2,050 |
| Bytes of cells | - | 2,009 x 514 = 1,032,626 | 2,050 x 514 = 1,053,700 |
| TLS records | 62 | 65 | 67 |
| Bytes of TLS | 1,001,364 | 1,034,056 | 1,055,174 |
| TCP segments | 692 | 715 | 729 |
| Bytes on the wire | 1,037,348 | 1,071,236 | 1,093,082 |
| Efficiency | 96.4 % | 93.4 % | 91.5 % |

For bulk data, fixed cells cost about 3 percent. The three relays cost far more, because the same bytes travel four links rather than one.

Now one typed character, alone in a packet: 514 + 22 + 52 = 588 bytes, against 1 + 22 + 52 = 75 directly. That is nearly eight times as much. **Fixed cells are cheap for bulk and expensive for chat.** Batching small messages helps, but adds delay.

### 3. Why guards are kept

An attacker has 5 percent of both guard and exit capacity (assumed).

```text
New first relay for each circuit:
  one circuit has both ends bad      0.05 x 0.05        = 0.0025
  at least one in 100 circuits       1 - 0.9975^100     = 0.22
  at least one in 1000 circuits      1 - 0.9975^1000    = 0.92

One guard, kept:
  the guard is bad                   0.05
  the guard is good                  0.95, and no circuit has both ends bad
```

With changing relays, almost every active user is caught sometimes. With one fixed guard, 95 percent are not exposed to this attacker at all until the guard changes. With three guards in use, the chance of at least one bad one is 1 - 0.95³ = 0.14, which explains the default of one.

### 4. Link padding on an idle connection

The specification expects one cell about every 5.5 seconds on an idle connection, counting both directions. It calculates with 512-byte cells and 55 bytes of headers:

```text
(512 + 55) / 5.5             = 103 bytes/s, both directions together
over a 50-minute idle life   = 103 x 3000 = 309 kB
if idle for a whole day      = 103 x 86400 = 8.9 MB
```

The day value is a simple extrapolation. A phone has a second cost: the radio wakes every few seconds. That is why a reduced mode exists, in which only the client sends, after 9 to 14 seconds.

### 5. A Sphinx header and a Poisson mix

Header for at most *r* hops, with 16-byte symmetric values and a 32-byte key:

```text
r = 5:   32 + (2 x 5 + 1) x 16 + 16   = 32 + 176 + 16 = 224 bytes
r = 3:   32 + 7 x 16 + 16             = 160 bytes
r = 10:  32 + 21 x 16 + 16            = 384 bytes
```

Each extra hop costs 32 bytes. The older Mixmaster format needed 512 bytes for each hop.

Now the delay (rates assumed). A mix gets 100 messages per second.

| Mean delay per hop | Messages inside (λ/µ) | Mean total for 5 hops |
|---|---|---|
| 0.1 s | 10 | 0.5 s |
| 1 s | 100 | 5 s |

With only 10 messages per second, the 1-second delay is needed to have 10 messages inside. The delay for a given level of hiding falls as traffic grows.

The cover traffic: a client that sends real, loop and drop slots at 10 per minute each sends 30 packets per minute. With 2,048-byte packets that is 1,024 bytes/s, or 88 MB a day, whether or not the user writes anything.

### 6. When 95 percent accuracy is not enough

A classifier finds 95 percent of visits to a target page and wrongly flags 1 percent of other visits (assumed). The user visits the target in one of 1000 page loads.

```text
Of 100,000 page loads:
  100 are the target          -> 95 flagged correctly
  99,900 are something else   -> 999 flagged wrongly
  chance that a flag is right =  95 / (95 + 999) = 8.7 %
```

With a false alarm rate of 0.1 percent the value is 49 percent. The rate of false alarms must be well below the rarity of the target. This does not make the attack harmless. An observer who already suspects one of five pages has a very different starting point, and repeated visits add evidence.

## Design lessons

1. **Name the observer first.**
   - *Decision:* write down who must not learn what, before choosing a mechanism.
   - *Trade-off:* an honest statement also tells users what is *not* protected.
   - *Evidence:* the Tor paper excludes the global observer and gets web browsing in return. Loopix includes it and accepts seconds of delay.

2. **Put all messages into a few sizes.**
   - *Decision:* one fixed cell size, or a short list of sizes.
   - *Trade-off:* about 3 percent for bulk data, and a factor of eight for a single character (example 2).
   - *Evidence:* Tor uses 514 bytes, I2P 1028. For DNS, RFC 8467 recommends padding queries to multiples of 128 bytes and responses to multiples of 468.

3. **Have padding in version one, at two levels.**
   - *Decision:* a padding *message* that the peer discards, and padding *inside* a message. Encrypt both, and authenticate them.
   - *Trade-off:* a little parsing, and a rule against abuse as a flooding tool.
   - *Evidence:* Tor has PADDING cells for a link and DROP messages for a longer path. It could therefore add defences later without a new format. TLS 1.3 hides the record type and the padding length in the encrypted part (RFC 9846).

4. **Treat each bit that an intermediary can see or change as a covert channel.**
   - *Decision:* keep visible fields to a minimum. Define exactly who may set them, in which direction and how often. Close the connection on a violation.
   - *Trade-off:* less tolerance for sloppy peers.
   - *Evidence:* in 2014, one unlimited flag in one direction was enough to mark circuits. Tor's unauthenticated counter mode allowed marks in the payload, and CGO exists to stop them.

5. **Authenticate where the change can happen.**
   - *Decision:* if relays are not trusted, an end-to-end check alone comes too late. The end notices damage, and the attacker learns from the failure.
   - *Trade-off:* one tag per hop costs space. Wide-block encryption costs computation.
   - *Evidence:* Sphinx checks a MAC on the header at each hop. CGO makes changes destroy the cell, with one 16-byte tag in total.

6. **Never reuse an identifier across hops, and keep position out of the header.**
   - *Decision:* identifiers are local to one link. Path length and remaining hops are not visible.
   - *Trade-off:* each relay needs a table, or a computation per packet. Debugging becomes harder.
   - *Evidence:* Tor's CircID, Sphinx's blinded key and constant-length header. QUIC follows the same idea with new connection IDs when it migrates ([[27 - QUIC]]).

7. **Make everybody look alike, including in configuration.**
   - *Decision:* distribute parameters centrally and signed. Make unusual options hard to reach.
   - *Trade-off:* less freedom, and an authority that must be trusted.
   - *Evidence:* the consensus carries padding and window values. The specification discourages users from changing the list of authorities. It also recommends (SHOULD) a fixed order for link specifiers, and lower case for host names, only to avoid differences.

8. **Make dangerous random choices rarely.**
   - *Decision:* if one bad pick is fatal, pick once and keep it.
   - *Trade-off:* the unlucky stay unlucky longer, and load is harder to balance.
   - *Evidence:* guards and vanguards (example 3).

9. **Plan for replacing the cryptography.**
   - *Decision:* negotiate features inside an authenticated handshake, as named capabilities.
   - *Trade-off:* a client with rare features stands out during the transition.
   - *Evidence:* Tor moved from its first cipher to CGO through ntor-v3 extensions and `Relay=6`. The old design had lasted since 2002.

10. **Use the weakest design that defeats your observer.**
    - *Decision:* if only the server must not know the client, use Oblivious HTTP or a two-hop proxy.
    - *Trade-off:* trust in two operators who do not cooperate.
    - *Evidence:* RFC 9614 and RFC 9458. Both run on ordinary HTTPS infrastructure.

**Rule of thumb:** do not build a new anonymity network for one application. A new network starts with an anonymity set of nearly zero. Test the idea by asking how many users will be active in the same minute, and how they differ to an observer.

## Failure modes

This table is this file's own summary of general practice. Only the rows that name an RFC, an option or the specification are documented. Treat the others as a **rule of thumb** and test them on your own setup.

| Symptom | Cause | Fix |
|---|---|---|
| The destination or the resolver learns names although traffic goes through the overlay | The application resolves names itself and gives the proxy an address | Pass the host name to the SOCKS proxy. Set `SafeSocks 1` in Tor to refuse unsafe requests |
| Queries for `.onion` appear in DNS logs | An application or resolver without RFC 7686 support | Block the name at the resolver. Use software that knows it |
| Two activities of one user are linked | They shared a circuit, a cookie or a login | Isolate streams, for example with different SOCKS credentials. Separate the application state too |
| Some connections bypass the overlay | UDP, IPv6 or a helper process does not use the proxy | Block direct traffic with a firewall or a network namespace, so that it fails closed |
| All circuits fail soon after start | The clock is wrong, so the consensus or a certificate looks invalid | Fix the time. See [[34 - DHCP, NTP and PTP]] |
| Throughput is low while the local link is idle | Long round trip, one slow relay, or loss on a TCP connection that many circuits share | Try a new circuit. Compare several before blaming the client |
| Circuits fail often with one guard | An overloaded relay, or path manipulation | Read the log for path bias warnings. The specification treats them as information only |
| The overlay works but the site refuses the user | The site blocks exit addresses, which are public | An onion service, or tokens such as Privacy Pass on the site's side |
| Padding is on, but sizes still reveal the message | Padding is applied before compression or at the wrong layer, or it only rounds up slightly | Pad last, just before encryption. Test with real message sizes |

## Debugging

The goal of these systems limits debugging by design: no relay can tell you what happened on the whole path. Work from the client.

**Check for leaks first.** On the client, look for traffic that does not go to the overlay:

```text
# Name lookups that leave the host. There should be none from the application
tcpdump -ni any 'port 53 or port 853'

# Where is the process connected? Expect loopback for the application
ss -tnp

# Let Tor log whether SOCKS clients send names or addresses
# (torrc)
TestSocks 1
SafeSocks 1
```

**Ask the client about its paths.** Tor's control protocol answers `GETINFO status/bootstrap-phase`, `GETINFO circuit-status` and `GETINFO stream-status`. These show the startup stage, the relays in each circuit, and which stream uses which circuit.

> [!warning] Logs and captures are part of the threat model
> A log with times and destinations on the client, or client addresses on a relay, rebuilds the link that the overlay removes. Record the minimum, and delete it after the test. RFC 9614 (section 5.1) makes the same point for relays that must log.

**Separate the layers.** Test the destination directly from a network where that is acceptable. Then test through one circuit, then through another. A fault that follows the circuit is in the overlay. A fault that follows the destination is not.

**Do experiments offline.** Researchers simulate the Tor network with Shadow and do not probe real users. The 2014 advisory explains why experiments on the live network put people at risk.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means |
|---|---|---|---|
| `.onion` in a resolver | RFC 7686 (section 2): resolver libraries must resolve it through Tor or answer NXDOMAIN. Caching servers must answer NXDOMAIN | systemd-resolved v263 refuses names below `onion` (`src/shared/dns-domain.c`). In v259 the same function had no such rule. Unbound has a built-in `onion.` zone | An older resolver can send the name to an upstream server. See the warning below |
| CGO status | Proposal 359 is marked "Open", while the main specification lists `Relay=6` | C Tor 0.4.9.9 and Arti 2.9.0 implement it | The proposal header is not a reliable sign of what is deployed. Check the release notes |
| Bad guards | The path specification describes disabling guards with too many failures | The same document says that known network issues limit this to information only | A warning in the log does not mean the client has protected itself |
| Same-network rule | The specification gives /16 and /32 as defaults | C Tor has the on/off option `EnforceDistinctSubnets`. Arti has configurable prefix lengths | Path choices can differ between clients with changed settings |
| Sphinx padding | The 2009 paper defines the format | Kuhn and others (2019) report a padding flaw in the paper that a published implementation corrects | Do not implement from the paper alone |

> [!warning] A leaked `.onion` lookup names the service
> RFC 7686 (section 4) says that such a query reveals that the client wants to use Tor to reach one specific service. Test your resolver with an invented name before you rely on it.

## Checklist

- [ ] The threat model names the observers, and says which ones are out of scope.
- [ ] No single party sees both the client's identity and the content or destination.
- [ ] If the design needs two operators who do not cooperate, that is written down, with the reason to believe it.
- [ ] All messages use a small number of sizes. Padding is encrypted and authenticated.
- [ ] There is a dummy message type, and a limit on how many a peer may send.
- [ ] Identifiers change at each hop. No field shows the position or path length.
- [ ] A changed bit cannot travel through a relay unnoticed, in the header or in the payload.
- [ ] Each hop detects replays, and the replay table has a defined end of life.
- [ ] Each visible flag has a rule for direction and count, and a violation closes the connection.
- [ ] All clients get the same directory and the same parameters.
- [ ] Choices that are fatal when wrong are made rarely.
- [ ] Applications pass names, not addresses, and fail closed when the overlay is down.
- [ ] Defences are tested against an adaptive classifier, with realistic base rates.
- [ ] The cost of cover traffic is calculated for an idle user, and for a phone.

## Try it yourself

1. **See the shape of a page.** Serve three pages of different sizes from a local HTTPS server on loopback, and capture the traffic. Goal: tell which page was loaded from packet sizes and directions only. Then make the server pad its answers, and observe what still differs.
2. **Build an onion.** Write a small program that wraps a 509-byte body in three layers of AES-CTR and unwraps it. Change one byte in the middle, and observe the result. Then replace the cipher with one that detects changes at each hop, and measure what it costs.
3. **Simulate a mix.** Generate random arrivals, and compare a threshold batch with an exponential delay. Measure the average delay and the number of messages an observer must consider for each output, at high and at low traffic.
4. **Match two ends.** In network namespaces, send several flows through one forwarding host at the same time. Goal: match incoming to outgoing flows by timing alone. Then add delay and jitter with netem, and observe how much is needed before the matching fails.

## Sources

**RFCs** (status checked in the RFC index; the cited sections were read)

- RFC 6973, Privacy Considerations for Internet Protocols, Informational. RFC 7624, Confidentiality in the Face of Pervasive Surveillance: A Threat Model and Problem Statement, Informational.
- RFC 7686, The ".onion" Special-Use Domain Name.
- RFC 8467, Padding Policies for Extension Mechanisms for DNS (EDNS(0)), Experimental.
- RFC 9458, Oblivious HTTP. RFC 9576, The Privacy Pass Architecture, Informational (named only). RFC 9614, Partitioning as an Architecture for Privacy, Informational.
- RFC 9846, TLS 1.3, appendix F.3. RFC 9849, TLS Encrypted Client Hello, section 10.

**Tor**

- Tor specifications, GitLab repository `tpo/core/torspec` at commit a4d88d3 (2026-12-14): tor-spec, dir-spec, path-spec, guard-spec, vanguards-spec, rend-spec, padding-spec, pt-spec, hspow-spec, param-spec and control-spec (the relevant chapters read). Proposals 329, 339, 340, 355 and 359 (parts, with their status lines).
- Tor source, GitLab repository `tpo/core/tor` at tag tor-0.4.9.9 (`ChangeLog`, `src/core/or/`, `src/app/config/auth_dirs.inc`, `doc/man/tor.1.txt`). Arti, `tpo/core/arti` at tag arti-v2.9.0 (`crates/arti/Cargo.toml`, `CHANGELOG.md`).
- Pluggable transports: GitLab repositories `lyrebird` at commit 0b5d00a, `snowflake` at 2a60d8d and `webtunnel` at tag v0.0.7.
- Tor Project blog: "Tor security advisory: 'relay early' traffic confirmation attack", 2014-07-30; "Counter Galois Onion: Improved encryption for Tor circuit traffic", 2025-11-24. Read 2026-12-25. The cryptographic paper behind CGO was not available for this file, so its claims are cited from the proposal and the blog post.
- Tor Metrics, CSV files for network size, bandwidth, circuit build times and latencies, read 2026-12-25. The values of single days vary.

**Papers**

- D. Chaum, "Untraceable Electronic Mail, Return Addresses, and Digital Pseudonyms", Communications of the ACM, 1981 (first part read).
- R. Dingledine, N. Mathewson and P. Syverson, "Tor: The Second-Generation Onion Router", 2004 (introduction, design decisions and threat model read).
- G. Danezis and I. Goldberg, "Sphinx: A Compact and Provably Secure Mix Format", 2009 (sections 1 to 3 and part of 5 read).
- A. Piotrowska and others, "The Loopix Anonymity System", USENIX Security 2017 (sections 1 to 4.2 and parts of 5 read).
- C. Kuhn, M. Beck and T. Strufe, "Breaking and (Partially) Fixing Provably Secure Onion Routing", arXiv 1910.13772, 2019 (introduction read).
- A. Johnson and others, "Users Get Routed: Traffic Correlation on Tor by Realistic Adversaries", 2013 (abstract and introduction read).
- Y. Sun and others, "RAPTOR: Routing Attacks on Privacy in Tor", arXiv 1503.03940, 2015 (abstract and introduction read).
- M. Nasr, A. Bahramali and A. Houmansadr, "DeepCorr: Strong Flow Correlation Attacks on Tor Using Deep Learning", 2018 (introduction read).
- P. Sirinam and others, "Deep Fingerprinting", 2018; M. Juarez and others, "Toward an Efficient Website Fingerprinting Defense" (WTF-PAD), 2016; A. Panchenko and others, "Website Fingerprinting at Internet Scale", 2016; G. Cherubin, R. Jansen and C. Troncoso, "Online Website Fingerprinting", USENIX Security 2022 (abstracts read).

**Other documentation**

- I2P documentation: technical introduction, tunnel implementation and tunnel message specification, read 2026-12-25. The project notes that parts of the introduction are old.
- GitHub repository `systemd/systemd` at tags v259 and v263, `src/shared/dns-domain.c`. Unbound manual page `unbound.conf`, read 2026-12-25.

## Self-check questions

1. A service moves to TLS 1.3 with ECH and encrypted DNS. What can the user's access provider still learn about a visit?
2. A relay decrypts a cell and finds Recognized equal to zero. Why does it not process the cell at once?
3. Why does a client keep one guard for months and not pick a new first relay each time?
4. What makes the exponential distribution special for a mix, and what must an operator do when traffic falls to a tenth?
5. Sphinx protects the header with a MAC at each hop, but not the payload. Why, and what protects the payload?
6. A vendor offers a page classifier with 99 percent accuracy. Which two numbers do you ask for?
7. Your telemetry system must not know which device sent a report. Tor, a mix network or Oblivious HTTP?
8. Your protocol has a "priority" bit that relays may read and set. What is the risk, and what would you specify?

> [!success]- Answers
> 1. The server's address, the time, the duration, and the sizes and directions of the packets. If few names share the address, that is nearly the name itself. A traffic pattern may also reveal the page.
> 2. An encrypted cell shows zero there by chance once in 65,536 times. The digest confirms that the cell is really for this hop. If it does not match, the relay passes the cell on.
> 3. Each new pick is a new chance to get a bad first and last relay together. Over many circuits this becomes nearly certain. With a fixed guard, one good pick protects all circuits until the guard changes.
> 4. It has no memory: the time already waited says nothing about the time left, so all messages in the mix are equally likely to leave next. The average number inside is λ/µ. With a tenth of the traffic, the mean delay must be ten times longer, or cover traffic must fill the gap.
> 5. For a reply, the creator of the header does not know the payload, so it cannot compute MACs for it. The payload is encrypted with a wide-block cipher, so any change makes all of it unreadable.
> 6. The false positive rate, and how common the target is among all visits. Together they give the chance that an alarm is right. The number of sites in the test and the age of the training data matter too.
> 7. Oblivious HTTP. The observer is the server itself, reports are single and stateless requests, and delay from a mix or load on a volunteer network would buy nothing. The report must not contain an identifier, and relay and gateway need separate operators.
> 8. Relays can use the bit to send marks to each other and link the two ends of a path. Remove it if possible. Otherwise state who may set it, in which direction and how often, authenticate it, have each hop reset it, and close the connection on a violation.

**Next:** [[41 - Load Balancing and Proxies]]
