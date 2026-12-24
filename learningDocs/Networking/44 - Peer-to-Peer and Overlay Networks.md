#networking #l7 #design

# Peer-to-Peer and Overlay Networks

> [!abstract] What you will learn
> - What changes when a protocol has no fixed server: finding the first peer, finding data, reaching a peer behind a NAT, and trusting a stranger.
> - How a distributed hash table finds a key among millions of nodes in a few round trips, and what keeps it working while nodes come and go.
> - How gossip spreads a message, with the arithmetic for how fast it converges and what the last few nodes cost.
> - How BitTorrent moves a file: its messages byte by byte, its choking rules, and uTP, the transport it built to stay out of the way.
> - How relays, hole punching and local discovery fit together in real peer-to-peer stacks.
> - Why identity is the hard problem, and what each partial answer to the Sybil attack buys.
> - Which of these ideas a new protocol can use, even when it does have servers.

## Summary

In a client-server protocol, DNS and an operator answer four questions before the first packet leaves. In a **peer-to-peer** (P2P) system, where the participants themselves provide the service, the protocol has to answer them.

| Question | Client-server answer | Peer-to-peer answers |
|---|---|---|
| Whom do I contact first? | A DNS name | A bootstrap list, a cache of old peers, multicast on the local link |
| Who has what I need? | The server | A tracker, a distributed hash table, gossip, or asking neighbours |
| Can I reach them? | Yes, they have a public address | Often not: hole punching, then a relay |
| Can I trust them? | A certificate for a name | A key as the identity, content checked by its hash, and limits on what one stranger can influence |

RFC 5694 (section 2) defines a system as P2P if its elements "share their resources in order to provide the service the system has been designed to provide". It adds that a few exceptions, such as a central enrolment server, do not disqualify it. That matters in practice. Every system in this file keeps some fixed infrastructure: bootstrap nodes, trackers or relays. The design question is not "central or not" but "what is central, and what stops working when it is gone".

An **overlay** is a network whose links are connections between chosen peers, running on top of the IP network. File [[14 - Tunnels and Overlays]] covers overlays that carry packets. This file covers overlays that carry lookups, messages and files.

Three ideas carry most of the weight:

- **Partial knowledge is enough.** Knowing about `log N` well-chosen peers lets a node find any of `N` peers.
- **Randomness replaces coordination.** Random contacts spread a message to everyone in a number of rounds that grows with `log N`, with no tree to build or repair.
- **Verify the data, not the sender.** If a block is named by its hash, it does not matter who sent it.

## Structured and unstructured overlays

An overlay is **structured** if a rule decides which peer is responsible for which key. It is **unstructured** if peers connect more or less at random.

| Property | Structured (DHT) | Unstructured (random graph, gossip) |
|---|---|---|
| Finding a rare item by exact key | Cheap: about `log N` steps | Expensive: ask many peers, or flood |
| Search by keyword or range | Poor: hashing destroys order and similarity | Natural: each peer checks its own content |
| Broadcasting to everyone | Not what it is for | Its strength |
| Cost of a node joining or leaving | Tables and stored keys must be repaired | Replace a neighbour |
| Main attack | Choose an ID close to the victim key | Surround the victim with your own nodes |

RFC 4981 surveys the search methods of both families. Real systems combine them. BitTorrent uses a DHT to find peers and then a random mesh to move data. libp2p applications often use a DHT for discovery and gossip for broadcast.

There is also a cheaper third option: the **full mesh**, where every member knows every other. **Rule of thumb:** prefer it for tens to a few thousand cooperating nodes, because every lookup is then local; test it by measuring the membership traffic at your target size. SWIM, described below, is a way to keep that member list fresh.

## Bootstrap and peer discovery

A new node cannot find the network by using the network. It needs at least one address from outside. This is called **bootstrap**, and no protocol design removes it. Kademlia states it plainly: to join, a node "must have a contact to an already participating node" (section 2.3).

| Method | How it works | Weakness |
|---|---|---|
| Built-in list | Addresses or DNS names shipped in the software | A few hosts that can be blocked, overloaded or attacked |
| Rendezvous server | A server that lists members of one group. A BitTorrent **tracker** is one | Central for that group; it sees all members |
| Saved peers | The routing table is stored on disk between runs. BEP 5 asks for this | Useless at first start, stale after a long pause |
| Out of band | The invitation carries addresses, as a trackerless torrent file does with its `nodes` key | Addresses expire |
| Peer exchange | Connected peers tell each other about more peers (BEP 11, `ut_pex`) | Needs one peer already, and a hostile peer can feed you its friends |
| Local multicast | Ask the link (mDNS, below) | Only works on one link |

A robust design uses several of these, in that order of trust and freshness. Peer exchange and saved peers mean that the built-in list is used rarely, which is what keeps it from becoming a bottleneck.

> [!info] What a BEP is
> BitTorrent is documented in BEPs (BitTorrent Enhancement Proposals), published by the BitTorrent community, not the IETF. This file uses the repository state of 2020-05-01. BEP 3, 5, 10, 11, 29 and 55 are final or accepted there. BEP 42, 43 and 52 are marked Draft.

## Distributed hash tables

A **hash table** maps a key to a value. A **distributed hash table** (DHT) splits that table over many nodes, so that any node can find the ones responsible for a key. Two decisions define a DHT:

1. Nodes and keys share one identifier space, usually 160 or 256 bits. A key is stored on the nodes whose IDs are closest to it.
2. "Close" is a mathematical distance between IDs. It says nothing about network latency.

### Chord in outline

Chord (Stoica and others, SIGCOMM 2001) places IDs on a circle. A key belongs to its **successor**, the first node at or after the key going clockwise. Each node keeps a **finger table**. Entry `i` points to the first node at least `2^(i-1)` positions ahead.

Each hop at least halves the remaining distance, so a lookup needs `O(log N)` steps with high probability. The paper observed an average of about `½ log2 N`. When a node joins or leaves, only `O(K/N)` of the `K` keys change owner. This is consistent hashing, the same idea that load balancers use in [[33 - Load Balancing and Proxies]].

Correctness needs only the successor pointers. Fingers are a speed optimisation. Separating "what must be right" from "what makes it fast" is worth copying.

### Kademlia

Kademlia (Maymounkov and Mazières, 2002) is the design that spread. BitTorrent's DHT and libp2p's DHT are both based on it. Its distance is the exclusive or of two IDs, read as an integer:

```text
d(x, y) = x XOR y
```

The longer the common prefix of two IDs, the smaller the distance. The useful property is **symmetry**: `d(x, y) = d(y, x)`. If you are close to me, I am close to you. So the nodes that query me are the nodes I need in my own table, and ordinary traffic keeps the table fresh. In Chord the distance has a direction, so incoming queries do not have this effect.

**The routing table.** For each `i`, a node keeps a **k-bucket**: up to `k` contacts at a distance between `2^i` and `2^(i+1)`. One bucket covers half of all nodes, the next covers a quarter, and so on. A node knows its own neighbourhood in detail and the rest of the space only roughly.

