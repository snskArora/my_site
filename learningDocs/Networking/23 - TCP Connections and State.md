#networking #l4

# TCP Connections and State

> [!abstract] What you will learn
> - Every field of the TCP header, how options are encoded, and why 40 bytes of option space limits everything TCP can still become.
> - What identifies a connection, how initial sequence numbers are chosen, and what the three-way handshake really proves.
> - The full state machine: which side waits, for what, and for how long.
> - How a connection ends: close, half-close, reset, and why TIME-WAIT exists and who pays for it.
> - How Linux handles a flood of new connections: request sockets, the accept queue, SYN cookies and TCP Fast Open.
> - How dead peers are detected (retransmission limits, user timeout, keepalive), and why ephemeral ports run out.
> - What TCP-AO and the old MD5 option protect.
> - Which `ss` columns and kernel counters show each of these at work.

## Summary

TCP (Transmission Control Protocol) gives two programs a reliable, ordered stream of bytes over a network that loses, reorders and duplicates packets. The current specification is RFC 9293 (August 2022, also STD 7). It replaced RFC 793 from 1981, so treat "RFC 793" in older text as history.

A TCP connection is not a thing in the network. It is two blocks of memory, one at each end, that agree about a pair of sequence number spaces. RFC 9293 calls each block a Transmission Control Block (TCB). Everything in this file is about creating, maintaining and destroying that agreement when any packet may be lost, delayed, repeated or forged.

- **Opening** takes three segments. Each side states its own initial sequence number and proves it received the other's. This rejects old duplicate SYNs, and it gives the server weak proof that the client can receive at its claimed address.
- **Closing** is done separately for each direction with a FIN. The side that closes first normally ends in TIME-WAIT, where it keeps a small record so that late segments cannot damage a later connection with the same addresses and ports.
- **Aborting** takes one segment, an RST. It is immediate, unacknowledged, and discards data.
- **Detecting death** is only possible by sending something. A silent TCP connection stays "established" forever.

Sequence numbers during data transfer, retransmission and windows are in [[24 - TCP Reliability and Flow Control]]. Congestion control is in [[25 - Congestion Control]]. The socket calls are in [[19 - Sockets and IO Models]].

## The TCP header

The header is 20 bytes, plus 0 to 40 bytes of options. All fields are big-endian (most significant byte first). This is the layout in RFC 9293 section 3.1, with the flag bit that RFC 9768 assigned in 2026.

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-------------------------------+-------------------------------+
|          Source Port          |       Destination Port        |
+-------------------------------+-------------------------------+
|                        Sequence Number                        |
+---------------------------------------------------------------+
|                    Acknowledgment Number                      |
+-------+-----+-+-+-+-+-+-+-+-+-+-------------------------------+
| Data  |Rsrvd|A|C|E|U|A|P|R|S|F|                               |
| Offset|     |E|W|C|R|C|S|S|Y|I|            Window             |
|       |     | |R|E|G|K|H|T|N|N|                               |
+-------+-----+-+-+-+-+-+-+-+-+-+-------------------------------+
|           Checksum            |         Urgent Pointer        |
+-------------------------------+-------------------------------+
|                    Options (0 to 40 bytes)                    |
+---------------------------------------------------------------+
```

| Field | Bits | Meaning |
|---|---|---|
| Source Port, Destination Port | 16 + 16 | Select the program at each end. |
| Sequence Number | 32 | Number of the first data byte in this segment. If SYN is set, it is the initial sequence number (ISN) itself, and the first data byte is ISN+1. |
| Acknowledgment Number | 32 | The next sequence number the sender of this segment expects. Valid only when ACK is set, which is every segment after the first SYN of a normal open (an RST may lack it). |
| Data Offset | 4 | Header length in 32-bit words, so 5 to 15, or 20 to 60 bytes. |
| Reserved (Rsrvd) | 3 | Sent as zero, ignored on receipt. RFC 9293 lists 4 reserved bits; RFC 9768 has since assigned one as AE. |
| AE, CWR, ECE | 1 each | Explicit Congestion Notification feedback. See [[25 - Congestion Control]]. |
| URG | 1 | The Urgent Pointer is valid. RFC 9293 section 3.8.5 discourages new use of the urgent mechanism. |
| ACK | 1 | The Acknowledgment Number is valid. |
| PSH | 1 | Push: deliver buffered data to the application without waiting for more. |
| RST | 1 | Reset: abort the connection now. |
| SYN | 1 | Synchronize sequence numbers. Used only when opening. |
| FIN | 1 | The sender will send no more data. |
| Window | 16 | How many bytes the sender of this segment will accept, beginning at the Acknowledgment Number. Shifted left if window scaling was agreed, but never in a segment with SYN set. |
| Checksum | 16 | Internet checksum over a pseudo-header, the TCP header and the data. Mandatory for both sides. |
| Urgent Pointer | 16 | Offset from the Sequence Number to the byte after the urgent data. |

Three things are missing, and each absence is a design decision:

- **No length field.** The data length is the IP length minus the IP and TCP header lengths. TCP depends on IP for framing.
- **No version field.** TCP can only evolve through options and reserved bits.
- **No connection identifier.** The IP addresses are part of the identity, so a connection cannot survive an address change. QUIC and Multipath TCP both exist partly to fix this ([[27 - QUIC]], [[26 - SCTP, MPTCP and Other Transports]]).

The pseudo-header is data that is included in the checksum but not sent as part of TCP. For IPv4 it is 12 bytes: source address, destination address, a zero byte, the protocol number (6) and the TCP length. It catches segments delivered to the wrong host. It also means a NAT (network address translator) must fix the TCP checksum whenever it rewrites an address or port.

### Options

An option is either a single byte (kind 0, end of list, and kind 1, no-operation) or a kind byte, a length byte that counts both itself and the kind byte, and then data. A receiver must ignore an option it does not implement, provided it has a length field (RFC 9293 section 3.1, MUST-6). That one rule is why TCP could be extended at all.

These are the ones you will meet. Kinds and lengths are from the IANA (Internet Assigned Numbers Authority) TCP Parameters registry, read 2026-12-24.

| Kind | Length | Option | What it does | When sent | Reference |
|---|---|---|---|---|---|
| 0 | 1 byte in total | End of Option List | Marks the end of the options | Last, only if needed | RFC 9293 |
| 1 | 1 byte in total | No-Operation (NOP) | Pads so that the next option is aligned | Anywhere | RFC 9293 |
| 2 | 4 | Maximum Segment Size (MSS) | Announces the largest segment the sender can receive | SYN only | RFC 9293 |
| 3 | 3 | Window Scale | Announces how far to shift the Window field, allowing windows above 65,535 bytes | SYN only | RFC 7323 |
| 4 | 2 | SACK Permitted | Says that SACK may be used | SYN only | RFC 2018 |
| 5 | variable | SACK (selective acknowledgment) | Lists blocks received beyond a gap | After the handshake | RFC 2018 |
| 8 | 10 | Timestamps | Carries a clock value and echoes the peer's, to measure round trips and reject old segments | SYN, then every segment if agreed | RFC 7323 |
| 19 | 18 | MD5 Signature (obsolete) | Signs each segment | Every segment | RFC 2385 |
| 28 | 4 | User Timeout | Advises the peer how long unacknowledged data may wait | SYN and later | RFC 5482 |
| 29 | variable | TCP Authentication Option (TCP-AO) | Signs each segment, with key changes | Every segment | RFC 5925 |
| 30 | variable | Multipath TCP | Joins several TCP connections into one | Throughout | RFC 8684 |
| 34 | variable | TCP Fast Open Cookie | Requests or presents a cookie for data in the SYN | SYN only | RFC 7413 |
| 172, 174 | variable | Accurate ECN | Reports how many bytes met congestion marks | After negotiation in the handshake | RFC 9768 |

Data Offset is 4 bits, so the header can never exceed 15 words. That leaves 60 - 20 = 40 bytes for options, permanently. A normal SYN already uses 20 of them (see Worked examples). TCP-AO with its default 12-byte MAC (message authentication code) needs 16 more. RFC 9768 says plainly that TCP option space "is approaching saturation".

## What identifies a connection

RFC 9293 defines a connection by a pair of sockets, where a socket is an IP address plus a port. That is four values, usually called the **four-tuple**: source address, source port, destination address, destination port. Adding the protocol number gives the 5-tuple that names a flow in the rest of this series.

Only the whole four-tuple must be unique. This has two consequences people often get wrong:

- A server listening on port 443 can hold millions of connections on that one port, because the client address and port differ. The server does not use up a port per connection.
- A client can use the same local port for many connections at once, as long as the destination differs.

Successive uses of the same four-tuple are called **incarnations** of the connection. Much of TCP's state machine exists to stop segments from one incarnation being accepted by the next.

### Sequence space covers control flags too

SYN and FIN each occupy one sequence number, as if they were a byte of data. ACK, RST, PSH and window updates occupy none. This makes SYN and FIN reliable: they are acknowledged and retransmitted by the same machinery as data. A pure ACK is not reliable, because if ACKs used sequence numbers "we would wind up ACKing ACKs" (RFC 9293 section 3.5).

## Initial sequence numbers

Each side picks a 32-bit initial sequence number (ISN) for its direction. Starting at zero every time would be simple, but fails in two ways.

1. **Old duplicates.** A delayed segment from a previous incarnation would have a sequence number close to those in use now, and could be accepted as new data.
2. **Forgery.** An attacker who cannot see the traffic (an off-path attacker) could guess valid sequence numbers and inject segments.

RFC 9293 section 3.4.1 requires a clock-driven component (MUST-8) and recommends this formula (SHLD-1):

```text
ISN = M + F(localip, localport, remoteip, remoteport, secretkey)
```

M is a timer that ticks about every 4 microseconds. F is a keyed pseudorandom function that must not be computable from outside (MUST-9). For one four-tuple, F is constant, so successive ISNs climb with the clock and a new incarnation starts above the old one. Across different four-tuples, F differs unpredictably, so seeing your own ISN from a server tells you nothing about someone else's.

Linux implements this with SipHash, a fast keyed hash, and a clock that ticks every 64 nanoseconds (`net/core/secure_seq.c`). The same hash output also supplies a per-connection random offset for the timestamp option when `net.ipv4.tcp_timestamps` is 1. Because the offset depends only on the four-tuple and the secret, timestamps also keep rising from one incarnation to the next, which TIME-WAIT handling relies on.

## Opening a connection

### The three-way handshake

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  Note over S: LISTEN
  C->>S: "SYN, seq=x, options"
  Note over C: SYN-SENT
  Note over S: SYN-RECEIVED
  S->>C: "SYN+ACK, seq=y, ack=x+1, options"
  Note over C: ESTABLISHED
  C->>S: "ACK, seq=x+1, ack=y+1"
  Note over S: ESTABLISHED
```

