#networking #l3 #l4

# NAT, Firewalls and Middleboxes

> [!abstract] What you will learn
> - What a middlebox is, what state it keeps about your packets, and why that state is outside your control.
> - How NAT works, and the RFC 4787 vocabulary for describing it: mapping, filtering, refresh, port assignment and hairpinning.
> - The timeouts that the standards ask for, the ones that Linux and AWS really use, and what they mean for keepalives.
> - How Linux implements all of this: netfilter hooks, conntrack, nftables, NAT port selection and flowtables.
> - How two hosts behind NATs reach each other: STUN, hole punching, TURN and ICE.
> - What middleboxes do to unknown protocols, unknown TCP options and IPv6 extension headers, with measurements.
> - How protocols become impossible to change (ossification), and how a new design avoids it.

## Summary

The original internet model has smart hosts and simple routers. A router looks at the IP header and forwards the packet. Real paths also contain **middleboxes**. RFC 3234 (section 1.1) defines a middlebox as any intermediary device that performs functions other than the normal, standard functions of an IP router between a source host and a destination host. NATs, firewalls, load balancers and proxies are the common ones.

Two kinds matter most here. **NAT** (Network Address Translation) rewrites addresses, and usually ports, so that many hosts can share a few public addresses. A **stateful firewall** remembers which flows were started from the inside and lets only their return traffic back in. Both depend on the same mechanism: a table with one entry per flow, created by a packet and removed by a timer. This is called **connection tracking**.

That table has three consequences for every protocol that crosses it:

1. **The middlebox must recognise the flow.** It needs ports, or something that plays the same role, in a place it knows. A protocol it does not know is dropped, or handled in a reduced way that breaks when a second host uses it.
2. **The state expires.** For UDP this can happen after about 30 seconds of silence. Neither endpoint is told.
3. **The first packet must come from the inside.** Two hosts that are both behind such devices need help from a third party to meet.

There is also a slower effect. Middleboxes make assumptions about the bytes they see. When enough of them assume that a field never changes, it can never change again. This is **ossification**, and it is the main reason why new transports run on top of UDP and encrypt nearly everything. The central lesson of this file is short: on the internet, the protocol you can deploy is the one that existing middleboxes already accept.

For protocols with no fixed server, [[44 - Peer-to-Peer and Overlay Networks]] takes NAT traversal further, to discovery, relays and overlays.

## NAT from first principles

### Why it exists

IPv4 has too few addresses (see [[07 - IPv4]]). A site therefore uses private addresses inside and shares one or more public addresses. Packets leaving the site get a public source address. Packets coming back must be matched to the right inside host.

RFC 2663 (section 4.1) names two forms of traditional NAT:

| Form | What is rewritten | How many inside hosts per outside address |
|---|---|---|
| Basic NAT | IP address only | One at a time |
| NAPT (network address port translation) | IP address and the transport identifier: TCP or UDP port, or ICMP query identifier | Many |

Almost everything called "NAT" today is NAPT, and this file uses the word in that sense. Linux and firewall documentation also use two direction names. **SNAT** changes the source and is used for hosts going out. **DNAT** changes the destination and is used for publishing an inside server or for load balancing.

### What changes in a packet

For an outgoing packet, a NAPT rewrites the source address and source port. It must then fix every checksum that covers them. The IPv4 header checksum covers the address. The TCP and UDP checksums cover the ports, and also the addresses, because they include a **pseudo-header**: a set of IP header fields added to the checksum calculation but not sent (RFC 3022, section 4.1). A NAT that forwards also lowers the TTL, like any router.

Two more cases need care:

- **ICMP errors.** An ICMP error carries the start of the packet that caused it. A NAT has to translate the addresses and ports inside that embedded copy, or the host cannot match the error to a socket (RFC 5508, REQ-4). If a NAT gets this wrong, path MTU discovery fails (see [[09 - ICMP, Path MTU and Fragmentation]]).
- **Fragments.** Only the first fragment has the ports. A NAT must hold or reassemble the others to translate them. RFC 4787 (REQ-14) requires support for fragments that arrive in order and out of order.

### Mapping: which outside port do I get?

RFC 4787 is the standard vocabulary for NAT behaviour with UDP. RFC 5382 applies the same terms to TCP, and RFC 7857 updates both. Older texts say "full cone", "restricted cone" and "symmetric" NAT. Those names mix two independent properties, mapping and filtering, so this file does not use them.

An inside endpoint X:x sends to outside endpoint Y1:y1, and the NAT maps it to X1':x1'. Later X:x sends to a different endpoint, Y2:y2. **Mapping behaviour** says whether the same outside address and port are used again (RFC 4787, section 4.1).

| Mapping behaviour | The mapping is reused for | Result |
|---|---|---|
| Endpoint-independent (EIM) | Any destination | X:x has one public identity. A third party can learn it and tell others. |
| Address-dependent | The same destination address, any port | A different public port for each remote host |
| Address and port-dependent | The same destination address and port only | A different public port for each remote socket |

REQ-1 says a NAT MUST use endpoint-independent mapping. The justification is direct: without it, applications that discover their own public address do not work and must use a relay.

### Filtering: who may send to that port?

**Filtering behaviour** says which outside endpoints may send packets in through an existing mapping (RFC 4787, section 5).

| Filtering behaviour | A packet from Y:y is let in if |
|---|---|
| Endpoint-independent (EIF) | X:x has sent to anyone |
| Address-dependent | X:x has sent to address Y, on any port |
| Address and port-dependent | X:x has sent to exactly Y:y |

REQ-8 recommends endpoint-independent filtering when transparency matters most, and address-dependent filtering when stricter behaviour matters most.

Keep the two properties apart. RFC 4787 (section 4.1) states that the mapping choice makes no difference to security, because security is decided entirely by which packets are allowed in. A NAT with endpoint-independent mapping and strict filtering is as strict as any other, and is still friendly to peer-to-peer protocols.

### The other behaviours

| Property | What the standard asks for | Why it matters |
|---|---|---|
| Port assignment | MUST NOT overload one outside port for two inside hosts talking to the same destination (RFC 4787, REQ-3) | Replies could not be told apart |
| Port reuse across different destinations | MAY be done, tracked by full 5-tuple (RFC 7857, section 3) | Saves ports, but gives up endpoint-independent mapping for the hosts that collide |
| Port choice | A port that must be changed SHOULD be hard to guess (RFC 7857, section 9) | Makes blind packet injection harder |
| Address pooling | "Paired" is recommended: one inside host always gets the same outside address (REQ-2) | Protocols that use several flows expect one peer address |
| Refresh direction | Outbound packets MUST refresh the timer; inbound packets MAY (REQ-6) | If only outbound refresh works, the inside host must send the keepalives |
| Hairpinning | MUST be supported (REQ-9) | Two hosts behind the same NAT can use each other's public address |
| ICMP | An ICMP message MUST NOT remove the mapping (REQ-12) | Otherwise one forged packet could cut a flow |
| Determinism | Behaviour MUST NOT change over time or under load (REQ-11) | A test done once stays valid |

**Hairpinning** needs an example. Hosts X1 and X2 are behind the same NAT. X1 knows only X2's public address, so it sends there. The NAT must turn the packet around and deliver it to X2, with X1's *public* address as the source, because that is the address X2 expects.

