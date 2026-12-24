#networking #linux #l4

# Sockets and I/O Models

> [!abstract] What you will learn
> - What the socket API promises an application, and what it deliberately does not promise.
> - How stream, datagram, raw and packet sockets differ, and what bind, listen, accept, connect, shutdown and close really do.
> - How the accept queue fills, and why a client can believe it is connected when the server disagrees.
> - How blocking calls, select, poll, epoll and io_uring differ, and why readiness and completion are different contracts.
> - How to move many datagrams per system call with sendmmsg, UDP GSO and UDP GRO, and what each one saves.
> - When zero copy pays, and what it costs in buffer ownership.
> - How socket buffers are sized and autotuned, and why setting them by hand can make TCP slower.
> - What a protocol designer should learn from forty years of applications using this interface.

## Summary

A socket is the endpoint an application holds, as a file descriptor, to use a transport protocol. The API (application programming interface) dates from UNIX in the early 1980s and is still, in the words of RFC 8085 section 5, the de facto standard interface for TCP/IP applications. The formal text is POSIX (the Portable Operating System Interface standard), and Linux adds many extensions of its own.

Three ideas explain most of its behaviour.

1. **The socket is a pair of queues.** Sending copies data into a send queue. Receiving takes data out of a receive queue. The protocol works between those queues and the network, on its own schedule. A successful send therefore means "queued", not "delivered".
2. **The socket type is the contract.** A stream socket gives ordered bytes with no message boundaries. A datagram socket gives whole messages with no delivery promise. Everything else, including framing, must be added by the application.
3. **The cost is per crossing.** Each system call, each copy, each wake-up and each trip through the network stack costs processor time. Every faster interface in this file (epoll, sendmmsg, segmentation offload, zero copy, io_uring, busy polling) removes or batches one of those costs.

For the path between the driver and the socket queue, see [[18 - The Linux Packet Path]]. For what happens when the kernel stack itself is the bottleneck, see [[20 - Kernel Bypass and Programmable Data Planes]].

## Socket families and types

`socket(domain, type, protocol)` takes three choices. The domain, or address family, says how endpoints are named. The type says what the application sees. The protocol says what runs on the wire, and zero means the default for that pair.

| Family | Names an endpoint by | Typical use |
|---|---|---|
| `AF_INET` | IPv4 address and port | TCP and UDP over IPv4 |
| `AF_INET6` | IPv6 address, port, flow information and scope | TCP and UDP over IPv6, and IPv4 through mapped addresses |
| `AF_UNIX` | File system path or abstract name | Local processes; can also pass file descriptors |
| `AF_PACKET` | Interface and EtherType | Sending and receiving at layer 2 |
| `AF_NETLINK` | Netlink port and multicast groups | Talking to the kernel about routes, links and neighbours |
| `AF_VSOCK` | Context identifier and port | A virtual machine and its host |

An `AF_INET6` socket can serve both IP versions. RFC 3493 section 5.3 defines the `IPV6_V6ONLY` option and says it is off by default, so IPv4 peers appear as IPv4-mapped IPv6 addresses. Linux follows this unless the system default is changed:

```properties
net.ipv6.bindv6only = 0
```

**Rule of thumb:** set `IPV6_V6ONLY` explicitly in your own code, because the administrator can change the default. To test it, print the option's value on a new socket on each target system.

| Type | Boundaries kept | Reliable and ordered | Linux example |
|---|---|---|---|
| `SOCK_STREAM` | No | Yes | TCP, Multipath TCP, UNIX stream |
| `SOCK_DGRAM` | Yes | Not promised | UDP, UNIX datagram |
| `SOCK_SEQPACKET` | Yes | Yes | SCTP, UNIX sequenced packet |
| `SOCK_RAW` | Yes | No | A custom IP protocol, ICMP tools |

### Streams have no messages

POSIX section 2.10.6 states it directly: record boundaries are not maintained, and data sent with operations of one size can be received with operations of other sizes. One `send` of 1,000 bytes may arrive as one read of 1,000, as ten reads, or joined to the next send. The TCP PSH flag does not help: RFC 9293 section 3.9.1.2 says it is not a record marker.

So every protocol on a byte stream needs its own framing, such as a length prefix, a delimiter, or a self-describing format. [[38 - Serialization and Wire Formats]] compares the choices. The receiver must keep a buffer per connection and be ready for a header split across two reads.

### Datagrams arrive whole or not at all

A datagram is sent in one operation and must be received in one operation. If the receive buffer is too small, the excess is discarded and `recvmsg` sets the `MSG_TRUNC` flag. A zero-length datagram is legal, so a return value of zero from a UDP socket is not end of file (RFC 8085 section 5). On a stream socket, zero does mean that the peer finished sending, provided you asked for more than zero bytes. The protocol itself is covered in [[22 - UDP and Datagram Transport]].

### Raw and packet sockets

A raw socket lets user space implement a protocol directly above IP. According to raw(7), the kernel builds the IPv4 header unless `IP_HDRINCL` is set, and the received packet always includes the IPv4 header. A packet socket works one level lower and carries whole frames, or frames with the link header removed.

Both need the `CAP_NET_RAW` capability, a specific privilege that ordinary programs do not have. This is one reason new transports are normally built on UDP: any program may open a UDP socket. If a packet arrives for an IPv4 protocol number with neither a kernel handler nor a raw socket, Linux answers with an ICMP protocol unreachable message (`net/ipv4/ip_input.c`).

## The life of a stream socket

```mermaid
sequenceDiagram
    participant C as "Client application"
    participant CK as "Client kernel"
    participant SK as "Server kernel"
    participant S as "Server application"
    S->>SK: "socket, bind, listen"
    C->>CK: "connect"
    CK->>SK: "SYN"
    SK->>CK: "SYN-ACK"
    CK->>SK: "ACK"
    CK-->>C: "connect returns"
    Note over SK: "connection waits in the accept queue"
    S->>SK: "accept"
    SK-->>S: "new file descriptor"
    C->>CK: "send"
    CK->>SK: "data"
    SK-->>S: "socket becomes readable"
```

