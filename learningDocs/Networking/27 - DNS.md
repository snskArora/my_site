#networking #l7

# DNS

> [!abstract] What you will learn
> - How one global namespace is split into zones that many organisations run separately.
> - What happens, query by query, between `getaddrinfo()` and an address, and who caches what on the way.
> - The DNS message format byte by byte, including name compression and the record types that matter.
> - How caching works for answers, for "no such name" and for failures, and why changes seem slow to spread.
> - Why a 512-byte limit from 1987 still shapes the protocol, and how EDNS, truncation and TCP deal with it.
> - What DNSSEC proves, what encrypted DNS hides, and why you need both to get both.
> - How SVCB and HTTPS records let a client learn a service's protocols and parameters before it connects.
> - Where the Linux resolver path (glibc, `nsswitch.conf`, systemd-resolved) surprises people.

## Summary

The Domain Name System (DNS) is a distributed database that maps names to typed records. Its best-known job is turning `www.example.com` into an IP address, but it also stores mail routing, service locations, public keys and policy. No single machine holds the whole database. The namespace is a tree, the tree is cut into **zones**, and each zone is served by its own servers. A parent zone points to its children by **delegation**.

Three kinds of program take part. A **stub resolver** on the host asks questions but cannot follow delegations itself. A **recursive resolver** does the work for many stubs: it walks the tree from the root down and caches what it learns. An **authoritative server** holds the real data of a zone and answers only for that data.

Everything interesting about DNS follows from a few early decisions:

- **One question and one answer, usually in one UDP datagram each.** That makes a lookup cost one round trip and no server state. It also makes forgery, amplification and size limits permanent problems.
- **Caching with a lifetime chosen by the owner of the data.** This is what lets the system scale. It also means that nobody can recall an answer once it has been given out.
- **A typed, extensible record format.** New uses need a new type, not a new protocol.
- **No security in the original design.** Authenticity (DNSSEC) and privacy (DNS over TLS, HTTPS or QUIC) were added decades later, as separate layers that solve separate problems.

| Question | Short answer |
|---|---|
| Who owns a name? | The zone it is in, delegated from the parent |
| Who decides how long an answer lives? | The zone owner, through the TTL. Caches may shorten it |
| Transport | UDP and TCP port 53, both required. TLS and QUIC on port 853, HTTPS on port 443 |
| Largest message | 65,535 bytes over TCP. About 1232 to 1400 bytes is sensible over UDP |
| Integrity of data | DNSSEC signatures, if the zone is signed and somebody validates |
| Confidentiality | Only on hops that use encrypted DNS |

## The namespace

### Names, labels and the root

A **domain name** is a list of labels, read from the most specific to the least. `www.example.com.` has the labels `www`, `example`, `com` and the empty root label at the end. The final dot is usually left out when people write names, and that omission causes real trouble in search lists, as shown later.

RFC 1035 section 2.3.4 sets the limits: a label is at most 63 bytes, and a full name is at most 255 bytes on the wire. Comparison ignores the case of ASCII letters (RFC 4343). DNS itself allows any byte value in a label. It is host names, mail names and other uses that restrict the characters. Names in other scripts are converted to an ASCII form that starts with `xn--` before they reach DNS (Internationalized Domain Names, RFC 5890 and related documents).

A name that ends at the root is a **fully qualified domain name** (FQDN). A **top-level domain** (TLD) such as `com` sits directly below the root. A few names are reserved for special use by RFC 6761 and the registry it created: `localhost`, `invalid`, `test` and `example` among them. RFC 6762 reserves `local` for multicast DNS, which asks the local link instead of a server (UDP port 5353).

### Zones and delegation

A **zone** is a connected part of the tree that is managed as a unit. The boundary between a parent zone and a child zone is a **zone cut**. The parent creates it by publishing NS records (name server records) for the child.

```text
.                        root zone
└── com                  delegated by the root: NS records in the root zone
    └── example.com      delegated by com: NS records in the com zone
        ├── www          ordinary data inside the example.com zone
        ├── ns1          a name server that is itself inside the zone
        └── lab          could be delegated again, or just be data
```

A dot in a name does not imply a zone cut. `a.b.example.com` may live three labels deep in one zone. A resolver cannot tell from the name alone. It learns where the cuts are from the answers.

Two details of delegation matter in practice:

- **The NS records exist twice.** The parent holds a copy in order to refer resolvers to the child. The child holds the authoritative set. They can disagree. RFC 9199 section 3.6 reports that resolvers in the wild use both the parent's and the child's TTLs, so old name servers must stay alive for the longer of the two after a change.
- **Glue records.** If `example.com` is served by `ns1.example.com`, a resolver would need the address of `ns1` in order to ask for the address of `ns1`. The parent breaks the circle by also publishing the address. RFC 9471 section 3.1 requires a referral to include all available glue for name servers inside the delegated domain, or to set the truncation flag so that the client retries over TCP.

Every zone starts with one **SOA** record (start of authority). It holds the zone's serial number, the timers that secondary servers use to refresh their copy, and the value that controls negative caching.

> [!info] Primary, secondary and zone transfer
> Operators run several authoritative servers per zone. One is edited (the primary) and the others copy it (secondaries). The copy uses a full zone transfer (AXFR, RFC 5936) or an incremental one (IXFR, RFC 1995), and a NOTIFY message (RFC 1996) tells secondaries that something changed. Transfers run over TCP, can run over TLS (RFC 9103), and are commonly authenticated with TSIG, a shared-key signature on DNS messages (RFC 8945). RFC 10001 section 4.1 requires at least two IPv4-reachable and two IPv6-reachable name servers per zone. One dual-stack server counts once for each family.

### The root

The root zone is where resolution starts when nothing is cached. A resolver ships with a list of root server addresses (the root hints) and refreshes that list at start-up with a **priming query** for the root's NS records. RFC 9609 section 4.2 describes 13 root server operators who run more than 1500 instances. That works through anycast: many machines announce the same address, and routing picks one ([[12 - BGP and How the Internet Is Wired]]).

Root servers see little of the world's traffic because the delegations they hand out are cached for a long time.

## The resolution path

### Who asks whom

```mermaid
sequenceDiagram
  participant A as Application and stub
  participant R as Recursive resolver
  participant Root as Root server
  participant Com as com server
  participant Ex as example.com server
  A->>R: "www.example.com A? (RD=1)"
  Note over R: "Not in cache"
  R->>Root: "Query (RD=0)"
  Root-->>R: "Referral: com NS plus glue"
  R->>Com: "Query (RD=0)"
  Com-->>R: "Referral: example.com NS plus glue"
  R->>Ex: "www.example.com A? (RD=0)"
  Ex-->>R: "Answer, AA=1, TTL 60"
  Note over R: "Cache answer and both referrals"
  R-->>A: "Answer, RA=1, TTL 60"
```

The stub sets the RD flag (recursion desired), which means "do the whole job for me". The recursive resolver sends **iterative** queries without RD. Each authoritative server answers from its own data or returns a **referral**: an empty answer section, NS records in the authority section and glue in the additional section.

The next lookup is much cheaper. A query for `api.example.com` finds the `example.com` delegation in the cache and goes straight to the last server. A query for `www.example.com` within the TTL needs no upstream traffic at all.

| Role | Keeps a cache | Follows referrals | Sets AA |
|---|---|---|---|
| Stub resolver | Sometimes (systemd-resolved does, plain glibc does not) | No | No |
| Forwarder | Usually | No, it passes the query to another resolver | No |
| Recursive resolver | Yes | Yes | No |
| Authoritative server | No need, it has the data | No, it gives them | Yes, for its own zones |

A **forwarder** sits between stubs and a recursive resolver. Home routers, `dnsmasq` and the resolver on a Kubernetes node or cluster often work this way. Each one adds a cache, a failure point and a place where messages can be damaged.

### Query name minimisation

In the diagram, the root learns that somebody wants `www.example.com`, although it only needs to know about `com`. RFC 9156 fixes this. The resolver asks each server for just one label more than that server is known to be responsible for, and hides the original query type, preferably behind A or AAAA. The cost is extra queries when a name has many labels without zone cuts. RFC 9156 section 2.3 therefore requires a limit on outgoing queries and recommends at most 10 minimisation steps.

It is a good example of a privacy fix that needed no change to the message format and no cooperation from servers.

### Aliases

A **CNAME** record says that a name is an alias for another name. The server returns the CNAME, and the lookup restarts at the target. RFC 1034 section 3.6.2 says that no other data should exist at a node with a CNAME. The apex of a zone (`example.com` itself) must hold SOA and NS records, so it cannot be a CNAME. That is a constant annoyance with load balancers and CDNs (content delivery networks), which want to give you a name and not an address. The AliasMode of SVCB and HTTPS records, covered below, is the standard answer. Provider-specific "ALIAS" features are not part of the DNS protocol. They work by resolving the target on the authoritative side.

DNAME (RFC 6672) is similar but redirects a whole subtree.