> [!warning] These are requirements on NATs, not facts about NATs
> RFC 4787 (section 12) itself says that applications normally do not know in advance whether a NAT follows these rules. Design for a NAT that has short timeouts, address and port-dependent behaviour, and no hairpinning.

### Application layer gateways

Some protocols carry IP addresses and ports inside their payload. FTP and SIP are the classic examples. A plain NAT does not see them, so the peer receives a private address that it cannot reach. An **ALG** (application layer gateway) is code in the NAT that parses the payload and rewrites it.

ALGs caused so much damage that the standards recommend turning them off. RFC 4787 (REQ-10) says ALGs for UDP protocols SHOULD be off, and RFC 5382 (REQ-6) recommends the same for TCP ALGs, except FTP. The best evidence is in STUN. RFC 8489 (section 14.2) reports that some NATs searched payloads for the 32-bit value of their own public address and rewrote it wherever they found it. STUN now hides the address by XORing it with a constant.

### Carrier-grade NAT

A **CGN** (carrier-grade NAT) is a NAT run by the internet provider, shared by many subscribers. The home router usually still does its own NAT, so packets are translated twice. The network between the home router and the CGN uses the Shared Address Space, 100.64.0.0/10, reserved by RFC 6598 so that it does not collide with private addresses inside homes.

RFC 6888 adds rules for this case. The important ones for a protocol designer:

- The number of outside ports per subscriber MUST be limitable (REQ-4). A client that opens hundreds of flows can use up the subscriber's share.
- A subscriber keeps one outside address by default (REQ-2, "paired" pooling).
- When the CGN runs out of resources it MUST drop the *new* flow and MUST NOT delete existing mappings to make room (REQ-11).
- Once a port is freed, it SHOULD NOT be reused for 120 seconds, with some exceptions (REQ-8).
- The CGN MUST offer subscribers a protocol for controlling mappings, and it SHOULD be PCP (REQ-9).

One public address now stands for many unrelated people. Rate limits, bans and "one client per address" logic all break. Never use the IP address as an identity.

### IPv6 changes less than people expect

IPv6 has enough addresses, so NAPT is not needed. RFC 6296 defines a stateless prefix translation (NPTv6), published as Experimental, and says the IETF does not recommend NAT for IPv6. But home and office routers still run **stateful firewalls** for IPv6. RFC 6092 recommends how they should behave, and its timers match the IPv4 rules: at least two minutes for UDP, with a default of five. Hosts on both sides of such firewalls still need hole punching. They only save the step of discovering a translated address. NAT64, which translates between IPv6 and IPv4, is covered in [[08 - IPv6]].

## Stateful firewalls

A **stateless filter** judges each packet alone, by addresses, ports and flags. It cannot know whether a packet from outside is a reply. A **stateful firewall** records each flow and can apply the most common policy: allow everything started from the inside, and drop everything else.

This policy has the same shape as NAT filtering, and causes the same problems, even when no address is rewritten. RFC 8085 (section 3.5) describes it: state is created when the first packet crosses from the interior to the exterior, return traffic passes while the state exists, and traffic that arrives after the timeout is dropped.

For TCP the firewall can watch SYN, FIN and RST, so it knows when a flow begins and ends. For UDP it sees only packets, so it has to guess with timers. For an encrypted protocol over UDP it also cannot see the end of a flow. RFC 9312 (section 4.2) says this about QUIC: it has no visible end-of-flow signal, so state must be removed by timers or by evicting old entries.

A stateful firewall must also see both directions. If the request leaves through firewall A and the reply returns through firewall B, B has no state and drops the reply. Asymmetric paths are normal on the internet (see [[12 - BGP and How the Internet Is Wired]]), so stateful devices must be placed where both directions meet, or must share their state.

> [!info] NAT is not a security design
> NAT blocks unsolicited inbound packets because it has no mapping for them. That is filtering, and a firewall does it without rewriting anything. RFC 4864 (section 2.2) says that translating address bits in the header does not provide security in itself.

## Timeouts

The timeout is the property of a middlebox that hurts protocols most often.

| Flow type | Standard | Linux v7.4 default | AWS (read 2026-12-24) |
|---|---|---|---|
| UDP, no reply yet, or very short exchange | At least 2 min; 5 min or more recommended (RFC 4787, REQ-5). Shorter allowed for specific destination ports 0 to 1023. | 30 s | Security group: 30 s |
| UDP, continuing in both directions | Same rule | 120 s | Security group: 180 s. Network Load Balancer: 120 s |
| TCP, established and idle | At least 2 h 4 min (RFC 5382, REQ-5) | 5 days | Security group: 350 s on most Nitro v6 instance types, 5 days on others. NAT gateway and Network Load Balancer: 350 s |
| TCP, opening or closing | At least 4 min by default (RFC 5382, REQ-5; RFC 7857, section 2.1) | 10 s to 2 min, depending on state | Not stated on the pages read |
| TCP after RST | Keep for 4 min (RFC 7857, section 2.2, SHOULD) | 10 s | Not stated on the pages read |
| ICMP query (ping) | At least 60 s (RFC 5508, REQ-2) | 30 s | Not stated on the pages read |
| Other protocols | No general IPv4 NAT rule. 2 min minimum and 5 min default for IPv6 home firewalls (RFC 6092, REC-12) | 600 s | Security group: 600 s |

The 2 hours 4 minutes for TCP is not arbitrary. The default TCP keepalive interval is 2 hours (RFC 1122), and the RFC adds 4 minutes for packets still in flight. A NAT with this timer never cuts a connection that uses default keepalives.

For UDP, plan for much less than the standard promises. RFC 9000 (section 10.1.2) notes the two-minute rule and then says that experience shows sending packets every 30 seconds is necessary to prevent the majority of middleboxes from losing state for UDP flows.

> [!warning] Linux and cloud timeouts are below the standard
> Many middleboxes run Linux, and its defaults for UDP, ICMP and closing TCP connections are shorter than the RFC minimums. Do not calculate keepalives from the RFC values. The details are in "Where standards and implementations differ" under Debugging.

### When state is lost

What happens next depends on who sends first:

- **The inside host sends.** The NAT creates a new mapping, probably with a new outside port. The server sees a packet from an unknown address. TCP cannot continue, because the connection *is* the 4-tuple. A protocol with its own connection identifier can continue. This is called **NAT rebinding**.
- **The outside host sends.** There is no mapping. The packet is dropped, usually in silence. No protocol design can fix this from the outside. The server must wait until the client speaks.

So a connection identifier solves half of the problem. Keepalives, sent from the inside, solve the other half.

### Keepalive rules

- **Documented:** do not send keepalives more often than every 15 seconds, use longer intervals where possible, and add random jitter (RFC 8085, section 3.5).
- **Documented:** ICE uses 15 seconds as its recommended value and forbids less (RFC 8445, section 11).
- **Documented:** keepalives are not recommended for general use. They cost battery and network capacity (RFC 8085, section 3.5). Prefer reconnecting cheaply if the application can wait.
- **Documented:** a keepalive does not replace recovery. It can be lost, so the session must be able to restart (RFC 8085, section 3.5).
- **Rule of thumb:** start at about 25 seconds for UDP on the public internet, sent from the client side. The reason is that 30 seconds is the common short timeout, and a small margin covers jitter. One lost keepalive still breaks the flow at that value. Test it by going silent for increasing periods and checking whether the server can still reach the client.

