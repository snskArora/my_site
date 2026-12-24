#networking #l7

# RPC, Messaging and Real-Time Protocols

> [!abstract] What you will learn
> - The six questions every application protocol answers: framing, multiplexing, matching replies, flow control, liveness and ending.
> - The three interaction shapes (request-response, streaming, publish-subscribe) and what each one costs.
> - How gRPC, WebSocket, Server-Sent Events, MQTT, AMQP, CoAP, SSH, RTP and WebRTC answer those questions, down to the bytes.
> - Why heartbeats, deadlines and retries are protocol features rather than library details, and how each can cause an outage.
> - How backpressure travels, and where it silently stops.
> - What "exactly once" really promises, and between which two points.
> - Which of these choices a new protocol can copy, and which it should avoid.

## Summary

A transport moves bytes or datagrams. An application needs more: where one message ends, which reply belongs to which request, how to stop a fast sender, whether the peer is still there, and what is safe to repeat after a failure. The protocols in this file are different answers to those questions. They look unrelated, but they reuse a small set of mechanisms.

| Question | Common answers |
|---|---|
| Where does a message end? | A length prefix (gRPC, WebSocket, MQTT, AMQP, SSH), a delimiter (Server-Sent Events), or the datagram itself (CoAP over UDP, RTP). |
| How do many conversations share one connection? | Stream or channel numbers (HTTP/2, SSH, AMQP), a topic name (MQTT), a source identifier (RTP), or not at all (WebSocket). |
| Which reply matches which request? | The stream (gRPC), a token (CoAP), a packet identifier (MQTT), or strict order (SSH global requests). |
| How is a fast sender stopped? | Byte credit (HTTP/2, SSH), message credit (AMQP, MQTT), only the transport's window (WebSocket, Server-Sent Events), or by changing what is sent (RTP). |
| Is the peer alive? | Ping and reply, a promise to send something every N seconds, or regular reports. |
| What if delivery is uncertain? | Retry under a stated rule, acknowledge and deduplicate, or skip it because it is already too late. |

Three ideas matter most for a designer:

- **Separate the layers of acknowledgement.** "TCP has the bytes", "the peer's library has the message" and "the application finished the work" are three different facts. Most delivery bugs come from treating one as another.
- **Credit beats buffering.** A receiver that states how much it can take keeps its memory bounded. A protocol with no credit pushes the problem into some buffer nobody sized.
- **Every timer is a contract between two parties, and often with a third.** The third party is the NAT (Network Address Translation, a device that rewrites addresses) or load balancer on the path, which has a timer of its own.

HTTP/2 itself is covered in [[30 - HTTP 2 and HTTP 3]], message encoding in [[32 - Serialization and Wire Formats]], and the general engineering of acknowledgements and timers in [[38 - Protocol Design - Reliability, Performance and Security]].

## Three shapes of interaction

| Shape | Who starts | How many messages | State held | Examples |
|---|---|---|---|---|
| Request-response | Client | One each way | Until the reply or the timeout | Unary gRPC call, CoAP GET |
| Streaming | Either, after setup | Many, one or both ways | For the life of the stream | gRPC streaming, WebSocket, RTP |
| Publish-subscribe | Publisher, to a name | One in, many out | Subscriptions, and undelivered messages, in the middle | MQTT |

An **RPC** (Remote Procedure Call, a request that looks like a function call to a function on another machine) is request-response with a programming model on top. The model hides one important difference. A local call either runs or does not. A remote call has a third outcome: the caller cannot tell. The request may have been lost, or the work may have been done and the reply lost. Deadlines, retries and idempotency all exist because of that third outcome.

**Streaming** removes the cost of starting a new exchange for each message, but adds long-lived state. A stream can outlive a deployment, a load balancer's idle timer or a laptop's network. A streaming protocol must therefore say what happens after a break: does the stream resume, and from where?

**Publish-subscribe** adds a **broker** (a server in the middle that receives messages and forwards them to subscribers). It separates sender and receiver in space, because they do not need each other's address, and in time, because the broker can hold messages. The cost is that end-to-end guarantees stop at the broker unless the application restores them.

These shapes can imitate each other. MQTT 5.0 carries request-response by adding a Response Topic and Correlation Data (section 4.10). CoAP carries a subscription inside a request that receives many responses (RFC 7641). Each imitation works, and each needs an extra identifier that the native shape did not.

## gRPC over HTTP/2

gRPC is an open source RPC framework. Its wire protocol is defined by the project document `PROTOCOL-HTTP2.md`, not by an RFC. The main decision is reuse: gRPC does not define its own multiplexing, header compression or flow control. It maps each call to one HTTP/2 stream and inherits the rest.

### What a call looks like

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: "HEADERS: POST /demo.Greeter/SayHello, te: trailers, grpc-timeout: 2S"
    C->>S: "DATA: length-prefixed message, END_STREAM"
    S->>C: "HEADERS: 200, content-type: application/grpc+proto"
    S->>C: "DATA: length-prefixed message"
    S->>C: "HEADERS (trailers): grpc-status: 0, END_STREAM"
