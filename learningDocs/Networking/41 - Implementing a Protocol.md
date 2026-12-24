#networking #design #linux

# Implementing a Protocol

> [!abstract] What you will learn
> - How to split an implementation into a parser, a state machine, timers, loss and congestion modules, and an I/O loop.
> - Why serious protocol libraries keep all input, output and clock reading outside the protocol core ("sans-I/O"), and what that costs.
> - How to encode state machines so that a forgotten case fails to compile or fails a test, not a customer.
> - How timers work at the scale of one connection, a hundred thousand connections and a kernel.
> - How to manage buffers, batches, threads and packet-to-connection lookup, and where to place the code: user space, kernel or eBPF.
> - What the application interface must promise about sending, receiving, errors and closing.
> - How to make the protocol observable, replay a failure from a single seed, and measure speed honestly.
> - Which bugs real implementations had, from published errata and 41 security advisories.

## Summary

A specification says what must appear on the wire. It says little about how to organise the program, and most of the work is there. RFC 9293 (section 3.10) calls its own event processing rules "an example of one possible implementation".

The structure that recent transport libraries have converged on is small:

- A **pure core** per connection. Inputs are a datagram, a clock value or an application request. Outputs are datagrams, events and the time of the next timer. The core never calls the operating system.
- A **thin driver** around it that owns sockets, threads, the real clock and buffers.
- A **demultiplexer** that maps each datagram to a connection, and refuses cheaply when there is none.

This separation is what makes the rest possible: deterministic tests, fuzzing without sockets, and a later move to another I/O interface.

| Question | Short answer |
|---|---|
| What goes in the core? | Everything the specification describes |
| What stays outside? | Sockets, clocks, random numbers, threads, logging sinks |
| How many real timers per connection? | One. Keep many deadlines, arm the earliest |
| What must have a limit? | Everything a peer can make you store, queue or compute |
| How do you find rare bugs? | Simulated network, seeded random numbers, millions of cheap runs |
| Where should version 1 run? | User space over UDP, unless a measured need says otherwise |

[[37 - Protocol Design - Principles]] and [[38 - Protocol Design - Reliability, Performance and Security]] cover the design choices. [[40 - Specifying, Testing and Deploying a Protocol]] covers the specification, test vectors, interoperability and rollout. This file covers the program in between. It reuses that file's small teaching protocol, **Tally**: a client sends a REPORT with a sequence number and a counter, and the server answers with an ACK.

> [!info] The implementations used as evidence
> Quinn (Rust, `quinn-proto` 0.11.19), s2n-quic (Rust, v1.94.0), ngtcp2 (C, v1.27.0) and quic-go (Go, v0.67.0) are open-source implementations of QUIC, the transport described in [[24 - QUIC]]. WireGuard (a VPN protocol) and TCP are read from the Linux v7.4 source. They are illustrations of solutions that work, not authorities on the protocols.

## The parts of an implementation

```mermaid
flowchart TD
  NET["Socket or NIC"] --> DRV["Driver: receive batch, read the clock once"]
  DRV --> DMX["Demultiplexer: find the connection or refuse"]
  DMX --> PAR["Parser: bytes to typed values"]
  PAR --> SM["Connection state machine"]
  SM --> LOSS["Loss detection and ACK tracking"]
  LOSS --> CC["Congestion controller and pacer"]
  CC --> BLD["Packet builder"]
  SM --> BLD
  TMR["Timer table"] --> SM
  SM --> TMR
  APP["Application API"] --> SM
  SM --> APP
  BLD --> OUT["Driver: send batch"]
  OUT --> NET
```

| Part | Its only job | Must not do |
|---|---|---|
| Parser | Turn bytes into typed values, or one error | Change any connection state |
| State machine | Decide what an event means now | Read a clock or a socket |
| Sent-packet records | Remember what was in each packet until it is acknowledged or lost | Decide the sending rate |
| Loss detection | Declare packets lost or acknowledged | Rebuild packets |
| Congestion controller | Answer "how much may be in flight, how fast?" | Know about messages or streams |
| Packet builder | Fill the next packet from everything that waits | Block |
| Timer table | Hold deadlines and report the earliest | Run callbacks at random moments |
| Driver | Move bytes, supply time, wake the core | Interpret protocol fields |

This division is the file's own summary of the implementations read, not a rule from a standard. Three boundaries deserve attention.

**Parser to state machine.** Parse the whole message into a typed value first, then act. If the code acts on field one before it has checked field two, a bad message leaves half of its effects behind. RFC 9000 (section 5.2) states the consequence for QUIC's weakly authenticated Initial packets: an endpoint may discard one only if it does not process the frames or reverts the effects. The order of checks is in [[32 - Serialization and Wire Formats]].

**Loss detection to retransmission.** Track *information*, not packets. In QUIC, "packets that are determined to be lost are not retransmitted whole"; their information is sent again in new frames as needed (RFC 9000, section 13.3). So a sent-packet record lists what the packet carried ("stream 4, bytes 1000 to 2199", "the current window value"), and a loss puts these items back in the queue of things to say. A stale window value is then never resent, because the builder writes the current one.

RFC 9002 (appendix A.1.1) gives a minimal record: packet number, whether it elicits an ACK, whether it counts as in flight, bytes sent, and time sent. Add the list of contents.

**Congestion control behind an interface.** Algorithms change more often than wire formats. Linux TCP calls them through a table of function pointers (`struct tcp_congestion_ops`), which even lets a program written in eBPF supply one (`net/ipv4/bpf_tcp_ca.c`). [[22 - Congestion Control]] describes the algorithms.

## Sans-I/O: a core that never touches the network

### The idea

**Sans-I/O** means "without input and output". The Python community's guide defines it as an implementation with no network I/O and no asynchronous flow control, made only of synchronous functions that return synchronous results.

The four QUIC libraries were read for this file with that question in mind. Two state it as their design:

- `quinn-proto` describes itself as "a fully deterministic implementation of QUIC protocol logic" with no networking code, which "does not get any relevant timestamps from the operating system".
- ngtcp2's programmers' guide says: "The library does not ask an operating system for any timestamp. Instead, an application has to supply timestamp to the library."

The interface comes out nearly the same in both.

| Purpose | `quinn-proto` | ngtcp2 |
|---|---|---|
| A datagram arrived | `Endpoint::handle`, then `Connection::handle_event` | `ngtcp2_conn_read_pkt` |
| What should I send? | `Connection::poll_transmit(now, ...)` | `ngtcp2_conn_writev_stream` or `ngtcp2_conn_write_pkt` |
| When must I call again? | `Connection::poll_timeout` | `ngtcp2_conn_get_expiry2` |
| That time has come | `Connection::handle_timeout(now)` | `ngtcp2_conn_handle_expiry` |
| What should the application know? | `Connection::poll` returns events | Callbacks |

### The driver loop

```mermaid
sequenceDiagram
  participant K as Kernel
  participant D as Driver
  participant C as Connection core
  K->>D: socket readable
  D->>D: now = monotonic clock
  D->>C: handle_datagram(now, bytes)
  C-->>D: events for the application
  loop until nothing is left or the budget is spent
    D->>C: poll_transmit(now)
    C-->>D: datagram
  end
  D->>K: send the batch
  D->>C: poll_timeout()
  C-->>D: next deadline
  D->>K: sleep until readable or deadline
```

Rules that keep this loop correct:

1. **After every input, ask for output, then for the deadline.** Quinn documents that the value of `poll_timeout` may change after application I/O, `handle_event`, `handle_timeout`, or a `poll_transmit` that returned something. A driver that caches an old deadline sleeps too long.
2. **Read the clock once per batch and pass it in.** All decisions in one step then agree on the time.
3. **Use a monotonic clock.** A wall clock can jump, see [[28 - DHCP, NTP and PTP]].
4. **Give each step a budget.** Quinn produces at most 20 datagrams per call of its transmit loop, so that other tasks, "like receiving ACKs", can run in between. It limits receive work to 50 microseconds per iteration for the same reason.
5. **Tolerate spurious and late calls.** Quinn documents that extra calls of `handle_timeout` do nothing. RFC 9002 (appendix A.8) says that a timer may be set in the past when timers wake up late, and then fires immediately.
6. **Assume any legal order of calls.** ngtcp2 allows any number of read and expiry calls before the next write. The first worked example shows a bug that exists only in one such order.