Logically there are four messages: each side sends its ISN and each side acknowledges the other's. The middle two are merged, so three segments are enough.

Why not two? The server cannot tell whether a SYN is fresh or an old duplicate, unless it remembers the last sequence number used on that connection. So it must ask. If the SYN was an old duplicate, the client sees an acknowledgment for something it did not send and answers with RST, and the server discards its state. RFC 9293 calls this "the principal reason for the three-way handshake".

The handshake does several other jobs in the same round trip:

- **Return routability.** The final ACK must contain y+1. Only a host that received the SYN-ACK can know y, if y is unpredictable. This is weak proof that the client is at its source address.
- **Option negotiation.** Window scaling, SACK and timestamps are used only if both SYNs carried them. MSS is not negotiated: each side announces what it can receive.
- **A first round-trip time sample** for the retransmission timer.

The client may send data one round-trip time (RTT) after its SYN. The server learns that the connection is open half an RTT after that, or later if the final ACK is lost. That gap matters: **the client can believe a connection is established when the server does not.** If the application protocol has the server speak first, and the final ACK is lost, both sides wait until the server retransmits its SYN-ACK.

### Failure during the open

| What arrives | Client sees on Linux | Meaning |
|---|---|---|
| RST with an acceptable ACK | `ECONNREFUSED` at once | The host is up, nothing is listening on that port, or something on the path sent the RST. |
| ICMP destination unreachable | An error at once, such as `EHOSTUNREACH` | A router or host rejected the packet. See the differences table below. |
| Nothing | `ETIMEDOUT` after about 131 s | The SYN or the SYN-ACK is being dropped. |

On the default settings Linux retransmits the SYN after 1, 1, 1, 1, 1, 2, 4, 8, 16 and 32 seconds, then gives up. The first four timeouts are the "linear" ones, a relatively recent addition that gives faster recovery from a lost SYN.

```properties
net.ipv4.tcp_syn_retries = 6
net.ipv4.tcp_syn_linear_timeouts = 4
net.ipv4.tcp_synack_retries = 5
```

An application that must fail faster should set its own connect timeout, or the per-socket option `TCP_SYNCNT`.

### Simultaneous open

If both sides send a SYN to each other at the same moment, each receives a SYN without an ACK while in SYN-SENT. Each moves to SYN-RECEIVED, replies with a SYN-ACK, and both reach ESTABLISHED. The result is **one** connection, not two, and it takes four segments. RFC 9293 requires support for this (MUST-10).

This only happens when both sides use fixed, known ports. Its practical use is NAT traversal: two hosts behind NATs each send outward, which opens both NATs. RFC 5382 REQ-2 requires NATs to allow it. See [[15 - NAT, Firewalls and Middleboxes]].

## The state machine

```mermaid
stateDiagram-v2
  state "CLOSED" as CL
  state "LISTEN" as LI
  state "SYN-SENT" as SS
  state "SYN-RECEIVED" as SR
  state "ESTABLISHED" as ES
  state "FIN-WAIT-1" as F1
  state "FIN-WAIT-2" as F2
  state "CLOSING" as CG
  state "TIME-WAIT" as TW
  state "CLOSE-WAIT" as CW
  state "LAST-ACK" as LA
  CL --> LI: passive open
  CL --> SS: active open, send SYN
  LI --> SR: receive SYN, send SYN+ACK
  SS --> ES: receive SYN+ACK, send ACK
  SS --> SR: receive SYN, send SYN+ACK
  SR --> ES: receive ACK of SYN
  SR --> F1: close, send FIN
  ES --> F1: close, send FIN
  ES --> CW: receive FIN, send ACK
  F1 --> F2: receive ACK of FIN
  F1 --> CG: receive FIN, send ACK
  F1 --> TW: receive FIN and ACK of FIN
  F2 --> TW: receive FIN, send ACK
  CG --> TW: receive ACK of FIN
  CW --> LA: close, send FIN
  LA --> CL: receive ACK of FIN
  TW --> CL: 2 MSL timeout
```

The diagram follows RFC 9293 Figure 5 and its notes. It leaves out resets: a valid RST ends the connection from any state except LISTEN, where it is ignored. In SYN-RECEIVED after a passive open, an RST returns the server to LISTEN.

The most useful way to remember the states is to ask who must act next.

| State | Waiting for | If it lasts too long |
|---|---|---|
| SYN-SENT | The peer or the network | Something is dropping the SYN or the SYN-ACK. |
| SYN-RECEIVED | The client's final ACK | Return path is broken, the accept queue is full, or a SYN flood. |
| ESTABLISHED | Either application | Normal. It can also be a dead peer that nobody has probed. |
| FIN-WAIT-1 | The peer's kernel to acknowledge the FIN | Peer is unreachable, or its receive window is closed and data is still queued ahead of the FIN. |
| FIN-WAIT-2 | The peer's **application** to close | Peer has not called `close()`. |
| CLOSE-WAIT | The **local application** to close | A bug in the local program. No kernel setting fixes it. |
| LAST-ACK | The peer's kernel to acknowledge the FIN | Peer or path is gone. |
| CLOSING | The peer's kernel | Rare: both sides closed at once. |
| TIME-WAIT | Time only | Normal. Ends by itself. |