## Linux: netfilter, conntrack and nftables

### The hooks

**Netfilter** is the kernel framework that lets code inspect and change packets at fixed points, called hooks. **nftables** is the current tool and rule engine on top of it. iptables is the older one.

```mermaid
flowchart LR
  A["Packet arrives"] --> I["ingress"]
  I --> P["prerouting<br/>conntrack lookup, DNAT"]
  P --> R{"Route:<br/>for this host?"}
  R -->|yes| L["input<br/>filter"]
  L --> S["Local socket"]
  R -->|no| F["forward<br/>filter"]
  S2["Local socket sends"] --> O["output<br/>conntrack, DNAT, filter"]
  F --> Q["postrouting<br/>SNAT, conntrack confirm"]
  O --> Q
  Q --> E["egress"]
  E --> X["Packet leaves"]
```

The position of each step explains the rules you write. DNAT happens before the routing decision, because the new destination decides the route. SNAT happens after it, because the outgoing interface decides the source address. Filter rules in `forward` therefore see the *inside* address of a published server, because DNAT has already happened.

Several functions share a hook. A priority number orders them, and lower runs first (`include/uapi/linux/netfilter_ipv4.h`):

| Priority | Function | nftables name |
|---|---|---|
| -400 | Reassemble fragments for conntrack | |
| -300 | Raw: the last place to opt out of tracking | `raw` |
| -200 | Conntrack lookup | |
| -150 | Mangle | `mangle` |
| -100 | DNAT | `dstnat` |
| 0 | Filter | `filter` |
| 100 | SNAT | `srcnat` |
| Highest | Confirm the conntrack entry | |

Conntrack reassembles IPv4 fragments before it looks up a flow, so filter and NAT rules see whole packets. The full receive and transmit path is in [[15 - The Linux Packet Path]].

### How conntrack works

Conntrack stores each flow as two **tuples**: the original direction and the reply direction. A tuple is the protocol, the source address and port, and the destination address and port. For ICMP queries, the identifier takes the place of the ports.

NAT is a small addition to this. The reply tuple is simply not the mirror image of the original. An entry for an SNATed flow looks like this in `conntrack -L` (illustrative):

```text
udp 17 118 src=192.0.2.10 dst=198.51.100.20 sport=50000 dport=3478
           src=198.51.100.20 dst=203.0.113.5 sport=3478 dport=61000 [ASSURED]
```

The first line is what the inside host sends. The second is what the reply looks like when it arrives. A packet that matches either tuple belongs to the flow and is translated to match the inverse of the other.

An entry is created in two steps. The first packet creates an *unconfirmed* entry at priority -200 in prerouting or output. The entry goes into the table only at the end of postrouting or input. A packet that the filter drops in between leaves no state.

Rules use the state of the packet:

| State | Meaning |
|---|---|
| `new` | First packet of a flow, or no reply seen yet |
| `established` | Belongs to a flow with traffic in both directions |
| `related` | Starts or concerns something linked to a known flow, such as an ICMP error about it |
| `invalid` | Cannot be assigned to a flow, for example a bad checksum or an impossible TCP segment |
| `untracked` | Explicitly excluded from tracking |

**TCP** gets a full state machine. Conntrack also checks that sequence and acknowledgement numbers fit the windows it has seen (`tcp_in_window()` in `net/netfilter/nf_conntrack_proto_tcp.c`). A segment that does not fit becomes `invalid`. So a middlebox takes part in TCP's flow control rules without being an endpoint. By default, Linux also accepts connections it sees for the first time in the middle (`nf_conntrack_tcp_loose`), and is then lenient about windows, because it never saw the window scale option.

**UDP** has two timers. A flow starts with 30 seconds. When packets have been seen in both directions *and* the flow is still active more than two seconds after it began, the timeout becomes 120 seconds and the entry is marked `ASSURED` (`net/netfilter/nf_conntrack_proto_udp.c`). A DNS lookup therefore stays at 30 seconds, and a call or a QUIC connection gets 120.

**Everything else** depends on whether the kernel has a tracker for it. In v7.4, `nf_ct_l4proto_find()` knows UDP, TCP, ICMP, ICMPv6, and, if compiled in, SCTP and GRE. Any other protocol number uses the generic tracker, which has no ports and one timeout of 600 seconds.

### How Linux picks a port

The logic is in `get_unique_tuple()` and `nf_nat_l4proto_unique_tuple()` in `net/netfilter/nf_nat_core.c`. For a normal `masquerade` or `snat` rule:

1. If the same inside address and port already has a mapping, try that one again.
2. Otherwise change the address and keep the original source port.
3. If the resulting reply tuple is already in use, choose another port, starting at a random position. Ports 1024 and above stay in 1024 to 65535.

"In use" means in use for this destination. The table compares full tuples, so the same outside port can serve many inside hosts as long as they talk to different destinations. Three things follow:

- Linux usually *looks* endpoint-independent, because it keeps the port when it can. It is not guaranteed. A collision gives one flow a different port.
- With the nftables flag `random` or `fully-random`, step 1 and step 2 are skipped, so each new flow gets a fresh random port. Mapping is then address and port-dependent, and hole punching towards that host fails. In kernel 5.0 and newer the two flags mean the same thing (nftables `doc/statements.txt`).
- Filtering is address and port-dependent. Only the exact reply tuple is translated back.

### What a small NAT router looks like

This is an example of structure, not a complete policy:

```text
table inet gw {
  chain forward {
    type filter hook forward priority filter; policy drop;
    ct state established,related accept
    ct state invalid drop
    iifname "lan0" oifname "wan0" accept
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    oifname "wan0" masquerade
  }
}
```

The first rule handles nearly every packet. The third is evaluated only for the first packets of a flow. Accepting `related` is what lets ICMP errors through, and path MTU discovery depends on them. NAT chains are also consulted only for the first packet of a flow. After that, the conntrack entry says what to do.

Useful variations:

- **`masquerade` against `snat`.** `masquerade` uses the address of the outgoing interface and suits changing addresses. `snat` names a fixed address or a pool.
- **`notrack`.** Skips conntrack for chosen traffic. It must run at priority -300 (`raw`) or earlier. It suits very busy servers that do not need state. Untracked packets are not translated.
- **Flowtables.** After the first packets, a forwarded TCP or UDP flow can be moved to a fast path that skips the later hooks. Fragments, packets above the MTU and TCP packets with FIN or RST still use the normal path (`Documentation/networking/nf_flowtable.rst`).

### Settings that matter

```properties
# Maximum number of tracked flows; default equals nf_conntrack_buckets
net.netfilter.nf_conntrack_max = 262144
net.netfilter.nf_conntrack_udp_timeout = 30
net.netfilter.nf_conntrack_udp_timeout_stream = 120
net.netfilter.nf_conntrack_tcp_timeout_established = 432000
net.netfilter.nf_conntrack_generic_timeout = 600
```

These are the defaults on a 64-bit host with more than 4 GB of memory. The table size limits the number of flows, not of packets. When it is full, the kernel first tries to evict an entry that is not `ASSURED` from nearby hash buckets. If it finds none, the new packet is dropped and the log says `nf_conntrack: table full, dropping packet`. Existing flows keep working, so the symptom is "some new connections fail".