**The eviction rule.** When a bucket is full, a new contact does not push out an old one. The node pings the least recently seen contact, and replaces it only if it is silent. There are two reasons:

- The authors analysed traces from Gnutella and found that the longer a node has been up, the more likely it is to stay up for another hour. Old contacts are better contacts.
- An attacker cannot flush a routing table by flooding it with new nodes.

**The messages.** There are four: `PING`, `STORE`, `FIND_NODE` and `FIND_VALUE`. A node that receives `FIND_NODE` returns the `k` contacts it knows that are closest to the target. Each request carries a random ID that the reply must echo, which gives some protection against forged replies.

**The lookup** is iterative. The searching node talks to every hop itself:

```mermaid
sequenceDiagram
  participant S as "Searcher"
  participant A as "Node A (shares 2 bits with target)"
  participant B as "Node B (shares 6 bits)"
  participant C as "Node C (one of the k closest)"
  S->>A: "FIND_NODE(target)"
  A->>S: "k contacts closest to target that A knows"
  S->>B: "FIND_NODE(target)"
  B->>S: "k closer contacts"
  S->>C: "FIND_NODE(target)"
  C->>S: "k contacts, none closer than already seen"
  Note over S: "Stop when the k closest nodes seen have all answered"
```

Up to `α` requests run in parallel, so one dead node does not stall the search. The alternative is a **recursive** lookup, where each node forwards the request. That can be faster, but the searcher loses control: it cannot see where a request died, and forwarding nodes hold state for strangers. Iterative lookup keeps all state and all retries at the node that wants the answer.

### Parameters in use

| Parameter | Kademlia paper | BitTorrent (BEP 5) | libp2p specification |
|---|---|---|---|
| ID size | 160 bits | 160 bits | 256 bits (SHA-256 of the key) |
| `k` (bucket size and replicas) | 20 as an example | 8 | 20 |
| `α` (parallel requests) | 3 as an example | Not given | 10 |
| Encoding | Not given | Bencoded dictionaries over UDP | Protocol Buffers over libp2p streams |
| What is stored | Key and value | Addresses of peers in a swarm | Signed or validated records, and provider records |
| Refresh | Hourly by the holders, every 24 hours by the publisher | Not given | Provider records on the IPFS network: republish every 22 hours, expire after 48 hours |

The network that the libp2p numbers come from is **IPFS** (InterPlanetary File System), which stores content under names derived from its hash. A **provider record** says "this peer has this content". It is a pointer, so the DHT stays small and the publisher keeps the data.

### Keeping it alive under churn

**Churn** is the constant arrival and departure of nodes. It is the normal state, not a failure. A 2022 study of IPFS (Trautwein and others, SIGCOMM 2022) recorded 467,134 sessions. 87.6 percent lasted under 8 hours and only 2.5 percent lasted more than 24 hours. Four mechanisms absorb this:

- **Replication.** A value sits on `k` nodes, so it is lost only if all of them leave.
- **Republishing.** Someone writes the value again before the holders have drifted away. This also moves it to newly arrived nodes that are closer to the key.
- **Expiry.** Values that nobody republishes disappear. This is **soft state**: silence means deletion, so nobody has to clean up after a crashed publisher.
- **Not relying on weak nodes.** libp2p separates **server mode** from **client mode**. A node behind a NAT may query, but others do not put it in their routing tables. BEP 43 proposes the same for BitTorrent, with a flag `ro` set to 1.

The last item is easy to miss and has a large effect. The same study compares its lookups, which had a median of 622 ms for one DHT walk on retrieval, with older measurements of BitTorrent DHTs with medians above a minute. It names excessive dead nodes as a cause of the older result, and credits the split between servers and clients for a significant improvement.

Writing costs much more than reading. In that study the median publication took 33.8 seconds against 2.90 seconds for a retrieval. A read can stop at the first node that has the record. A write must reach 20 nodes, and it waits for the ones that are dead.

> [!warning] A DHT is not a database
> A DHT gives no agreement between replicas. Two readers can see different values, and a lookup can miss a value that exists. It suits data that is self-verifying (named by its hash or signed) and tolerates staleness. For agreed state, see [[42 - State Replication, Consensus and Storage Protocols]].

## Gossip and epidemic dissemination

**Gossip** spreads information the way a rumour spreads: each node that knows it tells a few random others. The classic paper is "Epidemic Algorithms for Replicated Database Maintenance" (Demers and others, 1987), which gives the vocabulary still used today:

| Style | What happens each round | Strength |
|---|---|---|
| Anti-entropy | Pick a random peer, compare full state, resolve differences | Certain to converge in the end; expensive to compare |
| Rumour mongering | Pick random peers, send only recent news, stop after a while | Cheap; may miss a few nodes |
| Push | I send you what I know | Fast at the start, when few nodes know |
| Pull | I ask you what you know | Fast at the end, when few nodes do not know |

### The arithmetic of convergence

**Early phase.** While few nodes are infected, each contact almost always hits a node that has not heard the news. With a fanout (peers told per round) of `f`, the number of informed nodes multiplies by about `1 + f` per round.

**Total time.** For push with one contact per round, the paper gives `log2(n) + ln(n) + O(1)` rounds. For `n = 1000` that is 10.0 + 6.9, about 17 rounds plus a constant. The first term is the growth. The second is the slow tail, where random pushes mostly hit nodes that already know.

**The tail.** Let `p` be the fraction of nodes that have not heard yet. The paper gives:

```text
pull:  p(next) = p * p          a node misses only if the peer it asks also does not know
push:  p(next) = p / e          for small p: a node misses if nobody happens to pick it
```

Starting with 10 percent uninformed among 1000 nodes, pull leaves 10 nodes after one round and about 0.1 after two. Push leaves 37, then 14, then 5, then 2. That is why robust designs push first and pull later.

**The residue.** If each node sends the message to `m` random peers on average and then stops, the fraction that never hears it is `s = e^-m`. More traffic buys fewer misses, but never zero. So rumour mongering needs a backup: an occasional anti-entropy exchange that catches the rest.

### Membership: SWIM

A cluster needs to know who is alive. If everybody sends heartbeats to everybody, traffic grows with the square of the group size. **SWIM** (Das, Gupta and Motivala, 2002) makes the load per member constant by splitting the job in two.

**Detecting failure.** In each period, a member pings one random member. If no reply arrives in time, it asks `k` others to ping the target on its behalf. Only if all of them fail is the target suspected. The indirect probe is the key idea: it separates "that node is dead" from "my path to that node is bad".

**Spreading the news.** Joins, failures and suspicions ride inside the ping and ack messages as gossip, so they need no extra packets.

**Suspicion.** A silent node is first marked *suspected*. It has a timeout in which to deny it. This trades slower detection for far fewer false alarms.