```

A message inside the stream has a five-byte prefix:

| Field | Size | Meaning |
|---|---|---|
| Compressed-Flag | 1 byte | 1 if the message is compressed with the algorithm named in `grpc-encoding`, else 0 |
| Message-Length | 4 bytes, big endian | Length of the message that follows |
| Message | that many bytes | Usually Protocol Buffers |

The document says that DATA frame boundaries have no relation to message boundaries. This is the point of the second length field. HTTP/2 frames may be split or merged by any HTTP/2 implementation on the path, so gRPC cannot use them as message boundaries. It needs its own framing inside.

A unary call and the three streaming kinds (client, server, both ways) use the same wire format. They differ only in how many messages appear before the end of each direction.

### Why the status is at the end

HTTP puts the status code first. A streaming server does not know at that point whether it will succeed. gRPC therefore sends HTTP status 200 early and puts the real result, `grpc-status`, in the **trailers** (header fields sent after the body). The request carries `te: trailers` so that incompatible proxies can be detected.

This choice is correct for streaming but has a price. Anything that looks only at the HTTP status sees a success. A client also has to treat a stream that ends without trailers as an error, and the document requires implementations to synthesise a status in that case. Browsers do not expose HTTP/2 framing to scripts, so gRPC-Web needed a different protocol: it sends the trailers as a final length-prefixed block in the body, marked by the top bit of the flag byte (`PROTOCOL-WEB.md`). gRPC over HTTP/3 exists as proposal G2, which lists grpc-dotnet as its implementation.

### Deadlines

gRPC puts the time limit on the wire. `grpc-timeout` holds a positive integer of at most eight digits and a unit: `H`, `M`, `S`, `m`, `u` or `n`. If it is missing, the server should assume no limit.

Two design points are worth copying:

- **The wire carries a duration, not a time of day.** The gRPC deadlines guide explains that a deadline is a point in time, and two servers' clocks may disagree. gRPC therefore converts it to a timeout with the elapsed time already deducted. The cost is that time spent in transit is not counted.
- **The limit is passed on.** A server that calls another server can send on what is left. The guide says this is on by default in Java and Go and must be enabled in C++. Without it, a back end keeps working on a request whose caller has already given up.

By default gRPC sets no deadline, so a client may wait "effectively forever" (deadlines guide). **Documented:** the guide advises always setting a realistic deadline explicitly.

### Retries

After a failure, the client must know whether repeating the call is safe. The gRPC retry design (proposal A6) divides failures by how far the call got:

| Where the call failed | What the client may do |
|---|---|
| It never left the client | Retry transparently until success or the deadline |
| It reached the server's library but not the application | Retry transparently once; then the configured policy applies |
| The application saw it and it failed | Retry only if a policy allows this status code |
| The response headers have arrived | Never; the call is "committed" |

The second row works only because HTTP/2 can express it. A stream reset with `REFUSED_STREAM`, or a stream number above the last one named in a `GOAWAY` frame, proves that the application did not process the request (RFC 9113, section 6.8). The protocol turned an unknown into a known. That is a cheap field with a large effect.

A6 also defines three brakes, because retries add load exactly when a server is short of capacity:

- **Backoff with jitter.** The delay grows by a multiplier up to a maximum, and each delay is multiplied by a random factor between 0.8 and 1.2 so that clients do not act together.
- **Throttling.** Each client keeps a token count per server name. A failure subtracts 1 and a success adds `tokenRatio`. Retries stop while the count is at or below half of the maximum.
- **Pushback.** The server can send `grpc-retry-pushback-ms`, naming a delay, or a negative value meaning "do not retry". HTTP has a similar signal in `Retry-After` (RFC 9110, section 10.2.3).

**Hedging** sends the same request again before the first one fails, and takes the first good answer. It cuts slow outliers, but the work may run several times, so A6 limits it to methods that are safe to run more than once.

> [!warning] Retrying is a semantic decision
> RFC 9110 (section 9.2.2) says a client SHOULD NOT automatically retry a request with a non-idempotent method unless it knows the request is really idempotent or can detect that the original was never applied. **Idempotent** means that doing it several times has the same intended effect as doing it once. gRPC sends every call as POST, so the HTTP method tells you nothing. The service owner has to say it in the retry policy.

### Flow control and backpressure

**Backpressure** is the signal that travels from a slow receiver back to the sender and makes it slow down. In gRPC it comes from HTTP/2's credit: the receiver grants bytes with `WINDOW_UPDATE`, for each stream and for the whole connection, starting at 65,535 bytes for both (RFC 9113, sections 5.2.1 and 6.9.2).

Two windows create a trap. If the connection window is refilled only when the application reads, one slow stream can hold all the connection's credit and stop the fast streams. The Go implementation avoids this by refilling the connection window whether or not the application has read, and letting only the stream window follow the application (`internal/transport/http2_client.go`). The memory limit then depends on the number of streams, so the limit on concurrent streams becomes part of flow control.

A successful write does not mean the peer has the data. The gRPC flow-control guide says it only means the message was passed to the framework. The guide also warns of a deadlock when client and server both write a lot with synchronous reads or manual flow control: each waits for the other to read.

HTTP/2 flow control is hop by hop, not end to end (RFC 9113, section 5.2.1). A proxy in the middle grants its own credit. Backpressure crosses it only if the proxy stops reading on one side when the other side is full.

### Keepalive

gRPC checks the connection with HTTP/2 `PING` frames. The peer must answer (RFC 9113, section 6.7), so a missing answer shows that the connection is dead. Defaults from the gRPC keepalive guide:

| Setting | Client default | Server default |
|---|---|---|
| Time between pings | Disabled | 2 hours |
| Wait for the answer | 20 seconds | 20 seconds |
| Pings with no active call | Not sent | Not permitted |
| Shortest interval the server accepts | Not applicable | 5 minutes |

The last row is unusual: the server polices the client's heartbeat. Proposal A8 gives the reason. A million phones that each ping every 10 seconds are 100,000 requests per second for no useful work. A client that pings too often gets a `GOAWAY` with error `ENHANCE_YOUR_CALM` and debug data `too_many_pings`, and the connection closes.

This makes keepalive a setting that two teams must agree on. A client operator who lowers the interval to survive a NAT can cause the very disconnections they wanted to avoid. The numbers are in the worked examples.

> [!warning] A PING may not refresh the load balancer on the path
> The AWS documentation says that Application Load Balancers do not support HTTP/2 PING frames and that these do not reset the connection idle timeout, which is 60 seconds by default (read 2026-12-24). A quiet gRPC stream through such a device needs application messages, or a longer idle timeout. See "Where standards and implementations differ" below.

Long-lived connections also defeat layer 4 load balancing, because a connection is balanced only once, when it opens. Proposal A9 adds a maximum connection age on the server, with 10 percent random variation, so that clients reconnect and spread out. Balancing itself is in [[33 - Load Balancing and Proxies]].

## WebSocket

WebSocket (RFC 6455) gives a browser script a two-way message channel. It begins as an HTTP/1.1 request with `Upgrade: websocket`. After the server answers 101, the same TCP connection carries WebSocket frames.

The server proves that it understood by returning `Sec-WebSocket-Accept`: the client's random key joined to a fixed string, hashed with SHA-1 and encoded in base64. This is not authentication. It only stops a server that does not speak WebSocket from being tricked into it (section 1.3).

### Frame format

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-------+-+-------------+-------------------------------+
|F|R|R|R| opcode|M| Payload len |  Extended payload length      |
|I|S|S|S|  (4)  |A|     (7)     |  (16 or 64 bits, if needed)   |
|N|V|V|V|       |S|             |                               |
| |1|2|3|       |K|             |                               |
+-+-+-+-+-------+-+-------------+-------------------------------+
|  Masking key (32 bits, only if MASK is 1), then payload ...
+---------------------------------------------------------------+
```

| Field | Bits | Meaning |
|---|---|---|
| FIN | 1 | Last fragment of a message |
| RSV1 to RSV3 | 3 | Zero unless an extension defines them; compression uses RSV1 (RFC 7692) |
| Opcode | 4 | 0 continuation, 1 text, 2 binary, 8 close, 9 ping, 10 pong |
| MASK | 1 | Payload is masked; always 1 from client to server |
| Payload length | 7, 7+16 or 7+64 | 0 to 125 directly; 126 means a 16-bit length follows; 127 means a 64-bit length follows |
| Masking key | 0 or 32 | Random key, XORed over the payload |

The length must use the shortest form. Fragmentation lets a sender start a message before it knows the total size. Control frames may appear between fragments, must not be fragmented themselves, and hold at most 125 bytes. The RFC gives the reason: otherwise a ping would wait behind a large message (section 5.4).

### Why the client masks

Masking looks like weak encryption, but its purpose is different. Section 10.3 describes an experiment with a related upgrade design. A hostile script sent bytes that looked like an HTTP request, some proxies on the path believed them, and caches were poisoned. With masking, the script cannot choose the bytes that appear on the wire. The key must be unpredictable and new for each frame.

The lesson is general: when untrusted code can choose the bytes that your protocol sends, middleboxes that do not understand your protocol become part of your threat model. The cost is four bytes and one pass over the data for each client frame, even inside TLS, where the masking is still required (section 5.1).

### What WebSocket leaves out

- **Multiplexing.** Fragments of different messages must not be interleaved unless an extension allows it (section 5.4). One large message blocks all others. WebSocket can run on a single HTTP/2 stream (RFC 8441) or HTTP/3 stream (RFC 9220), which allows many sockets on one connection.
- **Application flow control.** There is no credit. If the receiver stops reading, TCP's window closes and data collects at the sender. The browser interface offers `bufferedAmount`, which reports bytes queued but not yet sent, and the application must check it (WHATWG WebSockets Standard).
- **Heartbeats from scripts.** The protocol has ping and pong, but the standard says they are "not currently exposed in the API". A script needs its own heartbeat message, or the server has to send the pings.
- **Resumption.** A new connection knows nothing about the old one. The application must number its messages if it needs to continue.
- **Meaning.** Payloads are only text or binary. The `Sec-WebSocket-Protocol` field names a subprotocol that gives them meaning. MQTT 5.0 names WebSocket as a suitable transport for itself (section 4.2).

## Server-Sent Events

Server-Sent Events is the smallest streaming protocol in this file. It is defined in the WHATWG HTML Standard. The server answers a normal HTTP request with content type `text/event-stream` and never finishes the body. Each event is a few lines of UTF-8 text, ended by a blank line:

```text
id: 42
event: reading
data: 22.9

: this line is a comment, useful as a heartbeat
```

