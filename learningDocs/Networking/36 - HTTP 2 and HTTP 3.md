#networking #l7

# HTTP 2 and HTTP 3

> [!abstract] What you will learn
> - How HTTP/2 turns one TCP connection into many independent request streams, and what each frame type is for.
> - How HPACK and QPACK shrink headers, and why the second one had to exist.
> - Why HTTP/2 still stalls when a TCP segment is lost, and how HTTP/3 over QUIC limits the stall to the streams that lost data.
> - What moved from HTTP into the transport between the two versions, and what that says about layering.
> - How priorities work today, and what happened to server push.
> - How clients discover HTTP/3 through Alt-Svc and HTTPS DNS records.
> - How extended CONNECT, HTTP Datagrams, MASQUE and WebTransport turn HTTP into a carrier for other protocols, with the status of each.
> - Which attack classes HTTP/2 exposed, and the design mistakes behind them.

## Summary

HTTP has one set of semantics (methods, status codes, fields) and three common ways to put it on the wire. [[35 - HTTP Semantics and HTTP 1.1]] covers the semantics and the text format of HTTP/1.1. This file covers the two binary versions.

**HTTP/2** (RFC 9113, which replaced RFC 7540) keeps TCP and TLS. It cuts requests and responses into small binary **frames**, gives each request its own numbered **stream**, and mixes frames of many streams on one connection. It also compresses headers. This fixes the main HTTP/1.1 problem: a connection could carry only one response at a time. It does not fix the problem one layer down. TCP delivers bytes in order, so one lost segment holds back every stream.

**HTTP/3** (RFC 9114) keeps the same idea of requests on streams but runs over QUIC, a transport over UDP that knows about streams. Loss on one stream does not block the others. Most of HTTP/2's machinery (stream numbers, flow control, resets, pings) disappears from HTTP because QUIC provides it.

Three points matter most for a protocol designer:

1. **Multiplexing belongs in the layer that repairs loss.** HTTP/2 put it one layer too high, and no amount of tuning removes the result.
2. **Shared state across streams brings ordering back.** Header compression is the example. HPACK needs total order, so HTTP/3 could not use it unchanged.
3. **Every cheap request for work needs a limit.** The well-known HTTP/2 attacks are almost all cases where a few bytes from one side cost the other side much more, and where the counter meant to limit it counted the wrong thing.

## What each version fixed

| Question | HTTP/1.1 | HTTP/2 | HTTP/3 |
|---|---|---|---|
| Specification | RFC 9112 | RFC 9113 | RFC 9114 |
| Runs on | TCP, usually with TLS | TCP, in practice with TLS 1.2 or later | QUIC version 1, which includes TLS 1.3 |
| Message format | Text lines | Binary frames, 9-byte header | Binary frames, variable-length header |
| Parallel requests | Several connections | Streams inside HTTP | QUIC streams |
| Header compression | None | HPACK (RFC 7541) | QPACK (RFC 9204) |
| One lost packet blocks | That connection | All streams | Streams with data in that packet, plus streams waiting for QPACK state |
| ALPN name | `http/1.1` | `h2` | `h3` |

ALPN (Application-Layer Protocol Negotiation) is a TLS extension in which the client lists the protocols it can speak and the server picks one.

Opening several HTTP/1.1 connections has a cost: TCP does not share congestion control between connections, so a page with many connections competes with itself (RFC 9114, section 1.1). One multiplexed connection has a single congestion controller and pays for one handshake.

## Starting an HTTP/2 connection

For `https` URIs the client offers `h2` in ALPN. For cleartext, the only method still specified is **prior knowledge**: the client already knows the server speaks HTTP/2 and starts directly. The older `Upgrade: h2c` method was never widely deployed and is deprecated (RFC 9113, section 3.1).

After TLS, both sides send a **connection preface** (section 3.4):

- The client sends 24 fixed bytes, `PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`, followed by a SETTINGS frame.
- The server sends a SETTINGS frame as its first frame.

The odd-looking string is chosen so that most HTTP/1.x servers fail to parse it and stop, instead of misreading later bytes. The client may send requests at once, without waiting for the server's SETTINGS.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: TCP and TLS 1.3 handshake, ALPN offers h2
  S->>C: TLS handshake, ALPN selects h2
  C->>S: Preface, SETTINGS, WINDOW_UPDATE
  C->>S: HEADERS stream 1 (END_STREAM)
  C->>S: HEADERS stream 3 (END_STREAM)
  S->>C: SETTINGS, SETTINGS ACK
  C->>S: SETTINGS ACK
  S->>C: HEADERS stream 3
  S->>C: HEADERS stream 1
  S->>C: DATA stream 1, DATA stream 3, DATA stream 1
  S->>C: DATA stream 3 (END_STREAM)
  S->>C: DATA stream 1 (END_STREAM)