The Go library `hashicorp/memberlist` describes itself as based on SWIM. At v0.7.0 its LAN defaults are one probe per second, a 500 ms probe timeout, 3 indirect checks, gossip to 3 nodes every 200 ms, and a full state exchange over TCP every 30 seconds (less often in larger clusters). That last item is the anti-entropy backup described above.

### Publish-subscribe: GossipSub

Pure random gossip sends many duplicates. **GossipSub**, from libp2p, sends full messages over few links and only message IDs over many.

| Mechanism | Message | Role |
|---|---|---|
| Mesh of about `D = 6` peers per topic | `GRAFT`, `PRUNE` | Eager push of full messages |
| Gossip to peers outside the mesh, every heartbeat (1 second) | `IHAVE` with recent message IDs | Tells others what exists |
| Repair | `IWANT` | Lazy pull of what was missed |
| Suppression of duplicates (v1.2) | `IDONTWANT` | "I already have it": useful for large messages |

This is push for speed and pull for reliability. Version 1.1 adds defences against hostile peers. Each node scores its neighbours by observed behaviour and keeps the score private. It keeps a quota of connections that it opened itself, so that an attacker cannot fill the mesh by dialling in. It also sends its own new messages to all connected peers with a good enough score, not only to the mesh.

At the time of reading (repository state of 2026-12-14), the libp2p project lists v1.1 as a Candidate Recommendation, v1.2 as a Working Draft and v1.3 as a Candidate Recommendation. These are the project's own labels, not IETF ones.

## Swarming: BitTorrent as the worked example

A server that sends a file of size `F` to `N` clients must upload `N × F` bytes. In a **swarm**, every downloader also uploads the parts it already has, so capacity grows with demand. Example 4 below does the sums.

### The pieces

- The file is cut into **pieces**. BEP 3 names 256 KiB as the most common size. The metainfo (`.torrent`) file holds a SHA-1 hash of each piece.
- The **info-hash** is the hash of the metainfo's `info` dictionary. It is the name of the swarm, the key in the DHT, and the root of trust. Whoever has the right info-hash can check every byte from any stranger.
- A piece is requested in **blocks** of 16 KiB. Integrity is checked per piece, but transfer happens per block, so one piece can be filled from several peers.

BEP 52 (BitTorrent v2, Draft) replaces the flat list with a SHA-256 Merkle tree (a tree of hashes in which each parent hashes its children) over 16 KiB blocks. A bad block can then be identified on its own. With SHA-1, one bad block spoils a whole piece and it is unclear which peer sent it.

### The peer wire protocol

Peers connect over TCP or uTP. The protocol is symmetrical: there is no client or server role after the handshake.

| Handshake field | Bytes | Meaning |
|---|---|---|
| Length | 1 | 19 |
| Protocol name | 19 | `BitTorrent protocol` |
| Reserved | 8 | Feature bits |
| Info-hash | 20 | Which swarm; a mismatch closes the connection |
| Peer ID | 20 | Chosen by the peer |

After that comes a stream of messages, each with a 4-byte big-endian length and a 1-byte type. A length of zero is a keepalive, generally sent every two minutes.

| ID | Message | Payload |
|---|---|---|
| 0, 1 | `choke`, `unchoke` | None: "I will not / will send to you" |
| 2, 3 | `interested`, `not interested` | None: "you have / do not have something I want" |
| 4 | `have` | Piece index |
| 5 | `bitfield` | One bit per piece; only as the first message |
| 6 | `request` | Index, begin, length |
| 7 | `piece` | Index, begin, data |
| 8 | `cancel` | Same as `request` |
| 20 | `extended` | Sub-message, defined by BEP 10 |

Two features are worth a designer's attention. First, `choke` is flow control by permission. A peer that chokes you drops your queued requests, and you must ask again later. Second, extension goes through one reserved bit. BEP 10 uses it to exchange a dictionary of extension *names*, and each side assigns its own number to each name. New extensions need no central registry of numbers.

### Which piece, and to whom

**Rarest first.** Cohen's 2003 paper explains the choice: a peer downloads the pieces that the fewest neighbours have. This spreads rare pieces quickly, protects against the only full copy leaving, and gives each peer something others want. A new peer starts with a random piece instead, because it needs something to trade soon.

**Endgame mode.** When every remaining block has been requested, the peer requests the rest from everyone and sends `cancel` as blocks arrive. It pays a little duplication to avoid waiting for one slow peer. This is the hedged request pattern.

**Tit for tat.** A peer unchokes the peers that give it the best download rate, four in BEP 3. The choice is reviewed every ten seconds to avoid rapid switching. One of the slots, the **optimistic unchoke**, goes to a peer regardless of its rate and rotates every 30 seconds. Without it, a new peer with nothing to offer could never start, and better partners would never be found.

Tit for tat needs no accounts, no shared reputation and no trusted third party. Each peer uses only what it measured itself. That makes it hard to lie to.

### uTP and LEDBAT: a transport that yields

BitTorrent's many TCP connections filled the upload buffer in home modems and added seconds of delay for everyone in the house. The answer was **uTP** (uTorrent Transport Protocol, BEP 29), a reliable transport over UDP. Its congestion control reacts to *delay* before loss occurs. The IETF published the same family of algorithm as **LEDBAT** (Low Extra Delay Background Transport, RFC 6817, Experimental).

| uTP header field | Bits | Meaning |
|---|---|---|
| type | 4 | `ST_DATA` 0, `ST_FIN` 1, `ST_STATE` 2, `ST_RESET` 3, `ST_SYN` 4 |
| ver | 4 | 1 |
| extension | 8 | Type of the first extension; 0 for none; 1 is selective ACK |
| connection_id | 16 | Identifies the connection |
| timestamp_microseconds | 32 | Sender's clock when sent |
| timestamp_difference_microseconds | 32 | The one-way delay last measured, echoed to the peer |
| wnd_size | 32 | Receive window in bytes |
| seq_nr | 16 | Counts packets, not bytes |
| ack_nr | 16 | Last packet received in order |

The control idea fits in four lines (RFC 6817, section 2.4.2, simplified):

```text
queuing_delay = current one-way delay - lowest one-way delay seen in recent minutes
off_target    = (TARGET - queuing_delay) / TARGET
cwnd         += GAIN * off_target * bytes_newly_acked * MSS / cwnd
on loss       : cwnd = cwnd / 2, at most once per round trip
```

Here `cwnd` is the congestion window and `MSS` the maximum segment size. The clocks of the two hosts need not agree. Any constant offset is in both the current value and the minimum, so it cancels.

`TARGET` MUST be 100 ms or less (RFC 6817, section 2.5). When a TCP flow fills the queue beyond the target, `off_target` turns negative and LEDBAT backs away.

The known limits are also documented. If the bottleneck queue is shorter than the target, the delay signal never fires and LEDBAT behaves much like standard TCP (section 5.1). A flow that starts while another one already holds the queue can mistake that queue for the base delay, which is the **latecomer's advantage** (section 4.4). For the wider subject see [[22 - Congestion Control]] and [[18 - Queues, Scheduling and QoS]].