It is one-directional, because the client can always send ordinary HTTP requests. In return, it works with existing HTTP servers, authentication and proxies, and over any HTTP version.

Its best idea is **resumption**. The client remembers the last `id`. After a break it reconnects by itself and sends `Last-Event-ID: 42`, and the server can continue from there. The `retry` field lets the server set the reconnection delay. WebSocket defines neither. The client only reports a position. Whether the missed events still exist is up to the server.

Weak points: binary data must be encoded as text, there is no acknowledgement, and an intermediary that buffers the response delays every event. The standard suggests a comment line every 15 seconds or so against old proxies that drop quiet connections. It also warns that HTTP chunking by a layer unaware of the timing can hurt reliability.

## MQTT

MQTT is a publish-subscribe protocol for many small devices on unreliable links. The version described here is MQTT 5.0, an OASIS standard. It needs an ordered, lossless byte stream, normally TCP or TLS. IANA has registered port 1883 for plain use and 8883 for TLS.

### Packets

Every control packet begins with one byte (4 bits of type and 4 bits of flags) and a **Remaining Length** in one to four bytes. This length uses seven bits per byte plus a continuation bit, so a small packet pays one byte and the largest value is 268,435,455.

A client publishes to a **topic**, a name with levels such as `sensors/t1`. Subscribers use filters, where `+` matches one level and `#` matches all remaining levels. Topic names are repeated in each message, so version 5.0 added **topic aliases**: a two-byte number replaces the name for the rest of the connection. A **shared subscription** (`$share/name/filter`) gives each message to only one member of a group, which turns the topic into a work queue.

### Quality of service levels

| Level | Promise | Packets per message | State |
|---|---|---|---|
| QoS 0 | At most once | PUBLISH | None |
| QoS 1 | At least once | PUBLISH, PUBACK | Sender keeps the message until PUBACK |
| QoS 2 | Exactly once | PUBLISH, PUBREC, PUBREL, PUBCOMP | Sender keeps the message, then the identifier; receiver keeps the identifier |

QoS 2 needs four packets for a clear reason. After PUBREC the sender may forget the message, but the receiver must still remember the identifier in order to reject duplicates. PUBREL tells the receiver "I will never send this again, you may forget it". PUBCOMP confirms this, so the 16-bit identifier can be reused. The second round trip does not deliver anything. It is the price of safely forgetting.

```mermaid
sequenceDiagram
    participant S as Sender
    participant R as Receiver
    S->>R: "PUBLISH (id 7)"
    Note over R: "Store id 7, take ownership"
    R->>S: "PUBREC (id 7)"
    Note over S: "Discard the message, keep id 7"
    S->>R: "PUBREL (id 7)"
    Note over R: "Discard id 7"
    R->>S: "PUBCOMP (id 7)"
    Note over S: "id 7 may be reused"
```

> [!warning] "Exactly once" covers one hop
> The specification says the delivery protocol concerns only a single sender and a single receiver (section 4.3). Publisher to broker is one such exchange, and broker to subscriber is another. PUBACK means that the receiver took ownership, not that a subscriber has the message or that any work was done. An application that crashes after acknowledging loses the message, whatever the QoS level.

### When to resend

MQTT 5.0 has a rule that surprises many readers: PUBLISH packets are resent only after a reconnection with an existing session, and MUST NOT be resent at any other time (section 4.4). The transport below is reliable. While the connection lives, TCP is already retransmitting, so a second copy from the application would add only load and duplicates. If the acknowledgement is late, the right action is to wait or to replace the connection.

### Session, liveness and flow control

**Session state** lasts longer than the connection. With a Session Expiry Interval set, the server keeps subscriptions and unacknowledged messages while a client is away. This suits a device that sleeps, but it makes the broker a store whose size depends on absent clients.

**Keep Alive** is a promise by the client: it will let no more than this many seconds pass between control packets. If it has nothing to send, it sends PINGREQ. The server closes the connection after one and a half times the interval with no packet (section 3.1.2.10). The server may impose its own value. Only the side with the promise sends extra traffic, and any packet counts, so a busy connection needs no pings.

**Receive Maximum** limits how many QoS 1 and QoS 2 messages may be unacknowledged. This is credit counted in messages, and an acknowledgement returns it. QoS 0 has no limit in the protocol, so only TCP slows it.

A **will message** is stored on the server at connection time and published if the client disappears. It turns a missing heartbeat into an event that other clients can see.

## AMQP 1.0 in outline

AMQP 1.0 (Advanced Message Queuing Protocol, an OASIS standard) moves messages between applications and queues. It shares a name with AMQP 0-9-1, but the two are different protocols on the wire. This section covers only 1.0.

It has more layers than MQTT:

| Layer | Role | Flow control |
|---|---|---|
| Connection | One TCP connection, with a negotiated maximum frame size | None of its own |
| Channel and session | A numbered channel in each direction; a session pairs two of them | A window counted in transfer frames |
| Link | One-way path between a source and a target, such as a queue and a consumer | Credit counted in messages |

Each frame has an 8-byte header with a 4-byte size, a data offset, a type and a channel number.

The credit design is the part worth studying. The receiver sets **link-credit**, the number of messages it accepts, and the sender reduces it with each delivery. Counts are compared as absolute positions (`delivery-count` plus `link-credit`), so a credit message that crosses data on the way is still interpreted correctly. From this one mechanism the specification builds several behaviours (section 2.6.7 onward): credit 1 fetches one message, a steady top-up gives a push stream, credit 0 pauses. The **drain** flag means "use the credit now or give it up", so that a fetch with a timeout has a definite end.

Delivery guarantees come from **settlement**, which means forgetting the state of a delivery. If the sender settles before sending, the result is at most once. If the receiver settles as soon as it has processed the message, it is at least once. If both follow the full exchange, the specification calls it exactly once (section 2.6.12). This is the same idea as MQTT's three levels, expressed as one question: who forgets first?

## CoAP

CoAP (Constrained Application Protocol, RFC 7252) brings the HTTP model of methods, resources and response codes to devices with little memory, over UDP. It uses port 5683, or 5684 with DTLS (Datagram Transport Layer Security, the TLS variant for datagrams).