```

## HTTP/2 frames

Every frame starts with the same 9 bytes (RFC 9113, section 4.1).

| Field | Bits | Meaning |
|---|---|---|
| Length | 24 | Payload length in bytes, not counting these 9. Above 16,384 only if the receiver allowed it |
| Type | 8 | Frame type |
| Flags | 8 | Booleans whose meaning depends on the type |
| Reserved | 1 | Sent as 0, ignored on receipt |
| Stream Identifier | 31 | Stream the frame belongs to, 0 for the whole connection |

| Type | Code | Purpose | Flow controlled |
|---|---|---|---|
| DATA | 0x00 | Message content | Yes |
| HEADERS | 0x01 | Opens a stream, carries headers or trailers | No |
| PRIORITY | 0x02 | Deprecated priority signal | No |
| RST_STREAM | 0x03 | Ends one stream at once, with an error code | No |
| SETTINGS | 0x04 | Connection parameters, and their acknowledgement | No |
| PUSH_PROMISE | 0x05 | Announces a pushed response | No |
| PING | 0x06 | Liveness and round-trip time, 8 bytes echoed back | No |
| GOAWAY | 0x07 | Starts shutdown, names the last stream processed | No |
| WINDOW_UPDATE | 0x08 | Grants more flow-control credit | No |
| CONTINUATION | 0x09 | Rest of a header block that did not fit | No |

Extensions have added ALTSVC (0x0a, RFC 7838), ORIGIN (0x0c, RFC 8336) and PRIORITY_UPDATE (0x10, RFC 9218). These are all the entries in the IANA registry (read 2026-12-24).

Two rules make extension possible. A receiver MUST ignore frame types and settings it does not know. An extension that changes the meaning of something existing MUST be negotiated first, for example with a setting (section 5.5).

### Header blocks are atomic

The HEADERS frame and its CONTINUATION frames must be sent back to back. No other frame, from any stream, may appear between them (section 4.3). The reason is compression: the block changes shared decoder state, so it is treated as one unit. The cost is that one large header block blocks the whole connection. HTTP/3 dropped CONTINUATION and allows one frame of any length.

### Requests as fields

HTTP/2 has no request line. The method, target and status become **pseudo-header fields**, whose names start with a colon: `:method`, `:scheme`, `:authority` and `:path` in requests, `:status` in responses. They come before all normal fields. Field names are lowercase. `Connection`, `Transfer-Encoding` and similar connection-specific fields are forbidden, because framing now does their job.

Those rules are strict for a security reason. A gateway that converts HTTP/2 to HTTP/1.1 writes field values into a text protocol where line breaks have meaning. Section 8.2.1 therefore makes a receiver reject values with NUL, CR or LF, and names with uppercase letters, spaces or colons. Skipping the check enables request smuggling, where two parsers disagree on where a request ends. See [[35 - HTTP Semantics and HTTP 1.1]].

## Streams and multiplexing

A stream is an independent, two-way sequence of frames. One request and its response use exactly one stream.

- Client streams have odd numbers, server streams even numbers.
- A new number must be higher than all earlier ones from that side. Numbers are never reused.
- With 31-bit identifiers, a client has 2^30 streams per connection. After that it needs a new connection.

| State | Meaning |
|---|---|
| idle | Not used yet |
| reserved | Promised by PUSH_PROMISE, response not started |
| open | Both sides may send |
| half-closed | One side has sent END_STREAM, for example a client that has finished its request |
| closed | Both sides are done, or either side sent RST_STREAM |

A plain GET goes from idle to half-closed in one frame, because its HEADERS frame carries END_STREAM.

`SETTINGS_MAX_CONCURRENT_STREAMS` limits how many streams may be open or half-closed at once. RFC 9113 recommends no less than 100 (section 6.5.2). There is no limit until the peer states one. The limit counts **active** streams, which turned out to be its weakness: see "Attack classes" below.

### Errors have two sizes

A **stream error** ends one stream with RST_STREAM. A **connection error** ends everything with GOAWAY and a TCP close. Anything that damages shared state is a connection error. A header block that cannot be decompressed is the clearest case: after it, no later header can be trusted.

Even a reset stream leaves work behind. Late HEADERS frames must still be decoded to keep the compression state right, and late DATA frames still count against the connection window (section 5.1).

### Closing without losing requests

When a server closes a connection, a client cannot normally tell whether its last request was processed. Retrying a payment could charge twice. HTTP/2 answers this in two ways (section 8.7):

- **GOAWAY** carries the highest stream number that was or might be processed. Requests above it are safe to retry, whatever their method.
- **RST_STREAM with REFUSED_STREAM** says that this request was not processed at all.

For a clean shutdown, a server first sends GOAWAY with the highest possible number (2^31-1), waits at least one round trip for requests in flight, then sends a second GOAWAY with the real number (section 6.8).

## Flow control in HTTP/2

One TCP connection now carries many streams, and one slow reader must not fill the receiver's memory. HTTP/2 uses credit, at two levels: one window per stream and one for the connection.

- A window is the number of DATA payload bytes the sender may still send. Frame headers do not count, padding does.
- Both windows start at 65,535 bytes.
- Sending DATA reduces both. The receiver restores them with WINDOW_UPDATE, one frame per level.
- `SETTINGS_INITIAL_WINDOW_SIZE` changes stream windows only. The connection window grows only through WINDOW_UPDATE on stream 0.
- The maximum is 2^31-1 bytes.
- The window can become negative when a receiver lowers the initial size after data was sent. The sender then waits.

Only DATA is controlled. If control frames could be blocked, a WINDOW_UPDATE might be stuck behind the very data it should release. For the same reason an endpoint must keep reading from TCP even when a stream's application does not read (section 5.2.2).

> [!warning] The default window is small
> 65,535 bytes per round trip is about 5 Mbit/s at 100 ms, whatever the link speed. The receiver must raise both the stream window and the connection window. Raising only one changes nothing. The arithmetic is in the worked examples.

Flow control is hop by hop. A proxy has one set of windows on each side, and it passes pressure back only by not reading (section 6.9).

## SETTINGS

Settings are not a negotiation. Each side states what **it** will accept, and the two directions may differ (section 6.5). Each setting is a 16-bit identifier and a 32-bit value.

| Setting | Code | Initial value | Meaning |
|---|---|---|---|
| HEADER_TABLE_SIZE | 0x01 | 4,096 | Largest HPACK table the sender will keep for decoding |
| ENABLE_PUSH | 0x02 | 1 | Whether the client accepts server push |
| MAX_CONCURRENT_STREAMS | 0x03 | unlimited | Streams the peer may have active |
| INITIAL_WINDOW_SIZE | 0x04 | 65,535 | Starting window for each stream |
| MAX_FRAME_SIZE | 0x05 | 16,384 | Largest frame payload accepted, up to 16,777,215 |
| MAX_HEADER_LIST_SIZE | 0x06 | unlimited | Advisory limit on uncompressed header size |
| ENABLE_CONNECT_PROTOCOL | 0x08 | 0 | Extended CONNECT is allowed (RFC 8441) |
| NO_RFC7540_PRIORITIES | 0x09 | 0 | The old priority scheme is not used (RFC 9218) |

HTTP/2 settings can change during a connection, so each SETTINGS frame is acknowledged. Between sending and acknowledgement, the sender does not know which values the peer is using. HTTP/3 removed that whole problem by allowing SETTINGS only once.

> [!warning] Legal frames that some implementations refuse
> Repeating a setting inside one SETTINGS frame, or splitting a header block into many CONTINUATION frames, is allowed by the RFC but closes the connection on some stacks. See "Where standards and implementations differ" under Debugging.

## HPACK: compressing headers

Requests to one site repeat the same fields: host, user agent, cookies. HPACK (RFC 7541) sends each repeated field as a small number.

- The **static table** has 61 common entries, fixed in the RFC. For example, 2 means `:method: GET`.
- The **dynamic table** holds fields already sent on this connection, newest first, starting at index 62. The oldest are evicted when it is full.
- An entry costs its name length plus value length plus 32 bytes. The 32 estimates bookkeeping overhead.
- Strings can be packed with a fixed Huffman code (short bit patterns for common characters).

| First bits | Representation | Changes the dynamic table |
|---|---|---|
| `1` | Indexed field, name and value from a table | No |
| `01` | Literal value, added to the table | Yes |
| `001` | Dynamic table size update | Yes |
| `0001` | Literal, never to be indexed by any hop | No |
| `0000` | Literal, not indexed here | No |

Integers use a **prefix code**: a value that fits in the remaining bits of the byte takes no extra space. Otherwise those bits are all ones and the rest follows in 7-bit groups.

### Why not just use gzip

SPDY, the experimental predecessor of HTTP/2, compressed headers with DEFLATE. The CRIME attack showed that this leaks secrets: if an attacker can add text to a request and see its encrypted length, a shorter result means the guess matched part of a secret, one character at a time. HPACK only matches **whole fields**, so an attacker must guess a complete value at once (RFC 7541, section 7.1). Values with few possibilities stay at risk. For those, the never-indexed form tells every later hop to leave the field alone. [[38 - Serialization and Wire Formats]] covers compression side channels in general.

### The price: total order

Decoding a header block changes the table that the next block depends on. Both sides must process all blocks in exactly the same order. TCP gives that order for free. QUIC does not, and that is why QPACK exists.

## Head-of-line blocking in TCP

Head-of-line blocking means that items wait behind an earlier item that they do not depend on. HTTP/2 removed it between HTTP messages and left it in the transport.

TCP numbers bytes, not streams. When a segment is missing, the kernel holds everything after it, even if those bytes belong to complete responses on other streams. The application sees nothing until the retransmission arrives, at least one round trip later. RFC 9114 (section 1.1) states the result: a lost or reordered packet stalls **all** active transactions. With HTTP/1.1 on, say, six connections, the same loss would stall one of the six.

The effect depends on loss and round-trip time. On a clean datacenter path it hardly matters. On a lossy mobile path it does. The mechanics of TCP recovery are in [[24 - TCP Reliability and Flow Control]].

## HTTP/3: the same semantics on QUIC

QUIC gives HTTP/3 streams, per-stream reliability, flow control, encryption and connection migration. See [[27 - QUIC]] for the transport itself. HTTP/3 is what remains when all of that is taken out of HTTP/2.

| Job | HTTP/2 | HTTP/3 |
|---|---|---|
| Stream number | In every frame | In QUIC, not in HTTP frames |
| End of message | END_STREAM flag | End of the QUIC stream |
| Cancel a request | RST_STREAM | QUIC reset and stop-sending |
| Flow control | WINDOW_UPDATE, DATA only | QUIC, all frames |
| Limit on streams | Concurrent, by setting | Cumulative, by QUIC MAX_STREAMS |
| Liveness | PING | QUIC PING |
| Large headers | CONTINUATION | One HEADERS frame of any length |
| Settings | Any time, acknowledged | Once, first frame, never changed |
| Header compression | HPACK | QPACK on two extra streams |
| Priority signal | Header and PRIORITY_UPDATE | The same |

### Streams in HTTP/3

Requests use client-initiated bidirectional streams, one each: 0, 4, 8 and so on. The two low bits of a QUIC stream number say who opened it and whether it is two-way.

Other jobs use **unidirectional** streams. The first bytes give the stream type.

| Type | Stream | Rule |
|---|---|---|
| 0x00 | Control | Exactly one per side, starts with SETTINGS, must never close |
| 0x01 | Push | Server only |
| 0x02 | QPACK encoder | At most one per side |
| 0x03 | QPACK decoder | At most one per side |
| 0x1f * N + 0x21 | Reserved | Sent to check that the peer ignores unknown types |

Each side must let the peer open at least three unidirectional streams, and should give each at least 1,024 bytes of credit (RFC 9114, section 6.2). Otherwise the connection can stall before the first request.

### Frames in HTTP/3

A frame is a type, a length and a payload. Type and length are QUIC variable-length integers: the two top bits of the first byte give the total size (1, 2, 4 or 8 bytes). There are no flags and no stream number.

| Frame | Type | Allowed on |
|---|---|---|
| DATA | 0x00 | Request, push |
| HEADERS | 0x01 | Request, push |
| CANCEL_PUSH | 0x03 | Control |
| SETTINGS | 0x04 | Control, first frame only |
| PUSH_PROMISE | 0x05 | Request |
| GOAWAY | 0x07 | Control |
| ORIGIN | 0x0c | Control (RFC 9412) |
| MAX_PUSH_ID | 0x0d | Control |
| PRIORITY_UPDATE | 0xf0700, 0xf0701 | Client control stream (RFC 9218) |

The missing numbers are HTTP/2 frames that no longer exist. They are reserved, and receiving one is a connection error. The HTTP/2 settings 0x02 to 0x05 are treated the same way. This catches code that was ported from HTTP/2 without thought.

The formula 0x1f * N + 0x21 also reserves frame types, settings and error codes. Endpoints should send some of them. It keeps peers honest about ignoring unknown values, a practice called **greasing**. See [[50 - Protocol Design - Principles]].

### Shutdown and errors

GOAWAY works as in HTTP/2 with one difference that is easy to miss. In HTTP/2 the number is the last stream that **was** possibly processed. In HTTP/3 it is the first one that **was not**: that identifier and everything above it is rejected (section 5.2). The error H3_REQUEST_REJECTED plays the role of REFUSED_STREAM.

### Early data

QUIC can carry a request in the client's first packets when the client has connected before (0-RTT). An attacker can record and replay those packets. RFC 9114 requires the protections of RFC 8470: clients must send only requests with safe methods early, and a server that will not risk it answers 425 (Too Early). The client must also keep to the settings it remembers from the last connection. See [[31 - TLS 1.3, Certificates and DTLS]].

## QPACK: compression without total order

QPACK (RFC 9204) keeps HPACK's ideas and splits the state changes from the header blocks.

- All changes to the dynamic table travel on **one** encoder stream, so they have a total order among themselves.
- Header blocks on request streams only **refer** to the table. They never change it.
- Each block starts with a **Required Insert Count**: how many insertions the decoder must have seen before it can decode this block.
- The decoder reports progress on the decoder stream.

```mermaid
sequenceDiagram
  participant E as Encoder (client)
  participant D as Decoder (server)
  E->>D: Encoder stream, insert entries 0 and 1 (packet lost)
  E->>D: Request stream 4, needs 2 insertions
  Note over D: Has 0 insertions, stream 4 is blocked
  E->>D: Request stream 8, needs 0 insertions
  Note over D: Decoded at once
  E->>D: Encoder stream retransmitted
  Note over D: Stream 4 is unblocked
  D->>E: Decoder stream, section acknowledgment for stream 4