The kernel completes the handshake without the server application. By the time `accept` returns, the client may already have sent data. The TCP side of this exchange is in [[23 - TCP Connections and State]].

### bind

`bind` attaches a local address and port. Binding to the wildcard address accepts traffic for any local address. Binding to port zero asks for an ephemeral port, meaning a temporary one chosen by the kernel. A client that never calls `bind` gets both the address and the port automatically.

| Option | What it changes |
|---|---|
| `SO_REUSEADDR` | On Linux, allows binding unless a socket is actively listening on the address. This is what lets a server restart while old connections are still in TIME-WAIT |
| `SO_REUSEPORT` | Lets several sockets bind the same address and port, and spreads traffic among them |
| `IP_BIND_ADDRESS_NO_PORT` | With port zero, delays the port choice until `connect`, so a source port can be shared as long as the 4-tuple is unique |
| `IP_LOCAL_PORT_RANGE` | Narrows the ephemeral range for one socket |

`SO_REUSEADDR` is protocol-specific in POSIX, so do not assume another system gives it the Linux meaning. The port ranges are controlled by:

```properties
net.ipv4.ip_local_port_range = 32768 60999
net.ipv4.ip_unprivileged_port_start = 1024
```

### listen and the two queues

`listen` turns the socket passive. Two things then need to be counted: handshakes in progress, and finished connections that the application has not accepted yet. The second group is the accept queue. The `backlog` argument is only a hint in POSIX, which allows the system to reduce it silently.

Linux v7.4 behaves as follows (`net/socket.c`, `include/net/sock.h`, `net/ipv4/tcp_input.c`):

- The backlog is capped at `net.core.somaxconn`, which defaults to 4096.
- The accept queue counts as full when its length is **greater than** the backlog. A backlog of 128 therefore admits 129 connections.
- When the accept queue is full, new SYNs are dropped.
- The number of handshakes in progress is compared with the same backlog value. Beyond it, Linux sends SYN cookies if they are enabled, which is the default, and otherwise drops the SYN.
- `net.ipv4.tcp_max_syn_backlog` matters only when SYN cookies are disabled.

```properties
net.core.somaxconn = 4096
net.ipv4.tcp_syncookies = 1
net.ipv4.tcp_abort_on_overflow = 0
```

There is an awkward case. The queue may fill after the SYN was accepted but before the final ACK arrives. Linux then ignores that ACK. The client has already seen the SYN-ACK, so its `connect` has succeeded and it may send a request that nobody receives yet. Recovery relies on retransmission. Setting `tcp_abort_on_overflow` sends a reset instead, but the kernel documentation warns that this can harm clients and should be used only when the server cannot be made to accept faster.

> [!warning]
> A successful `connect` proves that the peer's kernel answered. It does not prove that the peer's application is alive. A protocol that needs this must have its own first message and its own timeout.

### accept

`accept` removes the first finished connection and returns a **new** descriptor. The listening socket stays as it was. Three details matter in practice.

- A readable listening socket can still make `accept` block, because the connection may have been removed in the meantime. Make the listening socket non-blocking.
- Linux `accept` can return network errors that belong to the new connection. accept(2) advises treating them like `EAGAIN` and retrying.
- On Linux the new socket does not inherit `O_NONBLOCK`; POSIX leaves this to the implementation. Use `accept4` with `SOCK_NONBLOCK` and `SOCK_CLOEXEC`.

### connect

On a stream socket, `connect` starts the handshake. If the socket is non-blocking, it returns `EINPROGRESS`. Wait until the socket is writable, then read `SO_ERROR`: zero means connected, and anything else is the reason for failure. If a signal interrupts a blocking `connect`, POSIX says the connection continues to be established in the background, so calling `connect` again is not a clean restart.

On a datagram socket, `connect` sends nothing. RFC 8085 section 5 calls it only a local operation. It is still useful:

- The kernel filters out datagrams from any other address and port.
- `send` no longer needs an address.
- ICMP errors can be reported to the socket.
- `getsockopt` with `IP_MTU` can return the known path MTU.

### shutdown and close

`shutdown(fd, SHUT_WR)` ends the sending direction only. For TCP it sends a FIN after the queued data, while receiving continues. `close` releases the descriptor, and the connection closes when the last descriptor for it is gone.

`close` normally returns at once and the kernel sends the remaining data in the background. There is one trap. If received data is still unread at close, Linux sends a reset instead of a FIN (`net/ipv4/tcp.c`), which is what RFC 9293 section 3.6.1 recommends (SHLD-3). RFC 9112 section 9.6 describes the consequence: a reset may erase data the client has received but not yet read, including the server's last response. The safe order is to finish sending, call `shutdown(SHUT_WR)`, read until end of file or a timeout, and then close.

## What a successful send means

| Event | Does a successful `send` prove it? | How to find out |
|---|---|---|
| Data copied or referenced by the kernel | Yes | The return value |
| Data left the host | No | Transmit timestamps |
| Peer's kernel received it | No | TCP acknowledgement state, or `SOF_TIMESTAMPING_TX_ACK` |
| Peer's application processed it | No | Only a reply in your own protocol |

POSIX section 2.10.6 says a successful return "does not imply that the data has been delivered to the peer or even transmitted from the local system". Errors appear later, as a **pending error** returned by a subsequent call. Writing to a broken stream raises `SIGPIPE`, a signal that kills the process by default; pass `MSG_NOSIGNAL` to receive only the `EPIPE` error.

On a non-blocking stream, `send` may accept only part of the buffer. The application must keep the rest and wait until the socket is writable.

## Waiting for I/O

### Blocking and non-blocking

A blocking call puts the thread to sleep until it can make progress. The code is simple, and one thread serves one connection. With the `O_NONBLOCK` flag, the call returns at once, with `EAGAIN` or `EWOULDBLOCK` if nothing can be done. One thread can then serve many sockets, but it needs a way to learn which ones are ready.