### Message format

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+---+---+-------+---------------+-------------------------------+
|Ver| T |  TKL  |      Code     |          Message ID           |
+---+---+-------+---------------+-------------------------------+
|  Token (TKL bytes), options, 0xFF, payload ...
+---------------------------------------------------------------+
```

| Field | Bits | Meaning |
|---|---|---|
| Ver | 2 | Version, always 1 |
| T | 2 | 0 Confirmable, 1 Non-confirmable, 2 Acknowledgement, 3 Reset |
| TKL | 4 | Token length, 0 to 8; RFC 8974 adds longer tokens through values 13 and 14 |
| Code | 8 | 3-bit class and 5-bit detail, written `c.dd`: 0.01 is GET, 2.05 is Content |
| Message ID | 16 | Matches acknowledgements and detects duplicates |

There is no length field for the message. The datagram supplies it, and the marker byte 0xFF separates options from payload. Options are sorted by number and store only the difference from the previous one, so most cost a single byte of header.

### Two identifiers, two jobs

CoAP splits what many protocols mix. The **Message ID** belongs to the message layer: it matches an acknowledgement and detects a duplicate datagram. The **Token** belongs to the request layer: it matches a response to a request.

The split allows two reply styles. A fast server puts the response inside the acknowledgement (**piggybacked**, one round trip and two datagrams). A slow server acknowledges first, which stops the client's retransmissions, and sends the response later in its own message with a new Message ID and the same Token (**separate**). With one identifier this would not work.

### Reliability with four constants

A Confirmable message is resent with exponential backoff until it is acknowledged. The defaults (section 4.8) are an initial timeout of 2 seconds, multiplied by a random factor from 1 to 1.5, and at most 4 retransmissions. A client may have only one outstanding interaction with each server (`NSTART` is 1). That is the whole congestion control. It needs no round-trip measurement, and so it is slow: this suits a sensor, not a file transfer. The RFC forbids lowering the timeout or raising `NSTART` without another mechanism that keeps the network safe.

CoAP also derives how long a receiver must remember a Message ID (247 seconds with the defaults). Few protocols state this, yet every scheme that rejects duplicates depends on it.

### Extensions

- **Observe** (RFC 7641) makes one GET return a series of notifications. The aim is the latest state, not every state, so a server may skip values when the network is slow. At least one notification every 24 hours must be Confirmable, so that a vanished client is eventually removed.
- **Block-wise transfer** (RFC 7959) divides large bodies into blocks of 16 to 1024 bytes, each requested in turn, to avoid IP fragmentation.
- **CoAP over TCP, TLS and WebSockets** (RFC 8323) removes the type and Message ID, since the transport is reliable, and adds a length, since a byte stream has no boundaries. This is a clean demonstration of which fields belonged to the transport.
- **Echo** (RFC 9175) lets a server check a client's address before sending a large response. UDP source addresses can be forged, so a small request that triggers a large reply can be aimed at a victim. The RFC suggests an initial reply of at most 136 bytes when nothing else is known.

## SSH channels

SSH (Secure Shell) is known for remote login, but its connection protocol (RFC 4254) is a general multiplexer. A terminal, forwarded ports and file transfers share one encrypted TCP connection as **channels**. HTTP/2 chose a very similar design nine years later.

**Numbering.** Each side picks its own number for a channel, and messages carry the receiver's number (section 5). No rule about odd and even numbers is needed, and each side can use the number directly as an index in its own table. HTTP/2 instead shares one number space, split by parity.

**Flow control.** Each side grants a window in bytes when the channel opens, and adds to it with `SSH_MSG_CHANNEL_WINDOW_ADJUST`. End-of-file, close and requests use no window, so control can pass when data is blocked. There is no window for the whole connection.

**Accounting.** The credit has to mean the same thing to both sides. RFC 4254 first said the window shrinks by "the amount of data sent". A verified erratum (3878) corrected this to the length of the data with its 4-byte length field included. OpenSSH counts only the data. Two implementations that count differently drift apart by four bytes per message. The Debugging section lists this difference, and the worked examples show the arithmetic.

**Requests without identifiers.** Global requests carry no identifier. Replies must come in the same order as the requests (section 4). This saves a field but forces the peer to answer in order and to answer always. A verified erratum (8764, 2026) had to add that when "want reply" is false, the recipient must not reply at all, even to an unknown request. Otherwise one unexpected reply shifts every later match.

**Head-of-line blocking.** All channels share one TCP connection and one encrypted packet sequence. A lost segment delays all of them. Application-layer multiplexing solves head-of-line blocking between messages, but not the kind caused by loss. That needs independent streams in the transport, as in [[24 - QUIC]].

**Liveness by a request nobody knows.** OpenSSH checks the peer by sending a global request named `keepalive@openssh.com` and asking for a reply. A peer that does not recognise the name still has to answer "failure", and any answer proves it is alive. A well-specified rule for unknown messages gave SSH a heartbeat that the standard never defined.

## RTP and RTCP

RTP (Real-time Transport Protocol, RFC 3550) carries audio and video, normally over UDP. It starts from a different premise: data that arrives late is as useless as data that never arrives. RTP therefore has no retransmission or ordering of its own. It gives the receiver enough information to hide the network's faults.

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+---+-+-+-------+-+-------------+-------------------------------+
|V=2|P|X|  CC   |M|     PT      |       sequence number         |
+---+-+-+-------+-+-------------+-------------------------------+
|                           timestamp                           |
+---------------------------------------------------------------+
|           synchronization source (SSRC) identifier            |
+---------------------------------------------------------------+
```

| Field | Bits | Meaning |
|---|---|---|
| V, P, X, CC | 2, 1, 1, 4 | Version, padding present, header extension present, number of contributing sources |
| M | 1 | Marker; its use depends on the media, for example the end of a video frame |
| PT | 7 | Payload type, which selects the codec |
| Sequence number | 16 | Increases by one per packet: shows loss and reordering |
| Timestamp | 32 | Sampling time of the first byte, in units of the media clock: shows when to play it |
| SSRC | 32 | Random identifier of the source |

The separation of sequence number and timestamp is the main idea. The sequence number says "one packet is missing". The timestamp says "this sound belongs 40 ms after that one". During silence no packets are sent, so the timestamp jumps while the sequence number does not, and the receiver knows that nothing was lost. Packets of one video frame share a timestamp and have different sequence numbers.

The receiver holds packets for a short time in a **jitter buffer** (a small queue that turns uneven arrival into even playback). A larger buffer hides more variation and adds more delay. This is a direct trade between quality and conversation, and only the application can choose.

**RTCP** (the RTP Control Protocol, part of the same RFC) sends regular reports in both directions: loss, jitter, highest sequence number, and timestamps for measuring the round-trip time. Two choices stand out:

- **Control traffic has a budget.** The recommended share is 5 percent of the session bandwidth, divided among all participants. The interval grows with their number, so the total stays constant. It is also varied randomly by a factor from 0.5 to 1.5.
- **Feedback is separate from repair.** Reports describe quality. An extension adds negative acknowledgements that name lost packets (RFC 4585), and the sender decides whether a retransmission can still arrive in time.

## WebRTC transport in outline

WebRTC (Web Real-Time Communication) lets two browsers exchange media and data, often directly. It invents almost nothing at the transport level. It composes existing protocols on one UDP flow:

| Need | Protocol |
|---|---|
| Find a path through NATs | ICE (Interactive Connectivity Establishment, RFC 8445) with STUN checks and TURN relays, see [[13 - NAT, Firewalls and Middleboxes]] |
| Agree on keys | DTLS |
| Protect media | SRTP (Secure RTP, RFC 3711), with keys from DTLS |
| Carry data channels | SCTP inside DTLS (RFC 8831 and RFC 8261), see [[23 - SCTP, MPTCP and Other Transports]] |

**One port for everything.** Each extra UDP flow needs its own NAT mapping, so implementations must support RTP and RTCP on a single flow (RFC 8834, section 4.5), and STUN, DTLS and SRTP share it as well. None of these protocols has a common type field. The receiver separates them by the value of the first byte. RFC 9443 gives the current ranges:

| First byte | Protocol |
|---|---|
| 0 to 3 | STUN |
| 16 to 19 | ZRTP |
| 20 to 63 | DTLS |
| 64 to 79 | TURN channel if it comes from a TURN server, else QUIC |
| 80 to 127 | QUIC |
| 128 to 191 | RTP or RTCP |
| 192 to 255 | QUIC |

The ranges are a result of each protocol's own header. RTP begins with version 2 in the top two bits, which gives 128 to 191. A designer of a UDP protocol should expect to share a port one day and should choose the first byte deliberately.

**Data channels** offer a choice for each channel: ordered or unordered, and reliable, limited by number of retransmissions, or limited by lifetime (RFC 8832). An unordered channel with zero retransmissions behaves like UDP with encryption and congestion control. Large messages used to block other channels, so RFC 8831 advises at most 16 KB per message until message interleaving (RFC 8260) is supported.

**Consent.** A browser must not become a tool for flooding someone. It may send only while the other side keeps agreeing, shown by authenticated STUN replies. Consent ends after 30 seconds without a valid reply, and checks are sent about every 5 seconds, varied by 20 percent (RFC 7675). This is a heartbeat with a security purpose: silence means stop.

**Congestion control** is required, but RFC 8834 (section 7) says no standard algorithm for interactive media existed when it was written. Endpoints must also implement a circuit breaker (RFC 8083) that stops transmission in extreme congestion. RFC 8888 standardises the feedback format, so the algorithm can change without changing the wire. See [[22 - Congestion Control]].

## The mechanisms side by side