```

So a choice appears for every field. Refer to a new entry and save bytes, but risk blocking if its insertion is lost. Or send a literal, which is larger and never blocks. The **decoder** sets the limits, because the decoder pays with memory:

| Setting | Code | Default | Meaning |
|---|---|---|---|
| QPACK_MAX_TABLE_CAPACITY | 0x01 | 0 | Largest dynamic table it will hold |
| MAX_FIELD_SECTION_SIZE | 0x06 | unlimited | Advisory limit on uncompressed header size |
| QPACK_BLOCKED_STREAMS | 0x07 | 0 | Streams that may wait for table updates |
| ENABLE_CONNECT_PROTOCOL | 0x08 | 0 | Extended CONNECT is allowed (RFC 9220) |
| H3_DATAGRAM | 0x33 | 0 | HTTP Datagrams in QUIC DATAGRAM frames (RFC 9297) |

With the defaults, the dynamic table is off and nothing can block. That is a valid and simple way to run. The Go library `quic-go/qpack` at tag v0.6.0 supports only the static table and says so in its README.

An entry cannot be evicted while an unacknowledged block may refer to it. Bookkeeping therefore sits with the encoder, which keeps decoders simple (section 2.1). QPACK also counts its static table from 0, where HPACK counts from 1.

## Priorities today

With one connection, the server decides which response gets the bandwidth. A style sheet that blocks rendering should go before a photo.

RFC 7540 let clients build a tree of dependencies and weights. It was complex, clients used it in different ways, and many servers ignored it. RFC 9113 (section 5.3.1) calls the signalling "not successful" and deprecates it.

The replacement is RFC 9218, the same for HTTP/2 and HTTP/3. It has two parameters:

| Parameter | Values | Default | Meaning |
|---|---|---|---|
| `u` (urgency) | 0 to 7, lower is more urgent | 3 | Order between responses |
| `i` (incremental) | boolean | false | Whether partial data is useful |

The client sends `priority: u=5, i` as a normal header. The header is end to end, so it survives proxies. To change its mind later, the client sends a PRIORITY_UPDATE frame, which is hop by hop. The server should send lower `u` values first. Within one urgency level, it should send non-incremental responses one after another in stream order and share bandwidth between incremental ones (section 10).

A priority is only a suggestion, and it only orders data that has not left yet. If a proxy has already put a megabyte into the socket buffer, an urgent response waits behind it. Keep the unsent buffer small. [[21 - Queues, Scheduling and QoS]] covers the queues below.

## Server push status

Server push lets a server send a response before the client asks. It is still specified in both versions. In practice it is being removed:

- RFC 9113 (section 8.4) says it is difficult to use effectively, because the server has to guess what the client needs and does not know its cache.
- Chrome disabled HTTP/2 push by default in version 106. Its post reports no clear net performance gain, and regressions in many cases (Chrome for Developers, 2022).
- nginx marks `http2_push` obsolete since version 1.25.1 (documentation read 2026-12-24).
- In HTTP/3 a server cannot push at all until the client sends MAX_PUSH_ID.

The usual replacement is **103 Early Hints** (RFC 8297). The server sends the names of useful resources, and the client decides whether to fetch them.

## Finding HTTP/3

An `https` URL does not say whether UDP port 443 is open. A client learns it in one of two ways.

| | Alt-Svc (RFC 7838) | HTTPS DNS record (RFC 9460) |
|---|---|---|
| Carried in | HTTP response header, or ALTSVC frame in HTTP/2 | DNS answer |
| Known | After a first connection over TCP | Before the first connection |
| Lifetime | `ma` parameter, 24 hours by default | DNS TTL |
| Tailored per client | Yes | No |
| Trust | Authenticated by the TLS connection | Untrusted unless DNSSEC is used |

```text
Alt-Svc: h3=":443"; ma=86400