### What it costs

- **Two layers to write.** The driver is real work, and each language or event loop needs one.
- **Copies at the boundary.** A core that returns finished buffers may copy data that a kernel implementation would only reference.
- **Easy to misuse.** The caller must follow the calling rules. Quinn and ngtcp2 both need prose to explain them. Most users should be given the wrapped version.
- **Randomness and keys are inputs too.** ngtcp2 takes random bytes through a callback. If the core calls a system random generator directly, runs cannot be repeated.

The benefit is larger than testing alone. The staged plan in [[17 - Kernel Bypass and Programmable Data Planes]], from sockets to AF_XDP, is possible only if the protocol logic does not know which one it uses.

## State machines in code

### Choosing an encoding

| Encoding | Example | Strength | Weakness |
|---|---|---|---|
| Integer state and a `switch` per event | Linux TCP, `include/net/tcp_states.h` | Fast, compact, familiar | Nothing forces you to handle a new state everywhere |
| Integer states as bits in a mask | `TCPF_CLOSE \| TCPF_LISTEN` in `tcp_write_timer_handler()` | Tests a set of states in one step | Same |
| Enum whose variants carry data | `State::Handshake(...)` in `quinn-proto` | Data that exists in only one state cannot be read in another. The compiler checks that a `match` covers all cases | Large variants cost memory and moves |
| Declarative transition table | The `event!` macro in s2n-quic, `on_receive_fin(Recv => SizeKnown)` | Reads like the specification, and all illegal transitions fail in one place | Actions live elsewhere |
| One coroutine or thread per connection | Common in application protocols | Sequential code is easy to read | State hides in the stack: hard to inspect, serialise or test |

**Rule of thumb:** use an enum with data where the language has one, and a table elsewhere. Write out every combination of state and event. Do not end with a silent default branch, because it swallows the state you will add next year. To test the choice, add a dummy state and count the places where the compiler or the test suite complains.

### Several small machines

QUIC streams have separate sending and receiving machines (RFC 9000, sections 3.1 and 3.2), and s2n-quic implements them as separate types with the RFC's diagram pasted above the code. The other independent dimensions of a connection also deserve their own small machine: handshake progress, key phase, path validation, closing.

The danger moves to the points where two machines meet. Two published quic-go bugs were of this kind. In one, a client crashed when a HANDSHAKE_DONE frame arrived before the handshake was finished (CVE-2025-59530). In another, an ACK placed after the final handshake bytes in the same packet referred to a packet number space that had just been dropped (CVE-2023-46239). Every message was legal in form. Only its position was unexpected.

### Make the invariants executable

An **invariant** is a statement that is true after every step. Check it in test builds after each event. s2n-quic has a good example in its connection container: in debug builds it asserts that an active connection is waiting for at least one of a timeout, a chance to transmit or a new connection ID, and that a finished connection waits for none. That is the rule "every waiting state needs a timer or an owner" from [[37 - Protocol Design - Principles]], turned into code. A connection that waits for nothing is a leak.

Useful invariants for most transports:

- Bytes in flight equal the sum of the in-flight sent-packet records.
- If something that needs an ACK is in flight, a timer is armed, or a documented reason exists why not.
- The amount buffered per connection never exceeds the advertised limit.
- Nothing is delivered twice, and nothing is reported as acknowledged that the peer did not receive.

### Link the code to the specification

s2n-quic puts a comment next to the code with the section URL and the exact sentence that the code satisfies. There are about 1,200 such references in its `quic` directory. A tool can then list the requirements that no code or test mentions. Even without a tool, the habit pays when an erratum changes a sentence, because you can find the code by searching for it.

## Timers

### What a transport needs timers for

| Timer | Usual outcome | Precision needed |
|---|---|---|
| Retransmission or probe | Cancelled or moved, because the ACK arrives | A few ms is fine |
| Delayed ACK | Often cancelled, because data or a second packet triggers the ACK | A few ms |
| Pacing | Almost always expires | Microseconds |
| Idle, keepalive | Moved on almost every packet | Seconds |
| Key discard, closing state | Expires | Tens of ms |

The outcome and precision columns are this file's own estimates (**Rule of thumb**). Check them by counting armed, cancelled and expired timers in your own implementation.

Varghese and Lauck made the same distinction in their paper on timing wheels (IEEE/ACM Transactions on Networking, December 1997, first version 1987): failure-recovery timers rarely expire, while rate-control timers almost always do. The two groups want different data structures.

### Inside one connection: a table of deadlines

A connection has around ten deadlines. A heap is wasted on that. `quinn-proto` uses a small array indexed by timer kind, where each entry holds a time or nothing:

```rust
pub(super) fn next_timeout(&self) -> Option<Instant> {
    self.data.iter().filter_map(|&x| x).min()
}
```

Setting and stopping a timer is one memory write. Finding the earliest is a scan of ten entries. The driver sees one deadline per connection.

Linux TCP goes further. The retransmission timeout, the tail loss probe, the reordering timeout and the zero-window probe share **one** timer, and the field `icsk_pending` says which of them is armed (`include/net/inet_connection_sock.h`). They exclude each other, so one slot is enough. RFC 9002 (appendix A.8) uses the same idea with its single loss detection timer.

> [!warning] Do not use zero to mean "no timer"
> RFC 9002's own pseudocode does, and erratum 9169 (verified) corrects a bug that follows from it: a space without a deadline could replace a real one. The third worked example shows the numbers. `quinn-proto` uses an optional value, which makes that mistake impossible to write. See "Where standards and implementations differ" below.

### Across many connections

| Structure | Start | Stop | Next expiry | Used by |
|---|---|---|---|---|
| Unsorted list, checked each tick | O(1) | O(1) | O(n) per tick | Small programs |
| Heap or balanced tree | O(log n) | O(log n) | O(1) or O(log n) | s2n-quic: a red-black tree of connections, keyed by each connection's earliest deadline |
| Hashed or hierarchical timing wheel | O(1) | O(1) | O(1) per tick on average | Linux kernel timers |

The first three columns follow the comparison in the Varghese and Lauck paper. A **timing wheel** is an array of buckets, one per clock tick. A timer goes into the bucket of its expiry time, and each tick empties one bucket. A **hierarchical** wheel adds further arrays with coarser ticks for distant times, like the hands of a clock.

The Linux wheel (`kernel/time/timer.c`) has 64 buckets per level, and each level is eight times coarser than the one below. The original design moves timers to finer levels as they come closer. Linux does not. It accepts that distant timers fire late, and the source comment gives the reason: most timeout timers are cancelled before they expire, and one that does expire means something has already gone wrong, so a small delay does not matter. Timers never fire early, because the code rounds up. The second worked example gives the resulting error.

Pacing cannot accept that, so TCP uses a separate high-resolution timer for it (`pacing_timer` in `include/linux/tcp.h`), or leaves pacing to the queueing discipline ([[18 - Queues, Scheduling and QoS]]).

### Moving a timer cheaply

An idle or retransmission deadline moves with nearly every packet. Two ways to avoid the work:

- **Skip changes that make no difference.** `__mod_timer()` returns at once if the new expiry is the same, and only updates the stored time if the timer stays in the same bucket. The comment calls this "a common optimization triggered by the networking code".
- **Be lazy.** When the deadline moves **later**, only store the new value. When the old timer fires, compare: if the real deadline is still ahead, arm again and do nothing else. `tcp_write_timer_handler()` contains this check. A deadline that moves **earlier** must always be armed again.

### Synchronised timers

If many connections start together, for example after a power cut, their fixed timers expire together. Add random jitter to anything periodic. WireGuard adds a random delay of up to a third of a second to its 5-second handshake retry (`drivers/net/wireguard/timers.c` and `messages.h`).