### Readiness: select, poll and epoll

These calls answer the question "which sockets could I use now without blocking?". The application then performs the I/O itself.

| | `select` | `poll` | `epoll` |
|---|---|---|---|
| Where the interest set lives | Passed on every call | Passed on every call | Kept in the kernel |
| Work per wait | Grows with the number watched | Grows with the number watched | Grows with the number ready |
| Limit | Descriptors below 1024 (`FD_SETSIZE` in glibc) | Open file limit | `/proc/sys/fs/epoll/max_user_watches` |
| Portability | POSIX | POSIX | Linux only |

**Level-triggered** epoll, the default, reports a socket for as long as it is ready. The kernel does this by putting the item back on the ready list after reporting it, and checking it again on the next wait (`fs/eventpoll.c`). **Edge-triggered** epoll (`EPOLLET`) reports only when something new happens. If you read half the data and wait again, you may sleep forever with the rest still in the queue. epoll(7) gives the rule: use non-blocking descriptors, and wait only after a read or write has returned `EAGAIN`.

Other behaviours that surprise people:

- **Readiness is a hint.** select(2) documents that a socket may be reported readable and then block, for example when a datagram turns out to have a bad checksum. Always use non-blocking sockets with these calls.
- **Closing may not unregister.** epoll tracks the open file description, not only the number. If the descriptor was duplicated or inherited across `fork`, events continue after you close your copy. Remove it with `EPOLL_CTL_DEL` first.
- **Thundering herd.** If several epoll instances watch one listening socket, all of them wake for each connection. `EPOLLEXCLUSIVE` wakes one or more instead of all.
- **Writable does not mean empty.** Linux reports a stream socket as writable when enough of its send buffer is free. Register for `EPOLLOUT` only when you have data waiting, or a level-triggered loop will spin.

### Completion: io_uring

io_uring reverses the question. The application describes an operation, and the kernel reports when it is **done**. Two rings are shared between them: the submission queue holds requests (submission queue entries, SQEs) and the completion queue holds results (completion queue entries, CQEs). One `io_uring_enter` call can submit many requests and wait for results. In submission-queue polling mode, a kernel thread picks up requests, so submitting needs no system call.

```mermaid
flowchart LR
    subgraph R["Readiness: epoll"]
        A["epoll_wait"] --> B["socket is readable"] --> D["recv copies data"] --> A
    end
    subgraph P["Completion: io_uring multishot"]
        E["submit receive once"] --> F["kernel waits and receives"] --> G["CQE: data is in buffer 7"]
        G --> F
    end
```

The features most useful for networking are these (liburing 2.15 manual pages, `include/uapi/linux/io_uring.h`):

| Feature | What it does |
|---|---|
| Multishot accept and receive | One request produces many completions while `IORING_CQE_F_MORE` is set |
| Provided buffer rings | The kernel picks a buffer when data arrives, so idle connections need not hold one |
| `IORING_OP_SEND_ZC` | Sends without copying; a second completion says when the buffer is free |
| `IORING_OP_RECV_ZC` | Places received payload directly in user memory; needs header split and flow steering in the NIC (network interface card) |

The completion model brings its own rules.

- The buffer belongs to the kernel until the completion arrives.
- Completions may arrive in any order. Use the `user_data` field to match them.
- Do not keep more than one send, or more than one receive, outstanding on the same stream socket unless you use the ordering facilities, such as linked requests or bundles. io_uring(7) warns that the kernel may otherwise reorder them.
- A multishot receive ends with `-ENOBUFS` if the buffer ring runs empty, and must then be armed again.

io_uring may be unavailable: `kernel.io_uring_disabled` set to 1 restricts it to a privileged group, and 2 disables it for everyone. Keep an epoll path if you ship software to machines you do not control.

### Choosing a model

| Situation | Reasonable start | Why |
|---|---|---|
| Few connections, simple code | Blocking calls, one thread each | Easiest to reason about |
| Many mostly idle connections | Level-triggered epoll | Cost follows activity, and mistakes are forgiving |
| Many small operations, recent kernels | io_uring | Batches system calls |
| High datagram rate on one socket | `recvmmsg` and `sendmmsg` plus GSO and GRO | The cost is per datagram, not per socket |

**Rule of thumb:** start with level-triggered epoll and measure before changing. The reason is that the gain from other models depends on how much of your time is really spent in system calls. Test it by profiling the process under real load and comparing time in system call entry, copying and your own code.

## Messages with control data

`sendmsg` and `recvmsg` are the general forms of send and receive. A `msghdr` structure holds the peer address, a list of buffers (scatter and gather), flags, and a **control buffer**. That buffer carries ancillary data, also called control messages: typed records that travel beside the payload.

Each record has a length, a level (which protocol) and a type, followed by data and padding. It is a small type-length-value format inside the API, and it is how new per-packet features were added without new system calls. Always walk it with the `CMSG_*` macros and check for `MSG_CTRUNC`, which means the control buffer was too small and records were lost.

| Control message | Direction | Meaning |
|---|---|---|
| `IP_PKTINFO`, `IPV6_PKTINFO` | Both | Local address and interface of this datagram |
| `IP_TOS`, `IPV6_TCLASS` | Both | The byte holding DSCP (traffic class) and ECN (congestion mark) |
| `UDP_SEGMENT` | Send | Segment size for UDP GSO |
| `UDP_GRO` | Receive | Segment size of a merged buffer |
| `SCM_TXTIME` | Send | Requested departure time |
| `SCM_TIMESTAMPING` | Receive | Software or hardware timestamps |
| `IP_RECVERR`, `IPV6_RECVERR` | Receive | Details from the error queue |
| `SO_RXQ_OVFL` | Receive | Count of packets this socket has dropped |
| `SCM_RIGHTS` | Both | File descriptors, on UNIX sockets only |

### Replying from the right address