www.example.com.  3600  IN  HTTPS  1 . alpn="h2,h3"
```

In both cases the server at the new location must still present a certificate for the **original** host name. Discovery can point the client elsewhere but cannot change who it is talking to. That is why an unauthenticated DNS hint is acceptable.

Some networks block UDP. Clients should fall back to TCP (RFC 9114, section 3.1), so a site that offers HTTP/3 must keep HTTP/2 or HTTP/1.1 running. [[33 - DNS]] covers the record format.

## One connection for several hosts

A client may reuse a connection for another host name if the server's certificate also covers it (RFC 9113, section 9.1.1). This is often called connection coalescing. It saves handshakes and can surprise operators: with a wildcard certificate, a request for `b.example.com` can arrive on a connection opened for `a.example.com`, at a proxy that chose its backend by SNI (Server Name Indication, the host name in the TLS handshake). The proxy should answer 421 (Misdirected Request), and the client then retries on a separate connection. The ORIGIN frame (RFC 8336, RFC 9412) lets a server list the origins it wants on a connection.

## Carrying other protocols over HTTP

HTTP on port 443 passes most firewalls, and it brings encryption, authentication, proxies and load balancers with it. That makes it an attractive carrier. The pieces below build on each other.

```mermaid
flowchart TD
  A["Extended CONNECT<br/>RFC 8441, RFC 9220"] --> W["WebSocket"]
  A --> M["MASQUE<br/>connect-udp, connect-ip"]
  A --> T["WebTransport<br/>Internet-Drafts"]
  D["HTTP Datagrams and capsules<br/>RFC 9297"] --> M
  D --> T
  Q["QUIC DATAGRAM frame<br/>RFC 9221"] --> D
```

### CONNECT and extended CONNECT

Plain CONNECT asks a proxy to open a TCP connection to a host and port. In HTTP/2 and HTTP/3 it takes one stream, not the whole connection. The other streams continue as normal.

HTTP/1.1 could also switch a connection to another protocol with `Upgrade`. HTTP/2 and HTTP/3 dropped that, because a connection shared by many requests cannot change protocol for one of them. **Extended CONNECT** (RFC 8441 for HTTP/2, RFC 9220 for HTTP/3) fills the gap. The request adds a `:protocol` pseudo-header, such as `websocket`, and keeps `:scheme` and `:path`. The stream then carries that protocol. The client may use it only after the server has sent ENABLE_CONNECT_PROTOCOL = 1. Without that opt-in, an old server would see a malformed request.

### HTTP Datagrams and capsules

RFC 9297 adds two tools for protocols that run inside such a stream.

- An **HTTP Datagram** is a message that belongs to a request and may be lost. Over HTTP/3 it travels in a QUIC DATAGRAM frame and starts with the **Quarter Stream ID**, which is the request's stream number divided by four. Request stream numbers are always multiples of four, so the division saves space without losing anything.
- A **capsule** is a type, a length and a value on the reliable stream. It carries control messages, and also datagrams when QUIC DATAGRAM is not available, for example over HTTP/2.

Datagrams in capsules are delivered reliably and in order. The application keeps working but loses the reason for using datagrams.

> [!warning] A proxy must not hide loss
> A proxy that receives a datagram too large for the next hop SHOULD drop it and not move it into a capsule (RFC 9297, section 3.5). Otherwise path MTU discovery inside the tunnel sees large packets succeed and learns a wrong MTU. See [[11 - ICMP, Path MTU and Fragmentation]].

### MASQUE: proxying UDP, IP and more

MASQUE is the IETF working group that defines proxying over HTTP. Its protocols use a URL template that names the target, extended CONNECT, and HTTP Datagrams.

| Protocol | Carries | Status on 2026-12-24 |
|---|---|---|
| `connect-udp` | UDP payloads to one target | RFC 9298, updated by RFC 9484 and RFC 9931 |
| `connect-ip` | Whole IP packets, enough for a VPN | RFC 9484 |
| `connect-ethernet` | Ethernet frames | draft-ietf-masque-connect-ethernet-18, in the RFC Editor queue |
| Bound UDP | UDP with many peers over one tunnel | draft-ietf-masque-connect-udp-listen-16, in the RFC Editor queue |
| QUIC-aware proxying | Forwarding QUIC packets without wrapping them again | draft-ietf-masque-quic-proxy-10, working group draft |
| `connect-tcp` | TCP, with a URL template like the others (HTTP working group) | draft-ietf-httpbis-connect-tcp-18, in the RFC Editor queue |

A document in the RFC Editor queue has been approved and is waiting for publication. It is still a draft until then.

Tunnelling a transport inside another one has known costs (RFC 9298, section 6). There are two congestion controllers, one inside the other. If the outer connection runs over TCP, there are also two loss recovery loops, and both may resend the same data. For this reason UDP proxying SHOULD run over HTTP/3 with DATAGRAM frames. [[16 - Tunnels and Overlays]] covers tunnels in general.

### WebTransport

WebTransport gives browser code something close to a QUIC connection: many streams in both directions, plus datagrams, under the web security model. WebSocket offers only one ordered stream of messages.

It is **not yet a standard**. The working group documents on 2026-12-24 are draft-ietf-webtrans-overview-14, draft-ietf-webtrans-http3-17 and draft-ietf-webtrans-http2-16, all dated 2 November 2026. The HTTP/3 draft has its own section on telling draft versions apart (section 7.1), so an implementation should say which draft it follows.

In the HTTP/3 draft, a session starts with extended CONNECT and `:protocol` set to `webtransport-h3`. Its streams are native QUIC streams, marked with the session they belong to. The HTTP/2 draft exists for networks that block UDP. It puts copies of QUIC's stream and flow-control frames into capsules on one HTTP/2 stream, so head-of-line blocking returns.

That duplication is itself a subject of work. The draft draft-ietf-quic-qmux-02 defines QUIC's stream operations over a TCP or TLS byte stream, so that one application mapping could serve both transports. It names the same limits: no isolation from loss, no unreliable delivery, no migration.

### Proxies that wait

A carrier protocol fails if a proxy collects the whole message before forwarding it, and HTTP permits that. RFC 10036 adds the header `Incremental: ?1`, with which a sender asks proxies to forward content as it arrives. A proxy that knows the field and refuses must return an error instead of silently waiting. Proxies that do not know it change nothing, so test the path.

## Attack classes

HTTP/2 has had a series of published denial-of-service problems. They are worth studying as a group, because the protocol, not one product, made each of them easy to get wrong.

| Year | Name and source | Mechanism | What was not counted |
|---|---|---|---|
| 2019 | Eight weaknesses, CERT/CC VU#605641 and Netflix NFLX-2019-002 | Floods of PING, SETTINGS, resets, empty frames, priority changes, tiny windows | Control frames and queued replies |
| 2023 | Rapid Reset, CVE-2023-44487 | Client opens streams and cancels them at once | Work for streams already cancelled |
| 2024 | CONTINUATION flood, VU#421644 | Header block that never ends | Bytes and CPU before the block is complete |
| 2025 | MadeYouReset, CVE-2025-8671, VU#767506 | Client makes the **server** reset streams through protocol errors | The same as Rapid Reset, by another route |
| 2026 | "HTTP/2 Bomb", CVE-2026-49975 (Apache httpd) and CVE-2026-47774 (Envoy) | Small compressed headers that decode to many fields or large allocations | Decoded fields, in particular split `cookie` fields |
| 2026 | Stalled flow control, VU#885548 | Client opens streams, requests large responses and keeps the flow-control window closed | Response data buffered but not sendable |

Rapid Reset deserves a closer look. `SETTINGS_MAX_CONCURRENT_STREAMS` counts active streams, and a cancelled stream stops being active immediately. The server's backend, however, may still be working on the request. The protocol's count and the real work separate, and the limit no longer limits anything. CERT/CC describes MadeYouReset as the same mismatch, reached through resets sent by the server.

QUIC counts differently. The peer may open streams up to a **cumulative** number, and gets more only when the receiver sends MAX_STREAMS (RFC 9000, section 4.6). Cancelling does not return credit. The receiver can wait until the work has really ended. An individual draft proposed the same scheme for HTTP/2 (draft-thomson-httpbis-h2-stream-limits-00, 2023, now expired).

HTTP/3 is not immune. RFC 9114 (section 10.5) warns that it can need more resources than HTTP/2, and that unknown frames, settings and streams can be abused too. Encryption adds cost on top.

Defences that apply to any implementation:

- Limit the **rate** of resets, control frames and other cheap events, and close the connection with ENHANCE_YOUR_CALM or H3_EXCESSIVE_LOAD (**Documented**: RFC 9113, section 10.5, and RFC 9114, section 10.5).
- Limit both the decoded size of headers and the **number** of fields, and check while decoding, not after.
- Count a request as active until the backend has stopped, not until the stream is closed (**Rule of thumb**, drawn from Rapid Reset. Test it by cancelling many requests and comparing stream count with backend work).
- Do not generate a response faster than the peer's window lets it leave, and close connections that make no progress.
- Apply updates. The advisories list affected products and versions.

## Worked examples

> [!info] How these examples were built
> They are illustrative. The bytes were computed offline from the RFC rules with a short script and decoded again with scapy. Nothing was sent on a network. Timings and window sizes are chosen for easy arithmetic. Where an example comes from an RFC, the text says so.

### 1. The first bytes of an HTTP/2 connection

The client wants `https://www.example.com/status`. After the TLS handshake it sends 98 bytes of HTTP/2.