## Reaching a peer: NATs and relays at scale

File [[13 - NAT, Firewalls and Middleboxes]] explains NAT behaviour, hole punching, STUN, TURN and ICE. What changes in a P2P network is that there is no obvious party to run the signalling server and pay for the relay. libp2p shows one full answer:

1. **Learn whether I am reachable.** With AutoNAT, a node asks others to dial it back. A stranger who makes others dial an address is a potential attack tool. So in AutoNAT v2 (a Working Draft of the project), a requester that wants an address other than its own observed IP dialled must first send data (30 to 100 KB is recommended) to make the trick unprofitable.
2. **Reserve a relay slot.** An unreachable node keeps a connection to a public peer and advertises an address through it (Circuit Relay v2).
3. **Connect through the relay, then upgrade.** DCUtR (Direct Connection Upgrade through Relay) uses the relayed connection to synchronise hole punching.
4. **Fall back.** If punching fails three times, the relayed connection remains, with limits.

```mermaid
sequenceDiagram
  participant A as "A (opened the relayed connection)"
  participant R as "Relay"
  participant B as "B (behind NAT)"
  B->>A: "Connect with B's observed addresses (via R)"
  Note over B: "Start measuring the round trip"
  A->>B: "Connect with A's observed addresses (via R)"
  Note over B: "RTT through the relay is known"
  B->>A: "Sync (via R)"
  Note over B: "Wait RTT / 2"
  Note over A: "Sync arrives: dial B now"
  A->>B: "Direct packet to B's public address"
  B->>A: "Direct packet to A's public address"
  Note over A,B: "Both NATs now have state: direct path works"
```

Relays decide the economics. The first version of libp2p's relay protocol had no way to reserve resources, and its specification says that running a relay needed dedicated hosts with significant bandwidth cost. Version 2 makes relays small on purpose. In go-libp2p v0.55.0 the default limits for a relayed connection are 2 minutes and 128 KiB in each direction. That is enough to coordinate a hole punch and too little to be worth abusing. Many peers can then afford to be relays.

The opposite choice is also valid. Tailscale's DERP servers (documented in the project's repository) are run by the operator and carry both the coordination messages and, as "the fallback of last resort", the encrypted traffic itself. Peers are addressed by public key, so the relay never needs to read content.

**How often does punching work?** A 2025 preprint (Trautwein and others, arXiv 2510.27500) reports a success rate of 70 percent, plus or minus 7.1, for DCUtR's hole-punching stage on the IPFS network. It is based on 4.4 million attempts. 97.6 percent of the successes came on the first try, and TCP and QUIC did equally well. The rate applies only to attempts that reached the punching stage; the authors excluded about 29 percent of data points, mostly because an earlier step failed. Plan for relays as a permanent part of the system.

## Identity and the Sybil attack

If joining is free, one attacker can join a thousand times. Douceur named this the **Sybil attack** (2002) and showed that without a logically centralised authority it is always possible, except under unrealistic assumptions about equal resources and coordination. Majority votes, replication and reputation all assume that different identities are different parties. In an open network they may not be.

In a structured overlay the attack is precise. Storage depends on ID, so an attacker who can choose IDs places a few nodes next to one key and controls it. This is a targeted **eclipse attack**. In an unstructured overlay the attacker aims at a node instead and tries to occupy all its connections. A 2015 paper (Heilman and others, USENIX Security) showed this against Bitcoin nodes of the time and proposed countermeasures.

No defence is complete. Each one raises the price:

| Defence | What it prevents | What it does not |
|---|---|---|
| ID is the hash of a public key (libp2p peer IDs) | Impersonating an existing node; claiming an arbitrary ID | Generating keys until one lands near a target |
| ID derived from the IP address (BEP 42, Draft) | Many well-placed IDs from few addresses | An attacker with many addresses; awkward for mobile nodes |
| Limits per IP range in the routing table (go-libp2p-kad-dht v0.43.1: 3 peers per IP group) | One network filling a table | Attackers spread over many networks |
| Prefer old contacts (Kademlia) | Flushing tables with new nodes | A patient attacker |
| Several disjoint lookup paths (S/Kademlia, 2007) | One bad node misdirecting a whole lookup | A key whose closest nodes are all hostile |
| Outbound quota and local scores (GossipSub v1.1) | Filling a mesh by dialling in; free misbehaviour | Attackers that behave well until needed |
| An authority that issues identities | Free joining | The authority is now central, and must be right |

**Rule of thumb:** if your deployment has any natural authority (a company, a cluster, an account system), let it sign identities. An open network costs far more to defend. To test the choice, count how many defences in this table you could delete if membership were signed.

Two protections work regardless of who is hostile. Self-verifying data (a hash or a signature) means a bad peer can withhold but not forge. Authenticated encryption between peers, bound to the key that is their identity, removes everyone on the path. See [[25 - Cryptography for Protocol Designers]].

Privacy is the other side of this. A DHT node or tracker sees which addresses ask for which key. In BitTorrent, addresses of participants are the very data being published.

## Building blocks: libp2p and WebRTC

**libp2p** is a set of specifications and libraries for P2P applications. Its useful ideas are independent of its code:

- **Identity is a key.** A peer ID is a hash of the public key, or the key itself if it is short. Addresses can change; the identity does not.
- **Addresses describe a whole stack.** A **multiaddr** such as `/ip4/192.0.2.10/udp/4001/quic-v1/p2p/<peer-id>` names each protocol to use and the key to expect.
- **Protocols are negotiated by name** on each stream, such as `/libp2p/dcutr`.
- **Transports are replaceable**: TCP, QUIC, WebSocket, WebTransport, WebRTC.

**WebRTC data channels** are the usual way for two browsers to exchange data directly. The stack is SCTP inside DTLS over UDP, with ICE for the path (RFC 8831, RFC 8261), described in [[31 - RPC, Messaging and Real-Time Protocols]] and [[23 - SCTP, MPTCP and Other Transports]]. WebRTC leaves signalling to application-specific protocols (RFC 8825, section 1). The application must deliver the session descriptions by some other route, so a pure browser P2P application still needs a rendezvous point.

| Need | Reasonable start |
|---|---|
| Browser to browser | WebRTC data channels with your own signalling and a TURN relay |
| Open network, native code | libp2p, or QUIC plus the ideas above |
| A cluster you control | SWIM-style membership, with keys issued by you |
| Large files to many machines | A swarm with content hashes |

## Local discovery: mDNS and DNS-SD

On one link, multicast solves bootstrap with no configuration.

**mDNS** (Multicast DNS, RFC 6762) sends DNS-format messages to a multicast address instead of a server. The destinations are 224.0.0.251 and FF02::FB, UDP port 5353. Every host answers for its own names, under `.local`. **DNS-SD** (DNS-Based Service Discovery, RFC 6763) defines how to list services using ordinary DNS records, over mDNS or normal DNS. For DNS itself see [[27 - DNS]].

