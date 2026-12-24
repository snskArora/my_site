#networking #l4 #l7

# Load Balancing and Proxies

> [!abstract] What you will learn
> - The difference between forwarding someone's connection (layer 4) and ending it to start another (layer 7), and what each one can and cannot do.
> - How a layer 4 balancer delivers packets: address translation, direct routing and tunnelling, and what direct server return saves and costs.
> - Why equal-cost routing alone breaks connections, and how Maglev hashing, connection tables and second-chance designs repair that.
> - How servers are chosen, checked, warmed up and drained without losing requests.
> - How the client's identity survives a proxy: the PROXY protocol byte by byte, `Forwarded`, and who can be trusted.
> - Why QUIC needs a balancer that reads connection IDs, and how the current QUIC-LB draft encodes a server in one.
> - How Linux IPVS and XDP balancers such as Katran implement these ideas.
> - What a protocol designer must put in the first bytes of a packet so that the protocol can be scaled out.

## Summary

One server has one address, a limited capacity and a tendency to need rebooting. A **load balancer** puts one address in front of many servers. That address is called a **VIP** (virtual IP address): it belongs to a service, not to one machine. The machines behind it are called **backends** or, in IPVS and Katran, **real servers**.

There are two families, and the difference is who owns the transport connection.

- A **layer 4 (L4) load balancer** forwards packets. The TCP or QUIC connection runs between the client and the backend. The balancer picks a backend from the packet headers and must then pick the **same** backend for every later packet of that connection.
- A **layer 7 (L7) load balancer**, or **reverse proxy**, is an endpoint. It finishes the client's connection, reads the request, and sends it on a separate connection. It can choose a backend for each request.

Large sites use both, stacked. A router spreads packets over a set of L4 balancers, these spread connections over a set of L7 proxies, and the proxies spread requests over application servers.

The hard part of L4 balancing is not spreading load. It is **keeping a connection on its server while the set of servers and the set of balancers both change**. Three tools exist: remember each connection in a table, compute the choice with a hash that barely changes when the set changes, or let the server write its own identity into every packet. TCP offers only the first two. QUIC was designed to allow the third.

The hard parts of L7 balancing are different: knowing which requests may be sent twice, telling the backend who the client was, and stopping traffic to a server without cutting off work in progress.

For a designer, one question decides most of this: **can a device that holds no state and no keys route any packet of my protocol to the right server?** If yes, the protocol scales out easily. If no, somebody must keep a table with an entry for every connection.

## Two ways to stand in the middle

| | L4 load balancer | L7 load balancer (reverse proxy) |
|---|---|---|
| Unit of choice | Connection or flow | Request, stream or message |
| Transport connections per client request | One, client to backend | Two, joined by the proxy |
| Reads | IP and transport headers | The decrypted application message |
| TLS keys | Not needed | Needed, unless it only relays |
| State | A small entry per flow, or none | Two sockets, buffers, TLS and HTTP state |
| Can retry a failed request | No, it does not know what a request is | Yes, when the request is safe to repeat |
| Can route by host, path or cookie | No | Yes |
| Works for an unknown protocol | Often, if ports or another flow key are visible | No, it must speak the protocol |
| Backend sees the client's address | Usually yes | No, it must be told |

HTTP has precise words for the L7 case. RFC 9110 section 3.7 defines three kinds of **intermediary**. A **proxy** is chosen by the client and forwards requests on its behalf. A **gateway**, also called a **reverse proxy**, acts as the origin server towards the client and forwards requests inward. A **tunnel** relays bytes blindly between two connections. A single program can play all three roles, deciding per request.

There is a useful middle form: a **TCP proxy**. It ends the client's TCP connection and opens another, but passes the bytes through without understanding them. It has two connections like an L7 proxy, but chooses once per connection like an L4 balancer.

### What ending the connection buys

An L7 proxy costs far more per request than a packet forwarder. It buys several things that cannot be had otherwise:

- **Per-request balancing.** HTTP/2 and HTTP/3 put many requests on one long connection. An L4 balancer sees one connection and sends all of them to one backend.
- **Short handshakes for distant clients.** The TCP and TLS handshakes finish at a nearby proxy, and the long part of the trip uses connections that are already open and warm.
- **Isolation.** Malformed packets and slow clients stop at the proxy. The backend sees a small number of fast, well-behaved connections.
- **Different versions on each side.** The client may use HTTP/3 while the backend speaks HTTP/1.1. That translation has its own risks, because the two versions mark the end of a message differently. See [[29 - HTTP Semantics and HTTP 1.1]] on request smuggling.

It also splits the end-to-end path in two. A TCP acknowledgement now proves only that the proxy has the bytes, and TLS protects the data only as far as the proxy.

## How an L4 balancer delivers a packet

The client has sent a packet to the VIP. The balancer has chosen a backend. The packet must now get there, and the reply must reach the client **with the VIP as its source address**, because the client's TCP or QUIC stack will ignore a reply from anywhere else.

RFC 7098 section 3 lists the common techniques. IPVS, the L4 balancer inside the Linux kernel, implements three of them and gives them short names.

| Mode | IPVS name and flag | What the balancer changes | Reply path | Requirement |
|---|---|---|---|---|
| Network address translation | NAT, `-m` | Destination address and port, checksums | Back through the balancer | Backend's route to the client leads through the balancer |
| Direct routing | DR, `-g` | Only the Ethernet destination address | Straight to the client | Balancer and backend share a layer 2 network; backend holds the VIP |
| Tunnelling | TUN, `-i` | Adds an outer header | Straight to the client | Backend can decapsulate, holds the VIP; room for the outer header |

### Address translation

The balancer rewrites the destination from the VIP to the backend's own address, and rewrites the source of the reply back to the VIP. The backend needs no special setup except its route. The balancer can change the port too.

The cost is that the balancer carries both directions. For a web service the replies are normally much larger than the requests, so the balancer's bandwidth is spent mostly on traffic about which it has no decision to make.

If the reply does not return through the balancer, nobody rewrites the source, and the client drops it. Some designs avoid this by also rewriting the source address of the request to the balancer's own (**full NAT**, or source NAT). Any backend can then answer without special routing, but the client's address is lost, and each balancer address offers only about 64,000 source ports per backend address and port. [[13 - NAT, Firewalls and Middleboxes]] covers port exhaustion.

### Direct server return

In both other modes the backend answers the client directly. This is called **direct server return** (DSR). The balancer sees only the client-to-server half of each connection.

```mermaid
sequenceDiagram
  participant C as "Client 203.0.113.7"
  participant L as "Balancer, VIP 198.51.100.80"
  participant S as "Backend 192.0.2.21, also holds the VIP"
  C->>L: "SYN to 198.51.100.80:443"
  L->>S: "Same packet, new Ethernet header or outer IP header"
  S->>C: "SYN-ACK from 198.51.100.80:443, not via the balancer"
  C->>L: "ACK, then request"
  L->>S: "ACK, then request"
  S->>C: "Large response, not via the balancer"
```

The Maglev paper (Google, NSDI 2016) gives the reason in section 2.1: with DSR the balancer "does not need to handle returning packets, which are typically larger in size".

DSR has a price, and most of it comes from the missing half of the conversation:

- The balancer never sees the SYN-ACK, so it cannot tell whether the handshake succeeded.
- It never sees the server's FIN, so it must guess when a connection has ended, using timers.
- It cannot modify, compress or measure replies.
- It must leave the port as it is, because the server answers with the port that it received.

### Direct routing

The balancer leaves the IP packet's addresses alone and sends it in a frame addressed to the backend's MAC address. The backend accepts the packet because the VIP is configured on it, usually on the loopback interface.

Now several machines on one network own the same address. If a backend answers an ARP request for the VIP, traffic bypasses the balancer and goes to that backend. The backends must therefore stay silent. On Linux this is done with two settings, explained in [[05 - ARP and Neighbor Discovery]]:

```properties
net.ipv4.conf.all.arp_ignore = 1
net.ipv4.conf.all.arp_announce = 2
```

With the first, the host answers ARP only for addresses on the interface where the request arrived, and the VIP is on loopback. With the second, the host does not use the VIP as the sender address in its own ARP requests, which would teach neighbours the wrong mapping.

Direct routing adds no bytes and needs no tunnel. Its limit is the single layer 2 network, which routed data centres do not offer. See [[34 - Datacenter Networks]].

### Tunnelling

The balancer wraps the packet in an outer IP header addressed to the backend. The backend unwraps it, finds a packet for the VIP, which it holds, and answers the client. The packet can cross any number of routers. Maglev uses GRE for this. Katran uses IP-in-IP or GUE. IPVS supports IP-in-IP, GUE and GRE. [[14 - Tunnels and Overlays]] has the header formats.

**The path MTU.** The outer header must fit. IPVS computes the remaining size for each tunnel type (`net/netfilter/ipvs/ip_vs_xmit.c`), and by default it answers a too-large packet that has the Don't Fragment bit set with an ICMP error (`pmtu_disc`, on by default). The robust fix is to avoid the problem. Either give the data centre links a larger MTU, or let the backends advertise a smaller TCP MSS (maximum segment size), so that clients send smaller segments. Only the client-to-server direction needs this, because replies are not tunnelled. Katran's README recommends the smaller MSS even when the internal MTU has been raised.

**Entropy.** If all tunnel packets from one balancer to one backend have the same outer addresses, then the backend's network card puts them all in one receive queue and one CPU does the work. Katran solves this by deriving the outer source address from a hash of the client's address and port. Every flow keeps one outer source, and different flows get different ones. The addresses come from a fixed private range and are never used for replies.

## Choosing the same backend every time

### Why a router is not enough

A router with several equal-cost routes to the same address already spreads flows, using a hash of the packet headers. This is **ECMP** (equal-cost multipath, see [[10 - IP Forwarding and Route Lookup]]). If ten servers announce the VIP, the router becomes a free load balancer that runs at line rate.

It fails when the set changes. RFC 2992 analyses how many flows move when a next hop is added or removed. With the simplest method, hash modulo N, almost all of them move. A flow that moves reaches a server that has never heard of it. For TCP the rule is clear: a segment for a connection that does not exist gets a reset (RFC 9293, section 3.5.2). The user sees a broken connection because an unrelated server was rebooted.

Resilient hashing in the router reduces the damage to the flows of the lost server when a server leaves, but adding a server must still take flows from somebody.

### The two-tier design

The usual answer is to put a layer of software balancers between the router and the servers.

```mermaid
flowchart TB
  I["Internet"] --> R["Router: ECMP over the balancers"]
  R --> L1["L4 balancer 1"]
  R --> L2["L4 balancer 2"]
  R --> L3["L4 balancer 3"]
  L1 --> P1["L7 proxy A"]
  L1 --> P2["L7 proxy B"]
  L2 --> P1
  L2 --> P2
  L3 --> P1
  L3 --> P2
  P1 --> S["Application servers"]
  P2 --> S
```

Each balancer announces the VIP to the router with BGP. A balancer that fails its own health check withdraws the route. All of them are active, so capacity grows with the number of machines. Maglev began with active and standby pairs and moved to this model, because half of the machines had been idle (paper, section 4.1.1).

The router's hash still moves flows between balancers when a balancer comes or goes. The new idea is that **this no longer matters if every balancer makes the same choice**. A flow that arrives at a different balancer is still sent to the same backend.

### Maglev hashing

Each balancer needs a function from a flow to a backend that has three properties: it gives the same answer on every balancer without communication, it spreads load evenly, and it changes little when the backend set changes. A hash with the third property is called **consistent**.

Maglev hashing (paper, section 3.4) builds a lookup table with M entries, where M is a prime number much larger than the number of backends N. Building works like picking teams in turns:

1. Each backend gets its own preferred order of all table positions. The order comes from two hashes of the backend's name: `offset = h1(name) mod M` and `skip = h2(name) mod (M - 1) + 1`. Its j-th preference is `(offset + j * skip) mod M`. Because M is prime, this visits every position once.
2. The backends take turns. In its turn, a backend takes its most preferred position that is still free.
3. This continues until the table is full.

A packet's 5-tuple is then hashed, and the result modulo M is the position to read. The lookup is one memory access.

Because backends take turns, their shares differ by at most one entry. The paper recommends M larger than 100 times N, so that the shares differ by at most 1%. The two older methods it compares, ring hashing (Karger) and rendezvous hashing, move only the flows of the lost backend, but spread load less evenly for a given table size. With 1000 backends and 65,537 entries, the paper reports that they would need the backends to be overprovisioned by 29.7% and 49.5% (section 5.3).

Maglev accepts a small amount of extra movement in exchange. Envoy's documentation describes the same trade-off from the other side: about twice as many keys move as with ring hash, in its simulations. Worked example 2 measures this.

| Method | Entries that move when one of N leaves | Evenness | Cost |
|---|---|---|---|
| Hash modulo N | Almost all | Good | None |
| Ring hash with many points per server | About 1/N | Improves with more points per server | A search in the ring |
| Rendezvous (highest score wins) | About 1/N | Statistical | N hashes, or a prepared table |
| Maglev table | 1/N plus a little | Shares differ by at most one entry | One lookup; rebuild on every change |

### Connection tables, and why both are used

A hash alone still breaks the few flows whose table entry moved. So most balancers also remember. The first packet of a flow is placed by the hash, and the choice is stored in a **connection table**. Later packets use the stored choice, even if the hash would now say something else.

A table alone is not enough either. The Maglev paper gives two reasons (section 3.3): the router may send the flow to another balancer, which has no entry, and a table has a fixed size, which heavy traffic or a SYN flood can fill.

The two methods cover each other's weakness. A flow breaks only when **both** fail at once: it must have lost its table entry **and** its hash position must have moved.

| Event | Table entry present? | Hash gives the same backend? | Flow survives? |
|---|---|---|---|
| Nothing changes | Yes | Yes | Yes |
| Backend set changes | Yes | Perhaps not | Yes, by the table |
| Flow moves to another balancer | No | Yes | Yes, by the hash |
| Backend set changed during the flow's life, then it moves to another balancer | No | Usually | Usually. A few flows break |
| Its own backend dies | Not useful | Not relevant | No. The connection state is gone |

"At the same time" is wider than it sounds. A flow whose hash position moved last week is still alive only because of its table entry. If it moves to another balancer today, it breaks. The practical rule is: **after changing the backends, wait until most connections from before the change have ended, and only then touch the balancers.**

### What the table costs

The size of the table is the arrival rate times the time an entry is kept. Three things make it larger than expected:

- With DSR the balancer does not see the server's side, so it keeps entries on conservative timers. The IPVS defaults are 15 minutes for an established TCP connection, 2 minutes in FIN_WAIT and 5 minutes for UDP.
- UDP has no beginning and no end, so every new source port makes an entry that only a timer can remove.
- A SYN flood creates one entry per forged packet.

Katran bounds the damage in two ways. Its table is a fixed-size **LRU** (least recently used) map, one per CPU, where new entries push out the oldest. It also stops inserting new entries when one CPU core sees more than 125,000 new connections per second (`MAX_CONN_RATE` in `balancer_consts.h`). Under attack, it falls back to being a stateless hash, which still works for almost everybody.

### Sharing state between balancers

A third option is to copy the table. IPVS has a synchronisation daemon that multicasts connection entries to a standby, on UDP port 8848 by default. By default it does so only after a connection has received 3 packets, and then once every 50 (`sync_threshold`), so very short connections are usually not copied. It suits a pair of machines. For a large set, every balancer would need to process the new connections of all the others, which removes the reason for having many.