## Memory and buffers

### Who owns the bytes until the ACK?

A reliable sender must be able to send data again, so somebody keeps it.

| Choice | Example | Consequence |
|---|---|---|
| Copy into a library buffer | A normal TCP `send` | The application may reuse its memory at once. One copy, and a buffer that must be limited |
| Borrow from the application | ngtcp2: stream data "must be held by application until" the acknowledgement callback | No copy, but the interface is easy to misuse |
| Shared, reference-counted | `Bytes` in `quinn-proto` | No copy and safe, but a small piece can keep a large buffer alive |

This choice shapes the public interface, so make it early.

### Receive buffers and what they really cost

A packet buffer pool avoids one allocation per packet. quic-go keeps two sizes in pools and counts references, because one datagram can contain several packets that are processed at different times. Its `Release` function panics if the count is not zero, which turns a silent reuse bug into a loud one.

The trap is **reassembly**. If the core stores a slice of the received buffer for each out-of-order piece, then six useful bytes can pin a much larger structure. Charge the limit with what is **allocated**, not with what is useful, and limit the **number** of pieces as well as their bytes. quic-go allows at most 4096 gaps. `quinn-proto` compacts when overhead grows, and refuses when more than 1024 chunks remain after that. RFC 9000 (section 21.7) lists such mitigations. The fourth worked example uses a published advisory to show the scale.

### Limits, everywhere

For each queue, map and list in the core, write down who can make it grow and what stops it. The answer "congestion control stops it" is often wrong, as the bug list below shows: a peer that refuses to acknowledge can close your congestion window while it keeps sending requests that you must answer.

A **bounded queue with a stated overflow rule** needs one of these: drop the newest, drop the oldest, merge with an existing entry, stop reading (backpressure), or close the connection. `quinn-proto` holds at most 16 pending path responses, one per remote address, and ignores the rest.

### Layout in memory

At high packet rates, cache misses dominate. The kernel documents which fields of `struct tcp_sock` are used on the fast transmit and receive paths (`Documentation/networking/net_cachelines/tcp_sock.rst`) and groups them into cache lines in the structure itself. **Rule of thumb:** do this only after a profile shows cache misses in the connection structure. Then separate fields written by the sender path from those written by the receiver path, and measure again with the same load.

## Batching and zero copy

The interfaces (`sendmmsg`, UDP segmentation offload, `MSG_ZEROCOPY`, io_uring) are described in [[16 - Sockets and IO Models]]. They shape the core in four ways:

- **Let the core fill several datagrams of equal size in one buffer.** `poll_transmit` takes `max_datagrams` for this reason, and ngtcp2 has `ngtcp2_conn_write_aggregate_pkt`. If the interface returns one datagram at a time, segmentation offload is hard to add later.
- **A larger batch is not always better.** Quinn limits a batch to 10 segments although the platform allows more. Its source says that benchmarks showed numbers around 10 to be a good compromise against memory use.
- **A batch is a burst.** RFC 9002 (section 7.7) says senders MUST either pace or limit bursts. Let the pacer decide the batch size.
- **Delay the ACK decision to the end of the receive batch.** One ACK can then cover all packets that arrived together.

Zero copy rarely helps an encrypted user-space protocol, since the processor reads and writes every byte anyway. In-place encryption in the outgoing buffer is the more useful step.

## Finding the connection

A datagram arrives. Which connection is it for? There are two kinds of key:

- **The 5-tuple** (addresses, ports and protocol), as in TCP. The key is chosen partly by the peer, and it changes when a NAT rebinds.
- **An identifier chosen by the receiver**, as in QUIC (connection ID) and WireGuard (receiver index). The key survives an address change.

The hash function depends on who chose the key.

| Key | Who controls it | Hash |
|---|---|---|
| Random identifier that you created | You | Any cheap one. WireGuard simply masks the bits of its random 32-bit index |
| Address, port, public key, or an identifier the peer chose | The peer or anybody | A keyed hash with a secret, such as SipHash (`Documentation/security/siphash.rst`), or an attacker can make all keys collide |

`quinn-proto` shows both in one structure (`ConnectionIndex` in `endpoint.rs`): a cheap hash for connection IDs it created, and the standard collision-resistant map for IDs chosen by clients and for address tuples.

Two further rules:

- **Several identifiers point to one connection**, and an old identifier must keep working for a while after it is replaced. Plan for a many-to-one map from the start.
- **A miss must be the cheapest path.** Unknown packets are what a flood consists of. Decide without allocating, and limit the rate of any reply. RFC 9000 (section 5.2) defines the outcome for each kind of unmatched packet.

## Threads

| Model | How it works | Good for | Watch out for |
|---|---|---|---|
| One thread, one loop | No locks at all | Clients, tests, low rates | One core is the ceiling |
| Shard by connection | Each worker owns a socket and its connections | Many medium connections | The packet must reach the right worker |
| Lock per connection | Any thread may process any packet | One endpoint shared by an application's threads | Contention, and a panic while the lock is held |
| Pipeline | Costly stages, such as encryption, run in parallel, and order is restored after | One very fast connection | Reordering, more queues |

The table is this file's own summary, a **Rule of thumb** and not a measured comparison. Test a choice by measuring cost per packet at your own connection count and rate.

**Sharding** scales best, because workers share nothing. The kernel's `SO_REUSEPORT` spreads datagrams over sockets by a hash of the addresses and ports. That works until a client's address changes: the hash changes too, and with 4 workers the packet reaches the wrong one with a chance of about 3 in 4. The remedy is to put the worker number into the connection ID and select the socket with an eBPF program of type `sk_reuseport`, which sees the packet from the transport header on (`struct sk_reuseport_md` in `include/uapi/linux/bpf.h`). Encrypt that part of the identifier, or it lets observers link connections. [[33 - Load Balancing and Proxies]] explains the same problem across servers.

**The pipeline** is WireGuard's choice. Each received data packet enters two queues at once: a queue per device, from which workers on all CPUs take packets to decrypt, and a queue per peer, which keeps the arrival order.

```mermaid
flowchart LR
  RX["Packet arrives"] --> PQ["Per-peer queue, in order"]
  RX --> DQ["Per-device ring"]
  DQ --> C1["CPU 1 decrypts"]
  DQ --> C2["CPU 2 decrypts"]
  DQ --> C3["CPU 3 decrypts"]
  C1 --> ST["Packet state becomes CRYPTED or DEAD"]
  C2 --> ST
  C3 --> ST
  ST --> NAPI["Per-peer poll: take from the head while finished"]
  PQ --> NAPI
  NAPI --> RPL["Replay check, then deliver"]
```

The consumer takes packets from the head of the peer queue and stops at the first one that is still being decrypted (`wg_packet_rx_poll()` in `receive.c`). Order is kept without waiting in the workers. The replay window is checked after decryption, in the single consumer. What makes this possible is a **wire format decision**: every WireGuard packet carries its own 64-bit counter and can be decrypted alone. A format that chains one packet to the previous one cannot use this design.

**A lock per connection** has a subtle case: a packet or timer arrives while the application holds the lock. Linux TCP does not spin. It appends the packet to a backlog queue, or sets a "deferred" bit for a timer, and the lock holder processes them on release (`tcp_write_timer()`, `__release_sock()`). User-space code can copy this: send a message to the owner in place of taking its lock.

> [!tip]
> A deterministic core makes the threading choice reversible. The core has no locks. The driver decides who may call it.

## Where to put the code

[[17 - Kernel Bypass and Programmable Data Planes]] compares the substrates. This is the view from the implementation. The table is this file's own summary.