A UDP server bound to the wildcard address on a host with several addresses has a problem. If it simply replies, the kernel picks the source address, which may differ from the address the client used. RFC 8085 section 5 says the reply SHOULD use the address the request was sent to, because many middleboxes drop anything else. Enable `IP_PKTINFO` or `IPV6_RECVPKTINFO`, read the local address from each request, and set it on each reply.

### The error queue

With `IP_RECVERR` enabled on a datagram socket, errors go to a separate queue that is read with `MSG_ERRQUEUE`. Each entry tells you the error, whether it came from ICMP or the local host, which node sent it, and for a size error, the discovered MTU. This is what a UDP-based transport needs for path MTU discovery, covered in [[11 - ICMP, Path MTU and Fragmentation]]. RFC 8085 section 5.2 adds two duties: check that the error matches something you sent, and do not depend on ICMP arriving.

> [!warning]
> On Linux an unconnected UDP socket without `IP_RECVERR` is not told about ICMP errors, although RFC 1122 requires UDP to pass them up. See "Where standards and implementations differ" below.

## Sending and receiving many datagrams

TCP hides packets from the application: one `send` of 64 KB becomes many segments inside the kernel or the NIC. A UDP application must build each datagram, so the simple loop pays for a system call and a full stack traversal per datagram. There are two independent improvements.

| Method | System calls | Stack traversals | Limits |
|---|---|---|---|
| `sendto` in a loop | One per datagram | One per datagram | One datagram at a time |
| `sendmmsg` | One per batch | One per datagram | 1024 messages per call |
| UDP GSO | One per buffer | One per buffer, with hardware support | One destination, equal sizes, 65,507 bytes of payload over IPv4 |
| `sendmmsg` with GSO | One per batch | One per buffer, with hardware support | Both of the above |

**`sendmmsg` and `recvmmsg`** pass an array of messages. Each can have its own address and control data. Two documented defects matter. The `recvmmsg` timeout is checked only after a datagram arrives, so the call can block forever. In both calls, an error after the first message is not reported directly.

**UDP GSO** (generic segmentation offload) takes one large buffer and a segment size, given with the `UDP_SEGMENT` option or control message. The kernel or the NIC cuts it into datagrams as late as possible. Without hardware support the kernel cuts it just before the driver, which still saves most of the traversal. Every datagram has the same size except the last, which may be shorter. These are real, independent UDP datagrams, not IP fragments. Linux v7.4 allows up to 128 segments per call, and each must fit the MTU.

**UDP GRO** (generic receive offload) is the inverse. With the `UDP_GRO` option on, one receive may return several datagrams of the same flow joined together, with the segment size in a control message. Linux merges at most 64.

> [!warning]
> With `UDP_GRO` enabled, provide a receive buffer of about 64 KB. The merged buffer is treated as one datagram, so a 1,500-byte buffer would lose the datagrams that do not fit. Always check `MSG_TRUNC`.

GSO also creates a burst: dozens of datagrams leave back to back. RFC 9002 section 7.7 says QUIC senders MUST either pace or limit such bursts. Linux offers `SO_MAX_PACING_RATE` for a rate per socket and `SO_TXTIME` for a departure time per message. For UDP, both need a suitable queueing discipline such as fq. See [[21 - Queues, Scheduling and QoS]].

## Zero copy

A normal send copies the data from user memory to kernel memory. That copy gives a simple guarantee: the buffer is yours again when the call returns. Zero-copy interfaces remove the copy and, with it, the guarantee.

| Interface | Path | What to watch |
|---|---|---|
| `sendfile` | File to socket | The file must not change until the peer has consumed the data |
| `splice` | Between two descriptors | One of them must be a pipe |
| `MSG_ZEROCOPY` | User memory to socket | Do not touch the buffer until the notification arrives |
| `IORING_OP_SEND_ZC` | User memory to socket | Same, with the notification as a second completion |
| `TCP_ZEROCOPY_RECEIVE` | Socket to mapped user memory | Strict alignment |
| `IORING_OP_RECV_ZC` | NIC to user memory | Needs NIC support and dedicated queues |

`MSG_ZEROCOPY` first needs the `SO_ZEROCOPY` option. The kernel then pins the pages and later queues a notification on the error queue. The kernel documentation says it is generally effective only for writes above about 10 KB, because pinning and notifications have their own cost. It may still copy if the path requires it, and it reports this with `SO_EE_CODE_ZEROCOPY_COPIED`, which is a signal to stop using the flag on that socket. Data looped back to a local socket is always copied, so a loopback benchmark shows no gain.

Encryption changes the picture. If user space encrypts each packet, the processor already reads and writes all the data once, so removing the kernel copy saves a smaller share of the work. Kernel TLS lets `sendfile` work with encrypted connections; see [[31 - TLS 1.3, Certificates and DTLS]].

## Many sockets on one port

With `SO_REUSEPORT`, each worker has its own socket on the same port, with its own queue. The kernel hashes the 4-tuple (source and destination address and port) to pick one, so a flow normally stays on one socket. `SO_INCOMING_CPU` can prefer the socket whose CPU is handling the packet. An attached BPF program (small verified code running in the kernel) can replace the hash with your own choice.

The weak point is change.

- **The group changes size.** The hash is scaled by the number of sockets, so adding or removing one moves many flows to a different socket.
- **A TCP listener closes.** Connections in its handshake or accept queue are aborted, unless `net.ipv4.tcp_migrate_req` or a BPF program moves them to another listener.
- **The client's address changes.** A new 4-tuple gives a new hash. For a protocol with connection migration such as QUIC, the packet can reach a worker that does not know the connection. The fix is to choose by connection ID, using a BPF program or by forwarding between workers. See [[27 - QUIC]] and [[41 - Load Balancing and Proxies]].

A restart that must not drop waiting connections can pass the listening sockets to the new process, for example with `SCM_RIGHTS`, instead of closing and opening them.

## Buffers and autotuning

### What the limits count