### Asking the servers: second chance

GitHub's GLB Director avoids balancer state altogether. The servers already know which connections they have, so the design asks them. For every table position the balancer stores a **primary** and a **secondary** server, chosen by rendezvous hashing. The packet goes to the primary, with the secondary's address in the tunnel header. A small kernel module on the primary checks the packet. If it is a SYN or belongs to a local connection, the primary keeps it. Otherwise it passes the packet to the secondary.

To drain a server, the balancer swaps the two roles. New connections go to the other server, and old ones find their way back in one extra hop. The limit is also clear: with two choices per position, only one server at a time may be changing state (project documentation, `glb-hashing.md`).

## Algorithms for spreading load

Consistent hashing is needed when several balancers must agree. A single balancer, or an L7 proxy that owns its connections, can use what it knows about the servers.

| Algorithm | Choice | Good for | Weakness |
|---|---|---|---|
| Round robin | Next in order, with weights | Equal servers and similar requests | Blind to slow servers |
| Least connections | Fewest open connections | Long connections of varying length | Sends a rush of traffic to a new, empty server |
| Least requests, two random choices | Pick two at random, take the less busy | Many independent proxies | Needs a meaningful count |
| Source hash | Hash of the client address | Simple affinity without state | Many users behind one NAT land on one server |
| Request hash | Hash of a URL, user or cookie | Caches, sharded data | One popular key overloads one server |
| Load reports | Servers report their utilisation | Unequal hardware or request cost | Reports are always slightly old |

**Two random choices** deserves attention, because it is a small idea with a large effect. When many proxies each look for the least busy server, they all find the same one and overload it together. Choosing between only two random servers removes that herd effect. Envoy's documentation states that the result is nearly as good as a full scan and uses two choices by default for equal weights. IPVS has the same method under the name `twos`.

**Affinity**, also called stickiness, sends one user to the same server again. An L7 proxy can do it with a cookie. An L4 balancer can only use the source address, which IPVS calls persistence. **Rule of thumb:** treat affinity as a cache optimisation and never as a correctness requirement, because the server will disappear at some point. Test it by removing one server and checking that its users notice only a slower request.

## Health, warm-up and draining

### Active and passive checks

An **active check** sends probes on a timer. HAProxy's defaults are one check every 2 seconds, down after 3 failures and up after 2 successes. A **passive check** watches real traffic and removes a server that behaves worse than the others. Envoy calls this outlier detection. Active checks find dead servers without hurting users. Passive checks find servers that pass the probe but fail real requests.

What the probe tests matters more than how often it runs:

- A TCP connect proves that the kernel accepts connections. The application may be stuck. The kernel completes the handshake before the application calls `accept()` (see [[20 - TCP Connections and State]]).
- An application request proves that the process answers. It may still have lost its database.
- A deep check that includes every dependency removes **all** servers at once when a shared dependency has a problem.

With DSR there is one more trap. The probe must go to the VIP through the tunnel, as real packets do. A probe to the server's own address can succeed while the VIP or the tunnel is not configured.

### When most checks fail, doubt the checker

If 80% of the servers fail their checks, sending all traffic to the other 20% will probably kill those too. Envoy calls its protection a **panic threshold**. When fewer than 50% of the hosts are available, it ignores health and uses all of them, or optionally none. The principle is general: a health system needs a limit on how much capacity it may remove.

### Slow start

A server that has just started has empty caches and few open connections. Under least-connections it also looks like the best choice. **Slow start** raises its weight gradually. Both HAProxy (`slowstart`) and Envoy have it. Note the detail in HAProxy's manual: it applies to servers that were previously seen as failed, never when HAProxy itself starts.

### Draining

**Draining** means that a server gets no new work but finishes what it has. The three layers need different methods:

| Layer | How new work stops | How old work ends |
|---|---|---|
| L4, connection table | Weight 0: existing entries still work, new flows go elsewhere | The connection closes by itself, or a time limit expires |
| L7, HTTP/1.1 | Proxy stops choosing it; server sends `Connection: close` | After the current response (RFC 9112, section 9.6) |
| L7, HTTP/2 and HTTP/3 | Server sends `GOAWAY` | Streams that the server says it accepted finish; the rest may be retried elsewhere (RFC 9113 section 6.8, RFC 9114 section 5.2) |

The L4 row shows the problem. A packet forwarder cannot ask anybody to leave. If a client keeps a WebSocket or an SSH session open for a week, then draining takes a week or ends with a cut. Only the application protocol can ask politely. `GOAWAY` is the best example of how to do that, and its details matter: RFC 9113 recommends sending it twice, first with the highest possible stream identifier to say "stop soon", and after at least one round trip with the real one. This covers the requests that were already on their way when the first one was sent.

For IPVS the documented way to drain is weight 0: a quiescent server gets no new jobs but serves its existing ones. Removing the server entirely is not draining. By default IPVS then silently drops the packets of its connections (`expire_nodest_conn` = 0), so clients wait for a timeout.

### Retries

An L7 proxy can hide a failure by sending the request to another server. This is only safe if the first server did not act on it, or if doing it twice does no harm. A method is **idempotent** if several identical requests have the same intended effect as one. RFC 9110 section 9.2.2 lists PUT, DELETE and the safe methods such as GET, and adds: "A proxy MUST NOT automatically retry non-idempotent requests."

> [!warning] A proxy setting can break this rule
> Proxies let the operator enable retries by failure type, and some of these settings do not look at the method. See the table "Where standards and implementations differ" under Debugging.

Retries also multiply. Three tiers that each try three times can turn one request into 27 at the bottom, exactly when the bottom is overloaded. Envoy's documentation recommends a **retry budget**, a limit on retries as a share of the active requests. [[31 - RPC, Messaging and Real-Time Protocols]] covers deadlines and retries.

## Telling the backend who the client was

A proxy hides the client's address. The backend needs it for logs, abuse limits and access rules. There are two common places to put it: in front of the byte stream, or in the application message.

### The PROXY protocol

The PROXY protocol puts a short header at the start of the TCP connection, before any other byte, even before the TLS ClientHello. It is specified in a document in the HAProxy project, not in an RFC. Any TCP protocol can use it, because the proxy does not need to understand what follows.

Version 1 is one line of text of at most 107 characters:

```text
PROXY TCP4 203.0.113.7 198.51.100.80 62001 443\r\n
```

The fields are the original source address, destination address, source port and destination port. Version 2 is binary:

| Bytes | Field | Meaning |
|---|---|---|
| 1 to 12 | Signature | Fixed: `0d 0a 0d 0a 00 0d 0a 51 55 49 54 0a` |
| 13 | Version and command | High 4 bits: version, always 2. Low 4 bits: 0 is LOCAL, 1 is PROXY |
| 14 | Family and protocol | `0x11` TCP over IPv4, `0x12` UDP over IPv4, `0x21` TCP over IPv6, `0x22` UDP over IPv6, `0x31` and `0x32` UNIX sockets |
| 15 to 16 | Length | Number of bytes that follow, in network byte order |
| from 17 | Addresses | 12 bytes for IPv4, 36 for IPv6, 216 for UNIX |
| after that | TLVs | Type (1 byte), length (2 bytes), value. ALPN, host name, CRC32C, TLS details and others |

Four design choices are worth noticing:

- **LOCAL** marks a connection that the proxy opened for itself, such as a health check. The receiver then uses the real addresses.
- **The length covers the TLVs too**, so an old receiver can skip whatever it does not know.
- **The signature is meant to fail.** It was chosen so that HTTP, TLS, SMTP and other servers reject it at once. A misconfigured server produces an immediate error instead of strange data.
- **No automatic detection.** The specification tells implementers to rely only on configuration, never on guessing whether a header is present. If the server guessed, any client could send its own header and claim any address.