| | User-space library | Kernel module or in-tree | eBPF |
|---|---|---|---|
| Release cycle | Yours | The kernel's, or a module build for each kernel version | Yours, within what the verifier accepts |
| A bug means | One process crashes | The host crashes or is compromised | The program is rejected or drops packets |
| Existing applications | Need changes | Can use sockets or a network device unchanged | Unchanged |
| Copies and system calls | Yes, reduced by batching | Fewest | None for what it handles itself |
| State shared by all processes | Needs a daemon | Natural | In maps |
| Testing | Easiest | Hardest: self-tests, KUnit, virtual machines | Test runs without a network |
| Good fit | Transports, application protocols | Tunnels and anything that must look like a device or a socket | Steering, filtering, fast refusal, small responders |

WireGuard fits the middle column because it is a network device. It still uses UDP, by registering a receive function on a kernel UDP socket (`setup_udp_tunnel_sock()` with `encap_rcv`), so it did not need a new protocol number. The QUIC libraries sit in the left column, and can change quickly for that reason.

A mixed placement is common: the core in user space, one small eBPF program to steer packets to the right worker, and another to drop floods. Congestion control for kernel TCP can also be supplied from eBPF without a kernel release.

**Rule of thumb:** start in user space. Move only the part that a profile shows to be the limit, and only once the format is stable. Test this by running both versions against the same recorded inputs and comparing the outputs.

## The interface to the application

### What Transport Services recommends

The IETF described a modern transport interface in three documents. RFC 9621 gives the architecture and RFC 9622 an abstract interface (both Proposed Standards), and RFC 9623 discusses implementation (Informational). All are from January 2025. You do not have to implement them, but they are a good checklist.

| Principle | In the RFCs | Why it matters to you |
|---|---|---|
| Asynchronous by default | All interactions are expected to be asynchronous, around events (RFC 9621, section 2.1) | Networks answer late. A blocking wrapper is easy to add, the reverse is not |
| Messages, not bytes | Data is transferred as Messages (RFC 9621, section 2.2) | The transport can know boundaries, deadlines and priorities |
| Properties, not protocol names | The application states needs such as reliability, order and 0-RTT, and the system selects (RFC 9622, section 6.2) | You can change the wire protocol without changing the applications |
| Exactly one answer per send | Each Send gets exactly one of Sent, Expired or SendError (RFC 9622, section 9.2.2) | The application can release its buffer and count what is outstanding |
| Receive is a request | Each Receive call is paired with one event (RFC 9622, section 9.3.2) | An application that does not ask creates backpressure |
| Framers | Small encoders and decoders sit between stream and message (RFC 9623, section 6) | One place for framing code |
| Monitoring | The system should offer debug and diagnostic information (RFC 9621, section 3.5) | A higher abstraction hides more, so it must explain more |

> [!warning] Say what "sent" means
> In RFC 9622 (section 9.2.2.1) the Sent event means only that the data was passed down and is no longer the interface's responsibility. The data may still sit in a local buffer. It does not mean that the peer has it, and even a transport ACK does not mean that the peer's application acted on it. If your users need that, provide an application-level reply, and name the events so that nobody confuses the three.

### Errors and closing

Sort every error into one of four classes, and give each class one reaction. The four classes are this file's own synthesis (a **Rule of thumb**), not a list from a standard.

| Class | Example | Reaction |
|---|---|---|
| Packet cannot be trusted | Failed authentication, unknown connection | Drop, count, say nothing |
| Peer broke the protocol, authenticated | Illegal value, limit exceeded | Close the connection with a specific code |
| One stream or message failed | The application cancelled it | Reset only that stream |
| Local trouble | Out of memory, socket error, too large | Tell the application. Do not blame the peer |

RFC 9000 has the second and third classes as connection errors and stream errors (sections 11.1 and 11.2). Never close a connection because of an unauthenticated packet, since anybody can send one. The erratum about small datagrams in the table below exists because RFC 9000 contradicts itself on this point.

**Closing takes longer than people expect.** Late packets still arrive after both sides have finished. If the state is gone, they look like packets for an unknown connection and cause resets. QUIC therefore keeps a closing or draining state for at least three probe timeouts (RFC 9000, section 10.2). But it needs very little memory: enough to recognise the packets and to repeat the final one. ngtcp2 makes this explicit. After the close packet is written, the application may discard the connection object, keep the bytes of that packet, and send them again when something arrives. Linux does the same for TCP, where TIME-WAIT uses a separate, smaller structure (`struct tcp_timewait_sock`).

RFC 9622 (sections 10 and 11) adds the promises that users rely on:

- Close delivers what was already accepted. Abort does not.
- No event arrives after the Closed or error event.
- An application must not depend on being told that the peer closed. The message may be lost.

**Contain a failure.** If one connection hits an internal error, close that connection and keep the others. In several advisories below, one bad packet stopped the entire endpoint.

## Observability from the first day

Add three layers while you write the core. They are cheap then, and expensive later.

**1. Counters**, one per reason. Every place where the code drops something must increment a counter with its own name. "Dropped: 81,220" is useless. "Dropped, unknown connection: 81,214; dropped, bad tag: 6" is a diagnosis. Quinn counts each frame type sent and received (`FrameStats`), and the kernel does the same for TCP (`LINUX_MIB_*`, shown by `nstat`).

**2. A state snapshot.** Linux TCP exports `struct tcp_info`, which feeds `ss -i`. It holds 280 bytes in v7.4. Its best fields answer "what is the sender waiting for?": time busy, time limited by the receive window, and time limited by the send buffer (`tcpi_busy_time`, `tcpi_rwnd_limited`, `tcpi_sndbuf_limited`).

Its history also teaches how to evolve an exported structure:

- New fields go only at the end. The kernel copies the smaller of the caller's size and its own, and returns the length, so old programs and new kernels work together in both directions.
- Published fields stay forever. `tcpi_last_ack_sent` is still there with the comment "Not remembered, sorry."

ngtcp2 uses the same method and marks in its header which version added which fields (`ngtcp2_conn_info`).

**3. An event log** per connection, off by default, that can be enabled for one connection. Record the decisions and their inputs: "packet 512 lost, reason: time threshold, RTT 48 ms, window 24,000". qlog is the common format for QUIC. On 2026-12-24 it was still an Internet-Draft (draft-ietf-quic-qlog-main-schema-16). [[36 - Measuring and Debugging Networks]] describes it.

> [!warning] Logging code parses hostile input too
> Both published ngtcp2 advisories are memory errors in its qlog writer (CVE-2024-52811 and CVE-2026-40170). In the first, an ACK that had skipped validation was logged, and the text was longer than the space reserved for it. Log typed, validated values, and fuzz with logging switched on.

s2n-quic defines its events once and generates the interface, the metrics and the test snapshots from them. Tests then assert on the same events that operators see.

## Testing with a simulated network

### Deterministic simulation

If the core has no clock, no sockets and no hidden randomness, a whole network fits into one process. The simulator keeps a queue of future events ordered by virtual time, takes the earliest, delivers it, and jumps to the next. Nothing sleeps. All random choices come from one generator with a known **seed**, so a failure is reproduced by one number.

FoundationDB, a distributed database, made this approach well known. Its SIGMOD 2021 paper says that the simulator runs the real database code with "all sources of nondeterminism" abstracted, including network, disk, time and random numbers, and that every bug found this way can be reproduced. Four of its techniques carry over to protocols:

- **Inject faults in combinations:** loss, reordering, duplication, partitions, delay, restarts.
- **Let the code cooperate.** Under simulation, the code itself sometimes chooses a legal but unusual behaviour, such as an odd value for a tuning parameter or an unneeded error. The paper calls this buggification.
- **Vary the fault mix between runs** (swarm testing). If every run has every fault, many states are never reached.
- **Check that rare conditions occurred.** Count how often "buffer is full" was true across all runs. Zero means the test proves nothing about it.

The paper also names the limits. Simulation does not reliably find performance problems, and it cannot test third-party code or a wrong belief about what the operating system does.

The QUIC libraries do this at several levels:

| Project | Tool in the repository |
|---|---|
| Quinn | `Pair` in `quinn-proto/src/tests/util.rs`: a client and a server in memory with virtual time, latency, MTU and ECN marking. `step()` jumps to the next wake-up |
| s2n-quic | A testing I/O provider with a network model, used by `s2n-quic-tests`. `s2n-quic-sim` runs thousands of simulations with varied parameters and plots the results |
| quic-go | `testutils/simnet`: in-process links with latency, MTU, bandwidth and queue management, combined with Go's `synctest` fake clock |
| Linux TCP | More than 160 packetdrill scripts in `tools/testing/selftests/net/packetdrill`, which exchange scripted segments with the real stack |

### Record and replay

With a pure core, a production failure can be replayed too. Record the inputs in order: time, datagram or application call, and random bytes. Feed them into the same version of the core. This is stronger than a packet capture, which lacks the timing of application calls and the order in which the driver acted. Recordings contain user data and sometimes keys, so treat them like key logs.

### Hooks for fuzzing

[[40 - Specifying, Testing and Deploying a Protocol]] explains fuzzing. The implementation must offer the entry points. Four are worth building:

| Entry point | Example | What it finds |
|---|---|---|
| Parser: bytes in, value or error out | `fuzz/fuzz_targets/packet.rs` in Quinn | Bad lengths, panics |
| Round trip: parse, encode, parse again, compare | Property tests | Disagreement between writer and reader |
| Component: a list of operations on one module | `streams.rs` in Quinn generates open, accept, finish and reset calls with random limits | Accounting errors |
| Connection: packets after encryption is removed, plus time and API calls | `read_write_pkt.cc` in ngtcp2 | Legal messages in unexpected states |

The last one needs a build option that replaces encryption with something trivial. Keep that option out of release builds, and test that it is absent.

Concurrency needs its own tool, because a simulator with one thread never shows a race. s2n-quic uses loom, which runs concurrent code under all possible thread interleavings.

## Measuring performance

Follow the method in [[36 - Measuring and Debugging Networks]]. For an implementation, add these points. They are this file's own **Rule of thumb** list, not taken from a standard. Each one is tested by leaving it out and seeing whether your conclusion changes.

1. **State the question as cost per packet**, not only throughput. CPU time divided by packets shows a regression even when the network is the limit.
2. **Measure four loads separately:** one bulk connection, many small requests, many idle connections (memory), and a flood of invalid packets (cost of refusal).
3. **Profile before changing anything.** Typical suspects are system calls, encryption, copying, allocation, locks and timer updates.
4. **Benchmark the core alone,** without sockets, in the simulator. Then measure with sockets. The difference is the cost of the driver.
5. **Test over a real network card.** On loopback there is no segmentation by hardware, no interrupt behaviour and no loss.
6. **Compare the same commit twice first.** The spread between two identical runs is your noise. Smaller improvements are not visible yet.
7. **Measure with loss, delay and logging on.** Recovery code is rarely exercised in a clean benchmark.
8. **Compare against TCP on the same path,** both for speed and for fairness.

## Bugs that implementations really had

### Forty-one advisories

The table classifies all security advisories that Quinn, quic-go, quiche (Cloudflare), s2n-quic and ngtcp2 had published on GitHub by 2026-12-24. The classification is this file's own reading of the advisory texts.

| Class | Count | Share |
|---|---|---|
| Unlimited memory or CPU use | 21 | 51% |
| Panic, assertion or endpoint shutdown | 14 | 34% |
| Memory error (overflow, use after free) | 3 | 7% |
| Congestion window grown by false ACKs | 2 | 5% |
| Trust in a forged ICMP message | 1 | 2% |

Nearly all of these are denial of service, and most are in ordinary bookkeeping, not in cryptography. Memory-safe languages remove one class. They do not remove the first two.

### The patterns

| Pattern | Published example | Defence |
|---|---|---|
| **Reply queue without a limit.** The peer sends requests that need an answer, and withholds ACKs so that the answers cannot leave | Path responses: CVE-2023-49295 (quic-go), CVE-2023-6193 (quiche). Connection ID retirement: CVE-2024-22189 (quic-go), CVE-2024-1410 (quiche) | Limit every queue of owed replies. Merge or drop |
| **The limit guards one path of two** | `quinn-proto` limited one of two code paths that queue retired connection IDs (GHSA-hmxj-32vh-65vr) | Put the limit inside the container, not at the caller |
| **The limit counts the wrong thing** | Empty datagram frames cost zero bytes of budget (GHSA-2hv7-gw8g-gpq5, `quinn-proto`) | Charge a fixed overhead per item |
| **Memory reserved from a claimed length** | HTTP/3 frames in quiche (CVE-2026-12523) | Allocate for bytes received |
| **Limit before expansion only** | Compressed header size was limited, decoded size was not (CVE-2025-64702, quic-go) | Limit the output of every decoder |
| **One message creates a range** | One frame could open every stream up to a very high number (GHSA-53rm-773f-4q8c, `quinn-proto`) | Compare identifiers with the limit in every handler |
| **Error treated as impossible** | A truncated integer in the handshake caused a panic (CVE-2026-31812, `quinn-proto`) | Parser functions return errors. Forbid `unwrap` and its relatives on input |
| **Legal message, early or late** | CVE-2025-59530 and CVE-2023-46239 (quic-go) | Fill in every cell of the state table |
| **Believing the ACK** | ACKs for packets never sent enlarged the window (CVE-2025-4821, quiche) | Reject ACKs beyond the highest packet sent. Skip numbers to detect guesses |
| **Double accounting** | Bytes subtracted twice when old datagrams were dropped (GHSA-ppcp-v39w-8jq2, `quinn-proto`) | One function that adds and removes, checked by an invariant |
| **Counter too narrow** | A segment counter overflowed during SACK processing in Linux TCP (CVE-2019-11477) | Check arithmetic. Ask what the peer can make the largest value |
| **Believing ICMP** | A forged "packet too large" stopped a connection (CVE-2024-53259, quic-go) | Let probes decide the packet size, see [[09 - ICMP, Path MTU and Fragmentation]] |

RFC 9000 has the matching advice for ACKs. An endpoint SHOULD treat an acknowledgement for a packet it did not send as an error (section 13.1), and it MAY skip packet numbers to detect a peer that acknowledges what it never received (section 21.4). quic-go skips numbers at random, first about every 256 packets and later less often. Linux TCP drops an ACK for data it has not sent (`tcp_ack()` in `net/ipv4/tcp_input.c`).

### Older bugs, same causes

RFC 2525 (March 1999) documents 18 problems found in TCP implementations. Several would pass every simple test, because data still arrives:

- **No back-off of the retransmission timer** (section 2.10). It works in the laboratory, and harms a congested network.
- **An extra constant in congestion avoidance** (section 2.6). The window grows a little too fast, by a fraction of a segment for each ACK. The RFC cites two textbooks that describe this code.
- **Different data in a retransmission** (section 2.4). The receiver can then assemble a stream that nobody sent.
- **A signed comparison in the window check** (section 2.12). After a window probe, all further segments look invalid, and the connection hangs.

The lesson: **test for correct behaviour towards the network, not only for correct delivery.** The simulator should check that timeouts double, that the window falls after loss, and that the sending rate stays within its bound.

### Bugs in the specification

Specifications have bugs as well, and copying pseudocode copies them. RFC 9002 has two verified errata that matter to every implementer (9169 and 7539, see the table below). Before you implement an RFC, read its errata page, and put the erratum number in a comment next to the code.

## Worked examples

### 1. One seed finds a lost report

> [!info] Illustrative
> Written in Python 3.14 for this file and run offline, with a simulated network inside one process. No packet was sent. Times are virtual milliseconds.

This is a complete sans-I/O sender for Tally. `encode`, `decode` and `Bad` follow [[40 - Specifying, Testing and Deploying a Protocol]], except that here `encode` takes the counter value as its third argument and `decode` returns the type, the sequence number and the counter.