## Getting through: NAT traversal

A client that connects to a public server needs nothing special. The problem is two hosts that both sit behind NATs or stateful firewalls. Neither can accept the other's first packet.

There are two families of solution. Either ask the NAT for a mapping, or trick it into creating one.

### Asking: PCP

**PCP** (Port Control Protocol, RFC 6887) lets a host request a mapping from its NAT or firewall and learn how long it lasts. A MAP request carries a protocol number, an internal port, a suggested external port and a lifetime. The host talks to UDP port 5351 on the gateway. NAT-PMP (RFC 6886) is its predecessor, and UPnP IGD is an older alternative seen in home routers.

This is the clean design: explicit state with a known lifetime. Its weakness is deployment. The device must support it and the operator must enable it. Behind two NATs, both must cooperate. Use it as an improvement when present, never as a requirement.

### Discovering: STUN

**STUN** (Session Traversal Utilities for NAT, RFC 8489) answers one question: from which address and port do my packets appear to come? The client sends a Binding request to a public server. The server copies the source address and port it sees into the response. The result is called the **server-reflexive** address.

The header is a good example of a protocol that expects to share a port with others:

| Field | Bits | Meaning |
|---|---|---|
| Zero bits | 2 | Always 0, to tell STUN from other protocols on the same port |
| Message type | 14 | Method and class (request, indication, success, error) |
| Message length | 16 | Bytes after the 20-byte header; always a multiple of 4 |
| Magic cookie | 32 | Fixed value `0x2112A442` |
| Transaction ID | 96 | Random; matches a response to its request |

STUN alone is not a traversal solution. The learned address is useful to a *third party* only if the NAT uses endpoint-independent mapping.

### Hole punching

Hole punching uses a normal NAT feature. An outgoing packet creates state that lets replies in. If both sides send to each other's public address, each creates the state that the other's packets need (RFC 5128, section 3.3).

```mermaid
sequenceDiagram
  participant A as "Host A (inside NAT A)"
  participant NA as "NAT A"
  participant S as "Rendezvous server"
  participant NB as "NAT B"
  participant B as "Host B (inside NAT B)"
  A->>S: "Register: seen as A'"
  B->>S: "Register: seen as B'"
  S->>A: "Peer B is at B'"
  S->>B: "Peer A is at A'"
  A->>NB: "Packet 1 to B' (opens NAT A for B')"
  Note over NB: "No state for A' yet: dropped"
  B->>NA: "Packet 2 to A' (opens NAT B for A')"
  NA->>A: "Matches the state from packet 1: delivered"
  A->>NB: "Packet 3 to B'"
  NB->>B: "Matches the state from packet 2: delivered"
```

Packet 1 is lost, and that is expected. Its job was to open NAT A. A protocol that punches holes must treat early loss as normal and retry quickly.

Whether it works depends on both NATs:

| NAT A mapping | NAT B mapping | Result |
|---|---|---|
| Endpoint-independent | Endpoint-independent | Works with any filtering |
| Endpoint-independent | Address and port-dependent | B uses a new port that A does not know. Works only if NAT A filters by address only, or not at all: B's packet then gets in, and A learns the new port from it. |
| Address and port-dependent | Address and port-dependent | Both ports are unknown to the peer. Fails in general; use a relay. |

> [!info] A rejected packet can spoil a hole on Linux
> This follows from the Linux v7.4 source. If B's packet reaches a Linux NAT *before* A has sent, it matches no mapping and goes to the NAT host itself. If the `input` chain accepts it, conntrack stores a flow from B' to the NAT's own port. When A then sends to B', the tuple that A needs is taken, and A gets a different port. If the `input` chain *drops* the packet, no entry is stored and hole punching still works.

TCP hole punching also exists. It relies on simultaneous open, which NATs MUST support according to RFC 5382 (REQ-2). RFC 8085 (section 3.5) mentions anecdotal evidence that direct communication through middleboxes succeeds less often with TCP than with UDP.

### Relaying: TURN

When no direct path works, both sides talk to a relay. **TURN** (Traversal Using Relays around NAT, RFC 8656) is an extension of STUN. The client asks for an *allocation*, which gives it a public address and port on the relay. Peers send there, and the relay forwards.

| Item | Lifetime | Cost per packet between client and relay |
|---|---|---|
| Allocation | 10 minutes by default, refreshable | |
| Permission for a peer address | 5 minutes | |
| Send and Data indications | | 36 bytes |
| Channel binding | 10 minutes | 4 bytes |

A relay always works if the client can reach it, because every client only makes outgoing connections. The client can use UDP, TCP, TLS or DTLS to reach the relay, which helps on networks that block UDP. The price is extra latency, and bandwidth paid for by the operator.

### Trying everything: ICE

No host can predict which of these paths works. **ICE** (Interactive Connectivity Establishment, RFC 8445) does not try to classify the NAT. It collects all possible addresses, exchanges them with the peer through some other channel, and tests every pair.

| Candidate type | Where it comes from | Recommended type preference |
|---|---|---|
| Host | A local interface | 126 |
| Peer-reflexive | Learned from the peer's checks | 110 |
| Server-reflexive | STUN server | 100 |
| Relayed | TURN server | 0 |

The steps:

1. **Gather** candidates.
2. **Exchange** them, together with a user name fragment and password. ICE does not define the channel for this. Every peer-to-peer system still needs a signalling server.
3. **Pair and sort** by priority, best first.
4. **Check** pairs by sending STUN requests from the same port that the data will use. The default pace is one check every 50 ms. These checks also punch the holes.
5. **Nominate** a working pair. The controlling side decides.
6. **Keep alive** the selected pair, every 15 seconds by default if no data flows.

The checks carry a password from the exchange, so a host does not send media to an address that never agreed to receive it. Trickle ICE (RFC 8838) runs the steps in parallel and sends candidates as they are found, which shortens the start.

The principle behind ICE is worth more than its details. **Do not model the network. Test it with real packets.** Happy Eyeballs applies the same idea to IPv6 and IPv4 (see [[08 - IPv6]]).

RFC 5780 describes tests that classify a NAT's mapping and filtering. It is Experimental. It is useful for diagnosis, not as a decision step in a protocol, because a NAT's behaviour can change with load.

## What middleboxes do to unknown things

### A new IP protocol number

TCP is protocol 6 and UDP is 17. IANA lists 148 to 252 as unassigned and 253 and 254 for experiments (registry last updated 2026-03-09, read 2026-12-24). A new transport could take its own number, and this is what the architecture intended. In practice:

- The original NAPT description says that sessions other than TCP, UDP and ICMP queries are "simply not permitted" from inside hosts (RFC 3022, section 2.2).
- The AWS NAT gateway supports only TCP, UDP and ICMP (AWS documentation, read 2026-12-24).
- RFC 9170 (section 3.2) says that the IP protocol number is known to be unreliable and therefore not suitable as an extension point.

Some NATs try harder. They translate only the IP address of an unknown protocol, which works for one inside host per remote address. Linux does this. Barik and others measured it in 2020. Of 31 home gateways, 22 passed SCTP this way. DCCP and UDP-Lite failed on all 31, because their checksums include the IP addresses and the NAT did not know how to fix them. In the same study, a second SCTP connection failed while the first one was active, and roughly two thirds of the consistent protocol-specific drops were silent.