| Step | Question | Answer |
|---|---|---|
| Browse | `_p2p._udp.local` PTR | Instance names, for example `k3x9._p2p._udp.local` |
| Resolve | The instance name, SRV and TXT | Host name and port; key-value details |
| Address | The host name, A and AAAA | IP addresses |

`_p2p._udp` is the service name libp2p uses. It puts full addresses, including the peer ID, in the TXT record.

Multicast is expensive for everyone on the link, especially on Wi-Fi ([[06 - Wi-Fi and Cellular Links]]). So most of RFC 6762 is about sending less, and its techniques suit any discovery protocol:

| Technique | Rule | Section |
|---|---|---|
| Known-answer suppression | The question lists answers already known; others stay silent | 7.1 |
| Duplicate suppression | If someone else just asked or answered the same, do not repeat it | 7.3, 7.4 |
| Random delay | Wait 20 to 120 ms before the first query of a series, and before answers from shared record sets | 5.2, 6 |
| Backoff | Repeated queries at growing intervals, capped at 60 minutes | 5.2 |
| Unicast reply on request | A host that just woke sets the QU bit, so answers do not wake everyone | 5.4 |
| Probe, then announce | Three probes 250 ms apart check that a name is free | 8.1 |
| Goodbye | A record with TTL 0 on clean shutdown | 10.1 |

> [!warning] mDNS assumes a friendly link
> RFC 6762 (section 21) says its conflict resolution assumes cooperating participants. Any host on the link can answer for any `.local` name. Use mDNS to find addresses, then authenticate the peer by key. Names and service types also reveal what a device is and who owns it; RFC 8882 collects the privacy requirements.

mDNS stops at the router. For larger sites, RFC 8766 (Discovery Proxy) answers unicast DNS queries by asking mDNS on a remote link, and RFC 9665 (Service Registration Protocol) lets devices register with a server and avoid multicast.

## Worked examples

> [!info] Illustrative
> Byte strings were built and measured offline with Python from the layouts in the BEPs. Simulations are small offline models with stated assumptions. Nothing was captured from a network.

### 1. A DHT lookup by hand

IDs have 4 bits. Node `0011` looks for target `1110`. Distance is XOR.

| Step | Node asked | Distance to `1110` | Common prefix |
|---|---|---|---|
| Start | `0011` (self) | `1101` = 13 | 0 bits |
| 1 | `1010` | `0100` = 4 | 1 bit |
| 2 | `1100` | `0010` = 2 | 2 bits |
| 3 | `1111` | `0001` = 1 | 3 bits |
| Found | `1110` | 0 | 4 bits |

Each step gains at least one bit. With `N` nodes, only about `log2 N` bits distinguish them, whatever the ID length.

Real lookups gain more than one bit per step, because a reply holds `k` contacts and the best of them is several bits closer. An offline model shows the effect. It assumes random IDs, full buckets, no dead nodes, and requests sent in rounds:

| Nodes | `k`, `α` | Rounds until the closest node is known | Rounds until the `k` closest have answered | Requests sent |
|---|---|---|---|---|
| 10,000 | 8, 3 | 1.9 | 4.8 | 13 |
| 1,000,000 | 8, 3 | 3.2 | 6.0 | 17 |
| 1,000,000 | 20, 10 | 2.4 | 4.3 | 41 |

A hundred times more nodes costs about one more round. At 100 ms per round trip, the million-node lookup takes 0.4 to 0.6 seconds. The larger `k` and `α` save more than a quarter of the time for more than twice the requests. Dead nodes, which the model leaves out, add timeouts and dominate real latency.

### 2. A DHT query, byte by byte

BEP 5 gives this `get_peers` example. **Bencoding** writes a string as length, colon, bytes. Dictionaries are `d...e`, lists `l...e` and integers `i...e`.

```text
d1:ad2:id20:abcdefghij01234567899:info_hash20:mnopqrstuvwxyz123456e1:q9:get_peers1:t2:aa1:y1:qe
```

| Part | Meaning |
|---|---|
| `d` ... `e` | Outer dictionary |
| `1:a` `d` ... `e` | Arguments |
| `2:id` `20:abcdefghij0123456789` | The sender's node ID, 20 bytes |
| `9:info_hash` `20:mnop...` | The key being searched |
| `1:q` `9:get_peers` | Method |
| `1:t` `2:aa` | Transaction ID, echoed in the reply |
| `1:y` `1:q` | Type: query |

The query is 95 bytes. A reply with 8 contacts carries 8 × 26 = 208 bytes of node data (20-byte ID, 4-byte IPv4 address, 2-byte port) and an 8-byte token. It totals 283 bytes. With 20 bytes of IPv4 header and 8 of UDP:

```text
(283 + 28) / (95 + 28) = 311 / 123 = 2.5
```

A forged source address therefore gives an attacker 2.5 times amplification from this reply. A binary format would shrink the query more than the reply and make the ratio *worse*. The fix is padding or an address check, not compactness.

The token solves a different problem. To announce itself, a peer must return a token that it received at the same IP address. The BitTorrent implementation computes it from the address and a secret that changes every five minutes. The node stores nothing, yet nobody can register a victim's address. The same trick appears as a stateless cookie in [[38 - Protocol Design - Reliability, Performance and Security]].

### 3. How fast does gossip finish?

Take 1000 nodes and a fanout of 3 per round, where every informed node keeps pushing. The mean-field estimate `i(next) = 1 - (1 - i) × e^(-3i)` gives:

| Round | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|---|
| Informed nodes | 1 | 4 | 16 | 62 | 220 | 597 | 933 | 996 | 999.8 |

Growth takes about five rounds and the tail another three. A simulation of 200 runs needed 8.2 rounds on average and 10 at worst. With 20 percent of messages lost, it needed 9.4 on average and 13 at worst. That is the attraction of gossip: a loss rate that would hurt a tree costs about one round.

Now the price. `memberlist` stops after a node has sent an update `RetransmitMult × ceil(log10(N + 1))` times. With the LAN default of 4 and 1000 nodes that is 4 × 4 = 16 sends per node, up to 16,000 in total. A perfect tree needs 999. By `s = e^-m`, 16 sends leave an expected fraction of about one in nine million, so practically nobody is missed. At one round per 200 ms, eight rounds take 1.6 seconds.

**Failure detection.** In SWIM the expected time to first detection is at most `1 / (1 - e^-1)` = 1.58 periods when nearly all members are alive, whatever the group size. The indirect probes control false alarms. For a packet delivery probability `q = 0.95` and nearly all members alive, the paper's formula `(1 - q²) × (1 - q⁴)^k × e/(e - 1)` gives the chance that a healthy member is wrongly declared failed in one period:

| Indirect probes `k` | 0 | 1 | 3 |
|---|---|---|---|
| False detection per period | 15.4% | 2.9% | 0.1% |

The formula assumes independent losses. A congested host loses pings and indirect probes together, which is why SWIM adds the suspicion state.

### 4. Server against swarm

A 1 GB file (8 × 10⁹ bits) goes to `N` peers. The source uploads at 100 Mbit/s. Each peer downloads at 50 Mbit/s and uploads at 10 Mbit/s. No scheme can beat these lower bounds:

```text
server only: max( N*F / Us ,  F / D )
swarm:       max( F / Us ,  F / D ,  N*F / (Us + N*Up) )
```

| Peers | Server only | Swarm |
|---|---|---|
| 10 | 800 s | 400 s |
| 100 | 8,000 s | 727 s |
| 1,000 | 80,000 s (22 hours) | 792 s |

The server's time grows with `N`. The swarm approaches `F / Up` = 800 s and stays there. The peers' *upload* rate is what limits it, so access links with slow upload limit the gain.

### 5. BitTorrent bytes

The first 28 bytes of a handshake from a peer that supports the extension protocol and the DHT:

```text
13 42 69 74 54 6f 72 72 65 6e 74 20 70 72 6f 74 6f 63 6f 6c 00 00 00 00 00 10 00 01
```

`13` is 19, then the 19 characters. In the 8 reserved bytes, `10` in byte 5 (counting from 0) announces BEP 10, and `01` in byte 7 announces the DHT. With info-hash and peer ID the handshake is 1 + 19 + 8 + 20 + 20 = 68 bytes.

A request for the second block of piece 5:

```text
00 00 00 0d  06  00 00 00 05  00 00 40 00  00 00 40 00
length = 13  id  index = 5    begin=16384  length=16384
```

The reply has a header of 13 bytes (length 9 + 16384 = `00 00 40 09`, ID `07`, index, begin) for 16,384 bytes of data. That is under 0.1 percent overhead.

**Why pipelining matters.** At 50 Mbit/s and 100 ms round trip, the path holds 50 × 10⁶ × 0.1 / 8 = 625,000 bytes, or 38 blocks. The five outstanding requests that Cohen's 2003 paper calls typical would limit one connection to 5 × 16,384 bytes per 100 ms, about 6.6 Mbit/s. A fixed request count is a window, and it ages as links get faster.

### 6. One uTP packet and one window update

```text
01 00 30 3a  00 10 c8 e0  00 01 d4 c0  00 10 00 00  00 02 70 00
```

| Bytes | Field | Value |
|---|---|---|
| `01` | type, ver | `ST_DATA` (0), version 1 |
| `00` | extension | None |
| `30 3a` | connection_id | 12346 |
| `00 10 c8 e0` | timestamp | 1,100,000 µs |
| `00 01 d4 c0` | timestamp difference | 120,000 µs |
| `00 10 00 00` | wnd_size | 1,048,576 bytes |
| `00 02` | seq_nr | 2 |
| `70 00` | ack_nr | 28672 |

The receiver of this packet learns that its own packets were last measured at 120 ms one way, plus an unknown clock offset. If its lowest value in the last two minutes was 40 ms, the queue holds 120 - 40 = 80 ms, and the offset has cancelled. Using RFC 6817 with a target of 100 ms, a gain of 1 and an MSS of 1400 bytes, over one full window of acknowledgements:

```text
off_target = (100 - 80) / 100 = 0.2      window grows by 0.2 * 1400 = 280 bytes per round trip
at 100 ms of queue: 0                    window holds
at 150 ms of queue: -0.5                 window shrinks by 700 bytes per round trip
```

One more detail. uTP and the DHT can share a UDP port. A bencoded dictionary begins with `d`, which is `0x64`. A version 1 uTP packet has 1 in the low half of its first byte. So the first byte tells them apart.

### 7. Will the record still be there?

A value is stored on `k` nodes. Assume each is gone, independently, with probability `q` when someone reads. The value is lost with probability `q^k`.

| Each holder gone with probability | `k = 8` | `k = 20` |
|---|---|---|
| 0.5 | 0.4% | about 1 in a million |
| 0.7 | 5.8% | 0.08% |
| 0.876 | 35% | 7.1% |

Replication is powerful while nodes are fairly stable and weak when they are not. Past a point, republishing more often, or choosing better holders, helps more than a larger `k`. The independence assumption is optimistic: a cloud region outage or a software release removes many holders at once.

### 8. Timing a hole punch

Through the relay, B to A takes 80 ms and A to B takes 40 ms, so B measures a round trip of 120 ms. B sends `Sync` at time 0 and waits 60 ms. A receives `Sync` at 80 ms and dials at once. The two first packets leave 20 ms apart, although the protocol assumed a symmetric path.

If the direct path takes 45 ms one way, B's packet reaches A's NAT at 60 + 45 = 105 ms. A's packet left at 80 ms, so the hole is already open. The method tolerates a timing error up to the direct one-way delay. It becomes fragile for two peers that are close to each other but use a distant, asymmetric relay.

## Design lessons

**1. Name data by its hash, and peers by their key.** The trade-off is that names become unreadable and need another system to find them, and content cannot change under the same name. The evidence is BitTorrent's info-hash and libp2p's peer ID. Both make addresses a mere hint: any address will do if the hash or key matches. This helps protocols with servers too, since caches and mirrors need no trust.

**2. Let ordinary traffic maintain your state.** Kademlia's symmetric distance means every query refreshes someone's table. SWIM carries membership news inside probes it must send anyway. The cost is that an idle network maintains nothing, so both add a periodic refresh.

**3. Push first, pull to repair.** Push is fast while few nodes know, and pull is fast at the end (Demers, section 1.3). GossipSub, memberlist and BitTorrent's endgame mode each combine a quick path with a repair path. A single mechanism tuned to do both is either slow or wasteful.

**4. Use soft state with expiry, and put the refresh duty on the party that cares.** DHT records expire unless the publisher returns. Refresh traffic is the price. The gain is that no failure needs clean-up. **Rule of thumb:** set expiry to at least twice the refresh interval, so one missed refresh does no harm; test it by stopping one publisher for one interval. The 22 and 48 hours of IPFS follow this pattern.

**5. Do not let weak nodes serve.** Splitting servers from clients made IPFS lookups much faster in the authors' judgement, because lookups stopped waiting for unreachable nodes. The cost is less capacity and more centralisation. A protocol should have a way to say "I consume but do not serve", like the `ro` flag of BEP 43.

**6. Treat relays as part of the design, with a budget.** About 30 percent of punch attempts failed in the 2025 study. Either limit relays so that many parties can run them (Circuit Relay v2), or fund them and carry real traffic (DERP). A relay with no reservations and no limits is the option that proved too expensive.

**7. Make every stranger prove its address before you do work for it.** The DHT token, AutoNAT's data requirement and QUIC's 3 times limit ([[24 - QUIC]]) are the same rule. Compute the amplification of each message pair while designing, as example 2 does.