### Framing and identifiers

| Protocol | Boundary | Smallest overhead per message | Identifier |
|---|---|---|---|
| gRPC | 4-byte length | 5 bytes, plus 9 for an HTTP/2 frame | HTTP/2 stream |
| WebSocket | 7, 16 or 64-bit length | 2 bytes from the server, 6 from the client | None |
| Server-Sent Events | Blank line | 8 bytes: `data: ` and two line ends | Optional `id` |
| MQTT 5.0 | 1 to 4-byte length | 2 bytes, plus topic and properties | Topic and packet identifier |
| AMQP 1.0 | 4-byte frame size | 8 bytes, plus the transfer performative | Channel, link, delivery |
| CoAP over UDP | Datagram | 4 bytes, plus token and options | Token and Message ID |
| SSH | 4-byte packet length | At least 5 bytes, 4 of padding, 9 of channel data header, and a MAC | Channel |
| RTP | Datagram | 12 bytes | SSRC and sequence number |

### Liveness

| Protocol | Mechanism | Who sends | When the peer is declared dead |
|---|---|---|---|
| TCP keepalive on Linux | Empty probes, off unless the socket asks | Either | 2 hours idle, then 9 probes 75 seconds apart (defaults) |
| gRPC | HTTP/2 PING | Client (off by default) and server | 20 seconds without an answer |
| WebSocket | Ping and pong | Either; not browser scripts | Not specified |
| Server-Sent Events | Comment lines | Server | Not specified |
| MQTT | Any packet, or PINGREQ | Client | Server: 1.5 times Keep Alive |
| AMQP 1.0 | Any frame, or an empty frame | Both, on request | The peer's own threshold; it should advertise half of it |
| SSH (OpenSSH) | Global request | Either; off by default on the client | Interval times 3 missed replies |
| RTP and RTCP | Regular reports | All | 5 report intervals |
| ICE consent | STUN request | Each sender | 30 seconds |

Three styles are visible. An **echo** (PING and PONG) proves both directions and measures the round trip, but costs two messages. A **promise** (MQTT, AMQP) costs one message, and nothing on a busy connection, but proves only one direction. A **report** (RTCP) does useful work and shows liveness as a side effect.

AMQP's rule that a peer should advertise half its real threshold, and MQTT's factor of 1.5, solve the same problem: a heartbeat sent exactly on time arrives late. Put the margin in the specification, or implementers will disagree about it.

TCP keepalive proves only that the peer's kernel answers. A stuck process passes. An application heartbeat goes further, but a PING answered by a library thread still says nothing about the business logic. gRPC treats that as a separate concern and calls it health checking.

The Linux defaults, for reference (Documented in `ip-sysctl.rst`):

```properties
net.ipv4.tcp_keepalive_time = 7200
net.ipv4.tcp_keepalive_intvl = 75
net.ipv4.tcp_keepalive_probes = 9
```

### How long may a connection be silent?

| Device or rule | Idle limit |
|---|---|
| NAT, UDP mapping, by requirement | At least 2 minutes (RFC 4787, REQ-5), but many real devices use less (RFC 8085, section 3.5) |
| NAT, established TCP, by requirement | At least 2 hours 4 minutes (RFC 5382, REQ-5) |
| AWS NAT gateway | 350 seconds, then a reset on the next packet |
| AWS Network Load Balancer, TCP | 350 seconds by default, can be set from 60 to 6000 |
| AWS Application Load Balancer | 60 seconds by default, can be set from 1 to 4000 |

AWS values were read on 2026-12-24. For UDP, RFC 8085 says keepalives SHOULD NOT be sent more often than every 15 seconds and should be avoided where possible, because on battery-powered devices they can decide the power use.

**Rule of thumb:** set the heartbeat interval to less than half of the shortest idle limit on the path, so that one lost heartbeat is harmless. To test it, leave a connection idle for longer than each limit and check that the next message succeeds.

### Backpressure

| Protocol | Credit unit | Scope | What happens at the limit |
|---|---|---|---|
| HTTP/2 and gRPC | Bytes | Stream and connection | Writer blocks |
| SSH | Bytes | Channel | Writer blocks |
| AMQP 1.0 | Messages, and frames per session | Link and session | Sender pauses |
| MQTT 5.0 | Unacknowledged messages (QoS 1 and 2) | Connection | Sender pauses; QoS 0 is not limited |
| CoAP | One outstanding interaction | Peer | Client waits |
| WebSocket, Server-Sent Events | None; TCP window only | Connection | Data collects in the sender |
| RTP | None; congestion feedback | Path | Encoder lowers quality, or drops |

Bytes bound memory exactly, but a receiver of whole messages may be unable to use half of one. Message credit fits a consumer that thinks in units of work, but one huge message can break the memory plan, so it needs a size limit as well. MQTT and AMQP both have one (Maximum Packet Size and `max-message-size`).

When a sender cannot slow down, for example a sensor or a price feed, the protocol must choose what to lose. The good options are to keep only the newest value (CoAP Observe), to lower quality (RTP), or to disconnect the slow consumer and let it resume (Server-Sent Events with an `id`). An unlimited queue is not an option. It turns a slow client into a server crash.

## Worked examples

> [!info] How these examples were built
> All bytes were built offline in Python from the field definitions in the cited specifications. The CoAP and RTP bytes were decoded again with scapy, and the WebSocket bytes match the example in RFC 6455, section 5.7. The scenarios, addresses and measurements are illustrative. Nothing was captured from a network.

### One gRPC message, 21 bytes

The request is a Protocol Buffers message with field 1 set to the string `alice`.

```text
00 00 0c  00  01  00 00 00 01   HTTP/2 frame: length 12, type DATA, END_STREAM, stream 1
00  00 00 00 07                 gRPC prefix: not compressed, length 7
0a 05 61 6c 69 63 65            Protobuf: field 1, length 5, "alice"
```

9 + 5 + 7 = 21 bytes. There are three length fields for five letters: 12 for the HTTP/2 frame, 7 for the message, 5 for the string. Each belongs to a layer that may be processed by different code. This is before TLS, TCP and IP, and does not count the header fields sent in the HEADERS frames.

### One masked WebSocket frame

```text
81                    FIN = 1, opcode 1 (text)
85                    MASK = 1, length 5
37 fa 21 3d           masking key
7f 9f 4d 51 58        "Hello" XOR key: 48^37=7f, 65^fa=9f, 6c^21=4d, 6c^3d=51, 6f^37=58
```

| Payload | Header from server | Header from client |
|---|---|---|
| 0 to 125 bytes | 2 | 6 |
| 126 to 65,535 bytes | 4 | 8 |
| 65,536 bytes and more | 10 | 14 |

### A CoAP request, its reply and a lost acknowledgement

```text
Request, 17 bytes
41           Ver 1, Confirmable, token length 1
01           Code 0.01, GET
7d 34        Message ID 0x7d34
4a           Token
bb           option delta 11 (Uri-Path), length 11
74 65 6d 70 65 72 61 74 75 72 65    "temperature"

Response, 11 bytes, inside the acknowledgement
61           Ver 1, Acknowledgement, token length 1
45           Code 2.05, Content (2 << 5 | 5 = 0x45)
7d 34        same Message ID
4a           same Token
c0           option delta 12 (Content-Format), length 0, meaning 0, text/plain
ff           payload marker
32 32 2e 39  "22.9"
```

Now suppose nothing gets through. With the default constants, the client sends at these times:

| Attempt | Timeout started | Sent at, factor 1.0 | Sent at, factor 1.5 |
|---|---|---|---|
| First | 2 s | 0 s | 0 s |
| Retransmission 1 | 4 s | 2 s | 3 s |
| Retransmission 2 | 8 s | 6 s | 9 s |
| Retransmission 3 | 16 s | 14 s | 21 s |
| Retransmission 4 | 32 s | 30 s | 45 s |
| Give up | - | 62 s | 93 s |