A **wildcard** record such as `*.example.com` answers for names that do not exist in the zone. If `mail.example.com` exists with any record type at all, the wildcard does not apply to it, not even for missing types. RFC 4592 gives the exact rules.

## The message format

Queries and responses use the same format, defined in RFC 1035 section 4.1.

```text
+---------------------+
|       Header        |  12 bytes, always present
+---------------------+
|      Question       |  the name, type and class asked for
+---------------------+
|       Answer        |  records that answer the question
+---------------------+
|      Authority      |  records pointing to an authority (NS or SOA)
+---------------------+
|     Additional      |  helpful extras: glue, and the EDNS OPT record
+---------------------+
```

### The header

| Field | Bits | Meaning |
|---|---|---|
| ID | 16 | Chosen by the client and copied into the response, to match the two |
| QR | 1 | 0 for a query, 1 for a response |
| OPCODE | 4 | Kind of request: 0 QUERY, 4 NOTIFY, 5 UPDATE, 6 stateful operations (IANA registry) |
| AA | 1 | Authoritative answer |
| TC | 1 | The message was truncated |
| RD | 1 | Recursion desired, copied into the response |
| RA | 1 | Recursion available |
| Z | 1 | Reserved, must be zero |
| AD | 1 | Authentic data: the resolver validated this with DNSSEC (RFC 4035) |
| CD | 1 | Checking disabled: the client asks the resolver not to filter on validation (RFC 4035) |
| RCODE | 4 | Result code |
| QDCOUNT, ANCOUNT, NSCOUNT, ARCOUNT | 16 each | Number of entries in each of the four sections |

RFC 1035 had three reserved bits where Z, AD and CD are now. DNSSEC took two of them. One is left.

QDCOUNT allows for several questions, but nobody ever defined what the single RCODE and AA flag would mean if two questions had different results. RFC 9619 ended the ambiguity in 2024: a message with opcode QUERY MUST NOT have more than one question, and a receiver must answer such a message with FORMERR.

The result codes you will meet:

| RCODE | Name | Meaning |
|---|---|---|
| 0 | NOERROR | Success. With an empty answer section it means **NODATA**: the name exists, but not with this type |
| 1 | FORMERR | The server could not parse the query |
| 2 | SERVFAIL | The server failed to get an answer: upstream timeouts, broken delegation, failed DNSSEC validation |
| 3 | NXDOMAIN | The name does not exist, for any type |
| 4 | NOTIMP | Kind of query not supported |
| 5 | REFUSED | Policy: often a recursive query to a server that does not offer recursion to you |

SERVFAIL covers too many causes to be useful alone. RFC 8914 (Extended DNS Errors, EDE) adds a second code that explains it, for example 6 "DNSSEC Bogus", 7 "Signature Expired", 15 "Blocked", 22 "No Reachable Authority" or 23 "Network Error". Recent versions of `dig` print it.

### Names on the wire, and compression

A name is a sequence of labels. Each label is one length byte followed by that many bytes, and a zero byte ends the name. No dots are sent. `www.example.com` becomes `03 www 07 example 03 com 00`, which is 17 bytes.

The same names repeat inside one message, so RFC 1035 section 4.1.4 defines **compression**. A length byte whose top two bits are `11` is not a length. Together with the next byte it forms a pointer, and its lower 14 bits are an offset from the start of the DNS header. The rest of the name continues there. This works because labels are at most 63 bytes, so the top two bits of a real length are always `00`.

Compression saves space, and it has cost more than its designers expected:

- A record can no longer be copied from one message to another as opaque bytes, because a pointer inside its data would point at the wrong place. RFC 3597 section 4 therefore allows compression inside record data only for the types defined in RFC 1035, and forbids it for all new types.
- Pointers can form loops, or lead outside the message. RFC 9267 is a whole document about the memory-corruption bugs that this and other missing length checks caused in real DNS software.

> [!warning] If you parse DNS yourself
> Check every offset against the message length, accept only pointers that go backwards, limit the number of jumps, and limit the expanded name to 255 bytes. systemd-resolved, for example, follows at most 256 pointers for one name (`DNS_COMPRESSION_JUMPS_MAX`).

### Resource records

| Field | Size | Meaning |
|---|---|---|
| NAME | Variable | The owner name, usually a 2-byte pointer |
| TYPE | 2 bytes | What kind of data |
| CLASS | 2 bytes | 1 (IN, internet) in practice |
| TTL | 4 bytes | Seconds the record may be cached |
| RDLENGTH | 2 bytes | Length of the data in bytes |
| RDATA | Variable | The data, in a format set by the type |

With a compressed owner name the overhead is 12 bytes per record, so an A record takes 16 bytes and an AAAA record 28.

All records with the same name, class and type form a **resource record set** (RRset). The RRset is the real unit of DNS. It is what a query returns, what a cache stores and what DNSSEC signs. RFC 2181 section 5.2 requires all records in a set to have the same TTL. A set has no order.

### Record types worth knowing

| Type | Number | Data | Defined in |
|---|---|---|---|
| A | 1 | IPv4 address | RFC 1035 |
| NS | 2 | Name of an authoritative server | RFC 1035 |
| CNAME | 5 | The canonical name for an alias | RFC 1035 |
| SOA | 6 | Zone serial, timers, negative-caching value | RFC 1035, RFC 2308 |
| PTR | 12 | A name, used for reverse lookups | RFC 1035 |
| MX | 15 | Mail server and preference | RFC 1035 |
| TXT | 16 | Free text, used by many verification schemes | RFC 1035 |
| AAAA | 28 | IPv6 address | RFC 3596 |
| SRV | 33 | Host, port, priority and weight of a service | RFC 2782 |
| OPT | 41 | EDNS information, not real zone data | RFC 6891 |
| DS, RRSIG, NSEC, DNSKEY, NSEC3 | 43, 46, 47, 48, 50 | DNSSEC | RFC 4034, RFC 5155 |
| SVCB, HTTPS | 64, 65 | Service endpoints and connection parameters | RFC 9460 |
| CAA | 257 | Which certificate authorities may issue for the domain | RFC 8659 |

**Reverse lookup** uses the same machinery with a constructed name. The address 192.0.2.10 is looked up as `10.2.0.192.in-addr.arpa` with type PTR. The bytes are reversed because DNS puts the most specific part first and IP addresses put it last. IPv6 uses one label per hexadecimal digit under `ip6.arpa` (RFC 3596).

**ANY** (type 255) sounds like "all records" and is not. A server may return any subset it likes (RFC 8482), mostly because large ANY responses were popular in amplification attacks. Never use it for anything but curiosity.

### One type per query

A client that wants to open an HTTPS connection today needs A, AAAA and HTTPS records, which means three queries. RFC 9619 closed the door on several questions per message. RFC 10029 (July 2026) opened a different one: an EDNS option that lists extra types for the same name. The server returns a matching option to say which types are fully answered. It is new, so expect most servers to ignore it. The client must then fall back to separate queries.

## Caching

### Positive answers

The zone owner sets the TTL. RFC 1034 section 2.2 states the principle: where there are trade-offs between the cost of acquiring data, the speed of updates and the accuracy of caches, the source of the data should control the trade-off.

A cache counts the TTL down and passes on what remains. If a resolver has held a 300-second record for 200 seconds, it hands it out with a TTL of 100. This detail matters. It means that a chain of well-behaved caches never adds up to more than the original TTL.

The TTL is a maximum, not a promise. A cache may drop a record early, and most have an upper limit. RFC 8767 section 4 recommends capping TTLs at 7 days. A TTL of 0 means "use for this transaction only".

What a TTL choice costs you:

| | Short TTL (30 to 60 s) | Long TTL (hours) |
|---|---|---|
| Speed of planned changes | Fast | Slow, unless you lower the TTL in advance |
| Latency for users | More lookups go all the way to the authoritative server | Most are answered from cache |
| Survival of an outage of your DNS | Seconds to minutes | Hours |
| Load on your servers | High | Low |
| Exposure to forged answers | More attempts for an attacker | Fewer |

**Documented:** RFC 9199 section 3.5.2 advises general zone owners to use at least one hour, and ideally 4, 8 or 24 hours. For DNS-based load balancing it mentions 5 minutes, and adds that 15 minutes may be agile enough for many operators.

**Rule of thumb:** before a planned change, lower the TTL and wait for at least one old TTL, because caches may still hold a copy with the old lifetime. Test it by asking several resolvers for the record and reading the remaining TTL.

### Negative answers

"This name does not exist" is cached too. The resolver needs a lifetime, but there is no record to carry one. RFC 2308 solves this with the SOA record. A negative response includes the zone's SOA in the authority section, and the lifetime is the **smaller** of the SOA record's own TTL and its MINIMUM field.

There are two kinds, and they are stored under different keys:

- **NXDOMAIN** applies to the name for every type. RFC 8020 adds that nothing below that name exists either.
- **NODATA** applies to one name and one type.

A common accident follows from this. Someone looks up a new name **before** creating the record. The NXDOMAIN is now cached, and the record seems not to work for minutes or hours although it was published correctly. Create the record first and test second, or ask the authoritative server directly.