**8. Base trust on your own observations.** Tit for tat and GossipSub scores use only local measurements, so nobody can lie about a third party. The trade-off is that every node learns from scratch. Shared reputation in an open network inherits the Sybil problem.

**9. Always leave room for the unknown peer.** Optimistic unchoke, random mesh slots beside the best-scored ones, and random gossip targets all spend some capacity on exploration. A system that only exploits known good peers locks newcomers out and never improves.

**10. A background protocol should yield, and delay is the signal that lets it.** LEDBAT moves out of the way before loss. The costs are dependence on a good base-delay estimate and no benefit on short queues. BEP 29 and RFC 6817 document both. Anything over UDP needs some congestion control in any case ([[19 - UDP and Datagram Transport]]).

**11. Assume that measurements reported by a peer may be false.** uTP trusts the peer's clock. The reference library `libutp` therefore adds a penalty when the clock appears to drift suspiciously fast, with a comment that it is aimed at people trying to "cheat". If your algorithm uses a remote value, decide what a lying peer gains.

**12. First ask whether you need this at all.** If you control all nodes, a small replicated directory is simpler than a DHT, gives consistent answers, and can be debugged. **Rule of thumb:** choose a DHT only when there is no party able to run the directory, or when no single party may. Test it by costing the directory: at 200 bytes per entry, ten million entries are 2 GB.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| New installations cannot join, old ones work | Bootstrap hosts are down or blocked; old nodes use saved peers | Several independent bootstrap methods; monitor a fresh join, not only existing nodes |
| Lookups succeed but take many seconds | Dead or unreachable nodes in routing tables; timeouts in series | Client mode for unreachable nodes, parallel requests, shorter adaptive timeouts |
| Data disappears after a day | Publisher stopped republishing; records expired | Refresh at half the expiry or less; alert on age of last publish |
| Some peers connect only to a few others | NAT with address-dependent mapping, or UDP blocked | Relay fallback; try TCP or QUIC on port 443; see [[13 - NAT, Firewalls and Middleboxes]] |
| Relayed connections reset after a short time | Limited relay reached its duration or data limit | Treat the relay as signalling only; move streams after the upgrade; run your own relay |
| Cluster members flap between alive and dead | Overloaded host misses probes; probe timeout under real round-trip time | Longer probe timeout and suspicion; use WAN settings across regions; check CPU first |
| Two halves of a cluster never merge again | Each side removed the other, and nobody contacts removed members | Keep configured seeds and retry them for ever |
| Bandwidth grows with node count in a pub-sub topic | Flooding, or too many duplicates of large messages | Bounded mesh degree, `IDONTWANT`, or send hashes and pull the body |
| Interactive traffic is slow while a swarm runs | Many loss-based flows fill the uplink queue | LEDBAT or uTP, active queue management at the bottleneck |
| Background transfer does not yield | Queue shorter than the delay target | Expected (RFC 6817, section 5.1); shape at the bottleneck instead |
| Peers on the same LAN do not find each other | Multicast filtered between Wi-Fi and cable, client isolation, or different VLANs | Check IGMP and MLD snooping ([[04 - Switching, VLANs and Loop Prevention]]); use a discovery proxy or a rendezvous |

## Debugging

Work in the order in which a peer joins: bootstrap, reachability, lookup, transfer.

```bash
# Which UDP sockets does the application hold, and do they drop?
ss -uapnm

# Local services: all types, resolved
avahi-browse --all --resolve

# mDNS traffic on one interface
tcpdump -ni eth0 udp port 5353
```

- **Wireshark** has dissectors named `bittorrent`, `bt-dht`, `bt-utp` and `mdns`. The DHT has no fixed port, so use "Decode As" with `bt-dht` or `bt-utp`.
- **Measure lookups as a distribution**, with the number of hops and timeouts per lookup. One timeout often costs more than all other steps together. See [[36 - Measuring and Debugging Networks]].
- **Compare your mapped address at two STUN servers.** A different port for each server means address-dependent mapping, and hole punching will often fail.
- **Log both views of an address**: what the peer advertises and what you observe as its source. Most connectivity faults are visible in the difference.
- **For gossip, log the first-seen time of each message ID on every node.** The spread between nodes is the real convergence time. The number of duplicates per node is the real cost.
- **Crawl your own DHT.** Asking each known node for its table shows how many entries are dead.

If a host is a member of many multicast groups, Linux limits the IPv4 memberships per socket:

```properties
net.ipv4.igmp_max_memberships = 20
```

### Where standards and implementations differ

| Topic | What the specification says | What the implementation does | What it means for you |
|---|---|---|---|
| Direction of uTP's window change | BEP 29 defines `off_target` as target minus delay and adds the scaled result to the window. The next sentence says the window gets *smaller* if `off_target` is greater than 0 | `libutp` (`utp_internal.cpp`) and RFC 6817 (section 2.4.2) grow the window when `off_target` is positive | The sentence in BEP 29 is reversed. Follow the formula or RFC 6817 |
| Speed of window growth | RFC 6817 (section 2.5): GAIN MUST be 1 or less, so at most one MSS per round trip | `libutp` allows up to 3000 bytes per round trip; libtorrent v2.1.3 has `utp_gain_factor` 3000 | With 1400-byte packets this is about twice the RFC's limit. uTP is a relative of LEDBAT, not an exact implementation of the RFC |
| Choking interval | BEP 3: changes once every ten seconds | libtorrent v2.1.3 defaults to 15 seconds (`unchoke_interval`), and its header file says the protocol defines 30 | Local policy; peers interoperate with any value |
| End of a DHT lookup | libp2p specification: stop when the `k` closest nodes seen (20) have answered | go-libp2p-kad-dht v0.43.1 documents a default "resiliency" of 3: the closest 3 must have answered for a query path to complete | Faster lookups, less certainty that the very closest nodes were found |
| Address lifetime in provider records | libp2p specification: 30 minutes in the kubo implementation of IPFS | go-libp2p-kad-dht v0.43.1: 24 hours (`DefaultProviderAddrTTL`) | The specification text is behind the code. Expect older, possibly stale addresses |
| Lower mesh bound in GossipSub | v1.0 specification: `D_low` 4 as a reasonable default | go-libp2p-pubsub v0.20.0: 5 | Local policy; no effect on the wire format |

## Checklist

- [ ] I can say which parts of the system are central, and what still works when each is down.
- [ ] A fresh node has at least two independent ways to find its first peer.
- [ ] Peers are identified by a key, and addresses are only hints.
- [ ] Data is checked by hash or signature before it is stored or forwarded.
- [ ] Every record has an expiry of at least twice the refresh interval, and the publisher refreshes it.
- [ ] Unreachable or weak nodes can take part without being relied on.
- [ ] Hole punching has a relay fallback, and somebody pays for the relay.
- [ ] No reply to an unverified address is much larger than its request.
- [ ] Gossip has bounded fanout, duplicate suppression and an anti-entropy backup.
- [ ] Failure detection distinguishes a dead node from a bad path.
- [ ] I have written down what an attacker with 1000 free identities can do.
- [ ] Bulk transfer has congestion control, and yields if it is background traffic.
- [ ] I considered a plain replicated directory and can say why it is not enough.