Linux moves a socket to FIN-WAIT-1 when the FIN is queued, even if data in front of it has not been sent yet. The kernel source notes that this departs from the RFC's meaning (`__tcp_close()` in `net/ipv4/tcp.c`).

## Closing a connection

### Normal close

CLOSE in RFC 9293 means "I have no more data to send". It does not mean "I will not receive". Each direction is closed on its own, so a full close is two FINs and two ACKs. The passive side often combines its ACK and FIN, giving three segments.

```mermaid
sequenceDiagram
  participant A as Active closer
  participant B as Passive closer
  Note over A,B: ESTABLISHED
  A->>B: "FIN, seq=u"
  Note over A: FIN-WAIT-1
  B->>A: "ACK, ack=u+1"
  Note over B: CLOSE-WAIT
  Note over A: FIN-WAIT-2
  Note over B: application reads end of file, then closes
  B->>A: "FIN, seq=w, ack=u+1"
  Note over B: LAST-ACK
  A->>B: "ACK, ack=w+1"
  Note over A: TIME-WAIT for 2 MSL
  Note over B: CLOSED
```

The receiver of a FIN learns of it as an end of file: `read()` returns 0.

An ACK of your data tells you that the peer's **kernel** has it. It does not tell you that the peer's application has processed it. If you need that, the application protocol must say so in a message of its own.

### Half-close

After sending a FIN, a side may keep receiving for as long as it likes. On Linux this is `shutdown(fd, SHUT_WR)`. It lets a client say "that was the whole request" and still read the reply.

`close()` is different. It gives up both directions and the application can no longer read. If more data then arrives, Linux answers with RST. RFC 9293 section 3.6.1 allows this design and says the RST should be sent, to show that data was lost.

Because no application is left to wait, Linux limits how long such an orphaned socket stays in FIN-WAIT-2. A socket that was only shut down for writing is still owned by a program, so the limit does not apply to it.

```properties
net.ipv4.tcp_fin_timeout = 60
```

> [!info] A common mix-up
> `tcp_fin_timeout` is the FIN-WAIT-2 limit for orphaned sockets. It does **not** set the length of TIME-WAIT, which is a compile-time constant of 60 seconds in Linux (`TCP_TIMEWAIT_LEN` in `include/net/tcp.h`).

### Reset

An RST ends the connection immediately. It is not acknowledged and not retransmitted. Data in flight or waiting in the peer's receive path may be lost. RFC 9293 section 3.5.2 gives the cases where the protocol itself sends one:

- A segment arrives for a connection that does not exist, for example a SYN to a port with no listener.
- A segment in LISTEN, SYN-SENT or SYN-RECEIVED acknowledges something never sent.
- The application aborts.

An RST must be believable to its receiver, so its numbers are copied from the offending segment. If that segment had ACK set, the RST uses its acknowledgment number as SEQ. Otherwise the RST has SEQ 0 and acknowledges everything in the segment.

Linux applications cause an RST in two main ways:

- **Closing with unread data.** If the receive buffer still holds bytes the program never read, `close()` sends RST instead of FIN. The counter is `TcpExtTCPAbortOnClose`.
- **Closing with a zero linger time.** Setting `SO_LINGER` with `l_onoff=1` and `l_linger=0` turns `close()` into an abort. The counter is `TcpExtTCPAbortOnData`.

> [!warning] Do not use a zero linger time to avoid TIME-WAIT
> It discards unsent data and may destroy a reply the peer has not read yet. RFC 9293 section 3.5.2 says the side that sends a reset should enter TIME-WAIT. Linux does not, so the protection against old duplicates is lost as well. See the differences table under Debugging.

### Blind resets and challenge ACKs

Originally any RST whose sequence number fell inside the receive window was valid. With a 65,535-byte window, RFC 5961 calculates that an off-path attacker who knows the four-tuple needs 2^31 / 65,535, or about 32,768 packets on average. Long-lived connections such as BGP sessions were a real target.

RFC 5961, now folded into RFC 9293 section 3.10.7.4, tightens this:

| RST sequence number | Action |
|---|---|
| Outside the window | Drop silently. |
| Exactly RCV.NXT (the next expected number) | Reset the connection. |
| Inside the window, but not exact | Send a **challenge ACK** and drop the RST. |

A genuine peer that has lost its state will answer the challenge ACK with an RST that has exactly the right number. An off-path attacker never sees the challenge. The same trick handles an unexpected SYN on a synchronized connection. This raises the cost of an attack but is not cryptography: someone who can see the traffic can still reset it.

## TIME-WAIT

The side that closes first ends in TIME-WAIT and keeps a record of the connection for twice the Maximum Segment Lifetime (MSL), which is the longest a segment can survive in the network. RFC 9293 defines MSL as 2 minutes, "an engineering choice", so TIME-WAIT is 4 minutes. Linux uses 60 seconds.

It has two purposes:

1. **To repeat the last ACK.** If the final ACK is lost, the peer retransmits its FIN. The host must still know enough to acknowledge it. Without a record it would send RST, and the peer would see an error on a connection that finished correctly.
2. **To let old segments die.** Until they do, a new incarnation with the same four-tuple could accept a delayed segment as its own data.

TIME-WAIT is therefore a correctness feature. It is also cheap: Linux replaces the full socket with a much smaller structure (`struct tcp_timewait_sock`).

### When TIME-WAIT is a real problem

Many TIME-WAIT entries on a **server** are usually harmless. They hold a little memory and no port, because the server's port is shared.

They matter on a **client** that opens and closes many connections to the same destination, because each entry blocks one local port for that destination. Load balancers, proxies and database clients without connection pooling are the usual cases.

### Leaving TIME-WAIT early

A new SYN may arrive for a four-tuple that is still in TIME-WAIT. RFC 9293 allows the receiver to accept it if the new sequence numbers are safely above the old ones (MAY-2), and recommends the better test in RFC 6191 (SHLD-4): accept if the SYN's **timestamp** is newer than the last one seen. Linux accepts such a SYN when it has a higher sequence number or a newer timestamp (`tcp_timewait_state_process()` in `net/ipv4/tcp_minisocks.c`).

For outgoing connections, Linux has a separate setting:

```properties
net.ipv4.tcp_tw_reuse = 2
net.ipv4.tcp_tw_reuse_delay = 1000
```

- `tcp_tw_reuse` lets `connect()` take over a local four-tuple in TIME-WAIT. 0 disables it, 1 enables it, and 2, the default, enables it for loopback only.
- It needs timestamps on the old connection, and the entry must be older than `tcp_tw_reuse_delay` milliseconds. Timestamps let the peer reject old duplicates (the PAWS check, Protection Against Wrapped Sequences, in [[24 - TCP Reliability and Flow Control]]).
- It has no effect on incoming connections. Turning it on for a busy server changes nothing for the connections that server accepts.

The kernel documentation says it "should not be changed without advice/request of technical experts". **Rule of thumb:** reuse connections first, and touch this only for a client that provably runs out of ports. To test, compare the count of TIME-WAIT sockets per destination with the port budget worked out below.

### TIME-WAIT assassination

An old duplicate segment can reach a host in TIME-WAIT, which answers with an ACK. The peer, already closed, replies to that ACK with an RST, and the RST deletes the TIME-WAIT record early. RFC 1337 calls this TIME-WAIT assassination and favours ignoring RST in TIME-WAIT. RFC 9293 still says an RST in TIME-WAIT closes the connection. Linux follows RFC 9293 by default, and ignores the RST if `net.ipv4.tcp_rfc1337` is 1.