RFC 2308 section 5 calls one to three hours a sensible default limit for negative caching, and says that values above one day have caused problems.

### Failures

Timeouts and SERVFAIL are not answers. For a long time resolvers were free to retry them immediately, so every outage turned into a flood of retries. RFC 9520 (2023) changed that:

- A resolver MUST NOT retry a query to the same server address over the same transport more than twice, so three attempts in total.
- It MUST cache a resolution failure for at least 1 second and MUST NOT cache it for longer than 5 minutes.
- It should lengthen the time with backoff if the failure persists.

### Serving stale answers

RFC 8767 allows a resolver to use an expired record when it cannot refresh it. The idea is that an old address is usually better than no address. The resolver should try to refresh first, answer from stale data after about 1.8 seconds (just below a common 2-second client timeout), and put a TTL of 30 seconds on the stale record. An NXDOMAIN from the authoritative server counts as a successful refresh, so a deleted name does not live on.

This changes the rule from "expired means gone" to "expired means try again, then judge". For you as an operator it means that an old address may keep receiving traffic after the TTL, for as long as your DNS servers are unreachable.

## Message size and transport

### 512 bytes and what came of it

RFC 1035 limited DNS over UDP to 512 bytes of message. IPv4 hosts only have to accept packets of 576 bytes ([[07 - IPv4]]), so 512 was a size that would always arrive. A longer response was cut, the TC flag was set, and the client could ask again over TCP.

Then the data grew: IPv6 addresses, long TXT records, and above all DNSSEC signatures. The header had no version number and no room for new flags, so an extension had to be hidden inside the existing format.

### EDNS

**EDNS(0)** (Extension Mechanisms for DNS, RFC 6891) is that extension. The client adds a fake resource record, type OPT, to the additional section. The record describes the message itself and is never cached. The normal record fields are given new meanings:

| Field of the OPT record | Normal meaning | Meaning in OPT |
|---|---|---|
| NAME | Owner | Always the root (one zero byte) |
| TYPE | Type | 41 |
| CLASS | Class | Largest UDP payload the sender can receive |
| TTL | Lifetime | 8 bits of extended RCODE, 8 bits of version, 16 bits of flags |
| RDATA | Data | A list of options: 2-byte code, 2-byte length, value |

The first of the 16 flags is **DO** (DNSSEC OK), which asks for signatures. The extended RCODE bits are joined with the 4-bit RCODE in the header to make 12 bits. The minimum OPT record is 11 bytes.

The rules for unknown things are the part to remember. A receiver MUST ignore options it does not know. A server that does not support the EDNS version answers BADVERS and says which version it has. A server that does not know EDNS at all should answer FORMERR, and the client can retry without it.

| Option | Code | Purpose |
|---|---|---|
| Client subnet | 8 | Part of the client's address, for location-based answers (RFC 7871) |
| Cookie | 10 | Weak proof of the client's address (RFC 7873, RFC 9018) |
| TCP keepalive | 11 | Agree how long an idle connection stays open (RFC 7828) |
| Padding | 12 | Hide message sizes on encrypted transports (RFC 7830) |
| Extended DNS Error | 15 | Explain a failure (RFC 8914) |
| Multiple QTYPEs | 20, 21 | Several types in one exchange (RFC 10029) |

### Choosing the UDP size

EDNS allows a client to announce, say, 4096 bytes, and RFC 6891 section 6.2.5 suggested exactly that as a starting point. A 4096-byte datagram does not fit in one packet, so IP fragments it. Fragments are bad for DNS in two ways. They are often dropped. And only the first fragment contains the UDP ports and the DNS ID, so an attacker who can get a forged second fragment accepted does not need to guess either of them ([[09 - ICMP, Path MTU and Fragmentation]]).

The advice today is to avoid fragments:

| Value | Where it comes from |
|---|---|
| 1220 | Minimum a DNSSEC-aware server must support (RFC 4035) |
| 1232 | 1280 (IPv6 minimum MTU) - 40 (IPv6 header) - 8 (UDP header). Proposed by the DNS flag day 2020 initiative |
| 1400 | Recommended maximum in RFC 9715 (January 2025), smaller values allowed |
| 1452 | 1500 - 40 - 8, a full Ethernet packet over IPv6 |

RFC 9715 is Informational. Its Appendix C lists BIND 9, Knot and Unbound with a default of 1232.

### Truncation and TCP

If a response does not fit, the server sends a shortened one with TC=1. The client should ignore the partial content and repeat the query over TCP.

TCP is not an optional extra. RFC 7766 requires every general-purpose DNS implementation to support it. RFC 9210 requires operators to provide it, and requires network operators to let it through. A firewall that allows only UDP port 53 works for years and then breaks on the day a zone gets a larger key.

DNS over TCP puts a 2-byte length in front of each message, because TCP is a byte stream without message boundaries. RFC 7766 adds what a serious client and server do:

- Reuse the connection, and send further queries without waiting for answers (pipelining).
- Accept answers in any order, and match them by ID **and** by question.
- Write the length and the message in one call, so that they travel in one segment.
- Servers keep idle connections only for a matter of seconds, and may use zero under attack.

### Forged answers

DNS over UDP has no handshake. An attacker who is not on the path can still send a response with a forged source address and hope that it arrives before the real one. The resolver would cache it, and every client would get the wrong address until the TTL runs out. This is **cache poisoning**.

RFC 5452 section 9.1 lists what a resolver must check before it accepts a response: source and destination address, destination port, query ID, and the name, class and type of the question. The ID has only 16 bits. The source port adds almost 16 more, but only if it is unpredictable, which section 9.2 makes mandatory. The arithmetic is in the worked examples.

A NAT that rewrites source ports in sequence takes that protection away again without anyone noticing ([[13 - NAT, Firewalls and Middleboxes]]).

**DNS cookies** (RFC 7873) add more. The client sends 8 random-looking bytes, and the server returns them together with its own cookie, which is a keyed hash over the client's address. An off-path attacker sees neither. The server also learns that the client really receives packets at its address, and it keeps no state to do so. Servers may then restrict clients without a valid cookie, for example with truncated answers that force TCP.

### Amplification

A small query can cause a large response, and the source address can be forged. That makes open DNS servers useful for attacks ([[19 - UDP and Datagram Transport]] has the general case). The defences are: do not offer recursion to the whole internet (BCP 140, RFC 5358), keep responses small, answer ANY minimally, limit response rates, and use cookies or TC=1 to push doubtful clients to TCP.

## DNSSEC in outline

DNSSEC (DNS Security Extensions) lets a resolver check that data came from the zone's owner and was not changed. The core is in RFC 4033, RFC 4034 and RFC 4035, and RFC 9364 lists everything that belongs to it.

The key design choice is that DNSSEC signs **data, not conversations**. Each RRset gets a signature that is made once and stored in the zone. Any server or cache can hand it out, including one that nobody trusts. The signing key never has to be on a public server.

| Record | Content |
|---|---|
| RRSIG | The signature over one RRset, with start and end times |
| DNSKEY | The zone's public keys |
| DS | A hash of a child zone's key, published and signed in the **parent** zone |
| NSEC, NSEC3 | Signed proof that a name or type does not exist |

### The chain of trust

```mermaid
flowchart TD
  TA["Trust anchor: root key, configured in the resolver"] --> RK["Root DNSKEY set"]
  RK -->|"signs"| DS1["DS for com, in the root zone"]
  DS1 -->|"hash of"| CK["com DNSKEY set"]
  CK -->|"signs"| DS2["DS for example.com, in the com zone"]
  DS2 -->|"hash of"| EK["example.com DNSKEY set"]
  EK -->|"signs"| AR["www.example.com A set and its RRSIG"]
```

A validating resolver needs one piece of configuration, the public key of the root. The Internet Assigned Numbers Authority (IANA) publishes it. On 2026-12-24 its trust anchor file listed two root keys without an end date, with key tags 20326 and 38696.

RFC 4035 section 4.3 defines four results. **Secure** means that the chain holds. **Insecure** means that the parent proves there is no DS record, so the zone is simply unsigned. **Bogus** means that the chain should hold and does not. **Indeterminate** means that the resolver could not find out. A validating resolver returns SERVFAIL for bogus data, so a zone with broken signatures disappears for everyone behind such a resolver and works for everyone else.

A validating resolver tells a stub about success with the AD bit. That bit is only as trustworthy as the path between the two.

### Proving that something does not exist

A signature needs something to sign, and a missing name has nothing. DNSSEC signs the **gaps**. An NSEC record says "after `alpha` the next name is `delta`", which proves that `beta` does not exist. The side effect is that anybody can walk the chain and list the zone. NSEC3 (RFC 5155) uses hashed names to make this harder. RFC 9276 now advises NSEC unless NSEC3 is really needed, and requires an iteration count of 0 for NSEC3, because extra hashing gave little protection and cost a lot of processor time. RFC 9824 describes a compact form for servers that sign on demand.

These proofs have a second use. A validating cache may answer for any name inside a cached gap without asking again (RFC 8198).

### What it costs, and what it does not do