Linux itself shows how this story ends. The v7.4 source tree no longer contains an implementation of DCCP or UDP-Lite. Other transports are compared in [[23 - SCTP, MPTCP and Other Transports]].

### Unknown TCP options

A TCP endpoint must ignore options that it does not know (RFC 9293, section 3.1). Middleboxes do not always leave them alone. Honda and others tested 142 access networks in 2010 and 2011 ("Is it Still Possible to Extend TCP?", IMC 2011). They sent a SYN with an unregistered option:

| Destination port | Paths that removed the option |
|---|---|
| 34343 | 6 of 135 (4%) |
| 80 | 20 of 142 (14%) |
| 443 | 9 of 142 (6%) |

At least 25% of the paths interfered with TCP in some way beyond basic firewalling. The port with the most "help" was the worst one for new features. The study is old, and the numbers will have changed. Its guidelines are still the right checklist: negotiate in the SYN, survive the loss of the option in either direction, do not assume that sequence numbers arrive unmodified, and do not leave gaps in the sequence space.

Two TCP extensions show the difference that a fallback makes. Multipath TCP falls back to plain TCP when its options disappear (RFC 8684, section 3.7), so it could be deployed. TCP Fast Open depends on its option getting through. RFC 9170 (appendix A.5) reports that very few paths were intolerant, and that it still could not be deployed as a result.

### IP options and IPv6 extension headers

IPv4 options are close to unusable on the internet (see [[07 - IPv4]]). IPv6 extension headers were meant to do better. RFC 7872 measured the drop rates towards public servers, published in 2016. For web servers from the World IPv6 Launch list:

| Packet | Dropped |
|---|---|
| Destination Options header, 8 bytes | 11.88% |
| Fragmented packet (Fragment header) | 30.51% |
| Hop-by-Hop Options header, 8 bytes | 40.70% |

RFC 9098 explains why, and most reasons are not laziness. Fast routers send only the first part of a packet to the lookup hardware. The RFC mentions examples of 192 and 384 bytes. If the ports lie beyond that point, the router cannot apply an access list or compute a load-balancing hash, and it normally drops the packet. RFC 9673 (2024) now says that a router MUST NOT drop a packet only because it carries a Hop-by-Hop Options header. Do not expect old equipment to follow.

### UDP and encrypted payloads

UDP passes most NATs, but not every network. RFC 9312 (section 4.6) gives the reason: UDP is the most prevalent vector for denial-of-service attacks, so some networks block or throttle it. A protocol over UDP needs a fallback, usually TCP with TLS on port 443.

### Summary: choosing what to run on

| You send | NAT | Firewall | Room to change later |
|---|---|---|---|
| TCP with TLS, port 443 | Works | Works nearly everywhere | Inside the encrypted stream only |
| UDP with an encrypted payload | Works, short timeouts | Blocked on some networks | Large |
| TCP with a new option | Works | Option may be removed | Small; must fall back |
| New IP protocol number | Often fails, or works for one host at a time | Often blocked | Full, but not deployable on the public internet |
| IPv6 extension header | No NAT needed | Often dropped | Limited to networks you control |

Inside a network that you control, such as a datacenter fabric, all rows are possible. Even there, check load balancers, cloud security groups and hashing in switches ([[34 - Datacenter Networks]], [[35 - Container and Cloud Networking]]).

## Ossification

A protocol **ossifies** when parts of it that were designed to change can no longer change, because deployed equipment depends on their current form.

It happens in four steps. A field has always had the same value. Someone builds a device that relies on that value, for speed, security or a shortcut. The device is deployed in many places and rarely updated. Now a new value breaks for some users. No single party can fix it, and whoever sends the new value gets blamed.

Known cases:

| Protocol | What froze | Outcome |
|---|---|---|
| IP | The version field. Layer 2 devices made assumptions about the IPv4 header. | IPv6 needed its own EtherType (RFC 9170, appendix A.3) |
| TCP | Options and header semantics | Extensions deploy only with a fallback (RFC 9170, appendix A.5) |
| TLS | Many middleboxes misbehaved when TLS 1.3 was negotiated | TLS 1.3 has a compatibility mode that makes the handshake look like TLS 1.2 (RFC 9846, appendix E.4); see [[26 - TLS 1.3, Certificates and DTLS]] |
| DNS | New record types took years to become usable | Data was put in TXT records instead (RFC 9170, appendix A.1) |

There are four defences:

1. **Encrypt and authenticate.** What a middlebox cannot read, it cannot depend on. What it cannot modify without detection, it will not modify for long. RFC 8558 (section 4) recommends that signalling meant for the endpoints be protected by confidentiality and integrity.
2. **Declare invariants.** State in writing which few bytes will never change. RFC 8999 does this for QUIC. In a long header these are the first bit, the 32-bit version, and the connection ID fields. Everything else belongs to the version.
3. **Use it or lose it.** An extension point that is not used does not work. RFC 9170 collects the evidence.
4. **Grease.** Send random reserved values so that intolerant implementations fail early, while they can still be fixed. RFC 9287 does this for one fixed bit in the QUIC header.

Encryption also removes signals that networks used for good reasons, such as measuring loss or knowing when a flow ends. RFC 9065 discusses that cost. RFC 8558 offers a rule: expose a signal only if it is intended for the path, and keep it separate from the signals that drive the endpoints. The general principles are in [[37 - Protocol Design - Principles]].

## Worked examples

> [!info] How these examples were built
> The packets were built offline with scapy and never sent. Addresses come from the documentation ranges. The checksum steps were recomputed by a separate calculation and agree with scapy's full recomputation. The capacity examples are arithmetic on documented limits.

### Example 1: a STUN request crosses a NAT

Host 192.0.2.10 sends a STUN Binding request from port 50000 to 198.51.100.20, port 3478. The NAT maps it to 203.0.113.5, port 61000. The packet is 48 bytes: 20 of IPv4, 8 of UDP and 20 of STUN.

```text
Before the NAT
45 00 00 30 1c 46 40 00 40 11 32 25 c0 00 02 0a c6 33 64 14   IPv4: TTL 64, checksum 3225
c3 50 0d 96 00 1c b1 4b                                       UDP: 50000 to 3478, checksum b14b
00 01 00 00 21 12 a4 42 b7 e7 a7 01 bc 34 d6 86 fa 87 df ae   STUN Binding request

After the NAT
45 00 00 30 1c 46 40 00 3f 11 b9 29 cb 00 71 05 c6 33 64 14   IPv4: TTL 63, checksum b929
ee 48 0d 96 00 1c 0c 58                                       UDP: 61000 to 3478, checksum 0c58
00 01 00 00 21 12 a4 42 b7 e7 a7 01 bc 34 d6 86 fa 87 df ae   STUN: unchanged
```

The NAT updates the UDP checksum without reading the payload, using RFC 1624: `HC' = ~(~HC + ~m + m')`, where `m` is an old 16-bit word and `m'` the new one. Three words change: `c000` to `cb00`, `020a` to `7105` (the address) and `c350` to `ee48` (the port).

```text
~b14b = 4eb4
4eb4 + ~c000 (3fff) + cb00 + ~020a (fdf5) + 7105 + ~c350 (3caf) + ee48 = 3f3a4
fold the carry:  f3a4 + 3 = f3a7
invert:          ~f3a7    = 0c58
```