Socket buffer limits count kernel memory, not payload. Each packet is charged for its whole buffer plus metadata, a figure the kernel calls `truesize`. A tiny datagram can therefore be charged for far more than its length. To compensate, Linux **doubles** the value passed to `SO_RCVBUF` or `SO_SNDBUF`, and `getsockopt` returns the doubled value.

| Setting | v7.4 default | Applies to |
|---|---|---|
| `net.core.rmem_max`, `net.core.wmem_max` | 4,194,304 bytes | Upper limit for `SO_RCVBUF` and `SO_SNDBUF`, before doubling |
| `net.core.rmem_default`, `net.core.wmem_default` | Computed from structure sizes | Initial size for UDP and others |
| `net.ipv4.tcp_rmem` | 4096, 131072, up to 32 MB | TCP receive: minimum, initial, autotuning maximum |
| `net.ipv4.tcp_wmem` | 4096, 16384, up to 4 MB | TCP send: minimum, initial, autotuning maximum |

The maximum in the last two rows depends on the memory of the machine, and the minimum is one memory page (4096 bytes on x86-64). Defaults change between kernel versions, so read the values on the host itself.

### TCP adjusts itself

To fill a path, a connection needs buffers of at least the **bandwidth-delay product** (BDP): the rate multiplied by the round-trip time. Linux grows both sides automatically. The receive buffer follows how much the application reads per round trip, and the send buffer follows the congestion window. See [[24 - TCP Reliability and Flow Control]].

Setting `SO_RCVBUF` or `SO_SNDBUF` **turns autotuning off** for that direction of that socket. The explicit value is limited by `rmem_max` or `wmem_max`, which can be lower than what autotuning would have reached.

**Rule of thumb:** leave TCP buffers to autotuning, and raise the third value of `tcp_rmem` and `tcp_wmem` if a long fast path needs more. The reason is the documented loss of autotuning described above. Test it by comparing throughput with and without the option on a path with realistic delay.

### UDP does not

UDP has no autotuning and no flow control. When the receive buffer is full, new datagrams are dropped, and neither side's application is told. The buffer must absorb everything that arrives while your thread is not reading. A server should set `SO_RCVBUF` deliberately and count drops.

### Less buffering on the send side

A large send buffer hides congestion from the application. Data that was urgent when written may wait behind megabytes of older data. `TCP_NOTSENT_LOWAT` limits the amount of *unsent* data: the socket is reported writable only while unsent data is below the limit. The application then decides later what to send next, which is what a protocol with priorities needs.

## Low latency: busy polling and timestamps

**Busy polling** lets the application's thread check the NIC queue itself, instead of sleeping until an interrupt wakes it. It exchanges processor time for latency. It can be enabled per socket with `SO_BUSY_POLL`, per epoll instance with the `EPIOCSPARAMS` ioctl, or for the whole system:

```properties
net.core.busy_read = 0
net.core.busy_poll = 0
```

Both are 0, meaning off, by default. For epoll, all sockets in one instance should share the same NAPI ID, which identifies the receive queue they are served from. The queue itself is described in [[18 - The Linux Packet Path]].

**Timestamps** show where time goes. `SO_TIMESTAMPING` can request several.

| Point | Flag | Use |
|---|---|---|
| Before the packet scheduler | `SOF_TIMESTAMPING_TX_SCHED` | With the next one, gives the queueing delay |
| Handed to the network interface | `SOF_TIMESTAMPING_TX_SOFTWARE` | End of time in the kernel |
| Sent by the NIC | `SOF_TIMESTAMPING_TX_HARDWARE` | Best transmit time, if supported |
| Acknowledged by the peer (TCP) | `SOF_TIMESTAMPING_TX_ACK` | Time until the peer's kernel had it all |
| Arrival at the NIC | `SOF_TIMESTAMPING_RX_HARDWARE` | Best receive time, if supported |
| Entry to the kernel | `SOF_TIMESTAMPING_RX_SOFTWARE` | Separates network delay from local delay |

Transmit timestamps return on the error queue. For a user-space transport, a receive timestamp taken in the kernel gives a cleaner round-trip sample than a clock read after the thread wakes up.

## Worked examples

### Reading frames from a stream

> [!info]
> Illustrative. The bytes were written by hand for a made-up protocol with a 2-byte big-endian length before each message.

The sender makes two calls, for the messages `hello` and `foo`:

```text
00 05 68 65 6c 6c 6f     length 5, "hello"
00 03 66 6f 6f           length 3, "foo"
```

That is 7 + 5 = 12 bytes. The receiver happens to get them in three reads.

| Read | New bytes | Buffer after the read | Action |
|---|---|---|---|
| 1 | `00 05 68 65` | 4 bytes | Length is 5, so 7 are needed. Wait |
| 2 | `6c 6c 6f 00` | 4 + 4 = 8 bytes | At least 7. Deliver `hello`; 1 byte remains |
| 3 | `03 66 6f 6f` | 1 + 4 = 5 bytes | Length is 3, so 5 are needed. Deliver `foo`; 0 remain |

After read 2, the remaining byte is half of a length field. A parser that assumes each read starts with a header fails here, usually only under load. A real parser must also reject a length above its limit before allocating memory.

### One GSO send becomes three datagrams

> [!info]
> Illustrative. The packets were built offline with scapy, from 192.0.2.10 port 50000 to 198.51.100.20 port 4433, with the identification field set to 0 and a repeating test payload. The control message layout is for 64-bit little-endian Linux.

The application passes 3,000 bytes and a segment size of 1,200. The control message is:

```text
12 00 00 00 00 00 00 00   cmsg_len   = 18  (16-byte header + 2 bytes of data)
11 00 00 00               cmsg_level = 17  (SOL_UDP)
67 00 00 00               cmsg_type  = 103 (UDP_SEGMENT)
b0 04                     data       = 0x04b0 = 1200
00 00 00 00 00 00         padding to a multiple of 8
```

The length field says 18, but the space to reserve is 16 + 8 = 24 bytes. That is the difference between `CMSG_LEN` and `CMSG_SPACE`.