- **Size.** Signatures and keys are what pushed DNS past 512 bytes. Elliptic-curve algorithms help a lot. See the worked example.
- **Time.** Signatures have absolute start and end times, so validation needs a correct clock ([[28 - DHCP, NTP and PTP]]). They must also be renewed. A forgotten renewal is an outage.
- **Coordination.** The DS record lives at the parent. A key change needs both sides in the right order.
- **No confidentiality.** RFC 4033 section 12 calls this a deliberate design choice.
- **No protection for the last hop**, unless the stub validates or uses an encrypted connection to a resolver it trusts.

RFC 9904 (November 2025) moved the list of recommended algorithms into an IANA registry. For signing it recommends 8 (RSA with SHA-256), 13 (ECDSA P-256) and 15 (Ed25519). SHA-1-based algorithms must no longer be used for signing (RFC 9905).

Adoption has been slow. RFC 9364, from 2023, estimates that fewer than 10% of the domain names used for websites are signed, and that around a third of queries to recursive resolvers are validated.

## Encrypted DNS

Classic DNS shows every name you look up to everyone on the path. Three protocols encrypt it. All of them carry the same DNS messages.

| | DoT | DoH | DoQ |
|---|---|---|---|
| Full name | DNS over TLS | DNS over HTTPS | DNS over dedicated QUIC connections |
| Defined in | RFC 7858, RFC 8310 | RFC 8484 | RFC 9250 |
| Port | TCP 853 | TCP or UDP 443 | UDP 853 |
| Framing | 2-byte length per message | One HTTP exchange per query | One QUIC stream per query, with the 2-byte length |
| Message ID | Used for matching | Should be 0, which helps HTTP caches | Must be 0, the stream does the matching |
| One lost packet delays | All queries behind it | All of them with HTTP/2, only its own with HTTP/3 | Only its own query |
| Visible to the network as | DNS, by its port | Ordinary HTTPS | DNS, by its port |
| New connection to first answer | 3 round trips (TCP, TLS 1.3, query) | 3 with HTTP/2, 2 with HTTP/3 | 2 (QUIC handshake, query), or 1 with 0-RTT |

The last row counts round trips on a new connection. On an open connection all three need one, like plain UDP. That is why every one of these specifications asks clients to keep connections open and reuse them.

Some details show how differently the three fit the same task:

- **DoH** gives DNS a second cache with rules of its own. RFC 8484 section 5.1 therefore requires the HTTP freshness lifetime to be no longer than the smallest TTL in the answer. A DNS error such as NXDOMAIN still travels in a successful (2xx) HTTP response, because HTTP did its job.
- **DoQ** limits 0-RTT data (sent before the handshake completes, and therefore replayable) to queries and NOTIFY messages (section 4.5). Its largest DNS message is still 65,535 bytes, so that proxies can convert between transports (section 4.6).
- **Padding** matters for all three, because the length of an encrypted message can give away the name. RFC 8467 recommends padding queries to multiples of 128 bytes and responses to multiples of 468.

### What is and is not protected

These protocols protect the hop between stub and recursive resolver. The resolver itself still sees everything. The path from resolver to authoritative servers is usually clear text. RFC 9539 (Experimental) describes how both sides can try DoT or DoQ there without prior agreement. Oblivious DoH (RFC 9230, Experimental) adds a proxy so that no single party sees both the client's address and the query.

Encryption and DNSSEC do not replace each other. An encrypted connection proves that you are talking to **your resolver**. DNSSEC proves that the **data** comes from the zone.

RFC 8310 names two ways to use encryption. The **strict** profile requires an encrypted and authenticated connection, and fails otherwise. The **opportunistic** profile takes what it can get and may fall back to clear text. The second one protects against passive listeners only, since an active attacker can simply block port 853.

### Finding the encrypted resolver

A host usually learns only an IP address for its resolver, from DHCP or a router advertisement. Two standards from 2023 add the rest. With **DDR** (Discovery of Designated Resolvers, RFC 9462), the client asks its known resolver for the SVCB records of `_dns.resolver.arpa`. The encrypted resolver's certificate must contain the original IP address, or the client must not switch to it automatically (section 4.2). There is an exception for private addresses, where such a certificate is hard to get. With **DNR** (RFC 9463), DHCP or the router advertisement carries the encrypted resolver's name, addresses and parameters.

## SVCB and HTTPS records

An address alone no longer tells a client how to connect. Does the server speak HTTP/3? On which port? Does it support Encrypted Client Hello? Without that knowledge the client starts with the most conservative option and learns the rest later, at the price of extra round trips.

RFC 9460 puts this information into DNS, where the client has to go anyway. **SVCB** (type 64) is the general record. **HTTPS** (type 65) is the same format for web origins, and it sits directly at the host name without an underscore prefix.

```text
; AliasMode: priority 0, works at the zone apex where CNAME is not allowed
example.com.        3600 IN HTTPS 0 svc.example.net.

; ServiceMode: priority 1 or higher, with parameters
svc.example.net.    300  IN HTTPS 1 . alpn=h3,h2 ipv4hint=203.0.113.10
svc.example.net.    300  IN HTTPS 2 backup.example.net. alpn=h2 port=8443
```

The target `.` means "the owner name itself". Lower priority numbers are preferred. The first parameters in the IANA registry are:

| Key | Name | Meaning |
|---|---|---|
| 0 | `mandatory` | Keys the client must understand in order to use this record |
| 1 | `alpn` | Application protocols, such as `h2` and `h3` |
| 2 | `no-default-alpn` | The default protocol is not offered |
| 3 | `port` | Alternative port |
| 4, 6 | `ipv4hint`, `ipv6hint` | Addresses to use until the real lookup finishes |
| 5 | `ech` | Key material for Encrypted Client Hello (RFC 9848) |
| 7 | `dohpath` | URI template for DNS over HTTPS (RFC 9461) |

Three rules deserve attention.

1. **The certificate must still match the original name.** RFC 9460 section 2.3 is explicit that SVCB does not change the origin. DNS may be forged, so it may choose where the client connects, but not whom the client trusts.
2. **Unknown keys are ignored unless they are listed as mandatory.** That is a clean extension rule. Compare it with EDNS, which has "ignore" only.
3. **ECH changes the fallback.** Normally a client may connect without the record if SVCB endpoints fail. If all endpoints offer `ech`, an ECH-capable client must switch to SVCB-reliant behaviour, which means it does not fall back (RFC 9848 section 5.1). Falling back would reveal the name that ECH hides. [[26 - TLS 1.3, Certificates and DTLS]] covers ECH itself.

Discovery through the record competes with `Alt-Svc`, which HTTP sends after the first connection. [[30 - HTTP 2 and HTTP 3]] compares the two.

SVCB is open to new protocols. Each one needs a mapping document that says how to form the name and which keys apply. The older **SRV** record (RFC 2782) gives host, port, priority and weight but no protocol parameters.

## Steering traffic with DNS

DNS is the first step of nearly every connection, so it is an obvious place to spread load.

| Method | How it works | Limits |
|---|---|---|
| Several addresses in one RRset | The client picks one | No health information. Clients reorder addresses by their own rules, such as RFC 6724 address selection ([[08 - IPv6]]) |
| Weighted answers | The server varies the answer from query to query | One answer is cached for a whole resolver population |
| Health-checked answers | Dead endpoints are left out | Takes effect only after the TTL, and later where caches or applications hold on longer |
| Location-based answers | The answer depends on the source of the query | The server sees the resolver, not the user |
| Anycast | One address, many places. Routing decides | Not DNS steering at all, but often used with it ([[33 - Load Balancing and Proxies]]) |

The location problem gets worse when users share a distant public resolver. The **client subnet** option (ECS, RFC 7871) lets the resolver forward a shortened form of the client's address, and the server says for which prefix its answer is valid. The price is privacy, and a much less effective cache, since one name now needs one entry per prefix. The RFC is Informational and describes the option as entirely optional.

> [!warning] DNS is a poor failover mechanism on its own
> Changing a record redirects **new lookups** after caches expire. It does nothing for open connections, and nothing for applications that resolve once at start-up. Plan for old endpoints to receive traffic well after the TTL, and use DNS for coarse, slow steering.

## The Linux resolver path

### From getaddrinfo() to a packet

An application normally calls `getaddrinfo()`. What happens then is decided by configuration in user space. The kernel only sees UDP and TCP sockets.

```mermaid
flowchart TD
  App["Application: getaddrinfo()"] --> NSS["glibc reads hosts: line in /etc/nsswitch.conf"]
  NSS --> F["files: /etc/hosts"]
  NSS --> RES["resolve: nss-resolve"]
  NSS --> D["dns: built-in stub, reads /etc/resolv.conf"]
  RES -->|"local socket"| SD["systemd-resolved: cache, per-link routing"]
  D -->|"if nameserver is 127.0.0.53"| SD
  D -->|"if nameserver is remote"| Up["Recursive resolver"]
  SD --> Up
  Own["Applications with their own resolver"] --> Up
```