The timeout column shows the values for factor 1.0. The last retransmission can leave 45 seconds after the first (MAX_TRANSMIT_SPAN). To reject duplicates safely, the receiver must remember the Message ID for the whole exchange: 45 + 2 × 100 + 2 = 247 seconds, where 100 seconds is the assumed maximum one-way delay and 2 seconds the processing time.

A 16-bit Message ID that must not repeat within 247 seconds allows 65,536 / 247, about 265 messages per second to one peer. An identifier's size and lifetime together set a rate limit.

### MQTT topic aliases

A QoS 1 PUBLISH of `22.9` to the topic `sensors/t1`:

```text
32 13                                    PUBLISH, QoS 1; 19 bytes follow
00 0a 73 65 6e 73 6f 72 73 2f 74 31      topic, 10 characters
00 01                                    packet identifier 1
00                                       no properties
32 32 2e 39                              "22.9"
```

That is 21 bytes for a 4-byte value. With an alias, the first message is 24 bytes (3 more for the alias property) and each later one is 14 bytes, because the topic is empty:

```text
32 0c  00 00  00 02  03 23 00 01  32 32 2e 39
```

The saving is 7 bytes per message, so the 3 extra bytes are recovered by the second message. For a 60-character topic the saving is 57 bytes. The cost is state: both sides must hold the same table, and it dies with the connection. The MQTT acknowledgement (PUBACK) is 4 bytes, but it travels in a TCP segment with at least 40 bytes of IPv4 and TCP headers. For small messages the number of packets matters more than the size of the header.

### An RTP packet and three calculations

```text
80           version 2, no padding, no extension, no contributing sources
ef           marker 1, payload type 111
1a 2b        sequence number 6699
00 0e a6 00  timestamp 960,000
11 22 33 44  SSRC
```

**Overhead.** Take audio at 32 kbit/s in 20 ms packets, with the 48 kHz clock that the Opus codec uses. Each packet covers 960 clock ticks and has 80 bytes of payload. Add 12 (RTP), 10 (default SRTP tag), 8 (UDP) and 20 (IPv4): 130 bytes, 50 times per second, which is 52 kbit/s. Headers and tag are 50 of 130 bytes, or 38 percent. Doubling the packet duration to 40 ms halves the packet rate and gives 210 bytes 25 times per second, or 42 kbit/s, but adds 20 ms of delay and loses twice as much sound with each lost packet.

**Round-trip time without synchronised clocks.** This example is from RFC 3550, section 6.4.1. A sender report leaves at time LSR. The receiver waits DLSR before it answers. The answer arrives at A.

```text
A     = 0xb710:8000 = 46864.500 s
LSR   = 0xb705:2000 = 46853.125 s
DLSR  = 0x0005:4000 =     5.250 s
RTT   = 46864.500 - 46853.125 - 5.250 = 6.125 s
```

A and LSR come from the sender's clock, and DLSR is a duration on the receiver's clock. No two clocks are compared. A protocol that must measure the round trip while the peer may delay its answer needs exactly this field. QUIC has the same idea in its ACK Delay.

**Jitter.** Packets are sent every 20 ms and arrive at 50, 70, 95, 112 and 130 ms. The spacing errors are 0, +5, -3 and -2 ms, or 0, 240, -144 and -96 ticks. RFC 3550 smooths them with J = J + (|D| - J) / 16:

```text
0 -> 0.0 -> 15.0 -> 23.1 -> 27.6 ticks    (27.6 / 48 = 0.58 ms)
```

The estimate rises slowly, because each sample has a weight of only 1/16. It is meant for reports, not for reacting to a single late packet.

### One keystroke in SSH, 64 bytes

The payload is a channel data message: type (1), channel (4), string length (4) and one character (1), which is 10 bytes. In front are the packet length (4) and padding length (1): 15 bytes. The total must be a multiple of the cipher block size, here 16, with at least 4 bytes of padding. 15 + 4 = 19 is not a multiple, so padding grows to 17 and the total is 32. A 32-byte MAC (message authentication code, HMAC-SHA2-256) makes 64 bytes. With 40 bytes of IPv4 and TCP headers, 104 bytes carry one character. For interactive use this is fine. It shows why small messages should be combined where delay allows it.

### Windows limit throughput

One window of data can be sent per round trip, so the maximum rate is window / RTT.

| Window | RTT | Maximum rate |
|---|---|---|
| 65,535 bytes (HTTP/2 initial) | 0.5 ms | 1.05 Gbit/s |
| 65,535 bytes (HTTP/2 initial) | 50 ms | 10.5 Mbit/s |
| 2 MiB (OpenSSH channel) | 100 ms | 168 Mbit/s |

The same setting is invisible inside a datacenter and disabling between continents. This is why grpc-go estimates the bandwidth-delay product with its own PING frames and enlarges its windows, up to 16 MiB (`internal/transport/bdp_estimator.go`).

**Credit that leaks.** Suppose one SSH side subtracts 4 bytes more per message than the other side returns. Starting from a 2 MiB window, 2,097,152 / 4 = 524,288 messages later the sender believes that the window is zero, and the channel stops. This is a calculation, not an observed fault, but it shows how a small ambiguity in a specification becomes a stall that appears only after hours.

### Retries: how a small failure grows

**Across layers.** Three services call each other in a chain, and each makes up to 3 attempts. If the last one fails, it receives 3 × 3 × 3 = 27 requests for one user action. Retry at one layer only, or share a budget.

**With a budget.** Take gRPC's example values, `maxTokens` 10 and `tokenRatio` 0.1. Retries stop when the count reaches 5, so 5 failures in a row are enough. In a steady state, 10 successes pay for 1 failure. If more than 1 in 11 calls fails (9 percent), the count falls and retries stop. The server then sees only the original load.

**Backoff.** With `initialBackoff` 0.1 s, multiplier 2 and 4 attempts, the nominal delays are 0.1, 0.2 and 0.4 s. With the random factor of 0.8 to 1.2, all retries happen within 0.56 to 0.84 s of waiting. A server that restarts in 10 seconds will not be back. Retries cover short faults, not outages.

### A keepalive that kills the connection

A Go client sends a PING every 60 seconds because a NAT drops idle connections. One long stream is open, and the server sends nothing. The server uses the defaults: a minimum interval of 5 minutes, and it closes the connection when it has counted more than 2 violations.

| Time | Event | Violations |
|---|---|---|
| 60 s | First PING, nothing to compare with | 0 |
| 120 s | 60 s after the previous one | 1 |
| 180 s | 60 s after the previous one | 2 |
| 240 s | 60 s after the previous one | 3: `GOAWAY`, `too_many_pings` |