The number of segments is 3,000 / 1,200 rounded up, which is 3.

| Datagram | Payload | UDP length | IPv4 total length |
|---|---|---|---|
| 1 | 1,200 | 1,208 (`04b8`) | 1,228 (`04cc`) |
| 2 | 1,200 | 1,208 (`04b8`) | 1,228 (`04cc`) |
| 3 | 600 | 608 (`0260`) | 628 (`0274`) |

The headers of the first datagram:

```text
45 00 04 cc 00 00 40 00 40 11 49 cf c0 00 02 0a c6 33 64 14   IPv4, checksum 49cf
c3 50 11 51 04 b8 2e 2d                                       UDP, checksum 2e2d
```

To check the IPv4 checksum, add the other nine 16-bit words: 4500 + 04cc + 0000 + 4000 + 4011 + c000 + 020a + c633 + 6414 = 2b62e. Fold the carry: b62e + 2 = b630. The complement is 49cf, as shown.

### What batching saves at 10 Gbit/s

> [!info]
> Illustrative arithmetic, not a measurement. It assumes 1,200-byte UDP payloads over IPv4 on untagged Ethernet, and a NIC that performs the segmentation.

Bytes on the wire per datagram: 1,200 payload + 8 UDP + 20 IPv4 + 14 Ethernet header + 4 frame check sequence + 8 preamble + 12 interframe gap = 1,266 bytes, or 10,128 bits. At 10 Gbit/s that is 10,000,000,000 / 10,128 = 987,362 datagrams per second, which leaves about 1.01 microseconds for each.

| Method | Calls per second | Stack traversals per second |
|---|---|---|
| `sendto` | 987,362 | 987,362 |
| `sendmmsg`, 64 messages | 15,428 | 987,362 |
| GSO, 54 segments | 18,285 | 18,285 |

Why 54? One send can carry at most 65,535 - 20 - 8 = 65,507 bytes, and 65,507 / 1,200 is 54.6, so 54 full segments fit. At this size the byte limit is reached long before the limit of 128 segments.

### When an accept queue overflows

> [!info]
> Illustrative arithmetic using the v7.4 rules described above.

A server calls `listen(fd, 128)` and receives 2,000 new connections per second. Its accept thread then stalls, for example on a slow disk write. The queue admits 129 connections, so it is full after 129 / 2,000 = 64.5 milliseconds. With a backlog of 4,096 it would admit 4,097 and last about 2.05 seconds. The larger queue hides a short stall, but clients then wait up to two seconds instead of failing early. The real fix is an accept loop that never blocks.

### Sizing buffers

> [!info]
> Illustrative arithmetic. The structure sizes assume x86-64 with 256 bytes for the packet descriptor and 320 bytes for the shared information, after alignment. The charge of 2,304 bytes per datagram is an assumption; it depends on the driver.

**UDP.** The default receive buffer is defined as 256 packets of 256 bytes with overhead: 256 x (256 + 256 + 320) = 212,992 bytes. If each 1,200-byte datagram is charged 2,304 bytes, then 212,992 / 2,304 = 92 datagrams fit. At the 987,362 datagrams per second calculated above, the buffer is full after 93 microseconds. Any longer scheduling delay loses data.

**TCP.** Take a path of 1 Gbit/s with a round-trip time of 50 ms. The BDP is 1,000,000,000 x 0.05 / 8 = 6,250,000 bytes.

- With a send buffer limited to 4 MB, throughput cannot exceed 4,194,304 x 8 / 0.05 = 671 Mbit/s, even before memory overhead is counted.
- On the receiver, a program asks for `SO_RCVBUF` of 16 MB. The kernel caps it at 4 MB and doubles it to 8 MB. TCP initially assumes half of that is usable as window, so 4 MB, and the ceiling is again 671 Mbit/s.
- With autotuning and a 32 MB maximum, the same assumption gives a 16 MB window and a ceiling of about 2.7 Gbit/s. Asking for a bigger buffer lowered this receiver's ceiling.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Give the application messages, not only bytes** | A byte stream is simple and flexible, but every protocol above it must invent framing, and the transport cannot know which data belongs together | RFC 9621 section 2.2 moves to messages for this reason, noting that most applications need structure within the stream |
| **Do not let "accepted by the kernel" look like "delivered"** | Early return gives good throughput but hides failure until later. Offer an explicit acknowledgement event if applications need one | POSIX section 2.10.6; RFC 9293 section 3.9.1.2 discusses returning a local acknowledgement before the peer has acknowledged |
| **Make the first application message prove liveness** | A reply timeout adds logic, but a completed handshake does not show that anyone is serving | Linux drops the final ACK when the queue is full while the client is already connected (`net/ipv4/tcp_minisocks.c`) |
| **Specify closing as carefully as opening** | A graceful close needs state and a timeout. An abrupt one can destroy data already delivered | RFC 9112 section 9.6 has to explain a staged close to HTTP servers |
| **Make packets in a burst the same size** | Equal sizes allow segmentation offload, but limit how freely data can be packed and padded | UDP GSO uses one segment size, with only the last shorter; GRO ends a merge when the length changes (`net/ipv4/udp_offload.c`) |
| **Put a stable connection identifier where a dispatcher can read it** | It costs header bytes and raises linkability questions, but it survives address changes and lets workers share a port | The `SO_REUSEPORT` hash uses the 4-tuple; RFC 9000 section 5.2.3 describes the same problem for load balancers |
| **Design for asynchronous use** | Events and completions are harder to program, but match how networks behave | RFC 9621 section 2.1 describes emulating this on sockets as "try-and-fail"; RFC 9293 section 3.9.1.2 already assumed an asynchronous interface |
| **Separate network delay from host delay** | A delay field costs bytes, but without it round-trip estimates include intentional waiting | RFC 9000 section 13.2.5 reports intentional acknowledgement delay, and forbids including delays the endpoint does not control, such as time held in the kernel |
| **Fit the existing API if you want adoption** | Reusing sockets limits what you can expose, but applications need few changes | Multipath TCP is selected with one argument, `IPPROTO_MPTCP`, and RFC 6897 covers applications that are unaware of it. SCTP needed its own API document (RFC 6458) to expose its features |