```text
Preface (24 bytes)
  50 52 49 20 2a 20 48 54 54 50 2f 32 2e 30 0d 0a 0d 0a 53 4d 0d 0a 0d 0a

SETTINGS (9 + 12 = 21 bytes)
  00 00 0c   Length 12 (two settings, 6 bytes each)
  04         Type SETTINGS
  00         Flags none
  00 00 00 00   Stream 0
  00 02  00 00 00 00   ENABLE_PUSH = 0
  00 04  00 10 00 00   INITIAL_WINDOW_SIZE = 1048576

WINDOW_UPDATE (9 + 4 = 13 bytes)
  00 00 04 08 00 00 00 00 00   Length 4, type 8, no flags, stream 0
  00 ff 00 01   Increment 16711681

HEADERS (9 + 31 = 40 bytes)
  00 00 1f 01 05 00 00 00 01   Length 31, type 1, stream 1
  82 87 41 8c f1 e3 c2 e5 f2 3a 6b a0 ab 90 f4 ff
  04 85 61 09 1a 6d 47 7a 86 90 b4 9d 80 ae 0f
```

- **Window increment.** The client wants a 16 MiB connection window. It starts at 65,535, so the increment is 16,777,216 - 65,535 = 16,711,681, which is 0x00ff0001.
- **Flags 0x05** are END_HEADERS (0x04) plus END_STREAM (0x01). The request is complete in one frame.
- **Total:** 24 + 21 + 13 + 40 = 98 bytes, which fits in one packet.

The header block decodes as follows.

| Bytes | Bits | Meaning |
|---|---|---|
| `82` | `1` 0000010 | Static entry 2, `:method: GET` |
| `87` | `1` 0000111 | Static entry 7, `:scheme: https` |
| `41` | `01` 000001 | Name from static entry 1, `:authority`. Add to the table |
| `8c` + 12 bytes | `1` 0001100 | Huffman string of 12 bytes, `www.example.com` (15 characters) |
| `04` | `0000` 0100 | Name from static entry 4, `:path`. Do not index |
| `85` + 5 bytes | `1` 0000101 | Huffman string of 5 bytes, `/status` |
| `7a` | `01` 111010 | Name from static entry 58, `user-agent`. Add to the table |
| `86` + 6 bytes | `1` 0000110 | Huffman string of 6 bytes, `demo/1.0` |

The dynamic table now holds two entries. Entry 62 is `user-agent`, the newest, with size 10 + 8 + 32 = 50. Entry 63 is `:authority`, with size 10 + 15 + 32 = 57. The total is 107 of 4,096 bytes.

### 2. The second request is half the size

The same request again, now on stream 3:

```text
00 00 0b 01 05 00 00 00 03   Length 11, HEADERS, END_HEADERS and END_STREAM, stream 3
82 87 bf 04 85 61 09 1a 6d 47 be
```

`bf` is `1` 0111111, index 63, the whole `:authority` field. `be` is index 62, the `user-agent`. The header block shrinks from 31 to 11 bytes.

| Encoding of the request | Bytes |
|---|---|
| HTTP/1.1 text | 69 |
| HTTP/2, first request, with frame header | 40 |
| HTTP/2, second request, with frame header | 20 |
| HTTP/3, static table only, with frame header | 36 |

Real requests carry cookies and longer fields, so the saving on repeats is much larger there. The example also shows the dependency: if the first header block were lost or skipped, `bf` and `be` would mean nothing.

### 3. The same request in HTTP/3

The client's control stream starts with its type and SETTINGS:

```text
00                Stream type 0x00, control
04 07             Frame type SETTINGS, length 7
01 50 00          QPACK_MAX_TABLE_CAPACITY = 4096
07 10             QPACK_BLOCKED_STREAMS = 16
33 01             H3_DATAGRAM = 1
```

`50 00` is a variable-length integer. The top two bits of 0x50 are `01`, so it is 2 bytes long, and the remaining 14 bits are 0x1000 = 4,096.