## The server side: from SYN to accept

### Two stages

```mermaid
flowchart LR
  SYN["SYN arrives"] --> Q1{"Pending requests above backlog?"}
  Q1 -- "no" --> Q2{"Accept queue full?"}
  Q1 -- "yes, cookies on" --> Q3{"Accept queue full?"}
  Q1 -- "yes, cookies off" --> D["Drop SYN"]
  Q3 -- "yes" --> D
  Q3 -- "no" --> CK["Send SYN+ACK with cookie, keep no state"]
  Q2 -- "yes" --> D
  Q2 -- "no" --> RS["Create request socket, send SYN+ACK"]
  RS --> AK["Final ACK arrives"]
  CK --> AK
  AK --> Q4{"Accept queue full?"}
  Q4 -- "no" --> AQ["Full socket placed in accept queue"]
  Q4 -- "yes" --> IG["Ignore the ACK"]
  AQ --> AC["Application calls accept"]
```

The kernel holds new connections in two stages:

- **SYN queue.** Half-open connections in SYN-RECEIVED. Linux stores each as a small request socket (about 304 bytes, according to the kernel documentation) in the same hash table as established connections. So it is a counter with a limit, more than a queue.
- **Accept queue.** Completed connections waiting for the application to call `accept()`.

Both limits come from the same number, the smaller of the `backlog` argument to `listen()` and `net.core.somaxconn`. Both comparisons are "greater than", so a backlog of N allows N+1 entries.

```properties
net.core.somaxconn = 4096
net.ipv4.tcp_syncookies = 1
net.ipv4.tcp_abort_on_overflow = 0
```

`net.ipv4.tcp_max_syn_backlog` is widely described as the SYN queue size. In Linux v7.4 it is consulted only when SYN cookies are turned off (`tcp_conn_request()` in `net/ipv4/tcp_input.c`). With cookies at their default, raise the backlog and `somaxconn` instead.

### What happens when the accept queue is full

This is one of the most confusing failures in TCP, because the two sides disagree.

1. New SYNs are dropped. Clients retry after a second and see slow connects.
2. For a handshake already in progress, the final ACK is ignored. The client has its SYN-ACK, so it is ESTABLISHED and may already have sent a request. The server is still in SYN-RECEIVED.
3. The server retransmits its SYN-ACK on its timer, and the client answers each one with another ACK. The connection completes if a slot frees up in time.
4. If `tcp_abort_on_overflow` is 1, the server sends RST instead. The default of 0 gives a short burst the chance to recover.

The cause is nearly always an application that calls `accept()` too slowly. A longer queue absorbs bursts, but cannot fix a program that is slower than its arrival rate.

### SYN floods and SYN cookies