The connection closes after about four minutes. grpc-go then doubles its interval for new connections (`clientconn.go`), so it closes again after 8 and then 16 minutes, and only then is the interval (8 minutes) long enough. The fault seems to cure itself, but by then the interval may be too long for the NAT that caused the change. If the server sends any data or headers in between, the count returns to zero, so the fault appears only on quiet streams and never in a busy test. The fix is on the server: permit the interval that clients really need.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Frame your own messages, even on top of a framed layer.** | A few bytes per message. In return, lower layers may split and merge freely. | gRPC's prefix inside HTTP/2 DATA; WebSocket allows intermediaries to refragment (RFC 6455, section 5.4). |
| **Let control messages pass data.** | Large messages must be divided, and the receiver must handle interruptions. | WebSocket control frames between fragments; SSH and HTTP/2 control messages use no window. SCTP needed RFC 8260 later. |
| **Separate the identifier of a transmission from that of a request.** | One more field. In return, acknowledgements and answers can travel at different times. | CoAP Message ID and Token (RFC 7252, sections 4.4 and 5.3.1). |
| **State how long identifiers must be remembered.** | You must assume a maximum packet lifetime. | CoAP's EXCHANGE_LIFETIME of 247 seconds; MQTT QoS 2 uses a further exchange in place of a timer. |
| **Make "not processed" a message.** | The server must track what it has handed to the application. | `GOAWAY` and `REFUSED_STREAM` allow safe retries without idempotency (RFC 9113, section 6.8; gRPC A6). |
| **Send durations, not clock times, between machines.** | Time in transit is not counted. | `grpc-timeout`; DLSR in RTCP. |
| **Give the receiver credit to grant, and define the unit exactly.** | More state, and stalls when the window is too small. | AMQP link credit; SSH erratum 3878, where a four-byte ambiguity remained for years. |
| **Specify what to do with unknown messages.** | Restricts implementers a little. | OpenSSH built a heartbeat on the mandatory failure reply. Erratum 8764 had to forbid a reply when none was requested. |
| **Put the heartbeat margin and limits into the specification.** | Less freedom to tune. | MQTT's 1.5 factor, AMQP's half value, the 4-second minimum of ICE consent, gRPC's ping policing after the event. |
| **Give control traffic a budget.** | Slower detection in large groups. | RTCP's 5 percent. |
| **Do not repeat work that the layer below does.** | Recovery then depends on noticing that the connection is dead. | MQTT 5.0 forbids resending on a live connection; CoAP over TCP removes acknowledgements (RFC 8323). |
| **Decide what is lost when the receiver is slow.** | You must know the meaning of the data. | CoAP Observe keeps the latest state; RTP drops what is late; data channels let the application choose. |
| **Build in a resume position.** | The server must keep history. | `Last-Event-ID`; MQTT sessions. WebSocket has none, and each application invents its own. |
| **Choose the first byte with care.** | Some values are lost. | First-byte separation in WebRTC, and the constraint it placed on QUIC (RFC 9443). |

Two larger patterns stand behind the table.

**Reuse against fit.** gRPC gained multiplexing, compression, proxies and tooling by building on HTTP/2, and inherited its limits: no access from browser scripts, and a status that ordinary HTTP tools misread. CoAP rebuilt the HTTP model for small devices, and had to define its own reliability, congestion control and transfers of large bodies. A new protocol should list what it would inherit from each candidate, including the problems, before it chooses.

**Delivery guarantees end where state is forgotten.** At most once, at least once and exactly once differ only in who keeps state, and for how long. AMQP says this openly by calling it settlement. For work that must happen once from end to end, the application needs its own identifier for the operation and must store it together with the result. No transport or broker can do this for it. This is the end-to-end argument in practice, see [[37 - Protocol Design - Principles]].

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Quiet streams end after a fixed time, such as 60 or 350 seconds | Idle timer of a load balancer or NAT | Heartbeat below half the limit, with traffic that the device counts; or raise the limit |
| gRPC connection closes with `too_many_pings` | Client pings more often than the server permits, or without active calls | Align both sides; permit the interval on the server |
| gRPC calls hang without an error | No deadline set | Set a deadline on every call and pass it on |
| Monitoring shows only HTTP 200, but clients report errors | gRPC status is in the trailers | Measure `grpc-status` |
| Load on a failing service multiplies | Retries at several layers, or without a budget | Retry at one layer, with jitter, throttling and pushback |
| A payment or job runs twice | Retry of a call that was not idempotent; at-least-once delivery | Operation identifier stored with the result |
| Some servers are busy and new ones stay idle | Long-lived connections behind a layer 4 balancer | Maximum connection age with random variation, or balance per call |
| Memory grows in a WebSocket server | Slow clients and no application flow control | Limit the queue per client; drop, merge or disconnect |
| Two gRPC streams stop with no error | Both sides write and neither reads | Read and write independently |
| Events arrive in groups | A proxy buffers the response | Disable buffering on that route |
| Throughput is good locally and poor over a long distance | Flow-control window smaller than bandwidth × RTT | Larger or adaptive window |
| Many clients reconnect at the same moment after a restart | Fixed reconnection delay | Exponential backoff with jitter |
| MQTT messages are acknowledged but lost | Acknowledged before processing | Acknowledge after the work is stored |
| Voice is broken although no packets are lost | Jitter larger than the jitter buffer | Larger or adaptive buffer; find the queue that causes it |
| CoAP device receives the same command twice | Acknowledgement lost and duplicates not rejected | Remember Message IDs for the exchange lifetime, or make the command idempotent |

## Debugging

Work from the outside in: is the connection open, does data move, do messages move, does the application answer?

**Sockets first.** `ss -tnoi` shows timers and TCP state for each connection. A Recv-Q that stays above zero means that the local application is not reading. A Send-Q that stays high means the peer or the path is not accepting data. This tells you which side causes the backpressure before you look at any protocol. See [[36 - Measuring and Debugging Networks]].

**Then the messages.** Wireshark decodes all of these protocols if it can read the content, which usually requires the TLS keys. Useful display filters:

| Question | Filter |
|---|---|
| Why did the server close the HTTP/2 connection? | `http2.goaway.error` |
| Which gRPC messages were sent? | `grpc.message_length` |
| WebSocket pings, pongs and closes | `websocket.opcode >= 8` |
| Which Keep Alive did the MQTT client request? | `mqtt.kalive` |
| CoAP retransmissions | `coap.retransmitted` |
| Packets of one media source | `rtp.ssrc == 0x11223344` |
| Jitter reported by the receiver | `rtcp.ssrc.jitter` |

**Then the library.** For grpc-go, set `GRPC_GO_LOG_VERBOSITY_LEVEL=99` and `GRPC_GO_LOG_SEVERITY_LEVEL=info`. gRPC libraries based on the C core use `GRPC_TRACE`, where `flowctl` shows flow control. `ssh -vvv` prints channel numbers and window adjustments.

**Close codes.** WebSocket 1000 is a normal close, 1001 going away, 1002 a protocol error, 1009 a message that is too big. Code 1006 is never sent on the wire. The local side reports it when the connection ended without a Close frame, so look for a network fault, a proxy or a crash.

**Timing is evidence.** A failure after a constant idle time points to a timer. Compare it with the table of idle limits. A failure after a constant number of bytes points to a window or a size limit. A failure at random points to loss or overload.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| SSH window accounting | The window shrinks by the length of the data, with the length field included (RFC 4254, section 5.2, as corrected by verified erratum 3878) | OpenSSH V_10_6_P2 subtracts only the data bytes in `channels.c`, both when sending and when receiving | An implementation written from the corrected text counts 4 bytes more per message than OpenSSH. Test long transfers against it. |
| SSH data beyond the window | The receiver MAY ignore it (section 5.2) | OpenSSH accepts it with a log message, and disconnects when the excess passes 10 percent of the maximum window | Do not rely on tolerance. |
| HTTP/2 PING frequency | A PING without the ACK flag MUST be answered (RFC 9113, section 6.7); section 10.5 allows for abuse of such frames | gRPC servers close the connection when pings come more often than their policy allows (`http2_server.go` in grpc-go, and gRPC proposal A8) | The interval must be agreed with the server's operator. |
| HTTP/2 PING and idle timers | PING can show whether an idle connection still works (section 6.7); intermediaries' idle timers are not covered | AWS Application Load Balancers do not support PING frames, and these do not reset the idle timeout | Use application messages or a longer timeout. The gRPC guide's advice to use keepalive behind load balancers does not hold here. |
| WebSocket ping | Any endpoint MAY send a ping (RFC 6455, section 5.5.2) | The browser API does not expose it (WHATWG WebSockets Standard, section 5) | Send pings from the server, or define a heartbeat message. |
| Interleaving in data channels | RFC 8831 says it SHOULD be used; RFC 8835, section 3.5, says I-DATA MUST be supported | Two standards of the same date differ in strength | Follow the stricter one, and keep messages small when the peer does not negotiate it. |
| gRPC retry of unstarted calls | `PROTOCOL-HTTP2.md` says calls "that cannot be proven to have started will not be retried" | Proposal A6 and the libraries do retry calls that are known not to have reached the application | A6 is the more specific document. Expect transparent retries even with no retry policy. |

