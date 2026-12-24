#networking #operations #l7

# Management and Telemetry Protocols

> [!abstract] What you will learn
> - What a management protocol has to do, and why configuration and monitoring ended up with different protocols.
> - How SNMP works, what its security added, and the documented reasons why it aged.
> - How NETCONF and RESTCONF treat a change as a transaction, with datastores, locks and a commit that undoes itself.
> - When to poll and when to push, and how gNMI and YANG-Push tell a collector that it has missed something.
> - How flow export works on the wire: an IPFIX message byte by byte, and how large the error of a sampled estimate is.
> - What in-band telemetry costs in bytes and in MTU.
> - How Linux exposes its own state, with Netlink read as a wire format, including its mistakes.
> - What to build into a new protocol so that others can operate it.

## Summary

A **management protocol** lets an operator configure a system and see its state. **Telemetry** is the part that carries measurements away from the system. These protocols are ordinary application protocols, and they show the results of design choices very clearly, because many of them are over 20 years old and still in use.

Five ideas explain most of this file:

1. **Configuration and measurement have opposite needs.** A change must be complete, ordered and reversible. A measurement must be cheap, and one lost sample rarely matters. One protocol for both usually serves one of them badly.
2. **The data model outlives the protocol.** A schema says what the data means. The same schema can be carried by several protocols.
3. **Poll asks, push tells.** Polling is simple, and it recovers from loss by itself. Pushing is faster and cheaper for rare events, but the receiver must be able to detect a gap.
4. **Counters lose less than events.** A counter that is read late still contains everything that happened. An event that is lost is gone.
5. **Loss of monitoring data must be visible.** The best designs here carry a sequence number, a drop counter or an explicit "incomplete" mark.

| Protocol | Job | Transport | Encoding | Who starts |
|---|---|---|---|---|
| SNMP | Read values, some writes, alerts | UDP port 161, alerts to 162 | ASN.1 BER | Manager polls; agent sends alerts |
| NETCONF | Configuration as transactions | SSH, TCP port 830 | XML | Client |
| RESTCONF | The same data over HTTP | HTTPS | JSON or XML | Client |
| gNMI | Configuration and streaming state | gRPC over TLS, TCP port 9339 | Protocol Buffers | Client subscribes, device streams |
| IPFIX, NetFlow v9 | Records about flows | SCTP, TCP or UDP port 4739 for IPFIX | Templates and packed records | Device |
| sFlow | Sampled packets and counters | UDP port 6343 | XDR | Device |
| BMP | Routes that a router learned by BGP | TCP, port set by configuration | Binary, wraps BGP messages | Either side connects; only the router sends |
| Syslog | Text events | TLS on TCP port 6514, or UDP port 514 | Text with a small header | Device |
| OTLP | Metrics, traces and logs of applications | gRPC port 4317, HTTP port 4318 | Protocol Buffers or JSON | Application |
| Netlink | Linux kernel configuration and events | Local socket | Binary TLV | Program, or kernel for events |

Where this file ends: using counters and captures to find a fault is in [[46 - Measuring and Debugging Networks]]. Building counters into your code is in [[54 - Implementing a Protocol]].

## SNMP: read one variable at a time

**SNMP** (Simple Network Management Protocol) dates from the late 1980s. A **manager** asks an **agent** on the device for values. The current version is SNMPv3 (STD 62, RFC 3411 to 3418). Versions 1 and 2c are Historic (RFC 1157 and RFC 1901), but devices still offer them.

### Names and tables

A **MIB** (Management Information Base) module describes the values. Each value has an **OID** (object identifier), a path of numbers in a global tree. The byte counter for received traffic on interface 1 is:

```text
1.3.6.1.2.1 . 31    . 1            . 1        . 1        . 6            . 1
mib-2         ifMIB   ifMIBObjects   ifXTable   ifXEntry   ifHCInOctets   interface 1
```

A table has no message of its own. It is only a set of variables with similar names. The agent keeps all names in dictionary (lexicographic) order, and the manager walks through them.

| Operation | What it does (RFC 3416, section 4.2) |
|---|---|
| `GetRequest` | Return these exact variables |
| `GetNextRequest` | For each name, return the next variable in the order |
| `GetBulkRequest` | Repeat "next" up to `max-repetitions` times in one answer |
| `SetRequest` | Assign values. All assignments in one request take effect together or not at all |
| `SNMPv2-Trap` | Agent reports an event. No confirmation |
| `InformRequest` | Agent reports an event and gets a response |

"Next in order" is a clever primitive. The manager can discover a device without knowing which interfaces exist, and the agent keeps no state between requests. It also has a cost: the agent must present its data in this order, whatever its internal structures look like.

### Counters

SNMP counters only go up. RFC 2578 (section 7.1.6) says that a single value of a counter has, in general, no information content. Only the difference between two readings means something. This is a strong design:

- A lost poll costs resolution, not data. The next reading still includes the missing time.
- Many managers can read the same counter. Nobody needs to reset it.

It also has two failure cases. The counter may **wrap** (pass its maximum and restart at zero), or the agent may restart. The MIB rules therefore ask for a separate object that marks the last discontinuity when a counter can jump for other reasons. RFC 2863 (section 3.1.6) requires 64-bit byte counters on interfaces faster than 20 Mbit/s, for the reason shown in the worked examples.

### Security in version 3

Versions 1 and 2c carry a **community string**, a password in clear text. SNMPv3 adds the User-based Security Model (USM, RFC 3414), with message authentication, optional encryption and replay protection.

The replay design is worth studying, because it needs no synchronised clocks. Each agent keeps two numbers: how many times it has booted (`snmpEngineBoots`) and the seconds since that boot (`snmpEngineTime`). The manager learns both and puts them in each request. The agent rejects a request from another boot, or one more than 150 seconds away from its own time.

The boot count must survive a restart. An agent that cannot determine its last value must set the count to its maximum. It then rejects every authenticated message until a person reconfigures it (section 2.2.2). It fails closed. The same problem appears in every protocol that stores a counter for security, see [[49 - Durable State - Write-Ahead Logs and Crash Recovery]].

RFC 3414 itself defines HMAC-MD5, HMAC-SHA-1 and DES, which are all old. RFC 7860 adds HMAC-SHA-2, and RFC 3826 adds AES-128. SNMP can also run over TLS or DTLS (RFC 6353, updated for version 1.3 by RFC 9456).

### Why it aged

The Internet Architecture Board invited operators to a workshop in 2002. Its report, RFC 3535, is one of the most useful documents about protocol design from the user's side. Among its findings (sections 2.1 and 4):

| Finding | Design cause |
|---|---|
| Reading large tables is slow | Request and response over UDP, a few variables at a time, in dictionary order |
| A full configuration cannot be saved and restored | No separation between settings and state |
| One logical change becomes several `Set` requests | The transaction covers one message only, so the agent must keep state and clean up after a failure |
| Traps need follow-up questions | The event carries too little information |
| Credentials do not fit the operator's other systems | SNMPv3 has its own users and keys |
| Easy for the device, hard for people | The protocol was simplified in its number of operations, not for its users |