> [!danger] Accept the header only from your own proxies
> A listener that accepts the PROXY header from the internet lets every client choose its own source address. Restrict it to known proxy addresses. The same holds for `Forwarded` and `X-Forwarded-For`.

The header describes the whole connection. A proxy that reuses one backend connection for the requests of several clients MUST NOT use it (specification, section 2), since all requests would appear to come from the first client.

### Forwarded and X-Forwarded-For

For HTTP the information can travel with each request, so connection reuse is not a problem. The standard field is `Forwarded` (RFC 7239), with four parameters:

```text
Forwarded: for=192.0.2.43, for=198.51.100.17;by=203.0.113.60;proto=http;host=example.com
```

`for` is the node that made the request, `by` the interface where the proxy received it, `host` the original Host field and `proto` the original scheme. Each proxy appends an element. In practice the older `X-Forwarded-For`, a plain list of addresses that no RFC standardises, is far more common, and RFC 7239 section 7.4 describes the conversion.

Each entry is only as trustworthy as the machine that wrote it. RFC 7239 section 8.1 says that the field cannot be relied upon to be correct, since every node on the way can change it, "including the client making the request".

**Rule of thumb:** read the list from the **right**. The rightmost entry was written by your own nearest proxy. Skip as many entries as you have trusted proxies in front, and take the next one. The leftmost entry is whatever the client wanted it to be. To test your configuration, send a request with a made-up `X-Forwarded-For` value from outside, and look at which address the application logs.

Other standard fields complete the picture: `Via` lists the intermediaries and prevents loops (RFC 9110 section 7.6.3), `Proxy-Status` explains why a proxy produced an error (RFC 9209), and `Client-Cert` carries the client's TLS certificate after termination (RFC 9440).

## TLS at the balancer

| Mode | What the balancer does with TLS | Can route by | Consequence |
|---|---|---|---|
| Pass-through at L4 | Nothing | Addresses and ports | The backend holds the certificate and the keys |
| Pass-through with SNI routing | Reads the server name in the ClientHello, does not decrypt | Host name | Depends on a field that is visible only by history |
| Termination | Ends TLS, sends plain HTTP inside | The whole request | One place for certificates; inside traffic is readable |
| Termination and re-encryption | Ends TLS, opens a new TLS session to the backend | The whole request | The proxy still sees everything in clear in memory |

SNI (Server Name Indication) is the host name that the client sends in its first TLS message. Routing on it is attractive, but it relies on something the protocol never promised to balancers. Two changes undermine it. Encrypted Client Hello (RFC 9849) hides the real name, and its section 8.2 states that server deployments which depend on SNI for load balancing may no longer function properly without updates. And a ClientHello can be spread over several packets, so the device has to buffer before it can decide. QUIC-LB draft section 4.3.2 requires exactly that from balancers that inspect it.

Termination adds duties that belong to an endpoint. If the proxy accepts TLS 1.3 early data (0-RTT), an attacker can replay it. RFC 8470 requires the proxy to mark such requests with `Early-Data: 1` when it forwards them before the handshake completes, and forbids forwarding them unless it knows that the origin understands the field (sections 5.1 and 6.1). [[26 - TLS 1.3, Certificates and DTLS]] covers the handshake and 0-RTT.

## Forward proxies

A reverse proxy works for the server. A **forward proxy** works for the client, which is configured to use it. The usual reasons are access control, logging and leaving a network that has no direct route out.

For HTTPS the client cannot simply hand over its request, because the proxy must not read it. It asks for a tunnel instead with the `CONNECT` method:

```text
CONNECT server.example.com:443 HTTP/1.1
Host: server.example.com:443
```

After a 2xx answer the proxy copies bytes in both directions, and the client runs TLS through it to the real server (RFC 9110, section 9.3.6). The proxy learns the host, the port, the timing and the volume, but not the content. SOCKS version 5 (RFC 1928) does a similar job for any TCP protocol, without HTTP.

`CONNECT` carries a byte stream, so for a long time UDP protocols could not pass through HTTP proxies. RFC 9298 (Proxying UDP in HTTP) adds that, and is part of the MASQUE work described in [[30 - HTTP 2 and HTTP 3]].

> [!info] Interception proxies are a different thing
> Some networks redirect traffic into a proxy without telling the client. RFC 9110 section 3.7 says that such intermediaries are indistinguishable, at a protocol level, from an on-path attacker.

## Anycast front ends

A balancer spreads load inside one site. Something must first choose the site. Two methods are common, often together:

- **DNS** gives different clients different VIPs. It is flexible, but a change takes effect only when cached answers expire, and the DNS server sees the resolver, not the user. See [[27 - DNS]].
- **Anycast** announces the same address from many sites, and BGP takes each packet to the nearest one in routing terms. A site that fails withdraws its route. See [[12 - BGP and How the Internet Is Wired]].

Anycast has the same weakness as ECMP, on a larger scale: a route change on the internet can move a connection to another site, which does not know it. RFC 7094 section 4.2 describes how this resets TCP connections. The same RFC admits in section 4.5 that TCP over anycast is widely deployed anyway, because routes are often stable for as long as short transactions last.

A protocol can solve this instead of hoping. QUIC lets the server give the client a **preferred address** during the handshake (RFC 9000, section 9.6). The client makes first contact with the shared anycast address, then moves to a unicast address that belongs to one site. The mechanism was foreseen in 1993: RFC 1546 proposed that TCP should replace the anycast address with the answering host's own address.

## Content delivery networks in outline

A **CDN** (content delivery network) is a reverse proxy with a cache, repeated in many places near users, with anycast or DNS in front. It combines everything in this file. Four points matter for protocol work:

- **Caching depends on message semantics.** A cache may reuse a response only if the target URI, the method and the fields named in `Vary` match, and the response is fresh or validated (RFC 9111, section 4). This works because HTTP describes its own cacheability in fields that every intermediary understands.
- **Requests can be collapsed.** If a thousand clients ask for the same missing object, the cache can send one request to the origin (RFC 9111, section 4). This protects the origin, and it is why CDNs usually put a second cache layer between the edge and the origin.
- **Loops are possible.** If CDN A forwards to CDN B and B forwards to A, then one request circulates forever. `Via` could detect this, but RFC 8586 defines a separate field, `CDN-Loop`, which customers should not be able to remove.
- **Debugging needs fields.** `Cache-Status` (RFC 9211) reports, for each cache, whether it was a hit, and if not, why the request went forward.

A CDN also ends TLS, so the user's security promise ends at the CDN, not at the origin.

## Balancing QUIC

### The problem

QUIC connections can outlive an address change. When a phone moves from Wi-Fi to mobile data, or when a NAT gives the flow a new port, the client continues the same connection from a new 4-tuple. A balancer that hashes the 4-tuple sends these packets to the wrong server.

RFC 9000 section 5.2.3 offers simple deployments three ways out: servers forward misrouted packets to each other by connection ID, the server moves the client to a dedicated address with `preferred_address`, or the server disables active migration with a transport parameter. The last one prevents only deliberate moves. A NAT rebinding happens without the client knowing.

The better way uses the **connection ID** (CID). Each side chooses the CIDs that the other side puts in its packets. So the **server** decides which bytes arrive at the balancer in every packet, and it can write its own identity there.

Two facts make this workable for a device without keys. The position of the destination CID is guaranteed for all versions of QUIC, now and in future (RFC 8999, section 5). And short headers do not carry the CID's length, so the balancer and the servers must agree on it, or the CID must describe itself.

### The first packet

A client's first packets carry a destination CID that the **client** made up. It names no server. The balancer must fall back to a hash of the 4-tuple for these. Once the server's first answer has arrived, the client uses the server's CID.

This is a general pattern: **routing by token works only after the server has issued one, so the first packet always needs another method.** During the short time in between, the 4-tuple is stable and the hash is good enough.

### QUIC-LB

`draft-ietf-quic-load-balancers-22` (October 2026) is a working group draft, not a standard. It defines a common CID format, so that balancers and servers from different vendors can cooperate:

| Field | Size | Purpose |
|---|---|---|
| Config rotation | 3 bits | Which configuration, and so which key, this CID uses. `0b111` means "not routable" |
| Length, or random bits | 5 bits | Length of the rest of the CID, for hardware that needs it |
| Server ID | At least 1 byte | Which server |
| Nonce | At least 4 bytes | Makes every CID different |
| Server use | Optional | For the server alone, for example to pick a process |

Server ID and nonce together are at most 19 bytes, so that the whole CID fits QUIC version 1's limit of 20.

**Why encrypt it.** QUIC gives a client a fresh CID when it changes network, so that an observer cannot link the two addresses. RFC 9000 section 5.1 states that connection IDs MUST NOT contain any information that an external observer can use to correlate them. A plain server ID in every CID leaks part of that. QUIC-LB therefore encrypts server ID and nonce with AES-128, using a key shared by the balancers and the servers. If the two fields are exactly 16 bytes, one AES operation is enough. Otherwise four rounds are used for encryption and at least three for decryption.

**What the balancer keeps.** With a routable CID it needs no entry per connection: it decrypts, looks up the server ID and forwards. If the CID is not routable, it uses the 4-tuple hash and, where servers may issue unroutable CIDs, a table.

**Rotation is built in.** Keys must change eventually, and connections live through the change. The three rotation bits let old and new configurations coexist. The draft says to give a new configuration to the balancers before the servers.

### Stateless reset, a hidden trap

A QUIC server that receives a packet for an unknown connection may answer with a **stateless reset**, which ends the connection at the client. The token in it is often computed from the CID with a key shared by the whole fleet. Now suppose that an attacker takes the CID of a live connection and sends a packet with it from an address that the balancer sends to a **different** server. That server does not know the connection, computes the correct token, and hands the attacker a working weapon.

RFC 9000 section 21.11 calls this the stateless reset oracle. Servers sharing a key must be arranged so that packets with a given CID always arrive at the instance that has the state. The routing of the balancer is therefore part of the security of the protocol.

[[24 - QUIC]] covers connection IDs, migration and resets in full.

## Implementations in Linux

### IPVS

IPVS (IP Virtual Server) is an L4 balancer inside the kernel. It attaches to netfilter hooks. In v7.4 its main receive function runs at `LOCAL_IN` (`ip_vs_ops4` in `net/netfilter/ipvs/ip_vs_core.c`). A packet reaches that hook only if the routing decision was "for this host", so the VIP must be a local address on the balancer.

For each packet it looks for a connection entry, then calls the scheduler if there is none, then hands the packet to one of the transmit functions (`ip_vs_nat_xmit`, `ip_vs_dr_xmit`, `ip_vs_tunnel_xmit`). For TCP it schedules a new connection only on a SYN by default. Other TCP packets without an entry are not balanced.

That last rule matters with several active balancers. A flow that moves to another balancer arrives there without a SYN, so consistent hashing cannot help until IPVS is allowed to schedule from any TCP packet. The setting is `sloppy_tcp` (`net/netfilter/ipvs/ip_vs_proto_tcp.c`).

A service with Maglev hashing and tunnelling looks like this:

```text
ipvsadm -A -t 198.51.100.80:443 -s mh -b mh-port,mh-fallback
ipvsadm -a -t 198.51.100.80:443 -r 192.0.2.21 -i -w 1
ipvsadm -a -t 198.51.100.80:443 -r 192.0.2.22 -i -w 1
ipvsadm -e -t 198.51.100.80:443 -r 192.0.2.22 -i -w 0
```

The last line drains the second server. `mh-port` adds the source port to the hash, which otherwise uses only the client's address. `mh-fallback` picks another server when the chosen one is unavailable; without it, the scheduler returns no server.

The IPVS Maglev table is small by default: 4093 entries (`CONFIG_IP_VS_MH_TAB_INDEX` = 12). It can be raised to 131,071 when the kernel is built. By the paper's 100-to-1 guidance, 4093 entries suit about 40 servers of equal weight.

Settings worth knowing, with their defaults from `ipvs-sysctl.rst`:

```properties
net.ipv4.vs.expire_nodest_conn = 0
net.ipv4.vs.conn_reuse_mode = 1
net.ipv4.vs.conntrack = 0
net.ipv4.vs.pmtu_disc = 1
net.ipv4.vs.sync_threshold = 3 50
```

How Kubernetes uses these pieces for Services is in [[35 - Container and Cloud Networking]].

### XDP balancers and Katran

XDP runs a small verified program in the network driver, before the kernel builds its packet structure ([[17 - Kernel Bypass and Programmable Data Planes]]). An L4 balancer suits it well: read a few headers, one or two map lookups, add an outer header, send the packet back out of the same card.

**Katran**, published by Meta, is a library of this kind. Its README and source show the ideas of this file in one place:

| Question | Katran's answer |
|---|---|
| Delivery | DSR only, IP-in-IP or GUE, over a routed network |
| Hash | A modified Maglev table with weights, 65,537 entries per VIP |
| Table | LRU map per CPU, no locks |
| Order of decision for TCP | Optional server ID in a TCP option, then the LRU table (not for a SYN), then the hash |
| QUIC | Server ID read from the connection ID; hash for client Initial and 0-RTT packets |
| Not supported | IP fragments and IPv4 options |

The TCP line is remarkable. An optional feature lets servers place a 6-byte option with a server ID in the TCP header, and clients send it back. It gives TCP the property that QUIC has by design. It works only where the operator controls both ends, because ordinary clients do not echo unknown options.

Maglev itself uses neither IPVS nor XDP. It is a user-space program that takes over the network card. The paper reports a throughput gain of more than a factor of five over its first version, which used the kernel's network stack (section 4.1.2).

### Things that arrive without a flow key

Two kinds of packets defeat every design above, because their headers do not name the flow.

**Fragments.** Only the first fragment has the ports. Maglev sends all fragments of a datagram to one balancer chosen by a hash of addresses and protocol, which then uses a small table (paper, section 4.3). Katran does not support them. A protocol that never sends IP fragments avoids the question.

**ICMP errors.** A router on the path reports "packet too big" to the VIP. The outer header comes from that router, so ECMP hashes it to an arbitrary balancer or server, and the sender that must reduce its packet size never hears of it. RFC 7690 describes the problem for IPv6. A balancer should look at the packet quoted **inside** the error and hash that. IPVS does so. Linux multipath routing also uses the inner addresses with its default layer 3 policy, but with `fib_multipath_hash_policy` set to 1 it hashes only the outer header (`fib_multipath_hash()` in `net/ipv4/route.c`). The durable answer is a transport that finds the path MTU with its own probes. See [[09 - ICMP, Path MTU and Fragmentation]].

## Worked examples

> [!info] How these examples were made
> All numbers are illustrative. Packets were built offline with scapy, using documentation addresses, and never sent. Table simulations used a short Python program with a keyed BLAKE2 hash. The QUIC-LB vector comes from Appendix B.2 of draft version 22 and was decoded with OpenSSL.

### Example 1: one SYN in three delivery modes

A client at 203.0.113.7, port 62001, opens a connection to the VIP 198.51.100.80, port 443. The balancer is 192.0.2.5, the backend 192.0.2.21. The packet is a 44-byte SYN: 20 bytes of IPv4 header, 20 of TCP header and 4 for the MSS option.

| | Arrives at balancer | NAT, port 8443 | Direct routing | IP-in-IP |
|---|---|---|---|---|
| Outer IP header | None | None | None | 192.0.2.5 to 192.0.2.21, protocol 4 |
| Destination IP | 198.51.100.80 | 192.0.2.21 | 198.51.100.80 | 198.51.100.80 (inner) |
| Destination port | 443 | 8443 | 443 | 443 |
| TTL | 57 | 56 | 56 | 56 (inner) |
| IPv4 header checksum | `1b40` | `84ae` | `1c40` | `1c40` (inner) |
| TCP checksum | `3ed5` | `8803` | `3ed5` | `3ed5` |
| Length | 44 | 44 | 44 | 64 |
| Ethernet destination | Balancer | Next hop to backend | Backend | Next hop to backend |