**nsswitch.conf** lists sources in order. With `hosts: files dns`, the local file is asked first. Each source reports success, notfound, unavail or tryagain, and an action in square brackets can change what happens next. `resolve [!UNAVAIL=return]` means: if systemd-resolved is running, its answer is final, even if the answer is "not found". Only if it is not running does the search continue.

Tools do not all take this path. `getent ahosts` does, so it shows what applications see. `dig` ignores `nsswitch.conf` and `/etc/hosts`, and by default it does not apply the search list. "It works with dig" and "it works in the application" are different statements. Some language runtimes and browsers also have resolvers of their own.

### The glibc stub

The stub in glibc (checked at release 2.44) has these properties:

| Property | Value |
|---|---|
| Servers | The first 3 `nameserver` lines are used |
| Order | Always starts with the first, unless `options rotate` is set |
| Timeout | 5 seconds for the first server by default (`timeout:`, capped at 30) |
| Rounds | 2 over the whole list by default (`attempts:`, capped at 5) |
| Cache | None. Every call sends queries |
| EDNS | Off by default. With `options edns0` it announces 1200 bytes |
| Truncated answer | Repeats the query over TCP to the same server |
| A and AAAA | Sent in parallel from the same socket. The call returns when both are done |

Two consequences follow. When the first server is silent, **every** lookup pays the timeout again, because the stub remembers nothing. And the API hides information: `getaddrinfo()` returns no TTL, so an application that wants to cache the result has to guess for how long.

The API is also blocking, and it waits for both address families. RFC 8305, the Happy Eyeballs standard, says that a client SHOULD NOT wait for both ([[08 - IPv6]]).

### Search lists and ndots

`search` in `/etc/resolv.conf` lets people type short names. `options ndots:N` sets how many dots a name needs before it is first tried as it stands. The default is 1. Names with fewer dots go through the search list first, and are tried unchanged at the end. Names with enough dots are tried unchanged first, and go through the search list if that fails. A trailing dot turns the search off.

Kubernetes sets `ndots:5` with three search domains in each Pod by default, so that short service names work. The side effect is that an external name such as `api.example.com`, with two dots, is tried with all three suffixes first. The worked example counts the packets.

> [!warning] A search list can change the meaning of a name
> With a high `ndots`, `api.example.com` may resolve to `api.example.com.corp.example.net` if somebody creates that record or a wildcard there. Use fully qualified names with a trailing dot in configuration files where the software allows it.

### systemd-resolved

systemd-resolved (checked at v263) is a local caching stub. Programs reach it through the NSS module, through its own APIs, or by sending ordinary DNS queries to 127.0.0.53. It differs from the glibc stub in ways that explain many surprises:

- **It routes queries by domain.** Each network link has its own servers and domains. The longest matching domain wins. A domain written as `~corp.example.net` is used for routing only, and `~.` means everything. This is how a VPN can receive only the company's names.
- **It uses search domains only for single-label names.** There is no `ndots`.
- **It stays with a server that works** and switches only on errors. It therefore assumes that all servers on a link give the same answers. "First server for internal names, second for external" was never reliable with any resolver, and here it fails visibly.
- **It caches**, for at most 2 hours whatever the TTL says. It caches SERVFAIL for 10 seconds. It does not cache answers from a resolver on the local host.
- **It adapts to the server.** It tries richer features first and steps down if they fail. It announces 1232 bytes, and it retries over TCP when it sees that an answer arrived in fragments.
- **It answers some names itself**, such as `localhost`, the local host name and `_gateway`.
- **It keeps `.local` for multicast DNS**, unless you configure that domain for a link.

`/etc/resolv.conf` is usually a symbolic link when it runs. If it points to `/run/systemd/resolve/stub-resolv.conf`, programs use the local stub. If it points to `/run/systemd/resolve/resolv.conf`, they bypass it and contact the upstream servers directly.

> [!warning] Security defaults may be weaker than you expect
> Upstream, `DNSSEC=` defaults to `allow-downgrade` and `DNSOverTLS=` to `no`. Distributions can change both when they build the package. In `allow-downgrade` mode an attacker who can forge answers can make validation switch itself off. See "Where standards and implementations differ" below.

### Containers

A container has its own `/etc/resolv.conf`. An address like 127.0.0.53 copied from the host is useless there, because loopback belongs to the network namespace ([[35 - Container and Cloud Networking]]). The Kubernetes documentation describes a related trap: if the cluster DNS forwards to a file that points to the node's own stub, queries can go round in a loop. The fix is to point the kubelet's `--resolv-conf` at `/run/systemd/resolve/resolv.conf`.

## Worked examples

### Decode a query

> [!info] Illustrative
> The bytes were built offline with Python and checked with scapy's DNS decoder. Names and addresses are documentation values. Nothing was sent.

A stub asks for the A record of `www.example.com` and announces a UDP payload size of 1232 bytes. The DNS message is 44 bytes long.

```text
0000  2b 1d 01 00 00 01 00 00 00 00 00 01 03 77 77 77
0010  07 65 78 61 6d 70 6c 65 03 63 6f 6d 00 00 01 00
0020  01 00 00 29 04 d0 00 00 00 00 00 00
```

| Offset | Bytes | Meaning |
|---|---|---|
| 0 | `2b 1d` | ID 0x2b1d |
| 2 | `01 00` | Flags: only RD is set (0x0100). QR is 0, so this is a query |
| 4 | `00 01 00 00 00 00 00 01` | 1 question, 0 answers, 0 authority, 1 additional |
| 12 | `03 77 77 77` | Label of 3 bytes: `www` |
| 16 | `07 65 78 61 6d 70 6c 65` | Label of 7 bytes: `example` |
| 24 | `03 63 6f 6d` | Label of 3 bytes: `com` |
| 28 | `00` | Root, end of name |
| 29 | `00 01` | QTYPE 1, A |
| 31 | `00 01` | QCLASS 1, IN |
| 33 | `00` | OPT record: owner is the root |
| 34 | `00 29` | Type 41, OPT |
| 36 | `04 d0` | "Class" 0x04d0 = 1232, the UDP payload size |
| 38 | `00 00 00 00` | "TTL": extended RCODE 0, version 0, flags 0 (DO not set) |
| 42 | `00 00` | No options |

Sum: 12 (header) + 17 (name) + 4 (type and class) + 11 (OPT) = 44 bytes. On an IPv4 network this is a packet of 44 + 8 + 20 = 72 bytes.

### Decode a response with compression

> [!info] Illustrative
> Built the same way. `www.example.com` is an alias for `web.example.com`, which has the address 203.0.113.10.

```text
0000  2b 1d 81 80 00 01 00 02 00 00 00 01 03 77 77 77
0010  07 65 78 61 6d 70 6c 65 03 63 6f 6d 00 00 01 00
0020  01 c0 0c 00 05 00 01 00 00 0e 10 00 06 03 77 65
0030  62 c0 10 c0 2d 00 01 00 01 00 00 00 3c 00 04 cb
0040  00 71 0a 00 00 29 04 d0 00 00 00 00 00 00
```

The flags `81 80` are 1000 0001 1000 0000 in binary: QR, RD and RA are set, and the RCODE is 0. AA is 0, so this came from a cache or a recursive resolver and not from the owner. The counts say 1 question, 2 answers and 1 additional record.

| Offset | Bytes | Meaning |
|---|---|---|
| 33 | `c0 0c` | Pointer. 0xc00c - 0xc000 = 12, where the question name starts: `www.example.com` |
| 35 | `00 05 00 01` | Type CNAME, class IN |
| 39 | `00 00 0e 10` | TTL 3600 |
| 43 | `00 06` | 6 bytes of data |
| 45 | `03 77 65 62 c0 10` | Label `web`, then a pointer to offset 16: `example.com`. Together `web.example.com` |
| 51 | `c0 2d` | Pointer to offset 45: `web.example.com`, a pointer to a name that itself ends in a pointer |
| 53 | `00 01 00 01` | Type A, class IN |
| 57 | `00 00 00 3c` | TTL 60 |
| 61 | `00 04 cb 00 71 0a` | 4 bytes of data: 203.0.113.10 |
| 67 | 11 bytes | OPT record |

The message is 78 bytes. Without compression, the three compressed names would take 17 bytes each instead of 2, 6 and 2. That is 51 - 10 = 41 bytes more, or 119 in total.

Note the two TTLs. After 60 seconds the cache must ask for `web.example.com` again, but it may use the alias for an hour.

### How long does "not found" last?

> [!info] Illustrative
> The SOA values are invented. The rule is RFC 2308 sections 3 and 5.

A query for `nope.example.com` returns RCODE 3 and this record in the authority section:

```text
example.com.  3600 IN SOA ns1.example.com. hostmaster.example.com. (
                2026122401  ; serial
                7200        ; refresh
                900         ; retry
                1209600     ; expire
                300 )       ; minimum: the negative TTL
```

The negative lifetime is min(3600, 300) = 300 seconds. If the operator creates `nope.example.com` 10 seconds after this lookup, clients of this resolver still see NXDOMAIN for up to 290 seconds. Clients of other resolvers see the new name at once. That is why colleagues in different places report different results.