Two further points follow from these.

**The substrate decides who can deploy you.** A raw IP protocol needs privileges on every host. A kernel transport needs a kernel release. A UDP-based protocol can ship inside an application today, but it pays per-datagram costs that TCP avoids, and it must use GSO, GRO and pacing to get close. [[51 - Protocol Design - Reliability, Performance and Security]] takes this decision further.

**Extensible interfaces last.** Ancillary data has absorbed segment sizes, timestamps, departure times and error details, because it is a list of typed records. A fixed structure would have needed a new version each time. The same argument applies to your wire format.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Messages are merged or cut, mostly under load | Code assumes one read equals one send on a stream | Add framing and a buffer per connection |
| Clients connect, then time out waiting for a reply | The accept queue is full or the application is stalled | Accept faster, raise the backlog and `somaxconn`, watch `ListenOverflows` |
| A raised backlog has no effect | It is silently capped by `net.core.somaxconn`, or `listen` was not called again | Raise both, restart the server, and confirm in the `Send-Q` column of `ss -ltn` |
| Connections hang with edge-triggered epoll | The socket was not drained until `EAGAIN` | Drain it, or use level-triggered mode |
| An event loop uses 100% of a CPU while idle | `EPOLLOUT` is registered with nothing to send, or an error or end of file is not handled | Register for writes only when needed; handle `EPOLLERR` and `EPOLLHUP` |
| Events arrive for a closed descriptor | A duplicate still refers to the same open file description | Use `EPOLL_CTL_DEL` before closing |
| The last response is lost and the client sees a reset | The server closed while the client was still sending | `shutdown(SHUT_WR)`, read to end of file, then close |
| UDP loss although the network is clean | The receive buffer overflows | Raise `SO_RCVBUF`, read with `recvmmsg` or GRO, add workers |
| UDP data is cut after enabling `UDP_GRO` | The receive buffer is smaller than the merged data | Use a 64 KB buffer and check `MSG_TRUNC` |
| UDP replies are lost on a host with several addresses | The reply leaves from a different source address | Use `IP_PKTINFO` |
| TCP is slow only on long paths | A fixed `SO_RCVBUF` or `SO_SNDBUF` disabled autotuning | Remove the setting |
| The payload is corrupted with zero copy | The buffer was reused before the notification | Track notifications before reuse |
| `connect` fails with `EADDRNOTAVAIL` | No ephemeral port is available for that destination | Reuse connections, or use `IP_BIND_ADDRESS_NO_PORT` when binding a source address |
| The process dies without a message | `SIGPIPE` | Use `MSG_NOSIGNAL` or ignore the signal |

## Debugging

Start with the queues, because they show which side is slow.

```bash
ss -ltn                 # listeners
ss -tnmi                # TCP connections with memory and internal state
ss -unm                 # UDP sockets with memory and drops
nstat -az TcpExtListenOverflows TcpExtListenDrops UdpRcvbufErrors
strace -f -e trace=network -p <pid>
```

| What you see | How to read it |
|---|---|
| `Recv-Q` on a TCP listener | Connections waiting to be accepted now |
| `Send-Q` on a TCP listener | The effective backlog |
| `Recv-Q` high on a connection | The local application is not reading fast enough |
| `Send-Q` high on a connection | Data the peer has not acknowledged; the network or the peer is slow |
| `skmem` field `rb` or `tb` | Receive or send buffer limit |
| `skmem` field `d` | Packets dropped by this socket |
| `TcpExtListenOverflows` rising | The accept queue was full |
| `TcpExtTCPReqQFullDoCookies` rising | Too many handshakes in progress; SYN cookies were sent |
| `UdpRcvbufErrors` rising | A UDP receive buffer was full |
| `UdpMemErrors` rising | UDP memory accounting refused the packet |

The counters cover a whole network namespace, so use the per-socket fields to find the culprit. The wider method is in [[46 - Measuring and Debugging Networks]].

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| ICMP errors on UDP | UDP MUST pass all ICMP errors to the application (RFC 1122 section 4.1.3.3) | Without `IP_RECVERR`, Linux ignores them for an unconnected socket and reports only fatal ones on a connected socket (`net/ipv4/udp.c`). The udp(7) page says errors are passed even when unconnected | Enable `IP_RECVERR`, or a dead peer looks like silence |
| Destination address of a datagram | It MUST be passed up to the application (RFC 1122 section 4.1.3.5) | Provided only if the application enables `IP_PKTINFO` or `IPV6_RECVPKTINFO` | Without it, servers may reply from the wrong address and lose connectivity |
| Readiness | A descriptor is ready when a blocking call would not block (POSIX `select`) | select(2) documents that Linux may report a socket ready and then block | Always use non-blocking sockets |
| `backlog` | A hint that limits outstanding connections in the listen queue (POSIX `listen`) | Capped by `somaxconn`; the accept queue admits backlog + 1 (`include/net/sock.h`) | Check the effective value with `ss` |
| Buffer size options | Request that the buffer space be set to the value given (POSIX section 2.10.16) | Linux caps the value, doubles it, and returns the doubled value (`net/core/sock.c`) | Do not expect to read back the value you set |

The Linux manual pages also lag behind the kernel in places. In man-pages 6.21, udp(7) says at most 64 segments per GSO send, while v7.4 defines `UDP_MAX_SEGMENTS` as 128. The `IP_RECVERR` page says TCP has no error queue, while `MSG_ZEROCOPY` and transmit timestamps on TCP use one. For software that must run on many kernels, stay at the documented 64 segments.

## Checklist