The UDP checksum changed although one of its inputs, the address, is not in the UDP header at all. That is the pseudo-header at work. It is also why a NAT must understand every transport that uses a pseudo-header.

### Example 2: reading the STUN response

The server answers with 32 bytes: a 20-byte header and one 12-byte attribute.

```text
01 01 00 0c 21 12 a4 42 b7 e7 a7 01 bc 34 d6 86 fa 87 df ae   Binding success, length 12
00 20 00 08 00 01 cf 5a ea 12 d5 47                           XOR-MAPPED-ADDRESS
```

| Bytes | Meaning |
|---|---|
| `00 20` | Attribute type XOR-MAPPED-ADDRESS |
| `00 08` | 8 bytes of value |
| `00` | Must be zero |
| `01` | Family IPv4 |
| `cf 5a` | Port, XORed with the top 16 bits of the cookie: `cf5a` xor `2112` = `ee48` = 61000 |
| `ea 12 d5 47` | Address, XORed with the cookie: `ea12d547` xor `2112a442` = `cb007105` = 203.0.113.5 |

The client now knows its public address and port. The bytes `cb 00 71 05` never appear in the payload, so an over-helpful NAT has nothing to rewrite.

### Example 3: a second host with an unknown protocol

Two inside hosts, 192.0.2.10 and 192.0.2.11, use an experimental transport with IP protocol number 253. Both talk to the server 198.51.100.20 through a Linux NAT with a `masquerade` rule. This walk-through follows the v7.4 source.

| Step | Event | Reply tuple needed |
|---|---|---|
| 1 | Host .10 sends. The generic tracker creates an entry with no ports. | 198.51.100.20 to 203.0.113.5, protocol 253 |
| 2 | Replies match that tuple and reach host .10. The protocol appears to work. | |
| 3 | Host .11 sends to the same server. | 198.51.100.20 to 203.0.113.5, protocol 253 |
| 4 | The tuple is taken. The port selection code has no port to change for protocol 253 and returns without a unique tuple. | |
| 5 | Confirming the entry fails, and the packet is dropped. The `insert_failed` counter rises. | |

Host .11 stays blocked until host .10 has been silent for 600 seconds. In a laboratory with one client, this protocol passes every test. With two clients behind one NAT it fails. AWS security groups also track such protocols only by address and protocol number, with a 600-second window (AWS documentation, read 2026-12-24).

### Example 4: how many flows fit behind one address

A NAT that uses ports 1024 to 65535 has 65535 - 1024 + 1 = 64,512 ports for each destination address, destination port and protocol.