```python
class Sender:
    def __init__(self, rto=200, max_tries=12):
        self.rto0, self.max_tries = rto, max_tries
        self.queue, self.seq, self.current = [], 0, None
        self.deadline, self.tries, self.need_send = None, 0, False
        self.events = []
        self.stats = {"sent": 0, "retransmitted": 0, "stale_ack": 0, "bad": 0}

    def submit(self, now, value):
        self.queue.append(value)
        self._next()

    def _next(self):
        if self.current is None and self.queue:
            self.current, self.tries, self.need_send = self.queue.pop(0), 0, True

    def handle_datagram(self, now, data):
        try:
            mtype, seq, _ = decode(data)
        except Bad:
            self.stats["bad"] += 1
            return
        if mtype != 2 or self.current is None:
            return
        if seq != self.seq:                      # check A
            self.stats["stale_ack"] += 1
            return
        self.events.append(("acked", self.seq, self.current))
        self.seq, self.current, self.deadline = self.seq + 1, None, None
        self.need_send = False                   # line B
        self._next()

    def poll_timeout(self):
        return self.deadline

    def handle_timeout(self, now):
        if self.deadline is None or now < self.deadline:
            return
        self.deadline = None
        if self.tries >= self.max_tries:
            self.events.append(("failed", self.seq, self.current))
            self.current = None
        else:
            self.need_send = True

    def poll_transmit(self, now):
        if not self.need_send:
            return None
        self.need_send = False
        self.deadline = now + self.rto0 * 2 ** min(self.tries, 5)
        self.stats["sent"] += 1
        self.stats["retransmitted"] += self.tries > 0
        self.tries += 1
        return encode(1, self.seq, self.current)
```

The queue here has no limit, which is acceptable for a demonstration only. A real core would make `submit` refuse when the queue is full.

The simulator sends 50 reports per run and checks three properties: each report is delivered once and in order, each reported ACK is true, and the receiver never sees a malformed message. Three versions were tested with seeds 0 to 1999 on four networks. The table shows how many of 2,000 runs failed.

| Version | 50 ms each way, no loss | 50 ms, 5% loss | 10 to 150 ms, no loss | 10 to 150 ms, 5% loss |
|---|---|---|---|---|
| Without check A | 0 | 0 | 1,997 | 1,990 |
| Without line B, timer always handled last | 0 | 0 | 0 | 0 |
| Without line B, random order of timer and packets | 0 | 0 | 2 | 1 |
| Complete | 0 | 0 | 0 | 0 |

**Without check A**, the sender accepts any ACK as the answer to its current report. With a fixed delay of 50 ms this is invisible, even with loss. The round trip can now reach 300 ms, which is above the timeout of 200 ms. Searching for the smallest failing case gives two reports and seed 1004:

| Time | Event |
|---|---|
| 0 | Sender: REPORT seq 0, value 1000 (`10 01 00 12 00 00 00 00 01 08 00 00 00 00 00 00 03 e8`) |
| 148 | Receiver gets it, delivers 1000, sends ACK 0 (`10 02 00 08 00 00 00 00`) |
| 200 | Sender: timeout, sends REPORT seq 0 again |
| 263 | Receiver gets the copy, sends ACK 0 again |
| 288 | Both ACKs arrive. The first completes report 0. The second is taken as the ACK for report 1, **which was never sent** |

The application is told that value 1001 is safe. It is lost. With check A, the same seed ends at 440 ms with both reports delivered and `stale_ack` equal to 1.

**Without line B**, the sender forgets to cancel a transmission that was already requested. If the timer fires and then the ACK arrives before the next `poll_transmit`, the sender transmits a REPORT with no value. This was a real mistake in the first version of this example, noticed only because it appeared in a trace. The simulator had reported 8,000 clean runs, because its driver always handled packets before timers. After the order was randomised, 3 runs in 8,000 failed.

What to take from it:

1. A test network that is too tidy proves little. Loss alone did not reveal either bug. Variable delay did.
2. The order in which a driver calls the core is an input. Randomise it as well.
3. A clean result says how much you tested, not that the code is right. At 3 failures in 8,000 runs, a run of 100 seeds would most likely have shown nothing.
4. Virtual time is cheap. The 2,000 runs with variable delay and loss covered about 5 hours of protocol time in under half a second on one desktop processor core.

### 2. How late does a kernel timer fire?

> [!info] Illustrative arithmetic
> `calc_wheel_index()` and `calc_index()` from Linux v7.4 `kernel/time/timer.c` were rewritten in Python and evaluated for 20,000 start times each. Interrupt and scheduling delays are not included.

Take a 200 ms timer on a kernel with 1000 ticks per second (HZ = 1000). Level 0 covers delays below 63 ticks. Level 1 covers delays below 63 x 8 = 504 ticks, so the timer goes to level 1, where a bucket is 8 ticks wide. The expiry is rounded up to the next bucket: `((expires >> 3) + 1) << 3`. If the timer should expire at tick 1,000,203, then 1,000,203 / 8 = 125,025.4, which rounds down to 125,025. Adding 1 and multiplying by 8 gives tick 1,000,208, which is 5 ms late.

| Requested | HZ = 1000: level, actual delay | HZ = 250: level, actual delay |
|---|---|---|
| 40 ms | 0, 41 ms | 0, 44 ms |
| 200 ms | 1, 201 to 208 ms | 0, 204 ms |
| 1 s | 2, 1.001 to 1.064 s | 1, 1.004 to 1.032 s |
| 30 s | 3, 30.001 to 30.512 s | 3, 30.004 to 32.048 s |
| 120 s | 4, 120.001 to 124.096 s | 3, 120.004 to 122.048 s |

Never early, and late by at most one bucket. For a level above 0, that is at most about 1/8 of the smallest delay in that level (8 / 63 is 12.7%). For a design this means: **do not specify timers that must be exact.** Say "at least", and choose a margin on the other side. If a peer drops its state after 30 s, a keepalive every 29 s, armed as a normal kernel timer with HZ = 250, may leave after 31 s.

### 3. Two errors in the pseudocode

> [!info] Illustrative arithmetic
> Both functions were run as printed in RFC 9002 and as corrected by the errata.

**Erratum 9169: zero as "no deadline".** The function `GetLossTimeAndSpace` looks for the earliest loss deadline over three packet number spaces. The comparison `loss_time[space] < time` is also true when `loss_time[space]` is 0, which means "none".

| Initial, Handshake, Application | As printed | Corrected |
|---|---|---|
| 5, 0, 10 | 10 | 5 |
| 5, 10, 0 | 0 (no timer at all) | 5 |
| 0, 0, 7 | 7 | 7 |

In the second row a real deadline disappears.

**Erratum 7539: order of two assignments.** RFC 9002 section 5.3 updates the smoothed RTT first and then computes the deviation from the new value. RFC 6298 (rule 2.3) says that the deviation MUST use the old value. Take a smoothed RTT of 100 ms, a deviation of 10 ms and a new sample of 180 ms:

- Correct: deviation = 0.75 x 10 + 0.25 x |100 - 180| = 27.5 ms. Smoothed = 0.875 x 100 + 0.125 x 180 = 110 ms. Timeout base = 110 + 4 x 27.5 = 220 ms.
- As printed: smoothed = 110 ms first. Deviation = 0.75 x 10 + 0.25 x |110 - 180| = 25 ms. Timeout base = 110 + 4 x 25 = 210 ms.

The difference is small and always in the same direction: the timer is too short when the RTT rises. No simple test shows it. A test vector with these numbers does.

### 4. Six bytes that cost 167

> [!info] Illustrative
> Input numbers are from the published advisory GHSA-qfwj-vfxf-92j2 for `quinn-proto` (fixed in 0.11.17). The arithmetic is this file's.

The advisory describes a peer that sends stream data in pieces of 6 bytes with a gap of 1 byte between them. The gaps keep the pieces from being joined. Each piece therefore uses 7 bytes of flow control credit.

- Total credit on default settings: 125 MB. Pieces: 125,000,000 / 7 = 17.86 million. The advisory measured 17,857,100.
- Memory measured: 2.99 GB. Per piece: 2,990,000,000 / 17,857,100 = 167 bytes.
- Ratio of memory to credit: 2,990 / 125 = about 24.