### Cold and warm lookups

> [!info] Illustrative
> Round-trip times are assumed: stub to resolver 1 ms, resolver to root 10 ms, to the `com` servers 20 ms, to the `example.com` servers 80 ms. Processing time and loss are ignored.

| Cache state at the resolver | Queries upstream | Time at the stub |
|---|---|---|
| Nothing cached | Root, com, example.com | 1 + 10 + 20 + 80 = 111 ms |
| `com` delegation cached | com, example.com | 1 + 20 + 80 = 101 ms |
| `example.com` delegation cached | example.com | 1 + 80 = 81 ms |
| Answer cached | None | 1 ms |

How often is the answer cached? Suppose clients of one resolver ask for a name at random moments, on average λ times per second, and the TTL is T seconds. Every miss starts a period of T seconds in which the λT following queries are hits. The hit ratio is λT / (1 + λT).

With one query every 10 seconds (λ = 0.1):

| TTL | λT | Hit ratio | Average time (1 ms hit, 81 ms miss) |
|---|---|---|---|
| 30 s | 3 | 75% | 21 ms |
| 300 s | 30 | 96.8% | 3.6 ms |
| 3600 s | 360 | 99.7% | 1.2 ms |

The step from 30 to 300 seconds is worth far more than the step from 300 to 3600. For popular names λ is large, and even a short TTL gives a high hit ratio. Short TTLs hurt rarely used names most.

### Will a signed answer fit?

> [!info] Illustrative
> Sizes are calculated from the record formats in RFC 4034, RFC 3110 (RSA keys) and RFC 6605 (ECDSA keys and signatures). The zone is `example.com`. The RSA keys have 2048 bits and exponent 65537.

An RRSIG record needs 12 bytes of record header with a compressed owner name, 18 bytes of fixed fields, 13 bytes for the signer name (which must not be compressed), and the signature.

- RSA-2048: 12 + 18 + 13 + 256 = 299 bytes
- ECDSA P-256: 12 + 18 + 13 + 64 = 107 bytes

A DNSKEY record needs 12 bytes of record header, 4 bytes of fixed fields and the key.

- RSA-2048: 12 + 4 + (1 + 3 + 256) = 276 bytes
- ECDSA P-256: 12 + 4 + 64 = 80 bytes

A response with the zone's keys has 12 (header) + 17 (question) + 11 (OPT) = 40 bytes of fixed cost.

| Response | RSA-2048 | ECDSA P-256 |
|---|---|---|
| Two keys, one signature | 40 + 2 x 276 + 299 = 891 | 40 + 2 x 80 + 107 = 307 |
| During a key change: three keys, two signatures | 40 + 3 x 276 + 2 x 299 = **1466** | 40 + 3 x 80 + 2 x 107 = 494 |

The RSA zone fits within 1232 bytes on normal days. During the key change it exceeds 1232 and also 1400, so validating resolvers get TC=1 and need TCP. If a firewall blocks TCP port 53, the zone fails on the day of the key change, and only then.

The same numbers show the amplification risk. The query for these keys is 40 bytes long. The normal RSA response is 891 / 40, about 22 times larger. The ECDSA response is about 8 times larger.

### Guessing a forged answer

> [!info] Illustrative
> The formula and the typical values are from RFC 5452 sections 7 and 8: one outstanding query, 2.5 name servers per zone, a window of 0.1 s, and an attacker who sends 7000 packets per second.

The chance per window is P = (D x R x W) / (N x P_ports x I), where D is the number of identical outstanding queries, R the packet rate, W the window, N the number of servers, P_ports the number of possible source ports and I the number of IDs.

- Fixed source port: 7000 x 0.1 / (2.5 x 1 x 65,536) = 0.0043 per window. With a TTL of 3600 s there are 24 windows a day, so the chance per day is 1 - (1 - 0.0043)^24, about 10%.
- 64,000 random source ports: the chance per window falls to 6.7 x 10^-8, and per day to 1.6 x 10^-6.

The attacker can also ask for many different names that are not cached and open a new window each time. Section 8.1 of the RFC gives the effect: with one port the attacker reaches 50% within 7 seconds, and with 64,000 ports within about 116 hours. More entropy delays this attack. Only cookies, encryption or signatures end it.

### How long can a glibc lookup hang?

> [!info] Illustrative
> Calculated from `send_dg()` and the retry loop in glibc 2.44 `resolv/res_send.c`. All servers are silent, and defaults are used.

The wait for server number n (counting from 0) is `(timeout << n)`. For every server but the first it is divided by the number of servers, with integer division. The whole list is tried twice.

| Servers configured | Waits in one round | Two rounds |
|---|---|---|
| 1 | 5 | 10 s |
| 2 | 5, 10/2 = 5 | 20 s |
| 3 | 5, 10/3 = 3, 20/3 = 6 | 28 s |

This is the cost per name tried. A search list can multiply it. With only the first of several servers silent, each lookup takes at least 5 seconds. A host that is up but runs no DNS server fails faster, if its ICMP Port Unreachable message gets back to the client. Most applications give up before 28 seconds, so users see "connection timeout" and nobody suspects DNS. With `options timeout:1 attempts:2`, the three-server case shrinks: the waits are 1, 2/3 = 0 raised to 1, and 4/3 = 1, so 6 seconds in total.

### What ndots:5 costs

> [!info] Illustrative
> Uses the default Pod configuration from the Kubernetes documentation (three cluster search domains, `ndots:5`) for a Pod in the namespace `test`, and the glibc search order.

The application looks up `api.example.com`. The name has 2 dots, fewer than 5, so the search list goes first:

1. `api.example.com.test.svc.cluster.local` gives NXDOMAIN
2. `api.example.com.svc.cluster.local` gives NXDOMAIN
3. `api.example.com.cluster.local` gives NXDOMAIN
4. `api.example.com` gives the answer

Each step sends an A and an AAAA query, so 4 x 2 = 8 queries instead of 2. Three of the four round trips are wasted. Writing `api.example.com.` with a trailing dot, or lowering `ndots` for the Pod, brings it back to 2. The names in steps 1 to 3 usually go no further than the cluster's own DNS.

### Decode an HTTPS record

> [!info] Illustrative
> Built offline from the wire format in RFC 9460 section 2.2 for `HTTPS 1 . alpn=h3,h2 ipv4hint=203.0.113.10`.

```text
00 01 00 00 01 00 06 02 68 33 02 68 32 00 04 00
04 cb 00 71 0a
```

| Bytes | Meaning |
|---|---|
| `00 01` | SvcPriority 1, so ServiceMode |
| `00` | TargetName `.`, the owner name itself |
| `00 01 00 06` | Key 1 (`alpn`), 6 bytes |
| `02 68 33 02 68 32` | `h3` and `h2`, each with a one-byte length |
| `00 04 00 04` | Key 4 (`ipv4hint`), 4 bytes |
| `cb 00 71 0a` | 203.0.113.10 |

These 21 bytes let a client open an HTTP/3 connection as its first action. Keys must appear in increasing order, so a duplicate key is easy to detect while reading.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| **Delegate authority together with the namespace.** Each owner runs a part, and the parent stores only a pointer | No central database to scale, but the same fact lives in two places and can disagree | RFC 1034 section 2.2 rejects a complete central copy. RFC 9199 section 3.6 shows parent and child TTLs both in use. The DELEG draft (draft-ietf-deleg-12, October 2026, a draft and not a standard) wants to remove the second source of truth |
| **Let the owner of the data set the lifetime, and let caches shorten it only** | Very high scale without any invalidation traffic. In return, there is no recall of a wrong answer | RFC 1034 section 2.2. RFC 8767 had to loosen the rule so that an outage at the source does not take everyone down |
| **Specify caching of "no" and of "failed", not just of "yes"** | More rules, and new data can seem to be missing for a while | RFC 2308 came 11 years after RFC 1035, and RFC 9520 another 25 years later, to stop retry storms |
| **Leave an extension point in the first version, with a rule for unknown values** | A few bytes in every message | DNS had 3 spare header bits and no version. EDNS had to abuse a resource record, and it took a second meaning of CLASS and TTL to do it (RFC 6891) |
| **Let the receiver learn whether an extension worked** | One more element in the response | RFC 10029 uses a different option code in the response, because some middleboxes echo unknown options and make support look real |
| **Never define a count or list without saying what it means for errors** | Less apparent flexibility | QDCOUNT allowed several questions while the header has one RCODE. It was unusable for decades and was limited to one by RFC 9619 |
| **Do not use pointers inside a message, or restrict them hard** | Larger messages. Compression saved 41 of 119 bytes in the example above | RFC 3597 had to forbid compression in new types. RFC 9267 lists the bugs. HTTP/2 and HTTP/3 moved to dedicated header compression with explicit limits |
| **Treat the size of a UDP answer as part of the design** | You need a second transport or a paging method | 512 bytes, then 4096, then 1232 to 1400: every step was a reaction to loss or attacks (RFC 6891, RFC 9715) |
| **Make the fallback transport mandatory from the first day** | More code for every implementer | RFC 1123 said only that TCP SHOULD be supported. Networks learned to block it, and RFC 7766 and RFC 9210 spent years repairing that |
| **Prove the client's address before sending large answers** | A round trip or a cookie | Open DNS servers became amplifiers. Cookies (RFC 7873) prove the address without server state. DNS over QUIC inherits a limit of 3 times (RFC 9250 section 5.3) |
| **Put enough unpredictable bits in a request identifier** | A few bytes per message | A 16-bit ID was too small, and source ports had to be used as extra entropy (RFC 5452 section 9.2). 64 bits or more would have made blind guessing pointless |
| **Decide whether you secure the object or the channel** | Signed objects survive untrusted caches, but are large and visible. Secured channels hide content, but you must trust the other end | DNSSEC signs data, DoT, DoH and DoQ protect hops. Neither replaces the other (RFC 4033 section 12, RFC 9250) |
| **Count the adoption steps of a security feature** | Simpler and weaker may be worth more than strong and unused | DNSSEC needs the zone, the parent and the validator to act. RFC 9364 reports fewer than 10% of website domains signed. DoH needed only a client and a resolver |
| **Give clients the connection parameters together with the address** | One more record, and a security analysis of what an unauthenticated source may say | SVCB carries protocol, port and ECH keys. RFC 9460 section 9.2.2 excludes any parameter that is unsafe to accept over an untrusted channel |