The server's settings have not arrived, so the client must assume a table capacity of 0 and use the static table only. The request goes on stream 0:

```text
01 22             Frame type HEADERS, length 34
00 00             Required Insert Count 0, Base 0
d1                Static entry 17, :method GET
d7                Static entry 23, :scheme https
50 8c f1 e3 c2 e5 f2 3a 6b a0 ab 90 f4 ff   :authority (static name 0)
51 85 61 09 1a 6d 47                        :path (static name 1)
5f 50 86 90 b4 9d 80 ae 0f                  user-agent (static name 95)
```

`d1` is `11` 010001: indexed, static table, entry 17. `5f 50` is a prefix integer that does not fit: 4 bits give 15, and the next byte adds 0x50 = 80, so 15 + 80 = 95. No byte says "end of request". The client ends the QUIC stream.

### 4. A QPACK block that must wait

RFC 9204 (appendix B.2) gives this exchange. The table capacity is 220 bytes. The encoder inserts `:authority: www.example.com` and `:path: /sample/path`, then sends on stream 4:

```text
03 81 10 11
```

1. The table can hold at most 220 / 32 = 6 entries (rounded down), so counts are encoded modulo 2 * 6 = 12.
2. `03` is the encoded Required Insert Count. Encoded = (count mod 12) + 1, so the count is 2.
3. `81` has sign bit 1 and Delta Base 1. Base = 2 - 1 - 1 = 0.
4. `10` and `11` are post-Base indexes 0 and 1. They refer to entries 0 + 0 = 0 and 0 + 1 = 1.

If the decoder has processed fewer than two insertions, stream 4 waits. The encoder may cause this only on as many streams as the decoder allowed. After decoding, the decoder sends `84` (`1` 0000100): acknowledgment for stream 4. The encoder now knows that both entries arrived, and later blocks can use them without risk.

### 5. What a small window costs

Take a 10 MB response (10,000,000 bytes) on a path with 100 ms round-trip time and 1 Gbit/s of capacity. Ignore TCP slow start, which adds to both cases.

- **Default windows.** One round trip moves at most 65,535 bytes: 65,535 * 8 / 0.1 = 5,242,800 bit/s, or 0.5% of the link. The response needs 10,000,000 / 65,535 = 152.6, so 153 round trips, about 15 s.
- **Window needed to fill the link.** 1,000,000,000 * 0.1 / 8 = 12,500,000 bytes, the bandwidth-delay product.
- **Settings.** INITIAL_WINDOW_SIZE = 12,500,000, and one WINDOW_UPDATE on stream 0 of 12,500,000 - 65,535 = 12,434,465.

The trade-off: the receiver has now promised to accept 12.5 MB on that connection. A proxy with 10,000 such connections has promised 125 GB. **Rule of thumb:** start moderate and grow the window only for connections that keep filling it. Test by watching how often the sender runs out of credit.

### 6. One lost packet, two outcomes

Four responses A to D share a connection. Eight packets are sent in a row, each holding data of one stream: A1 B1 C1 D1 A2 B2 C2 D2. Packet 2 (B1) is lost and arrives again one round trip later.

| Data | HTTP/2 over TCP | HTTP/3 over QUIC |
|---|---|---|
| A1 | Delivered | Delivered |
| B1 | Late by one round trip | Late by one round trip |
| C1, D1, A2 | Held by the kernel until B1 arrives | Delivered |
| B2 | Held | Held, same stream |
| C2, D2 | Held | Delivered |

With TCP, 6 packets that arrived are held. With QUIC, 1 is.

The advantage has limits. If the lost packet had carried data of all four streams, all four would wait. If it had carried QPACK insertions, every stream that needed them would wait. And both transports reduce their sending rate after the loss, for the whole connection.

### 7. How much fits in a MASQUE tunnel

UDP payload carried by `connect-udp` over HTTP/3, on a path with an MTU of 1,500 bytes and IPv4, assuming an 8-byte connection ID and a 2-byte packet number:

| Part | Bytes |
|---|---|
| IPv4 and UDP headers | 20 + 8 = 28 |
| QUIC short header: flags, connection ID, packet number | 1 + 8 + 2 = 11 |
| DATAGRAM frame type, form without length | 1 |
| Quarter Stream ID, Context ID | 1 + 1 = 2 |
| Authentication tag | 16 |
| **Left for the inner UDP payload** | 1,500 - 58 = **1,442** |

With IPv6 it is 1,422. On a path with the IPv6 minimum MTU of 1,280 it is 1,280 - 40 - 8 - 30 = 1,202. QUIC needs to send datagrams of at least 1,200 bytes during its handshake (RFC 9000, section 14.1), so QUIC inside this tunnel fits with 2 bytes to spare. A second tunnel inside the first does not fit on that path.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| Multiplex in the layer that handles loss | Doing it above TCP is easy to deploy, but one loss stalls everything. Doing it properly needed a new transport | RFC 9114, section 1.1 and appendix A.2 |
| Separate state changes from data that uses them | An extra stream and acknowledgements, in return for tolerating reordering | RFC 9204, section 1, compared with RFC 7541 |
| Let the side that pays set the limit, and start at zero or low | The first round trip is less efficient. Memory is bounded from the first byte | QPACK defaults of 0 in RFC 9204, section 5. HTTP/2 instead starts with unlimited streams, and RFC 9113, section 10.5 admits the gap |
| Limit cumulative work, not concurrent work | The receiver must send credit regularly. Cancelling no longer creates free capacity | RFC 9000, section 4.6, against CVE-2023-44487 |
| Fix settings at connection start | No later tuning. Removes acknowledgements and the time when both sides disagree | RFC 9114, appendix A.3 |
| Never let control messages wait behind data | Control frames without flow control can be flooded, so they need rate limits | RFC 9113, sections 5.2.1 and 10.5 |
| Tell the peer exactly what was not processed | A few extra fields. Makes automatic retry safe | GOAWAY and REFUSED_STREAM in RFC 9113, section 8.7 |
| Keep hints simple and absolute | Less expressive than a tree. Works across proxies and gets implemented | RFC 9113, section 5.3.1, and RFC 9218, section 2 |
| Do not send what the receiver has not asked for | Costs a round trip. Avoids wasted bytes, since only the receiver knows its cache | Server push against 103 Early Hints |
| Use the reserved values yourself | A little waste. Finds peers that break on unknown input before you need an extension | RFC 9114, sections 6.2.3, 7.2.4.1 and 7.2.8 |
| Compress whole fields, and allow opting out | Less compression than gzip. Guessing a secret byte by byte no longer works | RFC 7541, section 7.1 |

Three questions follow for your own protocol:

1. **Which bytes really depend on earlier bytes?** Every dependency you add is a place where one loss blocks something else. Write the dependencies down, including hidden ones such as compression tables.
2. **What is the most expensive thing a peer can ask for with one small message?** Count that thing directly. Counting a related object, such as open streams, is how Rapid Reset passed the limits.
3. **Could you run on HTTP/3?** You would get streams, datagrams, encryption, migration, proxies and port 443. You would pay in overhead (example 7), in complexity, and in depending on a large stack. [[51 - Protocol Design - Reliability, Performance and Security]] compares the substrates.