Flow control worked as specified, and memory use was still 24 times the limit. The credit counts bytes in the stream. The cost is mostly fixed per piece. A limit of 1,024 pieces per stream changes the worst case for bookkeeping to 1,024 x 167 = about 171 kB per stream.

### 5. What lazy timers save

> [!info] Illustrative arithmetic, not a measurement

A server sends 1 Gbit/s in 1,200-byte payloads: 1,000,000,000 / (1,200 x 8) = 104,167 packets per second. With one ACK for every two packets, it receives about 52,083 ACKs per second. Each ACK moves the retransmission deadline.

- **Eager:** 52,083 timer updates per second. In a binary heap shared by 100,000 connections, each update can touch up to 17 levels, since 2^17 = 131,072.
- **Lazy**, with a 200 ms timeout: the old timer fires, finds that the deadline has moved, and is armed again. That is about 1 / 0.2 = 5 operations per second.

The lazy version costs one comparison per firing and changes nothing on the wire.

## Design lessons

**1. Design the format so that packets can be processed alone.**
- *Trade-off:* an explicit counter in each packet costs bytes (8 in WireGuard, 1 to 4 in QUIC).
- *Evidence:* WireGuard decrypts on all CPUs and restores order afterwards (`receive.c`, `queueing.h`). Chained packets would force one CPU per connection.

**2. Let the receiver choose the identifier in the packet.**
- *Trade-off:* more header bytes, and identifiers must be issued, replaced and retired. That bookkeeping caused several of the advisories above.
- *Evidence:* a self-chosen random index allows a trivial lookup without a keyed hash (`peerlookup.c`), and can carry a worker number.

**3. For every message, specify the maximum it can make the receiver store or do.**
- *Trade-off:* honest peers may hit a limit, so the specification must say what happens then.
- *Evidence:* 21 of 41 advisories. Erratum 8875 to RFC 9000 (held for document update) proposes a reminder because implementers read "MUST respond" to PATH_CHALLENGE as "without limit".

**4. Never make a reply mandatory without a way out.**
- *Trade-off:* the requester must cope with silence, for example by asking again.
- *Evidence:* the four CVEs about path responses and connection ID retirement. The attacker controls when replies can leave, because ACKs control the congestion window.

**5. Make flow control count what memory really costs.**
- *Trade-off:* a more complex rule than "bytes", or a minimum piece size that wastes some credit.
- *Evidence:* the factor of 24 in the fourth worked example. RFC 9000 (section 21.7) recognises the problem and leaves the mitigation to implementers. A new protocol could state a limit on the number of gaps.

**6. Write timers as "at least", and give each state one.**
- *Trade-off:* the peer must allow a margin.
- *Evidence:* the Linux wheel is late by design, never early. s2n-quic asserts that each active connection waits for something.

**7. Put optional values into the notation, not magic numbers.**
- *Trade-off:* slightly longer pseudocode.
- *Evidence:* erratum 9169. Published pseudocode is copied into products, so give it the review you give to code, and run it.

**8. Make repeated messages harmless.**
- *Trade-off:* absolute values ("limit is now 5000") are longer than increments ("add 100").
- *Evidence:* RFC 9000 (section 12.4) states that all frames are idempotent. This removes a whole dimension from the state table. The first worked example shows what a single duplicate does when the receiver of an ACK does not expect it.

**9. Specify what an implementation should count and export.**
- *Trade-off:* it is not needed for interoperability, so it tends to be left out.
- *Evidence:* `tcp_info` fields refer to RFC 4898, a standard list of TCP statistics. RFC 9621 (section 3.5) says that a more abstract interface needs monitoring more.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Connection hangs with no traffic, both ends alive | A state with no timer, or a deadline lost by the driver | Assert that each connection waits for something. Ask for the deadline after every call |
| Memory grows with a few connections | A queue of replies or fragments without a limit | Limit count and allocated bytes inside the container |
| One bad packet stops all connections | A panic or fatal error that is not contained | Return errors from the parser. Close only the affected connection |
| Application says "delivered", data is missing | An old or duplicate ACK accepted, or "sent" read as "received" | Compare the ACK with what is outstanding. Rename the event |
| Many retransmissions, no loss in the capture | Timer too short, RTT computed in the wrong order, or the receive loop is starved by sending | Test vectors for the RTT estimator. A budget per loop |
| Works until a client changes network, then stalls | Packets reach the wrong worker | Steer by connection ID |
| All connections retry in the same second | Fixed timers after a common event | Random jitter |
| Lookup becomes slow under attack only | Unkeyed hash on values chosen by the peer | Keyed hash with a random secret |
| Crash only with debug logging enabled | The log writer formats unvalidated input | Log validated values. Fuzz with logging on |
| CPU at 100% on one core, others idle | One loop or one lock serves everything | Shard sockets, or move encryption to a pipeline |
| Test suite passes, field failures cannot be reproduced | Hidden clock or randomness in the core | Pass time and random bytes in. Record and replay |
| Throughput good, other traffic suffers | Back-off or window reduction is missing | Test the behaviour towards the network, see RFC 2525 |

## Debugging

| Question | Where to look |
|---|---|
| What is this connection waiting for? | The state snapshot: state, armed timers with their deadlines, window, bytes in flight, queued replies |
| Why did it send, or not send, now? | The event log: congestion window, flow control, pacing, amplification limit |
| Where are packets dropped? | One counter per reason in your code, then the kernel's ([[15 - The Linux Packet Path]]) |
| Is the driver at fault, or the core? | Replay the recorded inputs into the core. If the failure disappears, look at the driver |
| Did a deadline move without being armed? | Log both the core's deadline and the time at which the driver was woken |
| Which commit broke it? | Run the failing seed on each commit. Virtual time makes this fast |

What Linux offers for its own transports, as a model for yours:

```bash
# State snapshot of TCP connections, including the limits that applied
ss -tino
# Counters that changed since the last call, one per reason
nstat
# Statistics of a WireGuard interface, by peer
wg show wg0
```

When a simulation fails, **shrink** it before reading the trace: fewer messages, fewer kinds of faults, shorter runs. The first worked example went from 50 reports to 2, and its trace fits in a five-line table.

> [!tip]
> A seed is valid only for the exact version of code and simulator, because any extra random call shifts the sequence. When a bug is fixed, write its trace as an explicit test. Do not store only the seed.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Order of the RTT update | RFC 9002 section 5.3 computes `rttvar` from the new `smoothed_rtt`. RFC 6298 rule 2.3 requires the old value, and verified erratum 7539 corrects RFC 9002 | `quinn-proto` (`connection/paths.rs`) and quic-go (`internal/utils/rtt_stats.go`) use the old value | Follow RFC 6298 and the erratum |
| Earliest loss deadline | RFC 9002 appendix A.8 lets a zero, meaning "none", replace a real deadline. Verified erratum 9169 corrects it | `quinn-proto` ignores spaces without a deadline (`loss_time_and_space()`) | Do not copy the printed pseudocode |
| Weight of a falling RTT | RFC 6298 rule 2.3 suggests the same weight, 1/4, for all deviations | Linux TCP uses a smaller weight when the sample is below the average (`tcp_rtt_estimator()` in `net/ipv4/tcp_input.c`) | An RTT that falls sharply does not inflate the timeout as much as in the RFC |
| Replying to PATH_CHALLENGE | An endpoint MUST respond to each (RFC 9000 section 8.2.2). Section 21.9 lets endpoints drop excessive packets. Erratum 8875 (held for document update) proposes to connect the two | `quinn-proto` keeps one pending response per remote address, at most 16, and ignores the rest | Section 21.9 is the one to follow under load |
| Initial packet in a small datagram | RFC 9000 section 14.1 allows a server to close the connection. Section 14 says an endpoint MUST NOT close because of a datagram's size. Erratum 9282 (held for document update) proposes to remove the permission | Not compared here | Discard without closing. The size is not authenticated |

## Checklist