If you design a new protocol, DNS concerns you in two ways. First, **you will probably use it for discovery**. Define an SVCB mapping for your protocol instead of inventing a TXT format: you get ports, protocol versions, address hints, priorities and an extension mechanism with "ignore" and "mandatory" semantics. Register an underscore name for it (RFC 8552), and register an ALPN identifier ([[26 - TLS 1.3, Certificates and DTLS]]). Authenticate the endpoint against the **original** name.

Second, **DNS is the best-documented long experiment in keeping a protocol alive**. The message format of 1987 still works. The things that aged badly are those that were left implicit: sizes, retries, error meanings and unknown values.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A new name does not resolve for some people | NXDOMAIN was cached before the record existed | Wait for the negative TTL or flush the cache. Create records before testing them. Keep SOA MINIMUM at minutes |
| Old address still used after a change | TTL not yet expired, stale answers served (RFC 8767), or an application that never resolves again | Lower the TTL one old-TTL period before the change. Keep the old endpoint running. Fix the application |
| SERVFAIL from one resolver, correct answer from another | DNSSEC validation fails: expired signatures, or a DS record that matches no key | Compare with checking disabled (`dig +cd`). Repair the signatures or the DS record at the parent |
| Large answers time out, small ones work | Fragments dropped, or TCP port 53 blocked after TC=1 | Limit the UDP size to 1232 or 1400, and allow TCP port 53 in both directions |
| Every lookup takes about 5 seconds longer | The first server in `resolv.conf` does not answer. glibc tries it first every time | Remove the dead server, lower `timeout:`, or run a local caching resolver |
| Lookups sometimes take exactly 5 seconds | One of the two parallel queries (A and AAAA) from the same port got no answer. The glibc source blames broken servers and firewall settings | Fix the device on the path. As a workaround use `options single-request-reopen` or `use-vc`, or a node-local cache |
| Works with `dig`, fails in the application | The application uses `/etc/hosts`, `nsswitch.conf`, a search list or its own resolver | Test with `getent ahosts`, then find out which resolver the program uses |
| Many NXDOMAIN answers for names with cluster suffixes | `ndots:5` and a search list | Use a trailing dot, or a lower `ndots` for that workload |
| An internal name resolves only sometimes | Internal and public servers mixed in one server list | Use servers that give the same answers, or route by domain with systemd-resolved |
| Queries circulate and cluster DNS crashes or times out | It forwards to a file that points to the local stub | Point the kubelet's `--resolv-conf` at the file with the real upstream servers |
| Names under `.local` do not resolve | systemd-resolved sends them to multicast DNS | Use another internal domain, or configure `local` as a domain on the link |
| Failure in old Alpine-based images for large answers only | musl did not fall back to TCP in Alpine 3.17 and earlier, according to the Kubernetes documentation | Use Alpine 3.18 or later |
| Zone vanishes entirely | Domain registration expired, or all name servers depend on the zone that is down | Monitor registration dates. Spread name servers over networks and operators |
| Name resolves only over IPv4 or only over IPv6 networks | Name servers reachable over one address family only | Follow RFC 10001: two servers per family |

## Debugging

Work from the application toward the authority, and ask the same question at every step.

| Step | Command | What it tells you |
|---|---|---|
| 1. What does the application see? | `getent ahosts www.example.com` | The full path through `nsswitch.conf` |
| 2. Which resolver is configured? | `cat /etc/resolv.conf`, `resolvectl status` | Servers, search domains, per-link routing |
| 3. What does the local stub say? | `resolvectl query www.example.com` | The answer, the link it came from, and whether it was authenticated |
| 4. What does the recursive resolver say? | `dig @192.0.2.53 www.example.com` | RCODE, flags, remaining TTL |
| 5. What does the authority say? | `dig +norecurse @ns1.example.com www.example.com` | The real data, with AA set |
| 6. Is the delegation right? | `dig +trace www.example.com` | Each referral from the root, asked from your machine and not from your resolver |
| 7. Is it DNSSEC? | `dig +cd` compared with a normal `dig`, or `delv www.example.com` | An answer with `+cd` and SERVFAIL without it means that validation failed |
| 8. Is it size or transport? | `dig +tcp`, `dig +bufsize=1232 +dnssec`, `dig +ignore` | Whether TCP works, and whether the TC flag appears |

Reading the output of `dig`:

- **`aa`** in the flags means that you are talking to the authority. Without it, the TTL is what remains in a cache. Repeat the query: a TTL that counts down proves caching, and one that jumps between values suggests several caches behind one address.
- **`ra` missing** means that this server will not do recursion for you.
- **`ad`** means that the resolver claims successful validation.
- **NOERROR with zero answers** is NODATA, not "name does not exist". Check the type you asked for.
- **An SOA in the authority section** tells you how long the negative answer will be cached.
- **A status of REFUSED** usually means that you asked the wrong server. A timeout usually means a network or firewall problem.

For systemd-resolved, `resolvectl statistics` shows cache hits and validation results, `resolvectl show-cache` lists the cache, `resolvectl monitor` follows local queries live, and `resolvectl flush-caches` empties it. The capture filter `port 53` shows classic DNS on UDP and TCP. Use `port 853` to see whether DoT or DoQ is in use. Contents are readable only for the classic form ([[36 - Measuring and Debugging Networks]]).

What to monitor on a resolver: SERVFAIL rate, latency of cache misses, share of truncated answers, TCP failures and cache hit ratio. On an authoritative zone: reachability of each name server over both address families and both transports, equal serial numbers on all servers, and days left on signatures.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Missing DNSSEC data | The absence of DNSSEC data in a response MUST NOT by itself be taken as a sign that none exists (RFC 4035, section 5) | systemd v263 defaults to `DNSSEC=allow-downgrade` (`meson_options.txt`). Its manual page says this mode is vulnerable to downgrade attacks | Set `DNSSEC=yes` if you rely on validation and your servers support it, or validate elsewhere |
| Waiting for A and AAAA | Clients SHOULD NOT wait for both families before connecting (RFC 8305, section 3) | glibc 2.44 sends both in parallel, A first, but `getaddrinfo()` returns when both are finished or have timed out (`resolv/res_send.c`) | A lost AAAA answer delays IPv4 connections too. Applications that need speed use two lookups or an asynchronous resolver library |
| TTL with the top bit set | Treat it as a large positive value and cap it (RFC 8767, section 4, which updates RFC 2181) | systemd v263 treats it as 0, the older rule of RFC 2181 section 8 (`src/shared/dns-packet.c`) | Harmless in practice. Do not publish TTLs above 2,147,483,647 |
| Default UDP size | 1400 recommended, smaller allowed (RFC 9715, Informational). RFC 6891 section 6.2.5 suggests 4096 as a starting point | glibc announces 1200, and only if `edns0` is set. systemd-resolved, BIND 9, Knot and Unbound use 1232 | Follow the newer, more specific RFC 9715. Expect truncation above 1232 bytes |
| Avoiding fragments | UDP responders should configure systems to prevent fragmentation of replies (RFC 9715, R2) | BIND 9, Knot, PowerDNS and Unbound disable path MTU discovery on Linux instead, because forged ICMP messages are the greater risk (RFC 9715, Appendix C). systemd-resolved does the same (`resolved-manager.c`) | The size limit, not the DF bit, is what prevents fragments |
| Meaning of SOA MINIMUM | RFC 1035 section 3.3.13 calls it the lower bound for all TTLs in the zone | RFC 2308 redefines it as the TTL for negative answers, and implementations follow that | Two standards disagree. RFC 2308 is newer and wins |

## Checklist