SNMP is not dead. A second workshop, reported in RFC 9968 (May 2026), concluded that SNMP is still used extensively for monitoring, and that polling is still common.

## NETCONF, RESTCONF and YANG: configuration as a transaction

The 2002 workshop listed what operators needed. Three items shaped everything that followed (RFC 3535, section 3): separate configuration from state and statistics, support transactions, and separate the distribution of a configuration from its activation.

### YANG, the schema

**YANG** (RFC 7950) is a language for data models. Each node is marked as configuration (`config true`) or state (`config false`).

```text
container interfaces {
  list interface {
    key "name";
    leaf name        { type string; }
    leaf enabled     { type boolean; default "true"; }   // config
    leaf oper-status { type enumeration { ... }          // state
                       config false; }
  }
}
```

This is a simplified form of the interface model in RFC 8343. The schema gives names, types, constraints and keys. A client can derive the message structure from it. Published modules may grow, but old definitions must not be removed or changed in a way that could break a client (RFC 7950, section 11).

### NETCONF

**NETCONF** (Network Configuration Protocol, RFC 6241) sends remote procedure calls in XML over a secure, reliable session, normally SSH. Both sides first exchange a `<hello>` message that lists their **capabilities**, each named by a URI. Optional features, such as the candidate datastore, are found this way.

A **datastore** is a complete copy of the configuration:

| Datastore | Meaning |
|---|---|
| `<running>` | The current configuration. Always present |
| `<candidate>` | A workspace. Editing it does not change the device |
| `<startup>` | Loaded at boot |
| `<intended>` | `<running>` after templates and inactive parts are resolved (RFC 8342) |
| `<operational>` | What the device really uses, including learned and default values (RFC 8342) |

The last two come from **NMDA** (Network Management Datastore Architecture). They answer a common question: "I configured it, so why is it not active?" Compare `<intended>` with `<operational>`. RFC 10016 (September 2026) adds a read-only `<system>` datastore, for configuration that the device itself provides.

A safe change combines five steps:

```mermaid
sequenceDiagram
  participant C as "Client"
  participant D as "Device"
  C->>D: "lock running and candidate"
  C->>D: "edit-config, target candidate"
  C->>D: "validate candidate"
  C->>D: "commit, confirmed, timeout 120 s"
  Note over D: "New configuration is active, rollback timer runs"
  C->>D: "check that the device is reachable and healthy"
  C->>D: "commit (confirms the change)"
  C->>D: "unlock both"
  Note over C,D: "No second commit within 120 s: the device restores the old configuration"
```

The **confirmed commit** (section 8.4) is the best idea in this protocol. An operator can cut off their own access with a wrong route or filter. No reply can then report the problem, and no second command can repair it. So the default is reversed: the change disappears unless the client proves, by sending another message, that it can still reach the device. The default timeout is 600 seconds. The change is also undone if the device reboots. It is undone if the session ends too, unless the client gave a `<persist>` token that lets another session confirm it.

Two smaller lessons:

- **Locks belong to the session.** When the session closes, the lock is released (section 7.5). A crashed client cannot block the device forever.
- **Framing by a magic string failed.** The first version ended each message with `]]>]]>`, in the belief that well-formed XML could not contain it. That was wrong: it can appear in attributes and comments. RFC 6242 (section 4.1) replaced it with chunks that carry their length. The old marker is still needed after `<hello>`, because the two sides do not yet know what the other one supports.

### RESTCONF

**RESTCONF** (RFC 8040) offers the same YANG data over HTTPS. Each data node has a URL. The usual HTTP methods read and change it, and `ETag` with `If-Match` detects that someone else changed the data first:

```http
PATCH /restconf/data/ietf-interfaces:interfaces/interface=eth0 HTTP/1.1
Host: device.example.com
If-Match: "b8389233a4c"
Content-Type: application/yang-data+json

{ "ietf-interfaces:interface": [ { "name": "eth0", "enabled": false } ] }
```

It is simpler because it does less. A client has no locks and no explicit commit. Each successful edit becomes active at once.

> [!warning] RESTCONF can confirm somebody else's commit
> If a device has a candidate datastore and does not allow direct writes to `<running>`, each RESTCONF edit is made in `<candidate>` and committed at once. RFC 8040 (section 1.4) says that uncommitted edits from other clients in the candidate are then committed too, and that the commit may confirm a pending confirmed commit. A NETCONF lock prevents this: the RESTCONF edit then fails with `409 Conflict`.

Access rules for both protocols can be written once, per data node and per operation, with NACM (Network Configuration Access Control Model, RFC 8341).

RFC 9968 gives the state of adoption: NETCONF is the preferred configuration *protocol* among the operators asked, but the command line and Ansible are the most popular *tools*. NETCONF and YANG are not used much for monitoring. The report also says that the whole family still fails the "ease of use" requirement of 2002.

## Poll or push

The first table is this file's own summary of the trade-off, not taken from one source.

| | Poll | Push, periodic | Push, on change |
|---|---|---|---|
| Delay until an event is seen | Up to one interval, half on average | Same | Close to zero |
| Cost when nothing happens | Full | Full, minus the requests | Almost none |
| Cost in an event storm | Constant | Constant | Unbounded without a limit |
| After a lost message | Next poll repairs it | Next sample repairs it | State is wrong until a resync |
| Who controls the load | The collector | Agreed at subscription | The events |
| State on the device | None | One timer and one session per subscriber | Change tracking per subscriber |

So **counters fit periodic samples, and states fit on-change updates**. RFC 8641 (section 3.10) uses the incoming byte counter as its example of a value that a device may be unable to push on change, because it changes all the time.