## Checklist

- [ ] Each message has an explicit boundary that does not depend on how lower layers split data.
- [ ] A maximum message size exists, is communicated, and has a defined error.
- [ ] Large messages cannot block control messages or other streams.
- [ ] Every request has a deadline, sent as a duration and passed on to later calls.
- [ ] The protocol can say "not processed, safe to retry".
- [ ] Each operation is marked as safe or unsafe to repeat. Unsafe ones carry an operation identifier.
- [ ] Retries have backoff, jitter, a budget and a server-side stop signal, and happen at one layer.
- [ ] The receiver grants credit, and the specification defines which bytes or messages count.
- [ ] It is defined what happens to a slow consumer.
- [ ] Heartbeat interval, margin, direction and permitted minimum are specified.
- [ ] The interval has been compared with every idle timer on the real path.
- [ ] A peer can reconnect and resume, or the loss is documented.
- [ ] Reconnection is spread randomly.
- [ ] Shutdown is announced before the connection closes.
- [ ] Behaviour for unknown message types is defined.

## Try it yourself

- **See an idle timer.** Goal: between two network namespaces, with connection tracking and a short timeout in the middle, keep one connection silent and one with a heartbeat. Observe which one survives and what the silent side notices, and when.
- **Watch backpressure travel.** Goal: write a loopback sender and a receiver that stops reading. Observe Recv-Q, Send-Q and the moment when the sender's write blocks. Then repeat with a WebSocket library and find where the data collects.
- **Cause a deadlock.** Goal: make two programs that both send a large message before reading. Observe the sockets when they stop, then find the smallest change to the protocol that prevents it.
- **Measure a retry storm.** Goal: simulate three layers with three attempts each and a failing last layer. Observe the number of requests it receives, first without and then with a retry budget.

## Sources

Standards:

- RFC 3550, RTP: A Transport Protocol for Real-Time Applications, sections 5.1, 6.2, 6.3.5 and 6.4.1, and Appendix A.8.
- RFC 3711, The Secure Real-time Transport Protocol (SRTP).
- RFC 4253, The Secure Shell (SSH) Transport Layer Protocol, section 6; RFC 6668, SHA-2 Data Integrity Verification for the Secure Shell (SSH) Transport Layer Protocol.
- RFC 4254, The Secure Shell (SSH) Connection Protocol, with verified errata 3878 and 8764.
- RFC 4585, Extended RTP Profile for RTCP-Based Feedback (RTP/AVPF).
- RFC 4787, NAT Behavioral Requirements for Unicast UDP, and RFC 5382, NAT Behavioral Requirements for TCP.
- RFC 6455, The WebSocket Protocol; RFC 7692, Compression Extensions for WebSocket; RFC 8441 and RFC 9220, Bootstrapping WebSockets with HTTP/2 and HTTP/3.
- RFC 7252, The Constrained Application Protocol (CoAP); RFC 7641, Observing Resources; RFC 7959, Block-Wise Transfers; RFC 8323, CoAP over TCP, TLS, and WebSockets; RFC 8974, Extended Tokens; RFC 9175, Echo, Request-Tag, and Token Processing.
- RFC 7587, RTP Payload Format for the Opus Speech and Audio Codec.
- RFC 7675, STUN Usage for Consent Freshness; RFC 8445, Interactive Connectivity Establishment (ICE).
- RFC 8083, Circuit Breakers for Unicast RTP Sessions; RFC 8888, RTCP Feedback for Congestion Control.
- RFC 8085, UDP Usage Guidelines, section 3.5.
- RFC 8260, Stream Schedulers and User Message Interleaving for SCTP; RFC 8261, DTLS Encapsulation of SCTP Packets.
- RFC 8831, WebRTC Data Channels; RFC 8832, WebRTC Data Channel Establishment Protocol; RFC 8834, Media Transport and Use of RTP in WebRTC; RFC 8835, Transports for WebRTC.
- RFC 9110, HTTP Semantics, sections 9.2.2 and 10.2.3; RFC 9113, HTTP/2, sections 5.2, 6.7, 6.8, 6.9 and 10.5.
- RFC 9443, Multiplexing Scheme Updates for QUIC.
- MQTT Version 5.0, OASIS Standard, sections 1.5.5, 2.1, 3.1.2, 3.3.2, 4.1 to 4.3, 4.4, 4.8.2, 4.9 and 4.10.
- AMQP Version 1.0, OASIS Standard, Part 2: Transport.
- WHATWG HTML Standard, section 9.2, Server-sent events, and WHATWG WebSockets Standard, both read 2026-12-24.

Errata pages for RFC 3550, 4254, 6455, 7252 and 7641 were read on 2026-12-24.

Project documentation and source code:

- The GitHub repository `grpc/grpc` at tag v1.86.1: `doc/PROTOCOL-HTTP2.md`, `doc/PROTOCOL-WEB.md`, `doc/keepalive.md`, `doc/trace_flags.md`.
- The GitHub repository `grpc/proposal`, read 2026-12-24: A6 (client retries), A8 (client-side keepalive), A9 (server-side connection management), G2 (gRPC over HTTP/3).
- The gRPC guides on deadlines, flow control, keepalive and retry at grpc.io, read 2026-12-24.
- The GitHub repository `grpc/grpc-go` at tag v1.86.0: `clientconn.go`, and in `internal/transport/` the files `defaults.go`, `http2_client.go`, `http2_server.go`, `bdp_estimator.go`.
- The GitHub repository `openssh/openssh-portable` at tag V_10_6_P2: `channels.c`, `channels.h`, `clientloop.c`, `ssh_config.5`.
- Linux v7.4 `Documentation/networking/ip-sysctl.rst`.
- Wireshark display filter reference, read 2026-12-24.
- AWS documentation, read 2026-12-24: Edit attributes for your Application Load Balancer; Update the TCP idle timeout for your Network Load Balancer listener; Troubleshoot NAT gateways.

## Self-check questions

1. Why does gRPC need its own length prefix when HTTP/2 frames already have one?
2. A server resets a stream with `REFUSED_STREAM`. Why may the client retry even a request that is not idempotent?
3. What do CoAP's Message ID and Token each identify, and which reply style depends on the difference?
4. What is the purpose of the second round trip in MQTT QoS 2?
5. Why does a WebSocket client mask its data, even inside TLS?
6. Your gRPC stream through an AWS Application Load Balancer ends after 60 quiet seconds, although client keepalive is on. Why?
7. How can an RTP sender measure the round-trip time when the receiver answers late and the clocks differ?
8. A stream has a window of 65,535 bytes and an RTT of 100 ms. What is its maximum rate?

> [!success]- Answers
> 1. DATA frame boundaries have no meaning to gRPC. An implementation may split or merge them, so a message can span several frames, or one frame can hold several messages.
> 2. The code states that no processing took place. The uncertainty that makes retries dangerous is gone.
> 3. The Message ID identifies one transmission, for acknowledgement and duplicate detection. The Token identifies the request. The separate response depends on it, because it arrives in a different message with a new Message ID.
> 4. It lets both sides forget. PUBREL says that the message will not be sent again, so the receiver can drop the identifier. PUBCOMP says that the identifier can be reused.
> 5. So that a hostile script cannot choose the bytes on the wire and mislead an intermediary into seeing an HTTP request. The rule applies with or without TLS.
> 6. That load balancer does not count HTTP/2 PING frames as activity. Send application messages or raise the idle timeout.
> 7. The receiver reports the last sender timestamp it saw and how long it waited. The sender subtracts both from its own current time, so only durations and one clock are used.
> 8. 65,535 × 8 / 0.1 s = about 5.2 Mbit/s, however fast the link is.

**Next:** [[32 - Serialization and Wire Formats]]