Structure
- [ ] The core has no socket, clock, thread or random generator of its own.
- [ ] The parser returns a typed value or an error, and changes nothing.
- [ ] Sent-packet records store information to repeat, not bytes of packets.
- [ ] Congestion control sits behind an interface.

State and timers
- [ ] Every state and event pair has a written outcome.
- [ ] "No deadline" is a separate value, not zero.
- [ ] The driver asks for the deadline after every call into the core.
- [ ] Periodic timers have jitter.

Limits
- [ ] Every container has a maximum count and a charge per item, enforced inside it.
- [ ] Every decoder limits its output.
- [ ] ACKs for packets that were never sent are rejected.
- [ ] An unknown packet is refused without allocation.
- [ ] Hash tables keyed by peer-chosen values use a keyed hash.

Interface
- [ ] The meaning of "sent", "acknowledged" and "processed" is documented.
- [ ] Each send gets exactly one final answer.
- [ ] No event follows the closed event.
- [ ] An internal error closes one connection, not the endpoint.

Evidence
- [ ] Each drop has its own counter.
- [ ] A snapshot shows armed timers and the reason for not sending.
- [ ] Simulation varies delay, loss, order of calls and parameters, and reports its seed.
- [ ] Fuzz targets exist for parser, components and connection, with logging on.
- [ ] Errata of every implemented RFC were read, and their numbers are in the code.

## Try it yourself

1. **Find your own seed.** Goal: write the receiver and a small simulator for the sender above, then remove check A or line B. Observe which network settings reveal each bug, and how many seeds you need.
2. **Swap the driver.** Goal: run the same unchanged core over a real UDP socket on loopback, inside a network namespace with `netem` delay and loss. Observe which behaviour differs from the simulation.
3. **Watch the limits.** Goal: start a bulk TCP transfer on loopback with a slow reader. Observe in `ss -ti` which of the "limited" times grows, and what changes when the reader speeds up.
4. **Read an advisory backwards.** Goal: pick one advisory from the table and read its fix in the project's repository. Observe whether the new limit is in the container or at the caller, and which test was added.

## Sources

**Standards**
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport: sections 3, 5.2, 8.2.2, 10.2, 11, 12.4, 13.1, 13.3, 14, 21.4, 21.7, 21.9. Errata 8875 and 9282.
- RFC 9002, QUIC Loss Detection and Congestion Control: sections 5.3 and 7.7, appendix A. Errata 7539 and 9169.
- RFC 9293, Transmission Control Protocol (TCP): section 3.10.
- RFC 6298, Computing TCP's Retransmission Timer: section 2.
- RFC 9621, Architecture and Requirements for Transport Services. RFC 9622, An Abstract Application Programming Interface (API) for Transport Services. RFC 9623, Implementing Interfaces to Transport Services (Informational).
- RFC 4898, TCP Extended Statistics MIB, named in the comments of `struct tcp_info`.
- RFC 2525, Known TCP Implementation Problems (Informational, March 1999).
- RFC Editor errata database (rfc-editor.org), read 2026-12-24.
- draft-ietf-quic-qlog-main-schema-16, an Internet-Draft, not a standard. Status page read 2026-12-24.

**Linux v7.4**
- `kernel/time/timer.c`, `include/net/inet_connection_sock.h`, `include/linux/tcp.h`, `include/uapi/linux/tcp.h`, `include/uapi/linux/bpf.h`, `include/net/tcp_states.h`, `net/core/sock.c`, `net/ipv4/tcp.c`, `net/ipv4/tcp_input.c`, `net/ipv4/tcp_timer.c`, `net/ipv4/bpf_tcp_ca.c`.
- `drivers/net/wireguard/`: `receive.c`, `queueing.h`, `peerlookup.c`, `timers.c`, `messages.h`, `socket.c`.
- `Documentation/networking/net_cachelines/tcp_sock.rst`, `Documentation/security/siphash.rst`, `tools/testing/selftests/net/packetdrill`.

**Other implementations**
- The GitHub repository `quinn-rs/quinn` at tag quinn-proto-0.11.19: `quinn-proto/src/` (`lib.rs`, `endpoint.rs`, `connection/`, `tests/util.rs`), `quinn/src/connection.rs`, `quinn/src/lib.rs`, `fuzz/fuzz_targets/`.
- The GitHub repository `ngtcp2/ngtcp2` at tag v1.27.0: `doc/source/programmers-guide.rst`, `lib/includes/ngtcp2/ngtcp2.h`, `fuzz/read_write_pkt.cc`.
- The GitHub repository `aws/s2n-quic` at tag v1.94.0: `quic/s2n-quic-transport/src/connection/connection_container.rs`, `quic/s2n-quic-core/src/stream/state/recv.rs`, `quic/s2n-quic-sim/README.md`, `quic/s2n-quic-tests/`, `docs/dev-guide/ci.md`.
- The GitHub repository `quic-go/quic-go` at tag v0.67.0: `internal/udp/buffer_pool.go`, `frame_sorter.go`, `internal/ackhandler/packet_number_generator.go`, `testutils/simnet/README.md`.

**Advisories**
- GitHub security advisories of `quinn-rs/quinn`, `quic-go/quic-go`, `cloudflare/quiche`, `aws/s2n-quic` and `ngtcp2/ngtcp2`, read 2026-12-24.
- National Vulnerability Database entry for CVE-2019-11477, read 2026-12-24.

**Papers and guides**
- G. Varghese and A. Lauck, "Hashed and Hierarchical Timing Wheels: Efficient Data Structures for Implementing a Timer Facility", IEEE/ACM Transactions on Networking, vol. 5, no. 6, December 1997. The scheme descriptions and comparison tables were read.
- J. Zhou and others, "FoundationDB: A Distributed Unbundled Transactional Key Value Store", SIGMOD 2021. The section on simulation testing was read.
- "Writing I/O-Free (Sans-I/O) Protocol Implementations", sans-io.readthedocs.io, read 2026-12-24.

## Self-check questions

1. A core calls the system clock inside its loss detection code. Name two things that this makes impossible or harder.
2. A sender stores the bytes of each sent packet and resends them after a loss. What goes wrong with a packet that carried a flow control limit?
3. Why can Linux use a timer structure that fires distant timers late, and which transport timer must not use it?
4. A queue of owed replies is limited by "we can only send what congestion control allows". Why is this not a limit?
5. You shard connections over 8 sockets with `SO_REUSEPORT` and the default hash. A mobile client gets a new address. What happens, and what are the two parts of the remedy?
6. Which property of WireGuard's packet format allows it to decrypt packets of one peer on several CPUs?
7. In the first worked example, why did 5% packet loss with a constant delay not reveal the missing ACK check?
8. A connection receives a packet with an invalid authentication tag. Which of the four error classes is this, and why must the connection stay open?

> [!success]- Answers
> 1. Repeating a failure from a seed or a recording, and running tests in virtual time. Decisions within one batch can also disagree about the time.
> 2. The old limit is sent again, although a newer one exists. At best it is useless. Store "the limit must be announced", and write the current value into the new packet.
> 3. Most timeout timers are cancelled before they expire, so their exact expiry rarely matters. Pacing timers almost always expire and need microsecond precision, so they use high-resolution timers.
> 4. The peer controls the congestion window by withholding ACKs. It can stop your replies from leaving while it keeps sending requests, so the queue grows without bound.
> 5. The hash of the new address probably selects a different socket (about 7 in 8), whose worker does not know the connection. Put the worker number, encrypted, into the connection ID, and use an eBPF program to select the socket from it.
> 6. Each packet carries its own counter, which is the nonce. No packet depends on the result of an earlier one.
> 7. A duplicate ACK appears only when the sender retransmits although the first ACK is still on its way. With a constant round trip of 100 ms and a timeout of 200 ms, a retransmission happens only after a real loss, so only one ACK for that number arrives.
> 8. A packet that cannot be trusted. Anybody who can send a packet could otherwise close the connection.

**Next:** [[42 - State Replication, Consensus and Storage Protocols]]