IPVS decrements the TTL in all three modes when it forwards to another host (`decrement_ttl()` in `ip_vs_xmit.c`).

The TCP checksum covers the destination address and port, so only NAT must change it. The balancer does not need to read the payload. It corrects the old value (RFC 1624), adding in ones' complement arithmetic, where a carry out of the top is added back at the bottom:

```text
destination: c633 6450 -> c000 0215     port: 01bb -> 20fb
start:       ~3ed5                      = c12a
subtract old by adding complements:
             c12a + 39cc                = faf6
             faf6 + 9baf = 196a5        -> 96a6
             96a6 + fe44 = 194ea        -> 94eb
add new:     94eb + c000 = 154eb        -> 54ec
             54ec + 0215                = 5701
             5701 + 20fb                = 77fc
result:      ~77fc                      = 8803
```

**The size budget.** On 1500-byte links with IPv4 inside and outside:

| Encapsulation | Added bytes | Largest inner packet | TCP MSS the backend should advertise |
|---|---|---|---|
| None (DR, NAT) | 0 | 1500 | 1460 |
| IP-in-IP | 20 | 1480 | 1440 |
| GRE, basic header | 24 | 1476 | 1436 |
| GUE, no options | 32 | 1468 | 1428 |

### Example 2: building a Maglev table

This is the example from the paper's Table 1: three backends and seven positions, with the (offset, skip) pairs (3, 4), (0, 2) and (3, 1).

| Backend | Preference order |
|---|---|
| B1 | 3, 0, 4, 1, 5, 2, 6 |
| B2 | 0, 2, 4, 6, 1, 3, 5 |
| B3 | 3, 4, 5, 6, 0, 1, 2 |

Round 1: B1 takes 3. B2 takes 0. B3 wants 3, which is taken, and takes 4. Round 2: B1 wants 0 and 4, both taken, and takes 1. B2 takes 2. B3 takes 5. Round 3: B1 wants 5 and 2, both taken, and takes 6. The table is full.

| Position | 0 | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|---|
| All three | B2 | B1 | B2 | B1 | B3 | B3 | B1 |
| Without B2 | B1 | B1 | B1 | B1 | B3 | B3 | B3 |

Two positions had to change because B2 left. One more changed without need: position 6. That is Maglev's extra disruption.

**At realistic sizes.** Simulation, average over five different removed servers:

| Backends | Table size | Share of all positions that changed | Unavoidable part | Extra, as a share of the remaining servers' positions |
|---|---|---|---|---|
| 10 | 4,093 | 11.0% | 10% | 1.1% |
| 10 | 65,537 | 10.3% | 10% | 0.3% |
| 100 | 4,093 | 3.9% | 1% | 2.9% |
| 100 | 65,537 | 1.5% | 1% | 0.5% |
| 100, hash modulo N | Not used | 99.0% | 1% | 99.0% |

The table size is what buys stability: with 100 servers, going from 4,093 to 65,537 entries reduces the extra movement by a factor of more than five.

**Why two tiers work.** Suppose that one of ten balancers fails while the router uses hash modulo N, so 90% of flows change balancer and lose their table entry. At the same moment one of 100 backends is removed. Among the flows whose own backend is still alive:

```text
Maglev, 65,537 entries:  0.90 x 0.005 = 0.0045   about 0.5% break
hash modulo N:           0.90 x 0.99  = 0.89     about 89% break
```

If the balancer fails when all connections are newer than the last backend change, then the figure with Maglev is zero, because every hash still gives the original answer.

### Example 3: a PROXY v2 header, byte by byte

A proxy accepted the client's TLS connection, negotiated HTTP/2 and now opens a connection to the backend:

```text
0d 0a 0d 0a 00 0d 0a 51 55 49 54 0a    signature, 12 bytes
21                                     version 2, command 1 (PROXY)
11                                     IPv4, stream (TCP)
00 11                                  17 bytes follow
cb 00 71 07                            source 203.0.113.7
c6 33 64 50                            destination 198.51.100.80
f2 31                                  source port 62001
01 bb                                  destination port 443
01 00 02 68 32                         TLV: type 1 (ALPN), length 2, "h2"
```

Check the length: 4 + 4 + 2 + 2 = 12 bytes of addresses, plus 1 + 2 + 2 = 5 bytes of TLV, is 17, or `0x0011`. The whole header is 16 + 17 = 33 bytes. The version 1 line for the same addresses is 48 bytes, needs a text parser and cannot carry the ALPN value.

### Example 4: decoding a QUIC-LB connection ID

The balancer is configured with a 3-byte server ID, a 4-byte nonce and the key from the draft. This destination CID arrives:

```text
07 20 b1 d0 7b 35 9d 3c
```

1. The first byte is `0x07`, in bits `000 00111`. Configuration 0, and 7 more bytes follow. 3 + 4 = 7, as configured.
2. The two fields are 7 bytes, not 16, so the multi-pass method applies. The 14 hexadecimal digits are split into halves of 7: `20b1d07` and `b359d3c`.
3. Each pass encrypts one half with AES and combines the result with the other half by exclusive OR. Undoing passes 4, 3, 2 and 1 changes the halves in turn:

```text
start           20b1d07  b359d3c
undo pass 4     80b9e85  b359d3c
undo pass 3     80b9e85  c06dadc
undo pass 2     ed793ae  c06dadc
undo pass 1     ed793ae  e080dbf
```

4. Joined: `ed793a` `ee080dbf`. The server ID is `ed793a`. The rest is the nonce.

After three passes, the left half already contained the complete server ID, so the balancer could have stopped there. This is why the draft speaks of "at least three" passes for decryption. The balancer spent three AES operations and one table lookup, and stored nothing.

Compare Katran's own CID format, version 2: the top two bits of the first byte are the version, and bytes 2 to 4 are the server ID in clear. The CID `80 00 01 2c ...` goes to server 0x00012c = 300. This is cheaper, and visible to everyone on the path.

### Example 5: how large does the table get?

A balancer accepts 50,000 new connections per second. A connection is active for 30 seconds. With DSR, the balancer then keeps it for another 120 seconds in FIN_WAIT:

```text
entries = 50,000 x (30 + 120) = 7,500,000
```

80% of the entries belong to connections that have already ended. Now add a flood of 1,000,000 forged SYNs per second. IPVS keeps SYN_RECV entries for 60 seconds, which would mean 60 million more. In an LRU table with 8 million entries, the flood replaces everything within about 8 seconds, unless insertion is limited as in Katran.

### Example 6: how fast is a dead server noticed?

A server refuses connections from time T. Checks run every 2 seconds, and three failures are needed. In the best case it dies just before a check: failures at 0, 2 and 4 seconds, so it is removed after 4 seconds. In the worst case it dies just after a check: failures at 2, 4 and 6 seconds.

With 1000 requests per second over 10 servers, 100 per second go to the dead one. That is 400 to 600 failed requests, unless the proxy retries the connection elsewhere. For a refused connection this is always safe, because the request was never sent. Checking more often helps little. Retrying safely helps a lot.

## Design lessons

**1. Put a routing token in every packet, at a fixed place, outside the encryption.** The decision is whether a device without keys or state can route any single packet. The cost is a few bytes per packet and a field that you can never move. The evidence is the contrast between two generations. TCP balancers need tables, hashing and second-chance tricks, and Katran added its own server ID in a TCP option. QUIC reserved the destination connection ID and guaranteed its position in all versions (RFC 8999, section 5).