- [ ] The protocol has explicit framing on streams, with a maximum length checked before allocation.
- [ ] Partial reads and partial writes are handled on every path.
- [ ] All sockets used with an event loop are non-blocking, including the listener.
- [ ] The backlog and `somaxconn` are set together, and overflows are monitored.
- [ ] The application has its own liveness check and timeouts.
- [ ] Closing uses `shutdown` and a bounded drain where the last message matters.
- [ ] UDP servers reply from the address that received the request.
- [ ] UDP sockets have a chosen receive buffer and a monitored drop count.
- [ ] `MSG_TRUNC` and `MSG_CTRUNC` are checked.
- [ ] TCP buffer sizes are left to autotuning unless a measurement says otherwise.
- [ ] GSO bursts are paced or limited.
- [ ] Zero-copy buffers have a clear owner until the completion arrives.

## Try it yourself

1. **See a stream lose its boundaries.** On loopback, write a sender that makes many small sends and a receiver that logs the size of each read. Observe how the sizes change when the receiver sleeps between reads.
2. **Overflow an accept queue.** Start a listener with a very small backlog that never calls `accept`, and open several connections to it. Observe the listener's queues, the overflow counters, and what each client believes about its connection.
3. **Find a UDP receiver's limit.** Inside a network namespace, send datagrams faster than a deliberately slow receiver reads them. Observe the per-socket drop count, and how it changes with the size of the receive buffer and of the datagrams.
4. **Compare trigger modes.** Read only part of the available data on an epoll socket, first level-triggered and then edge-triggered. Observe when the next event arrives in each case.

## Sources

**RFCs**
- RFC 1122, Requirements for Internet Hosts - Communication Layers, section 4.1.3
- RFC 3493, Basic Socket Interface Extensions for IPv6 (Informational), section 5.3
- RFC 6458, Sockets API Extensions for the Stream Control Transmission Protocol (SCTP) (Informational)
- RFC 6897, Multipath TCP (MPTCP) Application Interface Considerations (Informational)
- RFC 8085, UDP Usage Guidelines, sections 5 and 5.2
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport, sections 5.2.3 and 13.2.5
- RFC 9002, QUIC Loss Detection and Congestion Control, section 7.7
- RFC 9112, HTTP/1.1, section 9.6
- RFC 9293, Transmission Control Protocol (TCP), sections 3.6.1 and 3.9.1
- RFC 9621, Architecture and Requirements for Transport Services, section 2

**POSIX**
- The Open Group Base Specifications Issue 8 (POSIX.1-2024), System Interfaces section 2.10 and the pages for `listen`, `accept`, `connect`, `send`, `recv` and `select`, at pubs.opengroup.org, read 2026-12-24

**Linux documentation**
- Linux v7.4 `Documentation/networking/msg_zerocopy.rst`, `napi.rst`, `timestamping.rst`, `iou-zcrx.rst`, `segmentation-offloads.rst`, `mptcp.rst`, `tls.rst` and `ip-sysctl.rst`
- Linux v7.4 `Documentation/admin-guide/sysctl/net.rst` and `Documentation/admin-guide/sysctl/kernel.rst`
- Linux man-pages 6.21: socket(7), tcp(7), udp(7), raw(7), packet(7), epoll(7), listen(2), accept(2), connect(2), select(2), epoll_ctl(2), recvmsg(2), recvmmsg(2), sendmmsg(2), sendfile(2), splice(2), cmsg(3) and the `IP_*` option pages
- The GitHub repository `axboe/liburing` at tag liburing-2.15, manual pages io_uring(7), io_uring_multishot(7) and io_uring_prep_send_zc(3)

**Source code**
- Linux v7.4 `net/socket.c`, `net/core/sock.c`, `net/core/sock_reuseport.c`, `include/net/sock.h`, `include/net/tcp.h`, `include/linux/udp.h`, `net/ipv4/tcp.c`, `net/ipv4/tcp_input.c`, `net/ipv4/tcp_minisocks.c`, `net/ipv4/udp.c`, `net/ipv4/udp_offload.c`, `net/ipv4/ip_input.c`, `fs/eventpoll.c` and `include/uapi/linux/io_uring.h`
- iproute2 v7.4.0 `man/man8/ss.8` and `misc/ss.c`

## Self-check questions

1. A `send` of 500 bytes on a TCP socket returns 500. What do you know, and what do you not know?
2. Why can a client's `connect` succeed when the server's accept queue is full?
3. An edge-triggered epoll loop reads once per event and sometimes hangs. Why?
4. What can `sendmmsg` do that UDP GSO cannot, and what does GSO save that `sendmmsg` does not?
5. Why might setting `SO_RCVBUF` to 16 MB make a TCP transfer slower?
6. A QUIC server uses eight sockets with `SO_REUSEPORT`. A client moves from Wi-Fi to cellular. What can go wrong, and how is it fixed?
7. When does `MSG_ZEROCOPY` cost more than copying?
8. Why does a UDP server on a host with several addresses need `IP_PKTINFO`?

> [!success]- Answers
> 1. The kernel has accepted all 500 bytes. You do not know that they were transmitted, received by the peer's kernel, or processed by its application.
> 2. The client considers itself connected once it has the SYN-ACK. If the queue fills before the final ACK arrives, the server ignores that ACK, and the client does not know.
> 3. Edge-triggered mode reports only new events. Data left in the queue after a partial read produces no further event until more arrives. Read until `EAGAIN`.
> 4. `sendmmsg` can send to different destinations with different sizes in one call. GSO reduces the trips through the stack as well as the system calls, because the buffer is cut into datagrams only at the end.
> 5. It disables autotuning. The request is capped at `rmem_max` (4 MB by default in v7.4) and then doubled, which can be less than autotuning would have reached.
> 6. The new 4-tuple may hash to a different socket, whose worker does not know the connection. Select the socket by connection ID, for example with a BPF program, or forward packets between workers.
> 7. For small writes (below about 10 KB), and when the kernel must copy anyway, such as on loopback. Then you pay for pinning and notifications and save little or nothing.
> 8. Otherwise the kernel may choose a different source address for the reply, and the client or a middlebox may drop it.

**Next:** [[20 - Kernel Bypass and Programmable Data Planes]]