A server that stores state on the first packet can be exhausted by an attacker sending SYNs from forged addresses. RFC 4987 surveys the defences. The two that endure are to keep less state (a **SYN cache**, which is what Linux's request sockets amount to) and to keep none (**SYN cookies**).

With a SYN cookie, the server encodes what it needs into the ISN of its SYN-ACK and forgets the client. The final ACK brings that number back, plus one. If it checks out, the server rebuilds the connection from it. Linux builds the 32-bit cookie like this (`net/ipv4/syncookies.c`):

```text
cookie = hash1(4-tuple)
       + client ISN
       + (minute counter << 24)
       + ((hash2(4-tuple, minute counter) + MSS index) mod 2^24)
```

- The two hashes use separate secret keys.
- The counter advances every 60 seconds, and only the current and previous values are accepted.
- The MSS index is 2 bits' worth of information. It selects from four values for IPv4: 536, 1300, 1440 and 1460.

The price is lost information. There is no room for window scaling or SACK. Linux recovers them by hiding 6 bits in the low end of its timestamp value (4 for window scale, 1 for SACK, 1 for ECN), which the client echoes. This works only if the client uses timestamps. The server also cannot retransmit a SYN-ACK it does not remember, so if the final ACK is lost and the server is meant to speak first, the client waits for nothing.

This is why cookies are a fallback. By default Linux sends them only when the count of pending requests passes the backlog, and logs "Possible SYN flooding". The kernel documentation warns that they must not be used to help a server cope with legitimate load.

## TCP Fast Open

TCP Fast Open (TFO, RFC 7413, Experimental) lets a client send data in its SYN and have it delivered to the application before the handshake ends. This saves one RTT.

Putting data in a SYN was always legal. What RFC 9293 forbids is handing it to the application before the connection is established. TFO relaxes that, and so gives up both protections of the handshake. It replaces one and accepts the loss of the other:

- **Forged addresses.** On a first, ordinary connection the server issues a cookie: a MAC over the client's IP address. Later SYNs carry the cookie with the data. This proves that the client could receive at that address earlier.
- **Duplicate SYNs.** Not solved. A duplicated SYN can deliver its data twice. RFC 7413 section 6.1 says that an application that cannot tolerate this must not use TFO.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  Note over C,S: First connection
  C->>S: "SYN, Fast Open option, empty"
  S->>C: "SYN+ACK, Fast Open cookie"
  C->>S: "ACK, then data as usual"
  Note over C,S: Later connection
  C->>S: "SYN, cookie, request data"
  S->>C: "SYN+ACK acknowledges SYN and data"
  S->>C: "Response data"
  C->>S: "ACK"
```

On Linux the client side is enabled and the server side is not (`net.ipv4.tcp_fastopen = 1`). A client must opt in, with `MSG_FASTOPEN` or `TCP_FASTOPEN_CONNECT`. A server needs flag 2 in the sysctl plus the `TCP_FASTOPEN` socket option.

Deployment met the network. RFC 7413 section 7.1 cites studies in which 6% of probed internet paths dropped SYNs that carried data or an unknown option. A TFO client must therefore retry with a plain SYN after a timeout and remember which paths failed. Linux also has an optional detector for paths that break after the handshake (`net.ipv4.tcp_fastopen_blackhole_timeout_sec`, off by default). QUIC's 0-RTT takes the same idea to a protocol that middleboxes cannot read; see [[27 - QUIC]].

## Detecting a dead peer

TCP sends nothing when it has nothing to say. If the peer loses power, or a firewall forgets the connection, an idle side never finds out. Three mechanisms exist, and they cover different situations.

| Situation | Mechanism | Linux default |
|---|---|---|
| Data sent, no ACK comes back | Retransmission limit | `net.ipv4.tcp_retries2 = 15`: gives up after at least 924.6 s |
| Same, with a limit chosen by the application | `TCP_USER_TIMEOUT` socket option | Off (0) |
| Nothing sent, connection idle | Keepalive | Off. When enabled: first probe after 2 hours |

### Retransmission limit and user timeout

RFC 9293 section 3.8.3 requires two thresholds. At R1 (at least 3 retransmissions) TCP tells the IP layer that the route may be bad. At R2 (at least 100 seconds) it closes the connection. The application must be able to change R2 (MUST-21). On Linux, R1 is `tcp_retries1`, and R2 is `tcp_retries2` or, per socket, `TCP_USER_TIMEOUT` in milliseconds.

`TCP_USER_TIMEOUT` is purely local. RFC 5482 also defines a User Timeout **option** (kind 28) that advises the peer of your value. It is advisory, not negotiated. The Linux v7.4 TCP option parser has no entry for kind 28 (`include/net/tcp.h`), so Linux neither sends nor uses it.

### Keepalive

A keepalive probe is an empty segment with a sequence number one below the next expected, SND.NXT-1. That is just outside the window, so the peer must answer with an ACK. If the peer has rebooted, it answers with RST. If it is gone, nothing returns.

RFC 9293 section 3.8.4 makes keepalive optional, off by default, and with a default interval of no less than two hours. The caution is deliberate: a probe can kill a good connection during a short outage.

```properties
net.ipv4.tcp_keepalive_time = 7200
net.ipv4.tcp_keepalive_intvl = 75
net.ipv4.tcp_keepalive_probes = 9
```

A program enables it with `SO_KEEPALIVE` and can override the values per socket (`TCP_KEEPIDLE`, `TCP_KEEPINTVL`, `TCP_KEEPCNT`). Two details to know:

- Keepalive does nothing while data is outstanding. That case belongs to the retransmission limit. A robust client sets both keepalive and a user timeout.
- If both are set, the user timeout replaces the probe count as the rule for giving up (tcp(7), and `tcp_keepalive_timer()` in `net/ipv4/tcp_timer.c`).

RFC 5382 REQ-5 says a NAT must keep an idle established TCP connection for at least 2 hours 4 minutes. That number was picked so that default keepalives fit inside it. Real middleboxes are often far shorter. **Rule of thumb:** set the keepalive idle time below the smallest idle timeout on the path. To test, leave a connection idle for longer than the suspected timeout and then send. See [[15 - NAT, Firewalls and Middleboxes]].

Keepalive proves that the peer's **kernel** is alive. A hung application still passes. Application-level heartbeats, covered in [[37 - RPC, Messaging and Real-Time Protocols]], test more.

## Ephemeral ports and address reuse

### Choosing a local port

When a client calls `connect()` without binding, the kernel picks an **ephemeral port**, a temporary local port. RFC 6056 (BCP 156) recommends making the choice hard to guess, because the port is one of the values an off-path attacker needs. It also says the whole range 1024 to 65535 should be used, leaving out ports the host needs for services. Linux uses the RFC's Algorithm 4 (double-hash port selection) over a smaller default range:

```properties
net.ipv4.ip_local_port_range = 32768 60999
```

For `connect()`, a port is acceptable if the resulting **four-tuple** is free. So the limit of 28,232 ports applies per combination of source address, destination address and destination port, not per host. When it is reached, `connect()` fails with `EADDRNOTAVAIL`.

Ways to raise the limit, in the order to try them:

1. Keep connections open and reuse them. This removes the cause.
2. Add destinations or source addresses. Each new combination has its own set of ports.
3. Widen the range, and list service ports in `net.ipv4.ip_local_reserved_ports`.
4. Consider `tcp_tw_reuse = 1`.

There is one trap. A program that binds to a source **address** with port 0 makes the kernel choose the port at `bind()` time, before the destination is known. The port then has to be unused by other sockets on that address, so ports are no longer shared across destinations. The socket option `IP_BIND_ADDRESS_NO_PORT` delays the choice until `connect()`.

### SO_REUSEADDR and SO_REUSEPORT

| Option | What it allows for TCP on Linux |
|---|---|
| `SO_REUSEADDR` | Binding to a local address and port that other sockets still use, provided none of them is listening. This lets a server restart while old connections are in TIME-WAIT. |
| `SO_REUSEPORT` | Several sockets listening on the same address and port, with incoming connections spread between them. All must set the option, and all must have the same effective user. |

`SO_REUSEADDR` does not weaken TIME-WAIT. It only affects `bind()`. The four-tuples in TIME-WAIT stay protected. The kernel requires the option on **both** the new socket and the existing ones (`inet_bind_conflict()` in `net/ipv4/inet_connection_sock.c`); accepted connections inherit it from their listener. So a server must set it every time it starts, not just when it restarts.

## Authenticating segments: TCP-MD5 and TCP-AO

TLS (Transport Layer Security) protects the bytes inside TCP but not TCP itself, so a forged RST still kills a TLS connection. For long-lived sessions between known peers, mainly BGP, two options sign every segment.

| | TCP-MD5 (RFC 2385) | TCP-AO (RFC 5925, RFC 5926) |
|---|---|---|
| Status | Obsoleted by RFC 5925 | Proposed Standard |
| Option size | 18 bytes | 16 bytes with the default 96-bit MAC |
| Algorithm | MD5 over data and key | HMAC-SHA-1-96 or AES-128-CMAC-96, extensible |
| Changing keys | No key identifier in the option | Key IDs allow changing keys without losing segments |
| Replay across connections | Same key every time | Traffic keys derived from both ISNs, plus sequence number extension |
| ICMP | No rule | Must ignore ICMP hard errors by default once synchronized |

Neither encrypts anything. Neither works through a NAT unmodified, because the MAC covers the addresses and ports. RFC 6978 (Experimental) describes a NAT extension for TCP-AO.

TCP-AO fits TCP's structure neatly. The ISNs are already unique per incarnation, so they serve as the input that makes each connection's keys different. Linux supports both options through `setsockopt()`, with key management left to the application (`Documentation/networking/tcp_ao.rst`).

> [!warning] TCP-MD5 is legacy
> Linux still supports it because routers still use it. Do not choose it for something new. See the differences table under Debugging.

## How Linux exposes connection state

`ss` reads socket state from the kernel over netlink. Its Recv-Q and Send-Q columns change meaning with the state (`tcp_diag_get_info()` in `net/ipv4/tcp_diag.c`):

| State | Recv-Q | Send-Q |
|---|---|---|
| LISTEN | Connections now in the accept queue | The backlog limit |
| Others | Bytes received that the application has not read | Bytes written that the peer has not acknowledged |

```bash
ss -s
ss -tln
ss -tn state time-wait dst 198.51.100.20
ss -tn state close-wait
ss -tno state established
ss -tni dst 198.51.100.20
```

In order: totals per state; listeners with accept queue use; TIME-WAIT toward one destination; possible application leaks; timers (`-o` shows `on` for retransmission, `keepalive`, `timewait` and `persist`); and internal TCP values.

Linux names SYN-RECEIVED as `syn-recv`. Internally it splits this state: a normal incoming connection is a request socket in `TCP_NEW_SYN_RECV`, while `TCP_SYN_RECV` is used for simultaneous open and Fast Open.

Counters come from `nstat`. Add `-az` to show absolute values, including zeros.

| Counter | Increases when |
|---|---|
| `TcpActiveOpens`, `TcpPassiveOpens` | A connection is started by us, or by a peer. |
| `TcpAttemptFails` | A connection attempt fails before it is established. |
| `TcpEstabResets` | An established or CLOSE-WAIT connection goes straight to closed. |
| `TcpExtListenOverflows` | The accept queue was full. |
| `TcpExtListenDrops` | A connection request was dropped by a listener for any reason, overflow included. |
| `TcpExtTCPReqQFullDoCookies`, `TcpExtTCPReqQFullDrop` | Pending requests passed the limit, and a cookie was sent, or the SYN was dropped. |
| `TcpExtSyncookiesSent`, `...Recv`, `...Failed` | A SYN cookie was sent, returned valid, or returned invalid. |
| `TcpExtTCPTimeWaitOverflow` | No TIME-WAIT record could be created, because of the limit or memory. |
| `TcpExtTCPChallengeACK`, `TcpExtTCPSYNChallenge` | A challenge ACK was sent; an unexpected SYN triggered one. |
| `TcpExtTCPAbortOnClose`, `TcpExtTCPAbortOnData` | An abort with unread data; an abort by zero linger or by data after close. |
| `TcpExtTCPAbortOnTimeout` | A connection was given up after a timer expired. |
| `TcpExtTCPKeepAlive` | A keepalive probe was sent. |

## Worked examples

### 1. Decoding a SYN byte by byte

> [!info] Illustrative
> The bytes were built offline with scapy using documentation addresses: client 192.0.2.10 port 40000, server 198.51.100.20 port 443. The option order matches the order Linux uses. Nothing was sent.

```text
0000  9c 40 01 bb 3b 9a ca 00 00 00 00 00 a0 02 fa f0
0010  b9 3e 00 00 02 04 05 b4 04 02 08 0a 00 00 03 e8
0020  00 00 00 00 01 03 03 07
```

| Bytes | Field | Value |
|---|---|---|
| `9c 40` | Source Port | 40000 |
| `01 bb` | Destination Port | 443 |
| `3b 9a ca 00` | Sequence Number | 1,000,000,000 (the client's ISN) |
| `00 00 00 00` | Acknowledgment Number | Not valid, ACK is clear |
| `a0 02` | Offset and flags | Offset `a` = 10 words = 40 bytes. Flags `02` = SYN |
| `fa f0` | Window | 64,240, never scaled in a SYN |
| `b9 3e` | Checksum | Worked out below |
| `00 00` | Urgent Pointer | Unused |
| `02 04 05 b4` | MSS | 0x05b4 = 1460 |
| `04 02` | SACK Permitted | |
| `08 0a 00 00 03 e8 00 00 00 00` | Timestamps | Value 1000, echo 0 |
| `01` | NOP | Padding |
| `03 03 07` | Window Scale | Shift by 7, that is, multiply by 128 |

Options: 4 + 2 + 10 + 1 + 3 = 20 bytes. Header: 20 + 20 = 40 bytes = 10 words, matching the offset. The IPv4 packet is 20 + 40 = 60 bytes.

The MSS value is the MTU minus the fixed headers: 1500 - 20 - 20 = 1460.

**What still fits?** 40 - 20 = 20 bytes remain. TCP-AO takes 16, leaving 4. A Fast Open option with Linux's 8-byte cookie takes 10, or 12 after alignment. So TCP-AO and that cookie do not fit in the same SYN: 20 + 16 + 12 = 48, which is more than 40.

### 2. Checking the checksum

Add every 16-bit word, fold the carries back in, then invert. The checksum field counts as zero.

```text
pseudo-header: c000 + 020a + c633 + 6414 + 0006 + 0028 = 1ec7f
TCP header and options, summed the same way            = 35a3d
total                                                  = 546bc
fold the carry: 5 + 46bc                               = 46c1
invert: ffff - 46c1                                    = b93e
```

In the pseudo-header, `0006` is the protocol number and `0028` is the TCP length, 40.

### 3. The rest of the handshake

> [!info] Illustrative
> Built the same way as example 1. The server's ISN is 0x7f3a1c50.

| Segment | SEQ | ACK | Flags | Window field | TCP length |
|---|---|---|---|---|---|
| SYN | `3b9aca00` | none | `02` | 64,240 | 40 |
| SYN+ACK | `7f3a1c50` | `3b9aca01` | `12` | 65,160 | 40 |
| ACK | `3b9aca01` | `7f3a1c51` | `10` | 502 | 32 |

- Each acknowledgment is the other side's ISN **plus one**, because SYN occupies one sequence number.
- The third segment has scaling in effect: 502 x 128 = 64,256 bytes.
- It carries only timestamps, 10 bytes plus two NOPs, so 20 + 12 = 32 bytes. Those 12 bytes stay on every later segment, which is why a 1500-byte MTU gives 1460 - 12 = 1448 bytes of data.

### 4. The RST for a closed port

> [!info] Illustrative
> The reply a host builds under RFC 9293 section 3.10.7.1 if the same SYN goes to port 444, where nothing listens.

```text
0000  01 bc 9c 40 00 00 00 00 3b 9a ca 01 50 14 00 00
0010  1f e6 00 00
```

The SYN had no ACK, so SEQ is 0 and ACK is SEG.SEQ + SEG.LEN. A SYN with no data has length 1, so 0x3b9aca00 + 1 = 0x3b9aca01. The flags `14` are RST and ACK. The offset `5` means no options. The client accepts it because it acknowledges the SYN.

### 5. Timer arithmetic

> [!info] Illustrative
> Calculated from the Linux v7.4 defaults quoted in this file, with an initial retransmission timeout of 1 second for SYN and SYN-ACK.

| Event | Calculation | Result |
|---|---|---|
| Client gives up on a SYN | Retransmits at 1, 2, 3, 4, 5, 7, 11, 19, 35 and 67 s, then waits 64 s more | 131 s |
| Server forgets a half-open request | 1 + 2 + 4 + 8 + 16 = 31 s to the last retransmit, then 32 s more | 63 s |
| Data never acknowledged (`tcp_retries2 = 15`) | Timeouts of 0.2, 0.4 ... 102.4 s sum to 204.6 s, then 6 x 120 s = 720 s | 924.6 s, about 15.4 minutes |
| Idle dead peer with keepalive | 7200 + 9 x 75 | 7875 s = 2 h 11 min 15 s |

The third row is a lower bound. The real timeouts start from the measured round-trip time.

### 6. A port budget for a busy client

> [!info] Illustrative
> One source address, one destination address and port. The client closes first, so every connection ends in TIME-WAIT on the client.

Ports available: 60999 - 32768 + 1 = 28,232. Each is unusable for the length of TIME-WAIT.

- Linux, 60 s: 28,232 / 60 = **470 new connections per second**.
- The RFC value, 240 s: 28,232 / 240 = 117 per second.
- Linux range widened to 1024 to 65535: 64,512 / 60 = 1,075 per second.

The number is for one destination. Four backend addresses give four times as many. If the rate approaches the budget, pooling connections helps far more than any sysctl.

### 7. How fast the ISN clock and sequence space wrap

- At one tick per 4 microseconds, 2^32 ticks take 17,180 s, about 4.8 hours. (RFC 9293 prints 4.55 hours.)
- At Linux's 64 nanoseconds, 2^32 ticks take 275 s, about 4.6 minutes. That is still longer than the 2-minute MSL.
- Data at 100 Gbit/s uses 2^32 bytes in 2^32 x 8 / 10^11 = 0.34 s. At such speeds sequence numbers alone cannot tell old from new, and timestamps have to.

## Design lessons

**1. Make both sides prove freshness before you act.**
Decision: TCP spends one round trip so that each side confirms the other's random starting number. Trade-off: one RTT of delay on every connection. TFO shows the bill for skipping it: duplicate delivery becomes the application's problem (RFC 7413 section 2.1). If your protocol offers early data, say in the specification which operations may use it.

**2. Keep no state for a peer you have not validated.**
Decision: the original handshake stores state on the first packet. SYN floods followed, and cookies had to be squeezed into a 32-bit field that had other work to do, losing options (RFC 4987 section 3.6). Trade-off: a stateless first reply needs space for a token, and possibly another round trip. QUIC planned for this with a Retry packet that carries a token of its own (RFC 9000 section 8.1.2), and limits an unvalidated server to sending three times what it received (section 8.1). Reserve room for an opaque, server-defined token from the start.

**3. Choose a connection identity that survives the network.**
Decision: TCP uses addresses and ports as the connection's name. This costs no header bytes. Trade-off: a changed address or a NAT rebinding kills the connection, and one address pair has only about 64,000 possible client ports. QUIC carries explicit connection IDs (RFC 9000 section 5.1). An ID costs bytes in every packet and creates a tracking risk if it never changes.

**4. Someone must remember the past, so choose who.**
Decision: TCP makes the side that closes first pay for TIME-WAIT. Trade-off: safety against old packets in exchange for state and ports. The need comes from reusing identifiers. If each connection has an unpredictable identifier and its own keys, an old packet fails authentication, and a much shorter wait is enough. QUIC's closing and draining states should last at least three times its probe timeout, not minutes (RFC 9000 section 10.2). Also decide in the protocol which side closes first. The server usually has the most to lose by it.

**5. Give control signals the same protection as data.**
Decision: SYN and FIN take sequence numbers and are therefore reliable. RST does not and is not, and is not authenticated either. Trade-off: anyone who can guess or see a number can end the connection, and RFC 5961 could only raise the price. QUIC separates the cases: an authenticated CONNECTION_CLOSE when state exists, and a Stateless Reset with a secret 16-byte token when it does not (RFC 9000 section 10.3).

**6. Say why.**
Decision: RST has no reason field. RFC 9293 section 3.5.3 allows an RST to carry data that explains the cause, but notes that no standard exists. Trade-off: a few bytes saved, and decades of guessing between "refused", "crashed" and "firewall". Multipath TCP later added a reset reason code (RFC 8684 section 3.6). Put an error code, and a "try again or not" hint, in your close message.

**7. Budget for extension, and use it early.**
Decision: a 4-bit header length capped options at 40 bytes. Trade-off: a compact header in 1981, and features that cannot coexist now. The other lesson is that a mechanism must be exercised: TFO met networks that dropped unknown options or data in a SYN (RFC 7413 section 7.1). RFC 9170 makes the general case that unused extension points stop working. See [[50 - Protocol Design - Principles]].

**8. Define liveness in the protocol.**
Decision: TCP leaves idle connections silent, with keepalive optional and slow. Trade-off: no wasted packets, but dead peers go unnoticed and middleboxes drop state. In QUIC each end can advertise an idle timeout and the smaller value applies, so both know when the connection is gone (RFC 9000 section 10.1). State the timeout, who probes, and what counts as proof of life.

**9. Close each direction separately only if applications need it.**
Decision: TCP's half-close gives a clean end-of-request signal. Trade-off: it adds states (FIN-WAIT-2, CLOSE-WAIT) that can last forever if one application misbehaves, and Linux had to add a timeout that the RFC does not have. If you frame messages, a frame can mark the end of a request without any connection state.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `connect()` fails at once with "connection refused" | Nothing is listening on that address and port, or a firewall rejects with RST | Check `ss -tln` on the server. Check that it is not bound only to 127.0.0.1. |
| `connect()` hangs, then times out | SYN or SYN-ACK dropped: firewall, routing, asymmetric path | Capture on both ends. See which direction loses the packet. |
| Connects take just over 1 s, or 2 s, at random | A lost SYN, or a full accept queue dropping SYNs | Compare `TcpExtListenOverflows` before and after. |
| Client says connected, the request gets no reply, the server never logged it | Accept queue overflow: the server ignored the final ACK | Speed up `accept()`. Raise the backlog **and** `somaxconn`. |
| Many CLOSE-WAIT sockets, growing | The local program does not close after end of file | Fix the program. `ss -tnp state close-wait` names it. |
| Many FIN-WAIT-2 sockets | The peer's program does not close | Fix the peer. Orphans clear after `tcp_fin_timeout`. |
| `EADDRNOTAVAIL` on connect | Ephemeral ports used up toward one destination | Reuse connections, add addresses, widen the range. |
| `EADDRINUSE` when a server restarts | `SO_REUSEADDR` not set, or another process is listening | Set the option at every start. Find the other listener. |
| "Connection reset by peer" halfway through a response | The peer closed with unread data, crashed, or a middlebox sent an RST | Check `TcpExtTCPAbortOnClose` on the peer. Capture on both ends: an RST the peer never sent came from the path. |
| Idle connections break on next use | A NAT or firewall forgot the flow | Enable keepalive below its timeout, or retry on a new connection. |
| Failover takes about 15 minutes | Data sent to a vanished host, waiting for `tcp_retries2` | Set `TCP_USER_TIMEOUT` in the application. |
| "Possible SYN flooding" in the kernel log | A real flood, or a backlog too small for real load | If the clients are real, raise the backlog. If not, filter upstream. |
| New connection from behind a NAT is slow or needs a retry | The four-tuple is in TIME-WAIT on the server from another host behind that NAT, and the SYN fails the freshness test | Let the client side close first, and give the NAT more ports or addresses. |

The last row follows from the TIME-WAIT rules above. Two hosts behind one NAT address have unrelated timestamps, so the second host's SYN can look older than the first host's last segment.

## Debugging

Work from the state outward:

1. **What state is each end in?** Run `ss -tan` on both hosts for the same four-tuple. If the two disagree (ESTABLISHED on one side, SYN-RECEIVED or nothing on the other), you have already found the kind of problem.
2. **Whose turn is it?** Use the state table above. CLOSE-WAIT means the local program. FIN-WAIT-2 means the remote one.
3. **Which timer is running?** `ss -tno` shows the timer name, the time left and the retry count.
4. **Did the kernel count it?** Run `nstat` twice around the failure and read the difference.
5. **What was on the wire?** Capture only the control segments, on both ends:

```bash
tcpdump -ni eth0 'tcp[tcpflags] & (tcp-syn|tcp-fin|tcp-rst) != 0 and host 198.51.100.20'
```

For ICMP errors and IPv6, adjust the filter; the `tcp[...]` form reads IPv4 packets only. Capture technique is in [[46 - Measuring and Debugging Networks]].

To learn why a kernel sent or received a reset, use the tracepoints `tcp:tcp_send_reset` and `tcp:tcp_receive_reset`. `sock:inet_sock_set_state` reports every state change and is the cheapest way to watch short connections that `ss` would miss.

### Where standards and implementations differ

Linux means v7.4. Paths are in the kernel tree.

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Length of TIME-WAIT | 2 x MSL, with MSL 2 minutes, so 4 minutes. MUST-13 (RFC 9293 sections 3.4.2 and 3.6.1) | 60 s, fixed at compile time: `TCP_TIMEWAIT_LEN`, `include/net/tcp.h` | A segment delayed for over a minute could meet a new incarnation. Timestamps reduce the risk, so leave them on. |
| Giving up on a SYN | Keep retransmitting for at least 3 minutes, MUST-23 (RFC 9293 section 3.8.3) | About 131 s by default: `Documentation/networking/ip-sysctl.rst`, `tcp_syn_retries` | Linux fails sooner. Most applications want it sooner still. |
| Sending RST | The side that resets should enter TIME-WAIT (RFC 9293 section 3.5.2) | Goes straight to closed: `tcp_disconnect()`, `net/ipv4/tcp.c` | A new connection can reuse the four-tuple at once. Old duplicates are a risk after a zero-linger close. |
| Orphaned FIN-WAIT-2 | No timeout is defined (RFC 9293 section 3.10.7.4) | Ends after `tcp_fin_timeout`, 60 s: `__tcp_close()`, `net/ipv4/tcp.c` | A peer that keeps sending after you `close()` gets an RST. Use `shutdown()` if you still want its data. |
| Soft ICMP errors while connecting | MUST NOT abort (MUST-56, RFC 9293 section 3.9.2.2). The RFC notes that many stacks do so anyway | In SYN-SENT, any unreachable except "fragmentation needed" fails the connect: `tcp_v4_err()`, `net/ipv4/tcp_ipv4.c` | A brief routing failure makes `connect()` fail at once. Good for trying the next address. Retry if there is only one. |
| Hard ICMP errors when established | SHOULD abort, SHLD-26 (RFC 9293 section 3.9.2.2) | Remembers the error and carries on unless the application asked for errors with `IP_RECVERR`: `tcp_v4_err()` | Forged ICMP cannot easily kill a Linux connection, but a real "port unreachable" does not end it either. |
| ISN clock | Ticks about every 4 microseconds and wraps in hours (RFC 9293 section 3.4.1) | Ticks every 64 ns and wraps in about 275 s: `seq_scale()`, `net/core/secure_seq.c` | A deliberate change for fast links. The margin over the MSL is small, which is one more reason to keep timestamps. |
| Old SYN in TIME-WAIT | Silently drop it (RFC 6191 section 2) | Replies with an ACK, rate limited: `tcp_timewait_state_process()`, `net/ipv4/tcp_minisocks.c` | The new client answers with an RST, which clears the TIME-WAIT entry, and its next SYN succeeds. |
| Ephemeral port range | Use the whole range 1024 to 65535 (RFC 6056 section 3.2). IANA's dynamic range is 49152 to 65535 (RFC 6335 section 6) | 32768 to 60999: `ip-sysctl.rst`, `ip_local_port_range` | Fewer ports than the RFC suggests, and it overlaps assigned ports. Reserve those you listen on. |
| TCP-AO with an unknown key | By default, accept a connection that matches no key (RFC 5925 section 7.3) | Discards the segment and logs a warning: `Documentation/networking/tcp_ao.rst` | Linux is the stricter one. Key mismatches look like a silent drop. |
| TCP-MD5 | Obsoleted by TCP-AO (RFC 5925) | Still supported through `TCP_MD5SIG` | Use only for peers that offer nothing better. |

Two pairs of documents also disagree:

| Topic | Documents | Used here |
|---|---|---|
| RST received in TIME-WAIT | RFC 1337 (1992, Informational) favours ignoring it. RFC 9293 section 3.10.7.4 (2022, Internet Standard) closes the connection | RFC 9293 |
| SYN queue limit in Linux | `ip-sysctl.rst` calls `tcp_max_syn_backlog` a per-listener limit. listen(2) says it is ignored when SYN cookies are on, and the code agrees | listen(2) and the code |

> [!warning] Short TIME-WAIT plus disabled timestamps is the risky combination
> With 60 seconds instead of 4 minutes, and no timestamps to reject old segments, delayed data from an earlier incarnation has a better chance of being accepted. See the first row of the table above.

## Checklist

- [ ] Clients reuse connections. New connections per second to one destination stay well under the port budget.
- [ ] Every connection has a connect timeout chosen by the application, not the 131 s default.
- [ ] Clients set `TCP_USER_TIMEOUT` as well as keepalive, so that both busy and idle connections notice a dead peer.
- [ ] Keepalive idle time is below the shortest NAT or firewall timeout on the path.
- [ ] Servers set `SO_REUSEADDR` at every start.
- [ ] The `listen()` backlog and `net.core.somaxconn` are both high enough for bursts. `TcpExtListenOverflows` is monitored.
- [ ] CLOSE-WAIT count is monitored. Growth is treated as an application bug.
- [ ] Programs read to end of file before closing, so that close does not become a reset.
- [ ] `net.ipv4.tcp_timestamps` is on. SYN cookies are on, as a fallback only.
- [ ] TCP Fast Open is used only for requests that are safe to receive twice.
- [ ] For a new protocol: the specification states who closes first, how a dead peer is detected, and how a close explains itself.

## Try it yourself

Use two network namespaces joined by a veth pair, or loopback where that is enough.

1. **Fill an accept queue.** Goal: make a listener with a very small backlog that never calls `accept()`, then open several connections to it. Observe Recv-Q and Send-Q on the listener, the state each side reports for the same connection, and which counters move.
2. **Watch each closing state.** Goal: hold a connection in FIN-WAIT-2 and CLOSE-WAIT, then finish it. Observe which side ends in TIME-WAIT, its countdown, and what changes if you swap who closes first.
3. **Turn a close into a reset.** Goal: get an RST from an ordinary `close()` without using `SO_LINGER`. Observe the capture and the counter that names the reason.
4. **Kill a peer silently.** Goal: with an established connection, cut the link without closing either end. Compare how long each side takes to notice when it is idle, when it is sending, and with a user timeout set.

## Sources

Standards, from the RFC Editor's texts:

- RFC 9293, Transmission Control Protocol (TCP), with verified errata 8126, 8167, 8171 and 8710 (errata page read 2026-12-24)
- RFC 1337, TIME-WAIT Assassination Hazards in TCP
- RFC 2018, TCP Selective Acknowledgment Options
- RFC 2385, Protection of BGP Sessions via the TCP MD5 Signature Option (obsoleted by RFC 5925)
- RFC 4987, TCP SYN Flooding Attacks and Common Mitigations
- RFC 5382, NAT Behavioral Requirements for TCP
- RFC 5482, TCP User Timeout Option
- RFC 5925, The TCP Authentication Option; RFC 5926, Cryptographic Algorithms for the TCP Authentication Option (TCP-AO); RFC 6978, A TCP Authentication Option Extension for NAT Traversal
- RFC 5961, Improving TCP's Robustness to Blind In-Window Attacks
- RFC 6056, Recommendations for Transport-Protocol Port Randomization; RFC 6335, IANA Procedures for the Management of the Service Name and Transport Protocol Port Number Registry
- RFC 6191, Reducing the TIME-WAIT State Using TCP Timestamps
- RFC 7323, TCP Extensions for High Performance
- RFC 7413, TCP Fast Open
- RFC 8684, TCP Extensions for Multipath Operation with Multiple Addresses
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport
- RFC 9170, Long-Term Viability of Protocol Extension Mechanisms
- RFC 9768, More Accurate Explicit Congestion Notification (AccECN) Feedback in TCP
- IANA, Transmission Control Protocol (TCP) Parameters, updated 2026-12-18, read 2026-12-24

Implementation:

- Linux v7.4 `Documentation/networking/ip-sysctl.rst`, `Documentation/networking/snmp_counter.rst`, `Documentation/networking/tcp_ao.rst`
- Linux v7.4 `net/ipv4/tcp.c`, `tcp_input.c`, `tcp_output.c`, `tcp_ipv4.c`, `tcp_minisocks.c`, `tcp_timer.c`, `tcp_fastopen.c`, `tcp_ao.c`, `tcp_diag.c`, `syncookies.c`, `inet_connection_sock.c`, `inet_hashtables.c`, `inet_timewait_sock.c`, `proc.c` (all in `net/ipv4/`), `net/core/secure_seq.c`, `include/net/tcp.h`
- iproute2 v7.4.0 `man/man8/ss.8`, `misc/ss.c`
- Linux man-pages 6.20: tcp(7), listen(2), socket(7), from man7.org, read 2026-12-24

## Self-check questions

1. Why can the client be ESTABLISHED while the server is not, and what does the server do next?
2. A server has 40,000 sockets in TIME-WAIT. Is it running out of ports? What if it is a proxy opening connections to one backend?
3. A host shows a growing number of CLOSE-WAIT sockets. Which sysctl fixes it?
4. Why does a SYN cookie server need the client to use timestamps in order to keep window scaling?
5. An in-window RST arrives, but its sequence number is not exactly the next one expected. What happens, and why does that stop an off-path attacker but not a genuine peer?
6. Your client has keepalive with a 30-second idle time. The server host loses power just after the client sends a request. Why does keepalive not help?
7. Which two protections of the handshake does TCP Fast Open relax, and which one does its cookie restore?

> [!success]- Answers
> 1. The client is done when it has the SYN-ACK. The server needs the final ACK, which may be lost or, if the accept queue is full, ignored. The server retransmits its SYN-ACK, and the client answers with another ACK.
> 2. No. Connections to a server share its one port, so TIME-WAIT costs only a little memory. A proxy is a client to its backend, and each TIME-WAIT entry blocks one local port toward that destination, so 28,232 is the limit with the default range.
> 3. None. CLOSE-WAIT waits for the local program to call `close()`. The program must be fixed.
> 4. The 32-bit sequence number has room for only the hash, a time counter and an MSS index. Linux puts the window scale in the low bits of its own timestamp, which comes back only if the client echoes timestamps.
> 5. The receiver drops the RST and sends a challenge ACK. A genuine peer without the connection replies with an RST that carries the exact number. An off-path attacker does not see the challenge.
> 6. Data is outstanding, so keepalive is not active. The retransmission limit applies, about 15 minutes or more by default. `TCP_USER_TIMEOUT` shortens it.
> 7. Proof that the client can receive at its address, and protection against duplicate SYNs. The cookie restores the first, based on an earlier connection. Duplicates stay the application's problem.

**Next:** [[24 - TCP Reliability and Flow Control]]