A robust on-change stream needs four parts (this file's own grouping; the cells are from the two specifications). Both modern designs have them:

| Need | YANG-Push (RFC 8639, RFC 8641) | gNMI (specification 0.10.0) |
|---|---|---|
| **Start from a known state** | `sync-on-start` sends a full `push-update` first | All current values are sent first, then `sync_response` |
| **Limit a storm** | `dampening-period`: at most one update per period, with the latest value | A slow reader gets merged updates |
| **Show what was hidden** | `incomplete-update` flag, or the subscription is suspended | `duplicates` counts the merged values |
| **Prove that silence is healthy** | Transport loss ends or suspends the subscription | Optional `heartbeat_interval` sends the value again even if it is unchanged |

RFC 8641 (section 3.4) calls a subscription a *promise* by the publisher. If it cannot keep the promise, it must say so. It should also refuse a subscription that it probably cannot serve. That is a better contract than silent best effort.

### gNMI

**gNMI** (gRPC Network Management Interface) comes from OpenConfig, a group of network operators. It is a gRPC service with four calls:

| Call | Use |
|---|---|
| `Capabilities` | Which data models, encodings and version the target supports |
| `Get` | A small snapshot |
| `Set` | One transaction: everything in one `SetRequest` is applied, or nothing is |
| `Subscribe` | A stream. Modes are `ONCE`, `POLL` and `STREAM` |

Inside a `STREAM`, each path is `ON_CHANGE`, `SAMPLE` with an interval in nanoseconds, or `TARGET_DEFINED`, where the device chooses for each value. TLS is mandatory. gRPC supplies framing, multiplexing and flow control, see [[37 - RPC, Messaging and Real-Time Protocols]].

Compared with NETCONF, gNMI has no candidate datastore and no locks. A transaction is one message. The confirmed commit came back later as an extension, because its authors had the same problem: a change may break the connection to the device.

> [!question] Verify against current documentation
> The gNMI specification read on 2026-12-25 states version 0.10.0 (May 2023) at the top, but its revision history already lists 0.11.0 (March 2026), which defines how to parse `atomic` notifications. Check which version your devices implement.

## Exporting flows

An interface counter says that a link is full. It does not say who fills it. **Flow export** sends one record for each flow. The device keeps a table of active flows, counts packets and bytes, and exports a record when the flow ends, goes idle, or has been active for a set time.

**NetFlow version 9** (RFC 3954, Informational) is Cisco's format. **IPFIX** (IP Flow Information Export, RFC 7011, STD 77) is the IETF standard built from it. It uses version number 10. The main differences on the wire:

| | NetFlow v9 | IPFIX |
|---|---|---|
| Message header | 20 bytes, with a record count and the device uptime | 16 bytes, with a length in bytes |
| Sequence number counts | Export packets | Data records sent before this message |
| Set ID for templates | 0 | 2 |
| Vendor fields | No separate space | Enterprise bit plus a 32-bit enterprise number |
| Variable-length fields | No | Yes, with a 1-byte or 3-byte length |

The change in the sequence number matters. A gap in NetFlow v9 says how many *packets* were lost. A gap in IPFIX says how many *records* were lost, which is the number an analyst needs.

### Templates: send the schema once

A **template** lists the field types and lengths of a record. Data records then contain only values, with no tags. The template ID connects the two. This makes records small, and a new field needs no new protocol version. In the worked example, a record is 41 bytes. With a 4-byte type and length before each of its nine values, it would be 77.

The price is **shared state**. A collector that does not have the template cannot read the data.

- Over TCP or SCTP, a template is sent once per session.
- Over UDP, the exporter must repeat each template regularly (section 8.4). A collector that restarts is blind until the next repeat.
- If a template ID is reused with a new meaning while old messages are still arriving, records are decoded wrongly, with no error. Therefore an exporter on UDP must wait at least three times the retransmission interval before it reuses an ID.

RFC 7011 requires every implementation to support SCTP with partial reliability. The reason is good: SCTP keeps message boundaries, controls congestion, and lets the exporter drop old data under pressure. In practice you will often meet UDP, see the table of differences below. SCTP's deployment history is in [[26 - SCTP, MPTCP and Other Transports]].

### sFlow: sample packets, keep no table

**sFlow** version 5 (sFlow.org, 2004) removes the flow table. The switch picks about one in N packets at random, copies the first bytes (128 by default in its MIB), and sends them to a collector together with its forwarding decision, without waiting for the flow to end. It also pushes interface counters at intervals. The collector does all the analysis.

| This file's own summary | Flow table (IPFIX) | Packet sampling (sFlow) |
|---|---|---|
| Device memory | Grows with the number of flows. An attack with many flows can fill it | Almost constant |
| Delay | Until the flow is exported, often many seconds | Almost none |
| Small flows | Seen, if every packet is counted | Usually missed |
| Protocol support | The device must parse it | The collector parses it, so a new protocol works without a device upgrade |

The third difference is relative: flow exporters on fast routers are often fed by sampling too.

sFlow's use of UDP is deliberate. A lost sample only lowers the effective sampling rate a little. Under an attack, a reliable transport would queue and delay reports at the moment when they are most needed. Each sample also carries `sample_pool`, the number of packets that could have been sampled, and `drops`, the number of samples lost inside the device. So the collector can correct its estimate.

> [!tip] Rule of thumb: sample at random, not every Nth packet
> The sFlow specification asks for random skip counts. If traffic has a rhythm, for example data and ACK alternating, a fixed step can hit the same kind of packet every time. Linux decides at random for each packet (`net/sched/act_sample.c`). To test your sampler, feed it alternating large and small packets and check that both are chosen in the right proportion.

### How wrong is a sampled estimate?

If `c` samples belong to one class of traffic, the estimate is `c x N` packets. For classes that are a small part of the traffic, the relative error at 95% confidence is about:

```text
error = 196% / sqrt(c)
```

| Samples of the class | Error for packets | Error for bytes, if the packet size varies as much as its mean |
|---|---|---|
| 10 | about 62% | about 88% |
| 100 | 20% | 28% |
| 1,000 | 6.2% | 8.8% |
| 10,000 | 2.0% | 2.8% |

The packet formula is from the sFlow.org note in Sources. The byte column is this file's own derivation from the same model. It uses `196% x sqrt((1 + v^2) / c)`, where `v` is the standard deviation of packet size divided by its mean, here 1. At 10 samples the simple formula is itself only a rough guide.

The important point: **the error depends on the number of samples, not on the link speed or on N alone**. Four times as many samples halve the error. You can get them by sampling more or by waiting longer.

## In-band telemetry

Polling and flow records describe one device at a time. **In-band telemetry** makes the packet collect data on its way: each hop writes its identity, a timestamp or a queue depth into the packet. It shows exactly where one packet waited. [[43 - Datacenter Transports]] describes a congestion controller that uses it.

There are two families. **IOAM** (In Situ Operations, Administration, and Maintenance, RFC 9197) is the IETF form. **INT** (In-band Network Telemetry, version 2.1, 2020) is the P4.org form. Both have the same basic options:

| Approach | IOAM | INT | Packet growth | Who correlates |
|---|---|---|---|---|
| Data travels in the packet | Trace options (RFC 9197) | INT-MD | Grows per hop | Nobody, one report contains the path |
| Packet carries only the instruction, and each hop exports | Direct Export (RFC 9326) | INT-MX | Constant and small | Collector |
| Packet unchanged, hops use a configured watch list | Not part of these options | INT-XD, "postcards" | None | Collector |

The IOAM trace header is 8 bytes:

| Field | Bits | Meaning |
|---|---|---|
| Namespace-ID | 16 | Which operator context the values belong to |
| NodeLen | 5 | Words of 4 bytes that each node adds |
| Flags | 4 | Bit 0 is Overflow: a node had no space left |
| RemainingLen | 7 | Free space, in words of 4 bytes |
| IOAM Trace-Type | 24 | One bit per data field that nodes must write |
| Reserved | 8 | 0 |

The sender decides everything once: which fields, and how much space. In the *pre-allocated* form it reserves the space in advance, and each hop only fills its slot. A hop needs one comparison (`RemainingLen` against its data) and never changes the packet size. That suits both hardware and software forwarding. When space runs out, the hop sets the Overflow flag and forwards the packet. **Telemetry must never break the traffic that it measures.**

The limits:

- **Bytes in every measured packet.** See the example: 120 bytes for five hops.
- **MTU.** RFC 9486 (section 4.1) requires that added data never pushes a packet over the path MTU. Routers must not insert options into someone else's IPv6 packet, so they add a whole outer header.
- **ECMP.** Marked packets must take the same path as unmarked ones (same section). Otherwise you measure a different path.
- **Trust.** The data reveals topology and load. IOAM is limited to one administrative domain, and edge routers must filter it in both directions (RFC 9486, section 5).
- **Report load.** With direct export, one packet can cause a report from each hop. RFC 9326 (section 3.1.1) says to mark a small part of the traffic, and recommends less than 1 in 100 if the network size is unknown.

Linux v7.4 supports the pre-allocated trace in IPv6. It is off by default. An interface must be enabled, and the namespace must be configured with `ip ioam`:

```properties
net.ipv6.ioam6_id = 1
net.ipv6.conf.eth0.ioam6_enabled = 1
net.ipv6.conf.eth0.ioam6_id = 10
```

## Watching BGP, logs and applications

**BMP** (BGP Monitoring Protocol, RFC 7854) shows what a router learned from its BGP neighbours, before or after its import policy. Later RFCs add the routes it chose (RFC 9069) and the routes it sends (RFC 8671). Three choices are worth copying:

- **One direction only.** The station never sends a BMP message. A monitoring session therefore cannot change the router, and the attack surface is small.
- **Snapshot, end marker, changes.** The router sends the whole table, then an End-of-RIB marker, then updates. This is the pattern of `sync_response` in gNMI.
- **State compression.** If a route changes three times before the message can be sent, only the last state is sent. The router's memory stays bounded. A mode that mirrors every message exists, but the RFC does not recommend it, because it could need unlimited buffers.

**Syslog** (RFC 5424) carries text events. A priority number starts each message: `facility x 8 + severity`. So `<34>` is facility 4, severity 2 (critical). Structured name and value pairs are possible, but many senders put everything in free text, which then has to be parsed by pattern. The UDP mapping (RFC 5426) has no sequence number, so **a lost message leaves no trace**. TLS is the recommended transport (RFC 5425).

**OpenTelemetry** covers the application side: metrics, logs, and traces that follow one request through many services. Its protocol, **OTLP**, uses a request and a response for each batch. Its loss rules are explicit. A server under pressure answers with a retry signal. A partly rejected batch is reported with a count, and must not be sent again. After a lost connection the client may send a batch twice, which the specification accepts as the right trade-off for telemetry.

## Linux: Netlink as a wire format

The Linux kernel has no SNMP agent and no IPFIX or gNMI exporter. User-space programs provide those, and read the kernel through a few interfaces:

| Source | What it offers |
|---|---|
| `rtnetlink` (`NETLINK_ROUTE`) | Links, addresses, routes, neighbours, qdiscs and their counters, with change events |
| `sock_diag` | State of every socket, used by `ss` |
| `psample` | Sampled packets with the sampling rate, which an sFlow agent can use |
| conntrack events | Start and end of flows, usable for flow export |
| `ethtool` over Netlink | Driver and hardware state |
| `/proc/net/snmp`, `/proc/net/netstat` | Protocol counters, many named after MIB objects |

**Netlink** is the kernel's own management protocol. It replaced `ioctl()` calls with fixed C structures, which could not be extended. It runs over a socket, only inside one host, but it has the same parts as a network protocol: headers, sequence numbers, transactions, snapshots and notifications.

### Message format

Each message starts with a 16-byte header. All integers are in the host's byte order, unless an attribute says otherwise, because both ends are on the same machine.

| Field | Bytes | Meaning |
|---|---|---|
| `nlmsg_len` | 4 | Length of the message, including this header |
| `nlmsg_type` | 2 | Operation, or the subsystem in Generic Netlink. Values below 16 are control messages |
| `nlmsg_flags` | 2 | `NLM_F_REQUEST`, `NLM_F_ACK`, `NLM_F_DUMP`, `NLM_F_MULTI` and others |
| `nlmsg_seq` | 4 | Copied into the reply, to match it with the request |
| `nlmsg_pid` | 4 | Port ID, the address of a Netlink socket. 0 is the kernel |

Then comes a fixed header of the subsystem, and then **attributes**. Each has a 2-byte length (including its own 4-byte header, without padding), a 2-byte type, the value, and padding to 4 bytes. The two top bits of the type mark nested attributes and network byte order. Attributes can contain attributes, so the format can express a tree.

### Three kinds of exchange

| Exchange | Request flags | Answer |
|---|---|---|
| **Do**: one action | `REQUEST`, `ACK` | `NLMSG_ERROR` with code 0 for success, or a negative error number |
| **Dump**: list all objects | `REQUEST`, `ACK`, `DUMP` | Many messages with `NLM_F_MULTI`, then `NLMSG_DONE` |
| **Notification** | None. The socket joins a multicast group | One message per event |

- **A dump is not a snapshot.** The kernel does not lock its tables for the whole dump. If they change, it sets `NLM_F_DUMP_INTR`, and the program should start again.
- **Notifications can be lost.** The kernel never waits for a slow reader. When the socket buffer is full, it drops the event, counts the drop, and the next read returns the error `ENOBUFS`. No list of lost events exists. The only correct answer is a new dump.

> [!warning] Subscribe first, then dump
> If a program dumps the routes and subscribes afterwards, a change between the two steps is lost forever. Subscribe first, read the dump, then apply the queued events. After `ENOBUFS`, do the dump again. Use separate sockets for the two jobs, as the kernel documentation recommends.

### What Netlink got wrong, and how it was repaired

The kernel's own introduction says that the protocol evolved "in an organic and undocumented fashion". Its repairs are useful to any designer:

| Problem | Repair |
|---|---|
| Unknown attributes were ignored silently. A program asked for a feature, got success, and the old kernel had done nothing | New families reject unknown attributes (strict validation) |
| Fields that the kernel did not use were not checked. Programs left garbage in them, so the fields could never be used later | An opt-in option, `NETLINK_GET_STRICT_CHK`, by which a program promises clean input |
| An error was only a number such as `EINVAL` | Extended ACK: a text message, plus the offset of the bad attribute |
| Fixed structures inside messages could not grow | Only attributes are recommended for new code |
| Subsystem numbers were assigned by hand | Generic Netlink gives out IDs at run time and finds subsystems by name |
| The per-family `version` field in Generic Netlink | Practically never used. Attributes made it unnecessary |
| Each program had its own hand-written parser | Machine-readable specifications in YAML, from which kernel code, headers and documentation are generated |

The first two rows are the same lesson from two sides: **check reserved fields and unknown fields from the first release**. A check cannot be added later without breaking programs that worked by luck. [[50 - Protocol Design - Principles]] discusses this as the critique of the robustness principle.

## Worked examples

> [!info] Illustrative
> All messages were built offline from the cited formats and decoded again with scapy 2.8.0 where it supports them. Addresses are documentation addresses. Nothing was sent or captured. The sums use the assumptions stated in each example.

### 1. An IPFIX message, byte by byte

One UDP datagram carries a template and two flow records.

```text
00 0a 00 94 6b 2d b2 00 00 00 1b 58 00 00 00 01        message header, 16 bytes
00 02 00 2c                                            set header: template set, 44 bytes
01 00 00 09                                            template 256, 9 fields
00 08 00 04  00 0c 00 04  00 07 00 02  00 0b 00 02     field and length, 4 bytes each
00 04 00 01  00 01 00 08  00 02 00 04  00 98 00 08
00 99 00 08
01 00 00 58                                            set header: data for template 256, 88 bytes
c0 00 02 0a c6 33 64 14 c3 50 01 bb 06                 record 1, 41 bytes
00 00 00 00 00 16 e3 60 00 00 03 e8
00 00 01 a2 aa 7f 3c 78 00 00 01 a2 aa 7f 4c 18
c0 00 02 0b c6 33 64 35 cf 84 00 35 11                 record 2, 41 bytes
00 00 00 00 00 00 00 48 00 00 00 01
00 00 01 a2 aa 7f 4c 7c 00 00 01 a2 aa 7f 4c 7c
00 00                                                  padding
```

| Bytes | Field | Value |
|---|---|---|
| `00 0a` | Version | 10 |
| `00 94` | Length | 148 = 16 + 44 + 88 |
| `6b 2d b2 00` | Export Time | 1,798,156,800 = 2026-12-25 00:00:00 UTC |
| `00 00 1b 58` | Sequence Number | 7,000 data records were sent before this message |
| `00 00 00 01` | Observation Domain ID | 1 |

The next message must carry sequence number 7,002, because this one holds two data records. Templates do not count. If the collector sees 7,040 instead, 38 records are missing.

Now the template and the first record side by side:

| Element | Name | Length | Bytes in record 1 | Meaning |
|---|---|---|---|---|
| 8 | sourceIPv4Address | 4 | `c0 00 02 0a` | 192.0.2.10 |
| 12 | destinationIPv4Address | 4 | `c6 33 64 14` | 198.51.100.20 |
| 7 | sourceTransportPort | 2 | `c3 50` | 50000 |
| 11 | destinationTransportPort | 2 | `01 bb` | 443 |
| 4 | protocolIdentifier | 1 | `06` | TCP |
| 1 | octetDeltaCount | 8 | `00 00 00 00 00 16 e3 60` | 1,500,000 bytes |
| 2 | packetDeltaCount | 4 | `00 00 03 e8` | 1,000 packets |
| 152 | flowStartMilliseconds | 8 | `... 7f 3c 78` | 5 s before the export time |
| 153 | flowEndMilliseconds | 8 | `... 7f 4c 18` | 1 s before the export time |

- packetDeltaCount is a 64-bit type, but the template says 4 bytes. This is **reduced-size encoding** (section 6.2). The exporter knows that its counts fit, and saves 4 bytes per record.
- Data set: 4 + 2 x 41 = 86. Two zero bytes bring it to 88, a multiple of 4. A reader knows that they are padding, because 2 bytes are shorter than any record of this template.
- On a path with an MTU of 1500, a datagram holds 1500 - 20 (IPv4) - 8 (UDP) = 1,472 bytes. Without a template: (1472 - 16 - 4) / 41 = 35 records.

### 2. One counter in four encodings

The value is the same: 987,654,321,012 bytes received on one interface.

| Encoding | Bytes for this value | Contents |
|---|---|---|
| IPFIX data record | 8 | Only the value. The template explains it |
| SNMP variable binding | 23 | OID (13) + Counter64 (8) + wrapper (2) |
| gNMI `Update`, with a path prefix in the message | 26 | Leaf name and value |
| gNMI `Update`, with the full path | 88 | `/interfaces/interface[name=eth0]/state/counters/in-octets` and value |

The SNMP bytes are:

```text
30 15                                          sequence, 21 bytes
   06 0b 2b 06 01 02 01 1f 01 01 01 06 01      OID 1.3.6.1.2.1.31.1.1.1.6.1
   46 06 00 e5 f4 c8 f3 74                     Counter64, 6 bytes
```

The first two numbers of the OID share one byte: 1 x 40 + 3 = 43 = `2b`. The value needs a leading `00`, because BER integers are signed and `e5` has its top bit set.

The full name costs more than ten times the value. There are three ways to avoid that cost: number the names (SNMP), move them into a template (IPFIX), or send the common part once (gNMI prefix). Encodings are compared in [[38 - Serialization and Wire Formats]].

### 3. Reading a table over a long path

A device has 500 interfaces, and you want 10 columns from each: 5,000 values. The RTT is 40 ms. Assume 23 bytes per value, SNMPv2c and one request at a time.

| Method | Requests | Time |
|---|---|---|
| `GetNext`, one value each | 5,000 | 200 s |
| `GetNext`, one row of 10 values | 500 | 20 s |
| `GetBulk`, 10 columns, `max-repetitions` 6 | 500 / 6 = 84 | 3.4 s |
| A stream with a window of 115 kB or more | 1 subscription | About one RTT plus transmission time |

Why 6 repetitions? A response with 60 values is 33 + 60 x 23 = 1,413 bytes, which fits in 1,472. Seventy values would need IP fragments, and RFC 3416 (section 2.3) warns against that. The limit is therefore the RTT and the packet size, not the link speed. This is the same arithmetic as for any stop-and-wait protocol, see [[51 - Protocol Design - Reliability, Performance and Security]].

### 4. How fast a counter wraps, and what an average hides

Time until a byte counter wraps at full rate is `2^bits x 8 / rate`:

| Link | 32-bit counter | 64-bit counter |
|---|---|---|
| 1 Gbit/s | 34 s | 4,676 years |
| 100 Gbit/s | 0.34 s | 47 years |
| 800 Gbit/s | 0.04 s | 5.8 years |

One wrap between two readings is harmless, because subtraction modulo 2^32 still gives the right answer. More than one full turn cannot be seen. So a 32-bit counter read every 60 seconds is already unreliable at 1 Gbit/s.

A correct counter still shows only an average. A 100 Gbit/s link runs at 5%, with one burst of 2 seconds at 100%:

| Interval that contains the burst | Reported load |
|---|---|
| 60 s | (2 x 100 + 58 x 5) / 60 = 8.2% |
| 10 s | (2 x 100 + 8 x 5) / 10 = 24% |
| 1 s | 100% |

A shorter interval helps, but it costs more messages. The cheaper fix is in the device: a maximum queue depth since the last reading, or a histogram.

### 5. Sampling on a fast link

A 100 Gbit/s link is full, and packets average 1,000 bytes. That is 12.5 million packets per second. The sampling rate is 1 in 10,000.

```text
samples                 12,500,000 / 10,000            = 1,250 per second
export, 200 bytes each  1,250 x 200 x 8                = 2 Mbit/s = 0.002% of the link
one class with 1%       12.5 samples/s x 60 s          = 750 samples per minute
error for the class     196% / sqrt(750)               = 7.2%
for an error of 1%      (196 / 1)^2 = 38,416 samples   = 51 minutes
```

Sampling is excellent for the question "who uses this link?". It is poor for "did this connection exist?". At 1 in 1,000, a flow of 100 packets is seen with probability `1 - 0.999^100` = 9.5%. Do not base a security audit on sampled flows.

### 6. The size of an in-band trace

IOAM in IPv6, pre-allocated for 5 hops. Each hop writes Hop_Lim and node_id, the two interface IDs, timestamp seconds, timestamp fraction, and queue depth: five fields of 4 bytes, so NodeLen is 5.

```text
Hop-by-Hop header: next header, length           2
PadN, to align the option to 4 bytes             2
IPv6 option: type, length, reserved, IOAM type   4
IOAM trace header                                8
node data: 5 hops x 20                         100
                                               116, padded to a multiple of 8 = 120 bytes
```

If a router adds this, it must also add an outer IPv6 header: 40 + 120 = 160 bytes. On links with an MTU of 1500, the original packet may then have at most 1,340 bytes. The cost is 1.8% for an 8,900-byte packet, but 160% for a 100-byte packet.

An IPv6 option holds at most 255 bytes. Two bytes of the option header count towards that, and the trace header takes 8. This leaves 245, so 244 bytes of node data in 4-byte words. With 20 bytes per hop, a trace covers at most 12 hops.

Direct export needs 2 + 2 + 4 + 8 = 16 bytes at any path length, but five hops then send five reports for each marked packet.

### 7. A Netlink dump on the wire

The request "list all interfaces, without statistics", on a little-endian machine:

```text
28 00 00 00  12 00  01 03  01 00 00 00  00 00 00 00    header: 40 bytes, type 18, flags, seq 1, port 0
00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00        struct ifinfomsg, 16 bytes
08 00  1d 00  08 00 00 00                              attribute 29 (IFLA_EXT_MASK), value 8
```

The flags `0x0301` are `NLM_F_REQUEST` (0x001) plus `NLM_F_DUMP` (0x300). This is what iproute2 v7.4.0 sends (`lib/libnetlink.c`). The kernel documentation also sets `NLM_F_ACK` for a dump, as in the table above. One of the replies, shortened to two attributes, and the end of the dump:

```text
34 00 00 00  10 00  02 00  01 00 00 00  c7 16 00 00    header: 52 bytes, type 16, MULTI, seq 1, port 5831
00 00 01 00  02 00 00 00  43 10 01 00  00 00 00 00     type 1 (Ethernet), index 2, flags
09 00  03 00  65 74 68 30 00  00 00 00                 IFLA_IFNAME, length 9, "eth0" and NUL, 3 bytes padding
08 00  04 00  dc 05 00 00                              IFLA_MTU, 1500

14 00 00 00  03 00  02 00  01 00 00 00  c7 16 00 00    NLMSG_DONE
00 00 00 00                                            error code 0
```

The name attribute has length 9 (4 + 5) but occupies 12 bytes. A parser that moves forward by 9 reads garbage from there on. Total: 16 + 16 + 12 + 8 = 52.

## Design lessons

**1. Separate settings, state and statistics.**
*Decision:* mark every item as configuration, operational state or counter. *Trade-off:* more modelling work. *Evidence:* it is the second operator requirement in RFC 3535 (section 3), and SNMP's lack of it made backup and restore of a configuration impractical. RFC 8342 later had to add `<operational>`, because "configured" and "in use" are different questions.

**2. Make a dangerous change undo itself.**
*Decision:* apply the change with a timer, and keep it only after a second message arrives over the changed path. *Trade-off:* rollback code, and one pending change at a time. *Evidence:* RFC 6241 (section 8.4). OpenConfig left it out of gNMI and added it later as an extension.

**3. Prefer counters to events, and let nobody reset them.**
*Decision:* export values that only grow, 64 bits wide, with a mark for discontinuities. *Trade-off:* the reader must calculate differences and keep the last value. *Evidence:* RFC 2578 (section 7.1.6). RFC 5706 (section 3.6.1) warns that a reset by one manager harms the others.

**4. Every push stream needs a start, a gap signal and a resync.**
*Decision:* send full state, then a marker, then changes. Number the messages or count what was merged. *Trade-off:* state per subscriber on the device. *Evidence:* four designs use this pattern: BMP's End-of-RIB, gNMI's `sync_response`, YANG-Push's `sync-on-start`, and Netlink's `ENOBUFS` followed by a new dump. Syslog over UDP has none of it, and a lost message is invisible.

**5. When the reader is slow, send less, not later.**
*Decision:* under pressure, keep only the newest value for each key. *Trade-off:* intermediate values are lost, so say how many. *Evidence:* BMP state compression (RFC 7854, section 5), the gNMI `duplicates` field, the YANG-Push dampening period. sFlow's authors chose UDP for the same reason.

**6. Send the schema apart from the data, but plan for a receiver that missed it.**
*Decision:* use templates or numbered fields when many records have the same shape. *Trade-off:* decoding depends on shared state. *Evidence:* in example 1, 41 bytes instead of 77. RFC 7011 needs all of section 8 to handle lost, reused and withdrawn templates. An alternative is an identifier derived from the content of the schema, which cannot be reused with another meaning. This last point is a **rule of thumb**. Test your design by restarting the collector in the middle of a stream.

**7. Reject what you do not understand in a command; skip it in a measurement.**
*Decision:* a request that changes state must fail on an unknown field. A record that is only read may contain unknown fields. *Trade-off:* clients must find out what a server supports, so you need a capability query. *Evidence:* Netlink ignored unknown attributes for years, and had to add strict checking as an option (kernel Netlink introduction).

**8. Put the reason in the error.**
*Decision:* return a code for programs, a sentence for people, and the position of the bad field. *Trade-off:* text needs care, because programs will start to parse it. *Evidence:* Netlink extended ACK, and the `<rpc-error>` of NETCONF, which even names the session that holds a lock (RFC 6241, section 7.5).

**9. Limit telemetry in your design, not only in its configuration.**
*Decision:* give each source a maximum rate and a drop counter, and let measured traffic pass when there is no space. *Trade-off:* incomplete data. *Evidence:* the IOAM Overflow flag, the rate limit that RFC 9326 (section 3.1.2) requires of direct export, and the `drops` field in sFlow.

**10. Write the management part together with the protocol.**
*Decision:* the specification of a new protocol lists its settings with defaults, its counters with exact definitions, its events, and a way to test that it works. *Trade-off:* more text before the first release. *Evidence:* RFC 5706 is the IETF's guide for this and has a checklist in its Appendix A. It shows why definitions must be exact: if one vendor's error counter includes three kinds of error and another's includes seven, the two cannot be compared (section 3.3.2).

A minimum for a new protocol (**rule of thumb**, this file's own list; test it with exercise 4 below):

| Provide | Example |
|---|---|
| Messages and bytes in and out, by message type | `rx_data`, `rx_ack` |
| One drop counter per reason | `drop_bad_version`, `drop_auth_failed`, `drop_no_session` |
| State of each session, and the reason why the last one ended | `established`, `closed: idle timeout` |
| Settings with defaults, and the values in use | configured MTU 1400, used 1280 |
| A cheap liveness test | An echo message that can be disabled |
| Limits, and how close the system is to them | sessions 9,120 of 10,000 |

## Failure modes

This table is this file's own summary. The causes follow from the mechanisms above. It is not taken from one source.

| Symptom | Likely cause | Fix |
|---|---|---|
| Traffic graph shows impossible spikes or negative values | A 32-bit counter wrapped, or the agent restarted | Use the 64-bit counters. Check uptime and discontinuity objects before calculating a rate |
| An SNMP table walk is slow or stops part way | One value per request on a long path, or large answers lost as IP fragments | Use `GetBulk` with a repetition count that fits the MTU |
| SNMPv3 fails after a device was replaced or restored, SNMPv2c works | The manager holds an old boot count, or the engine ID changed, so its derived keys no longer match | Discover the engine again. Check that the boot count is stored durably |
| A configuration change disappears after 10 minutes | A confirmed commit was never confirmed | Send the second commit. Use `<persist>` if another session must confirm |
| `lock-denied` from NETCONF | Another session holds the lock | The error names the session ID. Wait for it, or end it with `<kill-session>` |
| Configuration is accepted, but not active | Missing hardware, or an inactive or unresolved part | Compare `<intended>` with `<operational>` |
| The collector shows nothing for minutes after its restart, then recovers | Templates over UDP are repeated only at intervals | Shorten the template interval, or use TCP or SCTP |
| Flow records with absurd values | Template ID reused with a new layout | Wait three intervals before reuse. Use new IDs after an exporter restart |
| Flow volume is lower than the interface counter by a constant factor | Sampling rate not applied, or applied twice | Check who multiplies: device or collector |
| Flow volume falls only at peak load | Export datagrams dropped | Watch the sequence numbers and the collector's UDP buffer errors |
| A dashboard shows an old state as current | On-change stream with no heartbeat, or a missed gap signal | Set a heartbeat. Show the age of each value |
| A Netlink listener has a wrong view of routes after a burst | `ENOBUFS` was ignored | Do a full dump. Increase the socket buffer |
| Large packets vanish after in-band telemetry is enabled | The added bytes exceed the MTU | Raise the MTU inside the domain, or record fewer fields |

## Debugging

Start with one question: **is the network wrong, or is the monitoring wrong?** Compare two independent sources, for example the interface counter and the sum of the flow records.

```bash
# SNMP (Net-SNMP tools): one value, then a bulk walk; passphrases come from snmp.conf
snmpget -v3 -l authPriv -u monitor -a SHA-256 -x AES device.example.com IF-MIB::ifHCInOctets.1
snmpbulkwalk -v3 -l authPriv -u monitor -a SHA-256 -x AES device.example.com IF-MIB::ifXTable

# NETCONF: open the subsystem and read the server's hello
ssh -s -p 830 admin@device.example.com netconf

# Is the exporter sending at all?
tcpdump -ni eth0 'udp port 4739 or udp port 6343'

# Netlink: events from the kernel, and sockets with their drops
ip monitor link route
cat /proc/net/netlink

# In-band telemetry settings on Linux
ip ioam namespace show
```

- Wireshark decodes SNMP, IPFIX, NetFlow and sFlow. It needs to see the template first, so begin a capture before the next template repeat.
- In `/proc/net/netlink`, the `Drops` column counts lost messages per socket. A growing value means that a program reads too slowly.
- For gNMI and other protocols over TLS, capture shows only sizes and times. Use the logs and counters of the two ends.
- Compare clocks before you compare events from two devices. See [[34 - DHCP, NTP and PTP]].

> [!warning] The management path is the key to the device
> Whoever can write configuration owns the device. Use SNMPv3 or the TLS transport instead of versions 1 and 2c, allow management protocols only from known addresses, and give monitoring accounts read-only access. An open SNMP agent on UDP can also be used to amplify an attack: a request for one counter takes 44 bytes in SNMPv2c, and one `GetBulk` request of about that size can cause an answer that fills a packet. See [[22 - UDP and Datagram Transport]].

### Where standards and implementations differ

| Topic | What the standard says | What the implementation or registry does | What it means for you |
|---|---|---|---|
| IPFIX transport | SCTP with partial reliability MUST be implemented (RFC 7011, section 10.1). UDP is not recommended on paths that can be congested (section 10.3.1) | Open vSwitch v4.0.1 opens only a UDP socket to its collectors (`ofproto/collectors.c`) | Plan for UDP, and give the export path enough capacity |
| IPFIX sequence number | Counts data records per Observation Domain within a session (RFC 7011, section 3.1) | Open vSwitch v4.0.1 has one counter for the whole exporter. Its statistics records, in domain 0, use the same counter (`ofproto/ofproto-dpif-ipfix.c`) | A collector that checks each domain separately reports loss that did not happen |
| IOAM fields in Linux | Transit delay, buffer occupancy and checksum complement are defined fields. A node that cannot fill a field writes all ones (RFC 9197, section 4.4.2) | Linux v7.4 always writes all ones for these three (`net/ipv6/ioam6.c`). This is allowed | Do not reserve space for them on a Linux-only path |
| IOAM queue depth | The number of memory buffers in use (RFC 9197, section 4.4.2.7) | Linux v7.4 writes the qdisc backlog, which is in bytes | Never compare queue depths from different systems without a conversion |
| SNMP request-id range | RFC 3416 (section 3) prints -214783648 to 214783647 | A digit is missing. Verified erratum 2757 corrects it to the full 32-bit range | Accept the full range. A decoder generated from the printed text rejects valid messages |
| Netlink `NLM_F_EXCL` | The kernel's introduction says that the request succeeds only if the object exists | The header says "Do not touch, if it exists", and `net/core/rtnetlink.c` returns `EEXIST` | Trust the header and the code |
| OTLP over HTTP port | The OTLP specification v1.12.0 names port 4318 | The IANA registry lists 4317 for OpenTelemetry, but 4318 as unassigned (read 2026-12-25) | Another service may use 4318. Make the port configurable |

> [!question] Verify against current documentation
> Many NetFlow collectors listen on UDP ports such as 2055 or 9995. The IANA registry assigns both to other services, and RFC 3954 defines no port. Check your exporter and collector.

## Checklist

- [ ] Every item in the data model is marked as setting, state or counter.
- [ ] A change is one transaction, and a change that can cut off access undoes itself.
- [ ] Counters are 64 bits, only grow, and have a mark for restarts.
- [ ] Rates are calculated from the time stamp of the source, not the arrival time.
- [ ] Every push stream has an initial state, an end-of-state marker, a gap signal and a resync.
- [ ] Every sender of telemetry has a rate limit and a drop counter, and the drop counter is monitored.
- [ ] The sampling rate travels with the data, and the error is shown with the estimate.
- [ ] Templates are repeated often enough for a collector that has just started.
- [ ] In-band telemetry fits the MTU of the whole domain, and is filtered at its edge.
- [ ] Management traffic is encrypted and authenticated, and monitoring accounts cannot write.
- [ ] Unknown fields in commands are rejected from the first release.

## Try it yourself

1. In a network namespace, run `ip monitor` in one terminal, and add, change and delete links and routes in another. Goal: learn which actions produce one event and which produce several.
2. Use `strace -e trace=network` on `ip link show`. Goal: find the dump request, the replies with the MULTI flag, and the final DONE message. Compare them with example 7.
3. Write a short program that generates packets of three classes with known shares, samples them at random, and estimates the shares. Goal: check that the error follows `196% / sqrt(c)`. Then sample every Nth packet of a regular pattern and observe what happens.
4. Design the counter list for a small protocol of your own. Goal: for each way in which a packet can be dropped, name the counter that moves.

## Sources

**Standards**, read in the local RFC mirror; status checked in the RFC index in December 2026

- Requirements and overviews: RFC 3535, Overview of the 2002 IAB Network Management Workshop. RFC 9968, Report from the IAB Workshop on the Next Era of Network Management Operations (NEMOPS). RFC 5706, Guidelines for Considering Operations and Management of New Protocols and Protocol Extensions. RFC 9232, Network Telemetry Framework. All are Informational.
- SNMP: RFC 3411, SNMP Architecture. RFC 3414, User-based Security Model. RFC 3416, Protocol Operations, with erratum 2757. RFC 3417, Transport Mappings. RFC 2578, SMIv2. RFC 2863, The Interfaces Group MIB. RFC 3826, AES for USM. RFC 7860, HMAC-SHA-2 for USM. RFC 6353, TLS Transport Model, updated by RFC 9456. RFC 1157 (SNMP version 1) and RFC 1901 (community-based SNMPv2) are Historic. For RFC 1157, 1901, 3411 and 3826 only the index entry and the parts named here were used.
- NETCONF family: RFC 6241, NETCONF. RFC 6242, NETCONF over SSH. RFC 7950, YANG 1.1. RFC 8040, RESTCONF. RFC 8341, NACM. RFC 8342, NMDA. RFC 8343, Interface Management. RFC 8639, Subscription to YANG Notifications. RFC 8641, Subscription to YANG Notifications for Datastore Updates. RFC 10016, System-Defined Configuration.
- Flow export: RFC 3954, NetFlow Version 9 (Informational). RFC 7011, IPFIX Protocol, with errata 4396 and 7875. Element numbers from the IANA "IPFIX Information Elements" registry, read 2026-12-25.
- In-band telemetry: RFC 9197, Data Fields for IOAM. RFC 9326, IOAM Direct Exporting. RFC 9486, IPv6 Options for IOAM.
- BGP and logs: RFC 7854, BGP Monitoring Protocol. RFC 8671, Adj-RIB-Out in BMP. RFC 9069, Local RIB in BMP. RFC 5424, The Syslog Protocol. RFC 5425, TLS Transport Mapping for Syslog. RFC 5426, Syslog over UDP.
- Port numbers: IANA "Service Name and Transport Protocol Port Number Registry", read 2026-12-25.

**Other specifications**, read 2026-12-25 in the parts used here

- OpenConfig, gNMI Specification version 0.10.0 (25 May 2023, revision history to 0.11.0) and gNMI Commit Confirmed Extension version 0.1.0 (20 September 2023), in the GitHub repository `openconfig/reference`, branch master. The message definitions are from `proto/gnmi/gnmi.proto` in the GitHub repository `openconfig/gnmi`, branch master; the newest tag that day was v0.14.1.
- sFlow.org, sFlow Version 5, July 2004.
- P. Phaal and S. Panchen, "Packet Sampling Basics", sFlow.org, for the packet error formula. The byte formula was derived for this file from the same sampling model.
- P4.org Applications Working Group, In-band Network Telemetry (INT) Dataplane Specification version 2.1, 11 November 2020.
- OpenTelemetry Protocol Specification, in the GitHub repository `open-telemetry/opentelemetry-proto`, branch main; the newest release that day was v1.12.0.

**Source code and documentation**

- Linux v7.4: `Documentation/userspace-api/netlink/intro.rst` and `specs.rst`, `include/uapi/linux/netlink.h`, `include/uapi/linux/rtnetlink.h`, `include/uapi/linux/if_link.h`, `include/net/netlink.h`, `net/netlink/af_netlink.c`, `net/core/rtnetlink.c`, `net/ipv6/ioam6.c`, `net/ipv6/exthdrs.c`, `include/uapi/linux/ioam6.h`, `net/sched/act_sample.c`, `net/psample/psample.c`, `Documentation/networking/statistics.rst`, `Documentation/networking/ioam6-sysctl.rst` and `ip-sysctl.rst`.
- iproute2 v7.4.0: `man/man8/ip-ioam.8` and `man/man8/ip-monitor.8`.
- The GitHub repository `openvswitch/ovs` at tag v4.0.1: `ofproto/ofproto-dpif-ipfix.c` and `ofproto/collectors.c`.

## Self-check questions

1. Why does a lost SNMP poll do less damage than a lost trap?
2. An operator pushes a filter that blocks the management address. What happens with a confirmed commit, and why can no reply-based check replace it?
3. A collector receives IPFIX messages with sequence numbers 100, 110 and 135. The messages contain 10, 15 and 20 data records. How many records are lost?
4. You sample 1 in 2,000 packets and see 400 samples of one application. How many packets did it send, and how sure are you?
5. Why must a Netlink listener subscribe before it dumps, and what must it do after `ENOBUFS`?
6. Which values in your protocol should be sent on change, and which at intervals?
7. An IOAM trace records 16 bytes per hop on a path of 8 hops, with the option in the host's own packet. How many bytes does the Hop-by-Hop header need?
8. Why is it safe to skip an unknown field in a flow record, but not in a configuration request?

> [!success]- Answers
> 1. Counters only grow, so the next poll includes everything from the missed interval. A trap describes one moment and is not sent again. An `InformRequest` is acknowledged and can be repeated.
> 2. The change is applied, the client cannot reach the device to confirm it, and the device restores the old configuration when the timer ends. The device may have sent a correct "ok" reply, but only a new message over the changed path proves that the path still works.
> 3. None. The number is the count of records sent before the message. 100 + 10 = 110, and 110 + 15 = 135. The next one should be 155.
> 4. About 400 x 2,000 = 800,000 packets. The error is 196% / sqrt(400) = 9.8%, so about 720,000 to 880,000 with 95% confidence.
> 5. A change between dump and subscription would be missed. After `ENOBUFS`, an unknown number of events is lost, so only a new full dump gives a correct state.
> 6. States that change rarely, such as session up or down, on change, with a heartbeat. Counters and gauges that change all the time, at intervals.
> 7. 2 + 2 + 4 + 8 + 8 x 16 = 144, which is already a multiple of 8. So 144 bytes.
> 8. A flow record is only information, and the length tells the reader where the next field begins. Ignoring a field in a request means that the client believes something was configured when it was not.

**Next:** [[46 - Measuring and Debugging Networks]]