## Try it yourself

- **Gossip in a few lines.** Simulate 1000 nodes with push only, pull only, and both. Observe which phase each one wins, and what 30 percent message loss changes.
- **Watch the link.** Capture mDNS on your own network for a few minutes, including a device waking up. Look for known answers in the questions, the QU bit, and what the names reveal about each device.
- **Yield or not.** In network namespaces with a rate-limited link, compare what one bulk TCP flow does to ping times with a deep queue and with a short one. Then reason about where a 100 ms delay target would and would not react.
- **Break your own DHT.** Write a small in-memory Kademlia. Remove half of the nodes at random, and plot failed lookups against `k`.

## Sources

**RFCs** (status checked in the RFC index; read for this file: the sections cited)

- RFC 6762 Multicast DNS; RFC 6763 DNS-Based Service Discovery; RFC 8766 Discovery Proxy for Multicast DNS-Based Service Discovery; RFC 9665 Service Registration Protocol for DNS-Based Service Discovery; RFC 8882 DNS-SD Privacy and Security Requirements.
- RFC 6817 Low Extra Delay Background Transport (LEDBAT), Experimental.
- RFC 5694 Peer-to-Peer (P2P) Architecture: Definition, Taxonomies, Examples, and Applicability, Informational; RFC 4981 Survey of Research towards Robust Peer-to-Peer Networks: Search Methods, Informational (contents list only).
- RFC 8825 Overview: Real-Time Protocols for Browser-Based Applications; RFC 8831 WebRTC Data Channels; RFC 8261 DTLS Encapsulation of SCTP Packets.

**Project specifications**

- BitTorrent Enhancement Proposals 3, 5, 10, 11, 29, 42, 43, 52 and 55, from the GitHub repository `bittorrent/bittorrent.org` at commit 7b7b41f (2020-05-01).
- libp2p specifications (kad-dht, DCUtR, circuit-v2, AutoNAT v2, gossipsub v1.0 to v1.3, mDNS, peer IDs, WebRTC), from the GitHub repository `libp2p/specs` at commit d017f46 (2026-12-14).

**Papers**

- P. Maymounkov and D. Mazières, "Kademlia: A Peer-to-peer Information System Based on the XOR Metric", 2002 (sections 1 to 2.5 read).
- I. Stoica and others, "Chord: A Scalable Peer-to-peer Lookup Service for Internet Applications", SIGCOMM 2001 (section 4 read).
- A. Demers and others, "Epidemic Algorithms for Replicated Database Maintenance", 1987 (sections 1.1 to 1.4 read).
- A. Das, I. Gupta and A. Motivala, "SWIM: Scalable Weakly-consistent Infection-style Process Group Membership Protocol", 2002 (sections 1 to 4 read).
- J. Douceur, "The Sybil Attack", 2002 (abstract and introduction read).
- B. Cohen, "Incentives Build Robustness in BitTorrent", 2003 (piece selection and choking read).
- I. Baumgart and S. Mies, "S/Kademlia: A Practicable Approach Towards Secure Key-Based Routing", 2007 (abstract read).
- E. Heilman and others, "Eclipse Attacks on Bitcoin's Peer-to-Peer Network", USENIX Security 2015 (abstract read).
- D. Trautwein and others, "Design and Evaluation of IPFS: A Storage Layer for the Decentralized Web", SIGCOMM 2022 (measurement sections read). Its numbers describe the network and the test hosts of that time.
- D. Trautwein and others, "Challenging Tribal Knowledge: Large Scale Measurement Campaign on Decentralized NAT Traversal", arXiv 2510.27500v1, October 2025 (a preprint; abstract, discussion and limitations read).

**Source code**

- GitHub repositories `libp2p/go-libp2p` at tag v0.55.0, `libp2p/go-libp2p-kad-dht` at v0.43.1, `libp2p/go-libp2p-pubsub` at v0.20.0, `hashicorp/memberlist` at v0.7.0, `arvidn/libtorrent` at v2.1.3, `tailscale/tailscale` at v1.106.8 (`derp/README.md`), `bittorrent/libutp` at commit 2b364cb (2018-05-15), and Wireshark v4.6.0 for dissector names.
- Linux v7.4 `Documentation/networking/ip-sysctl.rst`.

## Self-check questions

1. Why does Kademlia's symmetric distance reduce maintenance traffic compared with Chord?
2. A full k-bucket receives a message from a new, healthy node. What happens, and which two reasons justify it?
3. Gossip has reached 90 percent of nodes. Why is pull now much better than push?
4. SWIM gets no reply to a ping. Why does it ask other members to ping the same target rather than simply trying again?
5. Peer IDs are hashes of public keys. Which attack does that stop, and which does it not?
6. LEDBAT compares timestamps from two unsynchronised clocks. Why does this work, and when does its estimate go wrong?
7. Why does the DHT in BitTorrent require a token for `announce_peer`, and why does the node not need to store the tokens it hands out?
8. A colleague proposes a DHT for service discovery inside one company's data centres. What would you ask first?

> [!success]- Answers
> 1. The nodes that query me are at the same distance from me as I am from them, so they fit my own table. Each incoming query is a free, fresh contact. In Chord, distance has a direction, so incoming queries do not tell a node about the entries it needs.
> 2. The node pings its least recently seen contact. If that contact answers, it stays and the newcomer is dropped. Long-lived nodes are likely to stay longer, and an attacker cannot flush the table with new nodes.
> 3. With pull, an uninformed node misses only if the peer it asks is also uninformed, a chance of 10 percent, so the fraction goes from 0.1 to 0.01. With push, it depends on being picked by chance, and the fraction only falls by a factor of about 2.7 per round.
> 4. A retry uses the same path and may meet the same congestion or fault. Indirect probes use other paths, so they separate a dead node from a bad path.
> 5. It stops a node from claiming someone else's identity, because it cannot prove possession of the key. It does not stop someone from generating many keys, or from generating keys until one lands close to a target.
> 6. A constant offset appears in both the current delay and the minimum delay, so it cancels in the subtraction. It goes wrong when clocks drift, when the route changes to a longer path, or when the flow starts while a queue already exists, because the minimum is then not the true base delay.
> 7. The token proves that the announcer can receive packets at its address, so nobody can register a victim. The node can compute the token from the address and a rotating secret and check it by computing it again.
> 8. Who could run a small replicated directory, and why is that not enough? With one administrative owner, a consistent directory or signed gossip membership is simpler, and the main reason for a DHT (no trusted operator) is missing.

**Next:** [[45 - Constrained-Device Networking]]