**2. Let the receiver choose the token.** The server's operator owns the balancer, so the server knows what the balancer needs. The trade-off is that the first packet cannot carry a server-chosen token, so your design needs a second routing method for it. Use something that is stable during the handshake, as QUIC does with the 4-tuple, and keep the handshake short.

**3. Keep identity separate from address.** If the 4-tuple is the connection's name, then every NAT rebinding, network change and address rewrite can end it. The trade-off is that a separate identifier lets observers follow a user across networks, unless it changes too. QUIC pays for this with a supply of fresh CIDs per connection, and the QUIC-LB draft with encryption of the server ID.

**4. Make "I do not know this connection" a safe message.** Every balanced protocol will deliver packets to the wrong server sometimes. TCP answers with a reset and breaks a healthy connection. QUIC's stateless reset is authenticated, but still has the oracle problem (RFC 9000, section 21.11). Decide which of three answers yours gives: stay silent (slow failure), refuse (fast failure, open to abuse), or pass the packet on (GLB's second chance, which costs a hop).

**5. Define a polite way to leave.** Without a drain message, maintenance means waiting without limit or cutting. `GOAWAY` states which work was accepted, so the client knows exactly what it may repeat (RFC 9113, section 6.8). The cost is one message type and the care to send it twice. A protocol for long-lived connections that lacks this will be operated badly, whatever its other merits.

**6. Say which messages may be repeated.** Middle devices will retry. HTTP gives them a rule through method semantics (RFC 9110, section 9.2.2), and implementations still offer settings that ignore it. An explicit mark in the message, or an identifier with which the receiver can detect duplicates, is stronger than a convention.

**7. Assume that somebody must pass on the client's address.** Proxies will exist, and without a standard field each will invent one. That happened to HTTP: `X-Forwarded-For` came first, and the standard from 2014 has not replaced it. Provide a field for it early, and define who may write it. Remember the privacy side as well: RFC 7239 says that the field should be off by default (section 4).

**8. Make a wrong configuration fail at once.** The PROXY v2 signature was chosen so that other protocols reject it immediately, and its authors tested this against many servers. The cost was 12 constant bytes per connection. If two versions or modes of your protocol can be confused, make the first bytes incompatible on purpose, and do not guess.

**9. Leave room to rotate everything.** Three bits in the QUIC-LB connection ID allow keys and layouts to change while connections stay open. Any token that lives as long as a connection needs a generation number, or its first format will be its last.

**10. State how many connections a client should use.** An L4 balancer can only spread connections. If your protocol encourages one connection for everything, as HTTP/2 does, its users need L7 balancing, or clients that open connections to several servers. Say in the specification how many connections a client should open and when it should replace them.

**11. Never let strangers size your state.** Connection tables under a SYN flood are the standard example. Prefer a design that still works, slightly worse, when the table is full or empty. Maglev's hash and Katran's LRU table with a rate limit both do that.

**12. Do not fragment, and do not depend on ICMP.** Neither fragments nor ICMP errors carry your flow key where a balancer looks. Fit into one packet, leave room for an outer header, and probe the path MTU from the endpoint.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Some connections reset whenever a server is added or removed | Stateless hash balancing directly to servers, or a balancer change at the same moment | Connection table plus consistent hash; leave time between changes to backends and balancers |
| Connections through one server hang after it is removed from IPVS | Packets for a missing server are dropped silently by default | Set weight 0 and wait before removal; consider `expire_nodest_conn` |
| The SYN reaches the server, but the client never sees an answer | DSR without the VIP on the server, or NAT mode with a return route that avoids the balancer | Configure the VIP on loopback; for NAT, route replies through the balancer |
| Traffic to the VIP suddenly goes to one server only | That server answers ARP for the VIP | `arp_ignore` = 1 and `arp_announce` = 2 on every DSR backend |
| Tunnelled packets arrive but the socket gets nothing | Reverse path filter drops the unwrapped packet on the tunnel interface | Adjust `rp_filter` for that interface, see [[10 - IP Forwarding and Route Lookup]] |
| Small requests work, large uploads stall | The outer header exceeds the MTU, and the ICMP error is lost or hashed elsewhere | Smaller advertised MSS, or a larger internal MTU |
| One backend is far busier than the others with HTTP/2 or gRPC | L4 balancing of a few long connections | Balance per request at L7, or limit connection lifetime |
| One backend is far busier than the others with source hashing | Many users share one NAT address | Add the source port to the hash |
| All servers leave the pool at once | The health check tests a shared dependency | Check the server itself; set a panic threshold |
| A restarted server fails again under load | It gets full or extra traffic while cold | Slow start; two random choices instead of strict least connections |
| QUIC users stall when they change network | Balancing by 4-tuple only | Route by connection ID, or `preferred_address`; at least set `disable_active_migration` |
| The backend logs show only the proxy's address | Client address not passed on | PROXY protocol or `Forwarded`, accepted from known proxies only |
| Every request to a backend fails with a protocol error | One side sends the PROXY header and the other does not expect it | Change both sides together; use a separate port during migration |
| Duplicate orders or payments during an incident | A proxy retried non-idempotent requests | Limit retries to safe methods or to connection failures |
| A small fault grows into an outage | Retries at several tiers multiply | Retry at one tier only, with a budget |

## Debugging

### Find the layer first

1. **Is it one backend or all?** Send requests that name the backend in the answer, or compare the error rate per backend. One bad server behind a balancer with N servers shows up as failures in 1/N of the connections.
2. **Is it one balancer or all?** Repeat a test with a **fixed** source port and it takes the same path every time. Vary the port, and it samples the paths.
3. **Where does the packet stop?** Capture on the balancer and on the backend. With DSR, expect only half of the conversation on the balancer. That is normal, not a fault.

### Where to look on Linux

| Question | Command or file |
|---|---|
| IPVS services, servers, weights, active connections | `ipvsadm -L -n` or `/proc/net/ip_vs` |
| Which backend one connection uses, and its state | `ipvsadm -L -n -c` or `/proc/net/ip_vs_conn` |
| Traffic and rates per server | `ipvsadm -L -n --stats` and `--rate` |
| Current IPVS timeouts | `ipvsadm -L --timeout` |
| Is the VIP local, and on which interface? | `ip address show`, `ip route get 198.51.100.80` |
| Does a server answer ARP for the VIP? | Capture ARP on the server's segment |
| Is a packet dropped by the reverse path filter? | `nstat -az TcpExtIPReversePathFilter` |
| Is it a tunnelled packet, and what is inside? | `tcpdump -n -i eth0 'ip proto 4'` for IP-in-IP |

For HTTP, read the response fields: `Via`, `Proxy-Status`, `Cache-Status` and any request identifier. A status such as 502 or 504 says that some gateway had trouble with the next hop (RFC 9110, sections 15.6.3 and 15.6.5), but not which one. `Proxy-Status` was made to answer that, with error types such as `connection_refused` and `connection_timeout`.

For Katran, the counters to watch are LRU misses for TCP packets that are not a SYN. Its source explains them: either the table is too small, or another balancer has restarted and its flows have moved.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for the reader |
|---|---|---|---|
| Automatic retries | RFC 9110 section 9.2.2: a proxy MUST NOT automatically retry non-idempotent requests | HAProxy 3.5 by default retries only when the request could not be sent. If `retry-on` lists response failures, the manual makes the operator responsible and offers `disable-l7-retry` to exclude POST | Enabling broad retries can repeat a payment. Exclude unsafe methods explicitly |
| Server identity in QUIC connection IDs | RFC 9000 section 5.1: CIDs MUST NOT contain information that lets an external observer correlate them | Katran's CID formats carry the server ID unencrypted (`parse_quic()` in `katran/lib/bpf/pckt_parsing.h`) | Observers can narrow down which addresses belong to one client. Encrypt the server ID if migration privacy matters |
| TCP option for the server ID | IANA lists kinds 175 to 252 as Reserved; 253 and 254 are for experiments | Katran's optional feature uses kind `0xB7` (183), described in its source as an arbitrarily picked unused value | Safe only inside one operator's network. A later assignment would collide |
| `Via` | RFC 9110 section 7.6.3: an HTTP-to-HTTP gateway MUST send `Via` in each request it forwards inward | Envoy v1.40.2 adds none unless its `via` option is set | You cannot rely on `Via` to find loops or count proxies |
| Client address field | RFC 7239 defines `Forwarded` | Envoy's documentation calls `x-forwarded-for` a standard proxy header. HAProxy supports both (`option forwarded`, `option forwardfor`) | Expect `X-Forwarded-For` in practice and fix one meaning for it inside your network |
| Packets for a connection whose server is gone | RFC 9293 section 3.5.2: a host without the connection answers with a reset | IPVS, which is not the endpoint, drops them silently by default (`expire_nodest_conn` = 0) | Clients wait for a timeout instead of failing fast |