- [ ] TTLs are chosen on purpose: hours for stable records, minutes only where records really need to move.
- [ ] SOA MINIMUM is set to a value you can live with after a premature lookup.
- [ ] Before a planned change, the TTL is lowered at least one old TTL in advance.
- [ ] The zone has name servers in different networks, at least two per address family, all reachable over UDP **and** TCP.
- [ ] Glue records and parent NS records match the child's data.
- [ ] UDP responses are limited to 1232 or 1400 bytes, and firewalls pass TCP port 53.
- [ ] Recursion is offered to your own clients only.
- [ ] Signed zones have monitoring for signature expiry and a tested key-change procedure.
- [ ] Hosts have a local caching resolver, or timeouts short enough that one dead server does not stall applications.
- [ ] All servers in one `resolv.conf` give the same answers.
- [ ] Applications resolve names again after a connection failure and do not keep an address forever.
- [ ] External names in container workloads do not run through the whole search list on hot paths.
- [ ] If your protocol needs discovery, SVCB was considered before inventing a TXT convention.

## Try it yourself

1. **Watch a cache.** Query a name twice through your normal resolver with `dig`, then once more directly at an authoritative server. Observe the TTL, the `aa` flag and the query time, and explain each difference.
2. **Catch a negative answer.** Look up a random name in a domain you know. Find the record that sets the negative TTL and predict when the cached answer will disappear.
3. **Force truncation.** Ask for the DNSKEY records of a signed zone with DNSSEC data and a UDP size of 512 bytes. Observe the first response and what `dig` does next, then repeat with `+ignore`.
4. **Measure a dead server.** In a network namespace with its own `resolv.conf`, put a silent address first and a working one second. Compare the time of repeated lookups with different `timeout` and `rotate` settings.

## Sources

Core protocol:

- RFC 1034, Domain Names - Concepts and Facilities; RFC 1035, Domain Names - Implementation and Specification (with verified errata, read 2026-12-24)
- RFC 1123, Requirements for Internet Hosts - Application and Support; RFC 2181, Clarifications to the DNS Specification; RFC 4343, on case insensitivity; RFC 4592, on wildcards; RFC 6672, DNAME Redirection; RFC 3597, Handling of Unknown DNS Resource Record Types
- RFC 9499, DNS Terminology; RFC 9619, In the DNS, QDCOUNT Is (Usually) One; RFC 10029, DNS Multiple QTYPEs; RFC 8482, on QTYPE=ANY; RFC 6761, Special-Use Domain Names; RFC 6762, Multicast DNS; RFC 5890, IDNA Definitions
- RFC 9471, DNS Glue Requirements in Referral Responses; RFC 9609, Initializing a DNS Resolver with Priming Queries; RFC 9156, DNS Query Name Minimisation; RFC 10001, on DNS transport in mixed IPv4 and IPv6 environments; RFC 9199, Considerations for Large Authoritative DNS Server Operators
- RFC 1995, IXFR; RFC 1996, NOTIFY; RFC 5936, AXFR; RFC 8945, TSIG; RFC 9103, Zone Transfer over TLS
- RFC 3596, AAAA; RFC 2782, SRV; RFC 8659, CAA; RFC 8552, on underscored names; RFC 9267, Common Implementation Anti-Patterns Related to DNS Resource Record Processing

Caching:

- RFC 2308, Negative Caching of DNS Queries; RFC 8020, NXDOMAIN: There Really Is Nothing Underneath; RFC 8767, Serving Stale Data to Improve DNS Resiliency; RFC 9520, Negative Caching of DNS Resolution Failures; RFC 8198, Aggressive Use of DNSSEC-Validated Cache

Transport and spoofing:

- RFC 6891, EDNS(0); RFC 7766, DNS Transport over TCP - Implementation Requirements; RFC 9210, DNS Transport over TCP - Operational Requirements; RFC 9715, IP Fragmentation Avoidance in DNS over UDP; RFC 7828, edns-tcp-keepalive
- RFC 5452, Measures for Making DNS More Resilient against Forged Answers; RFC 7873, DNS Cookies; RFC 9018, Interoperable DNS Server Cookies; RFC 5358, on reflector attacks; RFC 8914, Extended DNS Errors; RFC 7871, Client Subnet in DNS Queries
- RFC 8305, Happy Eyeballs Version 2; RFC 6724, Default Address Selection for IPv6

DNSSEC and privacy:

- RFC 4033, RFC 4034 and RFC 4035 (the DNSSEC core); RFC 5155, NSEC3; RFC 9276, Guidance for NSEC3 Parameter Settings; RFC 9364, DNS Security Extensions; RFC 9824, Compact Denial of Existence; RFC 9904, on algorithm recommendations; RFC 9905, on SHA-1; RFC 3110 and RFC 6605, on RSA and ECDSA in DNSSEC
- RFC 7858, DNS over TLS; RFC 8310, Usage Profiles; RFC 8484, DNS Queries over HTTPS; RFC 9250, DNS over Dedicated QUIC Connections; RFC 7830 and RFC 8467, on padding; RFC 9230, Oblivious DoH; RFC 9539, on encrypted recursive-to-authoritative DNS; RFC 9462, Discovery of Designated Resolvers; RFC 9463, Discovery of Network-designated Resolvers

Service bindings:

- RFC 9460, SVCB and HTTPS Resource Records; RFC 9461, Service Binding Mapping for DNS Servers; RFC 9848, Bootstrapping TLS Encrypted ClientHello with DNS Service Bindings
- draft-ietf-deleg-12, Extensible Delegation for DNS (5 October 2026, an Internet-Draft and not a standard)

Registries and documentation:

- IANA, Domain Name System (DNS) Parameters, updated 2026-12-07; DNS Service Bindings (SVCB), updated 2026-12-03; DNS Security Algorithm Numbers; root zone trust anchor file `root-anchors.xml`. All read 2026-12-24
- Kubernetes documentation, "DNS for Services and Pods" and "Debugging DNS Resolution", read 2026-12-24
- Linux man-pages 6.9.1: resolv.conf(5), nsswitch.conf(5); BIND 9.20 dig(1) and delv(1)

Implementations:

- glibc, tag `glibc-2.44`: `resolv/res_send.c`, `resolv/res_query.c`, `resolv/res_mkquery.c`, `resolv/res_init.c`, `resolv/resolv.h`, `resolv/resolv-internal.h`
- The GitHub repository `systemd/systemd` at tag v263: `man/systemd-resolved.service.xml`, `man/resolved.conf.xml`, `man/nss-resolve.xml`, `src/resolve/resolved-dns-cache.c`, `src/resolve/resolved-dns-transaction.c`, `src/resolve/resolved-manager.c`, `src/shared/dns-packet.h`, `src/shared/dns-packet.c`, `meson_options.txt`

## Self-check questions

1. A resolver returns NOERROR with an empty answer section. What does that mean, and how does it differ from NXDOMAIN in a cache?
2. You changed a record with a TTL of 3600. Half an hour later some users still reach the old address. Is anything broken? When can you switch off the old server?
3. Why can an attacker who sees none of your traffic poison a resolver, and which three mechanisms make it harder or impossible?
4. A signed zone works for months and fails for many users during a key change. The firewall allows UDP port 53 only. Explain.
5. Your laptop uses DNS over TLS to a public resolver. Who can still see or change the names and addresses you receive?
6. Why must a client check the certificate against the original name and not against the TargetName of an HTTPS record?
7. A Pod looks up `api.example.com` and the cluster DNS sees eight queries. Where do they come from?
8. Three name servers are configured and the first one is dead. Why does every glibc lookup take 5 extra seconds, and why does systemd-resolved behave differently?

> [!success]- Answers
> 1. The name exists but has no record of this type (NODATA). It is cached for that name and type only. NXDOMAIN is cached for the name with every type, and nothing below the name exists either.
> 2. No. Caches may hold the old record for the full TTL. After one hour, well-behaved caches have dropped it, but stale-serving resolvers, caches that extend TTLs and applications that never resolve again may still use the old address. Switch it off when its traffic has stopped.
> 3. UDP has no handshake, so a forged response only has to match the addresses, port, ID and question and arrive first. Random source ports and IDs make guessing harder, cookies add at least 64 bits, and DNSSEC validation or an encrypted transport makes a forged answer useless.
> 4. During the change, the key set contains extra keys and signatures and no longer fits in the UDP size limit. The server sets TC=1, the resolver retries over TCP, and the firewall drops it.
> 5. The resolver operator sees everything and could change it. The path from the resolver to the authoritative servers is usually clear text. DNSSEC validation protects the data against change, but not against being seen.
> 6. DNS answers may be forged. The record may decide where to connect. If it could also decide which name to authenticate, an attacker could redirect you to a server with a valid certificate for the attacker's own name.
> 7. The name has fewer than 5 dots, so three search domains are tried before the name itself. That is four names, each with an A and an AAAA query.
> 8. glibc keeps no memory of server health between lookups and always starts with the first server. systemd-resolved is a long-running service. It switches after a failure and stays with the server that works.

**Next:** [[28 - DHCP, NTP and PTP]]