HTTP/3 also shows the value of keeping semantics apart from the wire format. Applications written for HTTP/1.1 work over HTTP/3 because methods, status codes and fields did not change.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Large downloads crawl on long paths, short requests are fine | Stream or connection window too small | Raise both windows to the bandwidth-delay product |
| All requests on a connection pause together, then resume | TCP loss with HTTP/2 | Check loss on the path. Offer HTTP/3 |
| HTTP/3 is never used although the server supports it | No Alt-Svc or HTTPS record, UDP 443 blocked, or `h3` missing in ALPN | Test each step separately with `curl --http3-only` |
| First visit uses HTTP/2, later visits HTTP/3 | Discovery by Alt-Svc only | Publish an HTTPS record |
| Clients try HTTP/3 and fail for a while after it was switched off | Cached Alt-Svc entry still fresh | Send `Alt-Svc: clear`. Use a short `ma` during rollout |
| Requests fail when a proxy or server restarts | Connection closed without GOAWAY, or only one GOAWAY | Shut down in two steps with a round trip between them |
| 421 responses, or requests reaching the wrong backend | Connection reused for another host covered by the certificate | Answer 421, or do not share certificates between backends that must stay separate |
| One client opens one connection and all its load lands on one backend | A layer 4 balancer spreads connections, not requests | Balance at layer 7, or limit connection lifetime with GOAWAY. See [[41 - Load Balancing and Proxies]] |
| Connection closes with ENHANCE_YOUR_CALM (0x0b) | The peer's abuse limit was reached, often by pings or many cancellations | Reduce the behaviour, or adjust the limit if the client is trusted |
| Connection closes with COMPRESSION_ERROR (0x09) or QPACK_DECOMPRESSION_FAILED (0x0200) | Table state differs between the two sides | A bug in one implementation. Test with a table size of 0 to confirm |
| 431 responses, or streams reset with large cookies | Decoded header size or field count limit | Shrink cookies. Raise the limit only on purpose |
| Streaming responses arrive all at once | A proxy buffers the message | Disable buffering there. `Incremental: ?1` helps only with proxies that support it |
| WebSocket works over HTTP/1.1 but fails over HTTP/2 | Server or proxy does not send ENABLE_CONNECT_PROTOCOL | Enable extended CONNECT on each hop, or keep HTTP/1.1 for that path |
| Urgent responses ignore their priority | Data already sits in a large socket buffer | Keep little unsent data in the socket |

## Debugging

First find out which version was used. Then look at frames.

| Question | Tool |
|---|---|
| Which version was negotiated? | `curl -sv -o /dev/null -w '%{http_version}\n' https://www.example.com/` |
| Does HTTP/3 work without fallback? | `curl --http3-only` (needs a curl built with HTTP/3) |
| Is HTTP/3 advertised? | The `alt-svc` response header, and `dig www.example.com HTTPS` |
| Which frames are exchanged? | `nghttp -nv https://www.example.com/` from the nghttp2 project |
| What does a Go program see? | `GODEBUG=http2debug=2` |
| What happens in a QUIC connection? | qlog files from the library, see [[46 - Measuring and Debugging Networks]] |

A packet capture shows only encrypted records. To decode it, let the client write its TLS secrets to a file (many libraries use the `SSLKEYLOGFILE` variable) and give that file to Wireshark. Treat the file as a secret. Useful display filters:

| Filter | Shows |
|---|---|
| `http2.rst_stream.error` | Reset streams and why |
| `http2.goaway.error` | Shutdowns and why |
| `http2.settings.id` | Settings sent by each side |
| `http3.frame_type` | HTTP/3 frames |
| `http3.header.qpack.blocked` | Header blocks that had to wait for QPACK state |

> [!tip] Is it the window or the network?
> If a transfer is slow, compare the bytes sent per round trip with the window. If they are equal, the receiver's window is the limit and the network is not. Remember that there are two windows in HTTP/2, and the TCP window below them.

HTTP error codes and protocol error codes are different things. A 500 status is a successful protocol exchange. A stream reset means that no valid answer was transferred.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Repeated settings in one HTTP/2 frame | Settings are processed in order and the last value counts (RFC 9113, sections 6.5 and 6.5.3) | Go `golang/net` v0.65.0 servers close the connection on duplicates, or on more than 100 settings (`processSettings` in `http2/server.go`) | Send each setting once |
| SETTINGS acknowledgement | An ACK is sent immediately after each frame's values are processed (RFC 9113, section 6.5.3) | The same Go function may answer several SETTINGS frames with one ACK. Its comment says so | Do not match ACKs to frames by counting. Avoid sending a second SETTINGS before the first is acknowledged |
| Stream limit before SETTINGS arrives | No limit (RFC 9113, section 6.5.2) | nghttp2 v1.72.0 and the Go client start with 100 until the peer's SETTINGS arrive | A cautious choice, allowed by the RFC. Early bursts above 100 will queue |
| CONTINUATION frames | Any number (RFC 9113, section 6.10) | nghttp2 v1.72.0 closes the session after more than 8 by default (`nghttp2_option_set_max_continuations`) | A defence against the 2024 flood. Very large headers can fail |
| Cleartext start | `Upgrade: h2c` is deprecated (RFC 9113, section 3.1) | `curl --http2` with an `http://` URL still tries the upgrade (curl manual, read 2026-12-24) | Use `--http2-prior-knowledge` for cleartext tests |
| HTTP/2 settings sent in HTTP/3 | Identifiers 0x02 to 0x05 MUST cause H3_SETTINGS_ERROR (RFC 9114, section 7.2.4.1) | nginx 1.31.11 logs and ignores them (`ngx_http_v3_set_param` in `src/http/v3/ngx_http_v3_table.c`). quic-go v0.67.0 and nghttp3 v1.20.0 reject them | A faulty client can pass tests against one server and fail against another |
| Push frames in HTTP/3 | A PUSH_PROMISE beyond the client's MAX_PUSH_ID MUST cause H3_ID_ERROR (RFC 9114, section 7.2.5) | quic-go v0.67.0 does not support push and skips these frames, on purpose (`ParseNext` in `http3/frames.go`) | Do not rely on every peer to report the error |

Three places in the documents themselves also need care:

- RFC 9114, section 7.2.4 says to ignore unknown settings, and section 7.2.4.1 says to reject the reserved HTTP/2 ones. The second rule is the more specific one. Erratum 8999, reported in June 2026 and not yet verified, asks for clearer text.
- RFC 9298 allowed clients to send UDP datagrams before the proxy had answered. RFC 9931 (2026) forbids that for HTTP/1.x, because a refused upgrade would let the server read the data as a new request. It stays allowed in HTTP/2 and HTTP/3.
- The sample encoder in RFC 9204, appendix C computes the Required Insert Count one too low. Verified erratum 8410 corrects it. Use the corrected version if you copy the code.

## Checklist

- [ ] HTTP/2 or HTTP/1.1 stays available wherever HTTP/3 is offered.
- [ ] HTTP/3 is advertised by an HTTPS record, by Alt-Svc, or by both.
- [ ] UDP port 443 is open through every firewall and balancer on the path.
- [ ] Stream **and** connection windows fit the bandwidth-delay product, and total memory for the promised windows has been calculated.
- [ ] Concurrent streams are limited, and cancelled work is counted until it stops.
- [ ] Resets, pings, settings and empty frames have rate limits.
- [ ] Decoded header size and field count both have limits, checked during decoding.
- [ ] Connections that make no progress are closed.
- [ ] Shutdown sends two GOAWAY frames with at least a round trip between them.
- [ ] Clients retry automatically only when GOAWAY or a refused stream proves it is safe, or when the method is idempotent (repeating it has the same effect as doing it once).
- [ ] Sensitive, guessable header values use the never-indexed form.
- [ ] Gateways to HTTP/1.1 reject field names and values that are not valid.
- [ ] Early data is limited to safe requests, and 425 is handled.
- [ ] HTTP/2 implementations are patched against the advisories listed above.