- **Short UDP exchanges to one resolver.** Each entry lives 30 seconds after its last packet. 64,512 / 30 = about 2,150 new flows per second, sustained.
- **TCP connections to one server.** Linux conntrack keeps a closed connection in its TIME_WAIT state for 120 seconds (this is the NAT's timer, not the TIME-WAIT of a TCP endpoint). 64,512 / 120 = about 538 new connections per second. Linux can do somewhat better, because it may reuse a TIME_WAIT entry if the new sequence number has advanced.
- **AWS NAT gateway.** The documented limit is 55,000 simultaneous connections per address to each unique destination.
- **CGN.** If the operator gives each subscriber 2,016 ports, one address serves 64,512 / 2,016 = 32 subscribers.

Failures begin before 100%. For one new flow, Linux tries 128 consecutive ports, then 64, 32, 16 and 8 more from new random positions, 248 in total. If the used ports were spread evenly at random, the chance that all 248 are taken would be 0.95^248 = 0.000003 at 95% use, and 0.99^248 = 0.08 at 99% use. So the failure rate rises from almost nothing to 8% within the last few percent.

The remedy is to vary the destination, add addresses, or multiplex many exchanges over fewer flows.

### Example 5: what keepalives cost

One million idle clients each send one keepalive every 25 seconds. The server receives 1,000,000 / 25 = 40,000 packets per second. With an empty payload, an IPv4 and UDP packet is 28 bytes, so this is 40,000 x 28 x 8 = 8.96 Mbit/s before link overhead. The bandwidth is small. The packet rate, the wake-ups of a million radios and the server's CPU are the real cost. If the server also answers, double it.

At a 15-second interval the rate is 66,667 packets per second. If the path allowed 110 seconds, it would be 9,091. This factor of seven is why RFC 8445 tells administrators of controlled networks to use the longest interval possible.

## Design lessons

**1. Run over UDP, unless you control every device on the path.**
- *Decision:* use UDP as the base for a new transport, not a new IP protocol number.
- *Trade-off:* 8 bytes per packet and a poor reputation with some firewalls, in return for ports that every NAT can translate.
- *Evidence:* the IP protocol number is "known to be unreliable" (RFC 9170, section 3.2). Barik and others found that UDP encapsulation passed all tested gateways, while DCCP and UDP-Lite passed none of the 31 home gateways.

**2. Put a connection identifier in your own header.**
- *Decision:* identify a connection by a value that you control, not by the 5-tuple.
- *Trade-off:* extra bytes in each packet, a possible tracking handle, and the duty to validate a new address before trusting it.
- *Evidence:* QUIC uses connection IDs to survive NAT rebinding, and starts path validation when the peer address changes (RFC 9000, section 9.3). RFC 9308 (section 3.2) names the limit: it helps only if the reachable side does not have to speak first.

**3. Decide who keeps the path open, and how often.**
- *Decision:* make the client responsible for liveness. Make the interval configurable, with a default near 25 seconds on the public internet. Consider closing and resuming instead.
- *Trade-off:* battery and packet rate against the time until a dead path is noticed.
- *Evidence:* the 30-second experience in RFC 9000 (section 10.1.2), the 15-second floor in RFC 8085 (section 3.5), and RFC 4787 REQ-6, which guarantees refresh only for outbound packets.

**4. Never put IP addresses or ports in the payload as identity.**
- *Decision:* let the receiver use the source address it observes. If an address must be carried, authenticate and obscure it, and treat it as a hint.
- *Trade-off:* you lose a simple way of naming peers and need another identifier.
- *Evidence:* STUN had to XOR its address field because NATs rewrote it (RFC 8489, section 14.2). FTP and SIP needed ALGs, which the RFCs now recommend turning off.

**5. Encrypt everything that the path does not need, from version 1.**
- *Decision:* protect header fields as well as data. Leave visible only what you are willing to freeze.
- *Trade-off:* operators lose passive measurement, NICs can offload less, and debugging needs keys.
- *Evidence:* RFC 8558 (section 4) recommends it. RFC 9170 (appendix A) lists the protocols that did not do it.

**6. Publish your invariants and grease the rest.**
- *Decision:* write a short list of bits that never change. Vary the others on purpose from the first release.
- *Trade-off:* some users will hit broken devices early, and you must be willing to deal with it.
- *Evidence:* RFC 8999 and RFC 9287 for QUIC. RFC 9170 (section 3.3) also warns that greasing exercises only a small part of an extension mechanism.

**7. Make every new feature optional on the wire.**
- *Decision:* negotiate it, confirm that it works in *both* directions, and continue without it if it disappears.
- *Trade-off:* more states to test, and an attacker may force the fallback. Protect the negotiation against downgrade.
- *Evidence:* Multipath TCP could deploy because it falls back. TCP Fast Open could not (RFC 9170, appendix A.5).

**8. Probe, do not classify.**
- *Decision:* race the possible paths with real packets and use the first good one. Keep a relay or TCP as the last candidate.
- *Trade-off:* extra packets at the start, and infrastructure for signalling and relaying.
- *Evidence:* the design of ICE (RFC 8445). In the 2020 study roughly two thirds of the consistent protocol-specific drops were silent, so waiting for an ICMP error is not a strategy.

**9. Use few flows.**
- *Decision:* multiplex streams inside one flow.
- *Trade-off:* one flow follows one path, so it cannot use several ECMP links at once.
- *Evidence:* CGNs limit ports per subscriber (RFC 6888, REQ-4). RFC 8085 (section 3.5) warns that the probability of path failure can increase when applications use multiple UDP flows in parallel.

**10. Do not let your checksum depend on the addresses.**
- *Decision:* if you use authenticated encryption, leave the outer IP addresses out of the protected data.
- *Trade-off:* you do not detect a changed address by cryptography. You need explicit path validation.
- *Evidence:* TCP-AO includes the addresses in its authentication code, so its sessions cannot be translated (RFC 6296, section 1). An Experimental extension, RFC 6978, exists only to work around this. SCTP's checksum does not cover them, and it passed 22 of 31 gateways where DCCP and UDP-Lite passed none.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Idle connection hangs, or gets an RST, at the next write | Middlebox state expired | Keepalives below the shortest timeout, or fast reconnect. An AWS NAT gateway sends an RST after 350 s idle. |
| UDP messages from the server stop after a quiet period | UDP mapping expired; only the client can open it again | Client-side keepalive; design so that the client speaks first |
| Some new connections fail while old ones work | Conntrack table full, or NAT ports used up for one destination | Raise `nf_conntrack_max`, shorten timeouts, add addresses, reuse connections |
| One client works, the second behind the same NAT does not | Protocol without ports, translated by address only | Encapsulate in UDP |
| Works in one direction, or only for the first packets | Asymmetric routing past a stateful device | Route both directions through the same device, or use stateless filters |
| Large transfers hang, small ones work | ICMP errors filtered, or not translated by the NAT | Accept `related`; see [[09 - ICMP, Path MTU and Fragmentation]] |
| Peer-to-peer works at home, fails on mobile or in an office | Address and port-dependent mapping, or UDP blocked | TURN relay over UDP, with TCP or TLS as a fallback |
| Two hosts in the same network cannot use each other's public address | No hairpinning | Try the local addresses first, as ICE does; or add an explicit NAT rule |
| All connections reset or hang after a gateway failover | The new gateway has no state | Replicate state between gateways, or make reconnecting cheap |
| Valid TCP segments counted as `invalid` | Conntrack missed part of the flow, so its window tracking is wrong | Fix the asymmetric path. `nf_conntrack_tcp_be_liberal` relaxes the check, at the cost of weaker filtering. |
| One user's abuse blocks many others | CGN: many users share one address | Never use the IP address alone for bans or limits |
| New protocol feature fails only for a few networks | Middlebox strips or drops it | Fall back automatically; record which path failed |

## Debugging

Work from the endpoint towards the middle, and compare both sides of each device.

1. **Capture on both sides of the NAT.** Match packets by content or by IP ID, because addresses and ports differ. If a packet appears inside and not outside, the device dropped it.
2. **Look at the state.** `conntrack -L` lists the entries. `conntrack -E` prints events as entries appear and disappear, which shows timeouts directly. An entry marked `[UNREPLIED]` means that no answer was seen.
3. **Look at the counters.** `conntrack -S` prints them per CPU.

| Counter | Meaning |
|---|---|
| `insert_failed` | A new entry collided with an existing one. Suspect port exhaustion, or a protocol without ports. |
| `drop` | A packet was dropped because no entry could be created |
| `early_drop` | Entries that were not assured were evicted to make room. The table is too small. |
| `invalid` | Packets that did not fit any flow |

4. **Compare use with the limit.** `net.netfilter.nf_conntrack_count` against `net.netfilter.nf_conntrack_max`. On EC2, the metrics `conntrack_allowance_available` and `conntrack_allowance_exceeded` show the limit of the instance itself, which is separate from the guest kernel's table (AWS documentation, read 2026-12-24).
5. **Ask why a packet is invalid.** Set `net.netfilter.nf_conntrack_log_invalid` to a protocol number, or to 255 for all, and read the kernel log. TCP messages name the reason, for example "SEQ is over upper bound".
6. **Trace the rules.** With nftables, `meta nftrace set 1` on chosen packets and `nft monitor trace` show each rule that they meet.
7. **Measure the timeout.** Open a flow, stay silent for a known time, then let the *outside* side send. Increase the time until the packet no longer arrives. Do not test from the inside, because that creates a new mapping and hides the loss.
8. **Find the mapping behaviour.** Send STUN requests from one socket to two different servers and compare the results. Equal ports suggest endpoint-independent mapping.

General capture technique is in [[36 - Measuring and Debugging Networks]].

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| UDP timeout | MUST NOT be under 2 minutes, except for specific destination ports 0 to 1023; 5 minutes or more is recommended (RFC 4787, REQ-5) | Linux: 30 s until the flow is bidirectional and older than 2 s, then 120 s (`net/netfilter/nf_conntrack_proto_udp.c`) | A flow with one early exchange can disappear after 30 s |
| ICMP query timeout | MUST NOT be under 60 s (RFC 5508, REQ-2) | Linux: 30 s (`nf_conntrack_proto_icmp.c`) | A reply later than 30 s is lost |
| TCP opening and closing | A default of at least 4 minutes is recommended (RFC 7857, section 2.1; RFC 5382, REQ-5) | Linux: SYN_SENT 120 s, SYN_RECV 60 s, FIN_WAIT 120 s, CLOSE_WAIT 60 s, LAST_ACK 30 s (`nf_conntrack_proto_tcp.c`) | A half-closed connection that is quiet for over 60 s may lose its state. Do not rely on long half-close. |
| State after a TCP RST | SHOULD be kept for 4 minutes (RFC 7857, section 2.2) | Linux: CLOSE state, 10 s | If the RST is lost behind the NAT, the other end may not learn about it |
| Mapping | MUST be endpoint-independent (RFC 4787, REQ-1) | Linux: reuses the mapping if it is free for the new destination, otherwise picks another port; always a new random port with `random` or `fully-random` (`nf_nat_core.c`) | Hole punching through Linux works often, not always |
| Hairpinning | MUST be supported (RFC 4787, REQ-9) | Linux: a packet from inside to another host's dynamic mapping does not match its reply tuple, so it is not translated. Needs explicit DNAT and SNAT rules. | Offer local addresses as candidates |
| Full table, for CGNs | MUST NOT delete existing mappings to make room (RFC 6888, REQ-11) | Linux evicts entries that are not assured (`early_drop()` in `nf_conntrack_core.c`) | Under pressure, new and one-way flows disappear first |
| Established TCP timeout | MUST NOT be under 2 h 4 min (RFC 5382, REQ-5) | AWS NAT gateway: 350 s, not described as configurable on the pages read (2026-12-24) | Default TCP keepalives, at 2 hours, are far too slow there |
| Protocols that can be logged as invalid | No standard | The kernel's `nf_conntrack-sysctl.rst` still lists UDP-Lite (136) for `nf_conntrack_log_invalid`, but v7.4 has no UDP-Lite tracker | UDP-Lite is handled by the generic tracker, without ports |

## Checklist

- [ ] The protocol works when both hosts are behind NATs with strict filtering, or the document says that it does not.
- [ ] The first packet can always come from the side that is behind the NAT.
- [ ] A connection survives a change of source port in the middle, and the new address is validated.
- [ ] The keepalive interval is configurable, jittered, and never under 15 seconds.
- [ ] Reconnecting after lost state is fast and does not lose application data.
- [ ] No IP address or port in the payload is trusted or needed for operation.
- [ ] Two or more clients behind one address, talking to one server, were tested.
- [ ] There is a fallback for networks that block UDP.
- [ ] The visible header fields are few, documented as invariants, and everything else is encrypted.
- [ ] Reserved bits and unknown values are exercised in production.
- [ ] Nothing on the server treats one IP address as one user.
- [ ] Conntrack use, insert failures and early drops are monitored on every Linux gateway.

## Try it yourself

Use network namespaces on your own machine, and no real interface.

1. **Watch a mapping die.** Build three namespaces: client, Linux NAT and server. Open a UDP flow and let the server send after different periods of silence. Observe the timeouts for a flow with one exchange and for a flow that was active for longer than two seconds.
2. **Break hole punching with one word.** Build two clients behind two NATs, and a rendezvous host. Make the clients exchange UDP packets directly. Then add `fully-random` to one masquerade rule, and later to both. Observe which combinations still work, and which ports the peers see.
3. **Meet the second-client problem.** Send packets with IP protocol 253 from two clients through one NAT to the same server. Observe the conntrack entries and the `insert_failed` counter.

## Sources

Standards (current status checked in the RFC index):
- RFC 4787, NAT Behavioral Requirements for Unicast UDP (updated by RFC 6888 and RFC 7857); RFC 5382, NAT Behavioral Requirements for TCP; RFC 5508, NAT Behavioral Requirements for ICMP; RFC 7857, Updates to NAT Behavioral Requirements.
- RFC 6888, Common Requirements for Carrier-Grade NATs; RFC 6598, IANA-Reserved IPv4 Prefix for Shared Address Space.
- RFC 2663, IP Network Address Translator Terminology and Considerations; RFC 3022, Traditional IP Network Address Translator; RFC 1624, Computation of the Internet Checksum via Incremental Update.
- RFC 3234, Middleboxes: Taxonomy and Issues; RFC 4864, Local Network Protection for IPv6; RFC 6092, Recommended Simple Security Capabilities in CPE for IPv6; RFC 6296, IPv6-to-IPv6 Network Prefix Translation (Experimental).
- RFC 8489, STUN (obsoletes RFC 5389, which obsoleted RFC 3489); RFC 8656, TURN (obsoletes RFC 5766); RFC 8445, ICE (obsoletes RFC 5245, updated by RFC 8863); RFC 8838, Trickle ICE; RFC 5128, State of Peer-to-Peer Communication across NATs; RFC 5780, NAT Behavior Discovery Using STUN (Experimental); RFC 6887, Port Control Protocol; RFC 6886, NAT-PMP.
- RFC 8085, UDP Usage Guidelines; RFC 1122, Requirements for Internet Hosts; RFC 9293, Transmission Control Protocol; RFC 8684, TCP Extensions for Multipath Operation.
- RFC 9000, QUIC; RFC 8999, Version-Independent Properties of QUIC; RFC 9287, Greasing the QUIC Bit; RFC 9308, Applicability of QUIC; RFC 9312, Manageability of QUIC; RFC 9846, TLS 1.3 (obsoletes RFC 8446).
- RFC 8558, Transport Protocol Path Signals; RFC 9065, Transport Header Confidentiality; RFC 9170, Long-Term Viability of Protocol Extension Mechanisms.
- RFC 6978, A TCP Authentication Option Extension for NAT Traversal (Experimental).
- RFC 7872, Observations on the Dropping of Packets with IPv6 Extension Headers; RFC 9098, Operational Implications of IPv6 Packets with Extension Headers; RFC 9673, IPv6 Hop-by-Hop Options Processing Procedures.

Implementation:
- Linux v7.4 `Documentation/networking/nf_conntrack-sysctl.rst` and `nf_flowtable.rst`; `include/uapi/linux/netfilter_ipv4.h`; and in `net/netfilter/`: `nf_conntrack_core.c`, `nf_conntrack_proto.c`, `nf_conntrack_proto_tcp.c`, `nf_conntrack_proto_udp.c`, `nf_conntrack_proto_icmp.c`, `nf_conntrack_proto_generic.c`, `nf_nat_core.c`, `nf_nat_proto.c`.
- nftables v1.1.7 (git.netfilter.org), `doc/nft.txt` and `doc/statements.txt`; conntrack-tools 1.4.9, `conntrack.8`.

Other official pages (read 2026-12-24):
- IANA, Protocol Numbers registry.
- AWS, "Amazon EC2 security group connection tracking", "NAT gateway basics" and "Troubleshoot NAT gateways".

Measurements (cited for their numbers, not as authority for protocol rules):
- M. Honda and others, "Is it Still Possible to Extend TCP?", ACM IMC 2011.
- R. Barik and others, "On the usability of transport protocols other than TCP: A home gateway and internet path traversal study", Computer Networks 173, 2020.

## Self-check questions

1. What is the difference between mapping and filtering behaviour, and which one decides security?
2. Why must a NAT change the UDP checksum even if it changes only the IP address?
3. A client behind a NAT has been silent for three minutes. Why can a connection ID save the connection when the client sends next, but not when the server sends next?
4. In hole punching, the first packet is normally lost. What did it achieve?
5. A new protocol with its own IP protocol number works perfectly in tests through a Linux NAT. Which test was probably missed?
6. Why does STUN XOR the address in its response?
7. Multipath TCP could be deployed and TCP Fast Open struggled. What is the design difference?
8. Why does an unused extension field stop working, even if every specification says it must be ignored?

> [!success]- Answers
> 1. Mapping decides which outside port an inside endpoint gets for different destinations. Filtering decides which outside endpoints may send in through it. Filtering decides security (RFC 4787, section 4.1).
> 2. The UDP checksum covers a pseudo-header that contains the IP addresses, so a new address makes the old checksum wrong.
> 3. A client packet creates a new mapping, and the server recognises the connection by its ID although the address changed. A server packet meets a NAT without state and is dropped before the ID matters.
> 4. It created state in the sender's own NAT, so that the peer's next packet is accepted as a reply.
> 5. Two clients behind the same NAT talking to the same server at the same time. Without ports, both need the same reply tuple, and the second one is dropped.
> 6. Some NATs searched payloads for their own public address and rewrote it. The XOR hides the address from them.
> 7. Multipath TCP falls back to plain TCP when its options are removed, so a bad path costs only the feature. Fast Open depended on the option getting through.
> 8. Devices are built and tested against the traffic that exists. If the field always has one value, code that depends on that value is never exposed as wrong until someone changes it, and by then it is widely deployed.

**Next:** [[14 - Tunnels and Overlays]]