> [!warning] Two of these can cause harm
> Broad retries can repeat an action such as an order. A readable server ID in connection IDs weakens the privacy that connection migration was designed to give.

## Checklist

- [ ] You know for each tier whether it forwards connections or ends them.
- [ ] All balancers of one tier compute the same choice from the same packet, and share the same backend list.
- [ ] The hash table has at least 100 entries per backend.
- [ ] Planned balancer changes wait until most connections from before the last backend change have ended.
- [ ] The connection table has a limit, and you know what happens when it is full.
- [ ] Idle timeouts at the balancer are longer than the application's keepalive interval.
- [ ] DSR backends hold the VIP, do not answer ARP for it, and have room for the outer header.
- [ ] Health checks follow the real path to the VIP and cannot remove all servers at once.
- [ ] Draining has a time limit, and the application protocol can ask clients to leave.
- [ ] Retries are limited to repeatable requests, happen at one tier, and have a budget.
- [ ] `PROXY`, `Forwarded` and `X-Forwarded-For` are accepted only from known proxies.
- [ ] QUIC is routed by connection ID, or migration is disabled on purpose.
- [ ] A new protocol: any packet after the first can be routed without keys, state or the source address.

## Try it yourself

Use network namespaces on one Linux machine, with one namespace as client, one as balancer and several as servers.

1. **Watch direct server return.** Build an IPVS service in direct routing mode with two servers. Goal: capture in all namespaces at once and explain why the balancer never sees a SYN-ACK. Then remove the ARP settings on one server and observe what changes.
2. **Measure disruption.** Write a short program that builds a Maglev table and a modulo table for the same servers. Remove one server and count the changed positions. Vary the table size and compare with Example 2.
3. **Lie about your address.** Run a proxy that adds `X-Forwarded-For` in front of a small web server that logs it. Send your own forged value. Observe where it ends up in the list, and decide which position your application should trust.
4. **Drain politely.** Keep one long download running through a proxy while you set its server to drain. Observe what happens to that download, to new requests, and to an idle keep-alive connection.

## Sources

All RFCs were checked against the RFC index for current status. Linux statements refer to v7.4.

**Standards and other RFCs**
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport (sections 5.1, 5.2.3, 9.6, 21.11). RFC 8999, Version-Independent Properties of QUIC (updated by RFC 9368).
- RFC 9110, HTTP Semantics. RFC 9111, HTTP Caching. RFC 9112, HTTP/1.1. RFC 9113, HTTP/2. RFC 9114, HTTP/3.
- RFC 7239, Forwarded HTTP Extension. RFC 9209, The Proxy-Status HTTP Response Header Field. RFC 9211, The Cache-Status HTTP Response Header Field. RFC 8586, Loop Detection in Content Delivery Networks (CDNs). RFC 9440, Client-Cert HTTP Header Field.
- RFC 8470, Using Early Data in HTTP. RFC 9849, TLS Encrypted Client Hello. RFC 9298, Proxying UDP in HTTP. RFC 1928, SOCKS Protocol Version 5.
- RFC 9293, Transmission Control Protocol (TCP). RFC 1624, Computation of the Internet Checksum via Incremental Update.
- RFC 2992, Analysis of an Equal-Cost Multi-Path Algorithm. RFC 7098, Using the IPv6 Flow Label for Load Balancing in Server Farms. RFC 7690, Close Encounters of the ICMP Type 2 Kind.
- RFC 7094, Architectural Considerations of IP Anycast. RFC 1546, Host Anycasting Service (1993, for history).

**Drafts (not standards)**
- draft-ietf-quic-load-balancers-22, QUIC-LB: Generating Routable QUIC Connection IDs, 23 October 2026.

**Registries**
- IANA, TCP Option Kind Numbers, read 2026-12-24.

**Project documentation and source**
- Linux v7.4: `Documentation/networking/ipvs-sysctl.rst`, `Documentation/networking/ip-sysctl.rst`, `net/netfilter/ipvs/` (`ip_vs_core.c`, `ip_vs_mh.c`, `ip_vs_xmit.c`, `ip_vs_proto_tcp.c`, `ip_vs_proto_udp.c`, `ip_vs_sync.c`, `ip_vs_twos.c`, `Kconfig`), `net/ipv4/route.c`.
- `ipvsadm(8)` and source, version 1.31, from the kernel.org repository.
- The PROXY protocol, versions 1 and 2, and the HAProxy configuration and management manuals: the GitHub repository `haproxy/haproxy` at tag v3.5.0, folder `doc`.
- Envoy documentation and API definitions: the GitHub repository `envoyproxy/envoy` at tag v1.40.2.
- Katran: the GitHub repository `facebookincubator/katran`, which has no release tags, at commit 31209a39 of 23 December 2026.
- GLB Director: the GitHub repository `github/glb-director`, folder `docs/development`, at commit 56e5efad of 6 October 2026.

**Papers (design history and measurements)**
- Eisenbud and others, "Maglev: A Fast and Reliable Software Network Load Balancer", USENIX NSDI 2016.

## Self-check questions

1. A client sends 50 requests on one HTTP/2 connection. How many backends can an L4 balancer use for them, and how many can an L7 balancer use?
2. Why must a DSR backend hold the VIP, and why must it not answer ARP for it?
3. Under which condition does a flow break in a design with connection tables and Maglev hashing, although its server is healthy?
4. Maglev moves slightly more flows than ring hashing when a server leaves. Why did its authors accept that?
5. A web server receives `X-Forwarded-For: 192.0.2.99, 203.0.113.7` through one trusted proxy. Which address should it use, and why?
6. Why can a QUIC balancer not route a client's first packet by connection ID?
7. Why does the QUIC-LB draft encrypt the server ID, when the balancer could read it faster in clear?
8. You want to take a server out of service without errors. What must happen at L4, and what does only the application protocol make possible?

> [!success]- Answers
> 1. L4: one, because it places connections. L7: up to 50, because it places requests.
> 2. The packet still has the VIP as its destination address, so the server accepts it only if the address is local, and the answer must have the VIP as its source. If the server answered ARP, neighbours would send VIP traffic straight to it and bypass the balancer.
> 3. The flow reaches a balancer without an entry for it, **and** its hash position points to a different server than when it began. The backend change may have happened long before the balancer change.
> 4. Even load matters more to them, because uneven load means buying spare servers. The extra movement usually does no harm, because connection tables cover it.
> 5. 203.0.113.7. The trusted proxy wrote the last entry, from the connection it saw. Everything to the left came from the client and may be invented.
> 6. The client invented that ID itself. It has not yet received one from the server.
> 7. RFC 9000 forbids connection IDs that let observers correlate them. A clear server ID would help to link a client's old and new address after it changes network.
> 8. At L4: stop new flows, keep existing entries. Only the application protocol can ask clients to finish and reconnect, for example with `GOAWAY`. Otherwise long connections last until they end or are cut.

**Next:** [[34 - Datacenter Networks]]