## Try it yourself

- **See the window limit.** Goal: between two network namespaces with 100 ms of added delay, download one large file over HTTP/2 with a default stream window and with a large one. Observe the throughput and the WINDOW_UPDATE frames.
- **Compare loss behaviour.** Goal: on the same link with 1% loss, fetch 50 small objects in parallel over HTTP/2 and over HTTP/3. Observe the distribution of completion times, not only the average.
- **Watch header compression.** Goal: send the same request three times on one HTTP/2 connection on loopback. Observe the length of each HEADERS frame, then repeat with a header table size of 0.
- **Decode by hand.** Goal: take one HEADERS frame from your own server and decode it with only the RFC 7541 tables.

## Sources

Standards (status checked in the RFC index, errata for RFC 7541, 8441, 9113, 9114, 9204, 9218, 9297, 9298 and 9484 read 2026-12-24):

- RFC 9113, HTTP/2 (replaces RFC 7540).
- RFC 7541, HPACK: Header Compression for HTTP/2.
- RFC 9114, HTTP/3.
- RFC 9204, QPACK: Field Compression for HTTP/3.
- RFC 9218, Extensible Prioritization Scheme for HTTP.
- RFC 9110, HTTP Semantics, and RFC 9112, HTTP/1.1.
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport, sections 2.1, 4.6, 14.1, 16 and 17.3.1.
- RFC 9001, Using TLS to Secure QUIC, and RFC 9221, An Unreliable Datagram Extension to QUIC.
- RFC 7838, HTTP Alternative Services.
- RFC 9460, Service Binding and Parameter Specification via the DNS (SVCB and HTTPS Resource Records).
- RFC 8336, The ORIGIN HTTP/2 Frame, and RFC 9412, The ORIGIN Extension in HTTP/3.
- RFC 8441, Bootstrapping WebSockets with HTTP/2, and RFC 9220, Bootstrapping WebSockets with HTTP/3.
- RFC 9297, HTTP Datagrams and the Capsule Protocol.
- RFC 9298, Proxying UDP in HTTP, and RFC 9484, Proxying IP in HTTP.
- RFC 9931, Security Considerations for Optimistic Protocol Transitions in HTTP/1.1.
- RFC 10036, Incremental Forwarding of HTTP Messages.
- RFC 8470, Using Early Data in HTTP.
- RFC 8297, An HTTP Status Code for Indicating Hints.

Internet-Drafts, not standards (status from the IETF Datatracker, read 2026-12-24):

- draft-ietf-webtrans-overview-14, draft-ietf-webtrans-http3-17, draft-ietf-webtrans-http2-16.
- draft-ietf-masque-connect-ethernet-18, draft-ietf-masque-connect-udp-listen-16, draft-ietf-masque-quic-proxy-10, draft-ietf-httpbis-connect-tcp-18.
- draft-ietf-quic-qmux-02, and draft-thomson-httpbis-h2-stream-limits-00 (expired).

Registries and documentation (read 2026-12-24):

- IANA, Hypertext Transfer Protocol version 2 (HTTP/2) Parameters, and Hypertext Transfer Protocol version 3 (HTTP/3).
- nginx documentation, modules `ngx_http_v2_module` and `ngx_http_core_module`.
- curl manual page, and the Wireshark display filter reference for `http2` and `http3`.
- Chrome for Developers, "Remove HTTP/2 Server Push from Chrome", 2022-08-18.

Security advisories (read 2026-12-24):

- CERT/CC VU#605641 (2019), VU#421644 (2024), VU#767506 (2025), VU#885548 (2026).
- Netflix advisory NFLX-2019-002.
- CVE records CVE-2023-44487, CVE-2025-8671, CVE-2026-49975, CVE-2026-47774.
- oss-security mailing list, "HTTP/2 Bomb affects Apache httpd, nginx, envoy, & pingora", 2026-06-02.

Source code:

- The GitHub repository `nghttp2/nghttp2` at tag v1.72.0, `lib/nghttp2_session.h` and `lib/includes/nghttp2/nghttp2.h`.
- The GitHub repository `golang/net` at tag v0.65.0, `http2/server.go` and `http2/transport.go`.
- The GitHub repository `quic-go/quic-go` at tag v0.67.0, `http3/frames.go`, and `quic-go/qpack` at tag v0.6.0, `README.md`.
- The GitHub repository `ngtcp2/nghttp3` at tag v1.20.0, `lib/nghttp3_conn.c`.
- The GitHub repository `nginx/nginx` at tag release-1.31.11, `src/http/v3/ngx_http_v3_table.c`.

## Self-check questions

1. HTTP/2 removed one kind of head-of-line blocking and kept another. Which, and why could HTTP/2 not fix the second?
2. Why does HTTP/3 need QPACK instead of HPACK?
3. A server allows 100 concurrent streams. Why did that not stop Rapid Reset, and what does QUIC do differently?
4. A client raises INITIAL_WINDOW_SIZE to 16 MiB, and downloads stay slow at 100 ms round-trip time. What did it forget?
5. A server sends GOAWAY with identifier 8 in HTTP/3. What happened to the request on stream 8? What would last stream 9 mean in HTTP/2 for stream 9?
6. Why may a client trust an HTTPS DNS record enough to connect to another host, although the record is not authenticated?
7. Why should a proxy drop a datagram that is too large and not send it in a capsule?
8. The header block `82 87 bf` arrives as the first block on a new HTTP/2 connection. What must the receiver do?

> [!success]- Answers
> 1. It removed blocking between HTTP messages, because frames of different streams can be mixed. It kept blocking in TCP, which delivers bytes strictly in order and does not know about streams. Only a change of transport can fix that.
> 2. HPACK blocks change the table that later blocks need, so all blocks must be decoded in the order they were encoded. QUIC gives no order between streams. QPACK moves the changes to one ordered stream and lets header blocks state which insertions they need.
> 3. The limit counts active streams, and a reset stream stops being active at once, while the backend may still work on it. QUIC limits the total number of streams opened. The peer can open more only after the receiver raises that limit.
> 4. The connection window. It still starts at 65,535 bytes, and only a WINDOW_UPDATE on stream 0 raises it.
> 5. In HTTP/3 the identifier is the first one that will not be processed, so stream 8 was rejected and can be retried. In HTTP/2 the identifier is the last one that might have been processed, so stream 9 may have been handled and is not safe to retry unless its method is idempotent.
> 6. The server must still prove with its certificate that it is authoritative for the original host name. A false record can cause a failed or redirected connection, but not a successful impersonation.
> 7. A capsule is delivered reliably at any size. Path MTU discovery inside the tunnel would see the large probe succeed and choose a size that later fails as a datagram.
> 8. Close the connection with COMPRESSION_ERROR. Index 63 refers to the second dynamic table entry, and the table is still empty.

**Next:** [[37 - RPC, Messaging and Real-Time Protocols]]
