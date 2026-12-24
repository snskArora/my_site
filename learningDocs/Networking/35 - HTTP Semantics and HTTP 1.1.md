#networking #l7

# HTTP Semantics and HTTP 1.1

> [!abstract] What you will learn
> - Why HTTP is specified as one set of meanings with several wire formats, and what that split buys.
> - What methods, status codes and fields promise, and why "safe" and "idempotent" matter more to machines than to people.
> - How content negotiation, conditional requests and range requests work, and the validators they share.
> - How a cache decides whether it may store, reuse or must revalidate a response, with the age arithmetic.
> - How an HTTP/1.1 receiver finds the end of a message, rule by rule, including chunked transfer decoded byte by byte.
> - What persistent connections and pipelining fixed, what they could not fix, and why a missing request identifier was so costly.
> - Why two correct-looking parsers that disagree about one length create request smuggling, and how standards and servers now respond.
> - How proxies, `CONNECT`, `Upgrade` and cookies fit in, and what each teaches a protocol designer.

## Summary

HTTP (Hypertext Transfer Protocol) is a request and response protocol. A client names a resource, states what it wants done with a method, and adds metadata in fields. A server answers with a status code, more fields and usually some content. RFC 9110 calls HTTP a family of "stateless, application-level, request/response protocols" that share a generic interface (section 1.1). Stateless means each request can be understood on its own.

Since June 2022 the standard is split into parts:

| Document | Covers | Status |
|---|---|---|
| RFC 9110, HTTP Semantics (STD 97) | Meaning: methods, status codes, fields, negotiation, conditions, ranges. Shared by every version. | Internet Standard |
| RFC 9111, HTTP Caching (STD 98) | When responses may be stored and reused. Shared by every version. | Internet Standard |
| RFC 9112, HTTP/1.1 (STD 99) | One wire format: text lines over a reliable byte stream. Updated by RFC 9931 (2026). | Internet Standard |
| RFC 9113 and RFC 9114 | The HTTP/2 and HTTP/3 wire formats, covered in [[36 - HTTP 2 and HTTP 3]]. | Proposed Standards |

RFC 2616 and RFC 7230 to 7235 are history. They have been replaced.

The two halves of this file teach opposite lessons. The semantics are among the most successful designs on the internet: they survived a complete change of wire format, twice. The HTTP/1.1 wire format is simple to read and hard to parse safely. It has several ways to say where a message ends, so two programs can disagree about it, and it has no request identifier, so responses must come back in order. Most of what HTTP/2 and HTTP/3 changed is a repair of those two facts.

## Semantics: the part every version shares

### Resources, representations and messages

A **resource** is whatever a URI (Uniform Resource Identifier, a name such as `https://www.example.com/report`) identifies. The protocol never moves a resource. It moves a **representation**: bytes plus metadata that reflect a state of the resource (RFC 9110, section 3.2). One resource can have many representations, such as JSON and HTML, or compressed and plain.

A **message** has four abstract parts (RFC 9110, section 6):

| Part | Request | Response |
|---|---|---|
| Control data | Method, target, version | Status code, version |
| Header section | Fields sent before the content | Fields sent before the content |
| Content | Optional bytes | Optional bytes |
| Trailer section | Optional fields sent after the content | Optional fields sent after the content |

How those parts are written on the wire is the version's business. HTTP/1.1 writes them as text lines. HTTP/2 and HTTP/3 write them as binary frames. An application normally cannot tell the difference, and that is the point.

### Methods and their promises

The method says what the client wants. Two properties let software act without understanding the application:

- **Safe**: the client asks for no state change (RFC 9110, section 9.2.1). Crawlers and prefetchers rely on this.
- **Idempotent**: sending the same request several times has the same intended effect as sending it once (section 9.2.2). Retry logic relies on this.

| Method | Safe | Idempotent | Purpose |
|---|---|---|---|
| `GET` | yes | yes | Fetch a current representation |
| `HEAD` | yes | yes | Same as `GET`, without the content |
| `OPTIONS` | yes | yes | Ask about communication options |
| `TRACE` | yes | yes | Echo the request back for diagnosis |
| `QUERY` | yes | yes | Send a query as content (RFC 10008, June 2026) |
| `PUT` | no | yes | Create or replace the target's state with this content |
| `DELETE` | no | yes | Remove the association between the target and its function |
| `POST` | no | no | Process this content in the resource's own way |
| `PATCH` | no | no | Apply a partial change (RFC 5789) |
| `CONNECT` | no | no | Open a tunnel to a host and port |

The values are those in the IANA HTTP Method Registry, read 2026-12-24. IANA is the body that keeps the lists of assigned protocol values.

These are promises about what was *requested*. A server may still write a log line for a `GET`. A second `DELETE` may return a different status code than the first. The intended effect is what must match.

The rules for retries follow directly. A client should not automatically retry a non-idempotent request unless it has another way to know that a retry is harmless, or that the first attempt was never applied. A proxy must not do it at all (section 9.2.2). `POST` therefore has an awkward gap: if the connection dies before the response, the client does not know what happened. Many APIs fill the gap with an `Idempotency-Key` request field. That is still an Internet-Draft (`draft-ietf-httpapi-idempotency-key-header-09`), not a standard, although Go's HTTP client already treats a request that carries it as safe to replay.

`QUERY` closes an older gap. Large or structured queries do not fit well in a URI, so people used `POST`, which hides from every intermediary the fact that the operation only reads. `QUERY` carries content like `POST` but is declared safe and idempotent, so it may be retried and cached. The cache key must then include the request content (RFC 10008, section 2.7).

> [!warning]
> Do not send content in a `GET`. The content has no defined meaning, and some implementations reject the request and close the connection because it looks like a smuggling attempt (RFC 9110, section 9.3.1). Use `QUERY` where both ends support it, otherwise `POST`.

### Status codes

A status code is a three-digit number from 100 to 599. The first digit is the class, and a client must understand the class even when it does not know the code. An unknown 471 is handled as a 400 (RFC 9110, section 15). This one rule lets new codes be added without breaking old clients.

| Class | Meaning | Codes worth knowing precisely |
|---|---|---|
| 1xx | Interim. Zero or more may come before the final response. | 100 Continue, 101 Switching Protocols, 103 Early Hints (RFC 8297) |
| 2xx | Success | 200, 201 with `Location`, 204 with no content, 206 Partial Content |
| 3xx | More action needed | 301 and 302 allow a client to turn `POST` into `GET`. 307 and 308 do not. 303 means "fetch the result over there with `GET`". 304 means "your copy is still good". |
| 4xx | The client's request is at fault | 412 Precondition Failed, 421 Misdirected Request, 425 Too Early (RFC 8470), 428 and 429 (RFC 6585) |
| 5xx | The server failed on a request that seemed valid | 502, 503 and 504 usually come from an intermediary, not from the application |

There is always exactly one final response per request. The interim ones are easy to forget. A client must be able to parse any number of 1xx responses before the final one, even if it never asked for them (section 15.2).

### Fields

A field is a name and a value. Names are case-insensitive. Fields are HTTP's main extension point, and four rules make them work:

1. **Unknown fields are passed on and ignored.** A proxy must forward fields it does not recognise, and other recipients should ignore them (RFC 9110, section 5.1). New fields can therefore be deployed one endpoint at a time.
2. **Repeated names form a list.** Two lines `Example: a` and `Example: b` mean the same as `Example: a, b` (section 5.2). So a field with a single value that may contain a comma is a design mistake. `Location` is the RFC's own example of what not to copy (section 16.3.2.2). `Set-Cookie` breaks the rule and must be handled as a special case (section 5.3).
3. **Order matters only within one name.** Lines with different names may arrive in any order.
4. **Some fields belong to one connection only.** They must be named in `Connection` and removed by the next intermediary (section 7.6.1). See the section on intermediaries below.

Older fields each have their own grammar, so each needs its own parser. New fields should use **Structured Fields** (RFC 9651, which replaces RFC 8941): a small shared set of types, such as items, lists and dictionaries, with one exact parsing algorithm. If parsing fails, the whole field fails. The strictness is deliberate, because a parser that tries to help creates pressure on others to help in slightly different ways (RFC 9651, section 1.1).

**Trailer fields** come after the content. They suit values known only at the end, such as a digest. They are unreliable in practice: intermediaries may drop them, so a server should not put anything there that the client must receive (RFC 9110, section 6.5.1).

### Which server is meant: the target and Host

A client starts from a full URI, but HTTP/1.1 sends most of it in pieces. The path and query go in the request line and the host goes in the `Host` field. This is what allows thousands of sites to share one address. HTTP/2 and HTTP/3 carry the same information in a pseudo-header field called `:authority`.

`Host` is an application-level routing field, so it is also an attack target. A server must answer 400 to an HTTP/1.1 request that has no `Host`, more than one `Host` line, or an invalid value (RFC 9112, section 3.2). If a server gets a request for a name it does not serve on that connection, it can answer 421 (Misdirected Request), and the client may retry on another connection even for a non-idempotent method (RFC 9110, section 15.5.20).

## Content negotiation

One URI can have several representations. In **proactive negotiation** the client states its preferences and the server picks:

```text
GET /report HTTP/1.1
Host: www.example.com
Accept: application/json, text/html;q=0.5
Accept-Encoding: zstd, gzip;q=0.8
Accept-Language: en
```

The `q` value is a weight from 0 to 1 with at most three decimals. The default is 1, and 0 means "not acceptable" (RFC 9110, section 12.4.2). The response says what was chosen with `Content-Type`, `Content-Encoding` and `Content-Language`.

The server must also tell caches which request fields influenced the choice, using `Vary: Accept-Encoding`. Without it, a cache can hand a compressed body to a client that cannot read it.

The RFC is frank about the costs of this pattern (section 12.1). The server can only guess what is best, sending preferences in every request wastes bytes and helps to fingerprint users, and it lowers the reuse of cached responses. The alternative is **reactive negotiation**: the server lists the options and the client chooses, at the price of a second request.

> [!info] Two kinds of compression
> `Content-Encoding` is a property of the representation. The compressed bytes *are* the representation, with their own entity tag, and they stay compressed end to end. `Transfer-Encoding` is a property of one message on one connection, and any intermediary may remove it. In practice compression is almost always `Content-Encoding`.

## Conditional requests

A conditional request says "do this only if the state is what I think it is". It relies on a **validator**, a value that identifies a version of the representation:

- `ETag` is an opaque string chosen by the server, such as `"v3"`.
- `Last-Modified` is a date with a resolution of one second.

A **strong** validator changes whenever the bytes change. A **weak** one, written `W/"v3"`, may stay the same for versions that are good enough substitutes. Weak validators may be used to refresh a cache. They must not be used where exact bytes matter, such as joining two partial downloads (RFC 9110, section 8.8.1).

| Field | Question asked | If the answer is no | Typical use |
|---|---|---|---|
| `If-None-Match` | Has it changed from the versions I hold? | 304 for `GET` and `HEAD`, 412 for others | Cache revalidation. With `*`: create only if nothing exists. |
| `If-Modified-Since` | Has it changed since this date? | 304 | Fallback when there is no entity tag |
| `If-Match` | Is it still the version I read? | 412 | Preventing lost updates |
| `If-Unmodified-Since` | Same, by date | 412 | Fallback |
| `If-Range` | Is my partial copy still valid? | The range is ignored and the full 200 is sent | Resuming a download |

The evaluation order is fixed: `If-Match`, then `If-Unmodified-Since`, then `If-None-Match`, then `If-Modified-Since`, then `If-Range` (section 13.2.2). When both an entity tag condition and the matching date condition are present, the date is ignored.

The **lost update** problem shows why this is more than a cache feature. Two clients read version 3. Both edit it. Both send `PUT`. Without a condition, the second silently erases the first. With `If-Match: "v3"`, the second gets 412 and must read again. This is optimistic concurrency control, built from one header field and no server-side lock.

```mermaid
sequenceDiagram
    participant A as Client A
    participant S as Server
    participant B as Client B
    A->>S: "GET /doc"
    S-->>A: "200, ETag v3"
    B->>S: "GET /doc"
    S-->>B: "200, ETag v3"
    A->>S: "PUT /doc, If-Match v3"
    S-->>A: "204, ETag v4"
    B->>S: "PUT /doc, If-Match v3"
    S-->>B: "412 Precondition Failed"
    Note over B: "Must read v4 and merge"
```

## Range requests

A client can ask for part of a representation. `Range: bytes=0-499` means the first 500 bytes, because both ends are inclusive. `bytes=9500-` means from byte 9500 to the end, and `bytes=-500` means the last 500 bytes (RFC 9110, section 14.1.2).

The server answers 206 with `Content-Range: bytes 0-499/10000`. If nothing requested can be satisfied, it answers 416. A server may also ignore `Range` entirely and send a normal 200.

That last rule is the interesting one. Range support is optional, and a server that has never heard of it simply ignores the field. The result is still correct, only larger. The 206 code exists so that an old cache cannot mistake a part for the whole (section 14).

> [!warning]
> Many small or overlapping ranges are cheap to ask for and expensive to serve. The RFC tells servers to ignore, merge or reject such sets, for example more than two overlapping ranges (section 17.15). Any feature where a short request causes a lot of work needs such a limit.

## Caching

Caching is optional, but reuse is the default when nothing forbids it (RFC 9111, section 2). A **private** cache serves one user, such as a browser. A **shared** cache serves many, such as a CDN (content delivery network).

A cache answers three questions in order.

**1. May I store this?** The main conditions are (section 3):

- The method and the final status code are understood.
- There is no `no-store` directive.
- For a shared cache: the response is not `private`, and the request had no `Authorization` field, unless the response explicitly allows it with `public`, `s-maxage` or `must-revalidate`.
- There is something to base a lifetime on: an explicit expiry, `public`, or a status code that allows a heuristic.

**2. Does it match this request?** The **cache key** is at least the method and the URI. If the stored response has `Vary`, the named request fields must match too. `Vary: *` never matches (section 4.1).

**3. Is it fresh?** A response is fresh while its freshness lifetime is greater than its current age. The lifetime is the first of these that exists (section 4.2.1): `s-maxage` in a shared cache, `max-age`, `Expires` minus `Date`, or a heuristic. For the heuristic, the RFC mentions 10% of the time since `Last-Modified` as a typical value.

If it is stale, the cache normally **revalidates** it. It sends a conditional request, and a 304 refreshes the stored copy without moving the content again.

```mermaid
flowchart TD
    R["Request arrives"] --> K{"Stored response with matching key and Vary?"}
    K -->|no| F["Forward to origin"]
    K -->|yes| N{"no-cache on stored response?"}
    N -->|yes| V["Conditional request to origin"]
    N -->|no| Q{"lifetime greater than age?"}
    Q -->|yes| H["Reuse, add Age field"]
    Q -->|no| V
    V -->|"304"| U["Update stored fields, reuse"]
    V -->|"200"| W["Replace stored response"]
```

### Directives that are often confused

| Response directive | What it means | What it does not mean |
|---|---|---|
| `no-store` | Do not keep any part of this exchange | It is not a privacy guarantee (section 5.2.2.5) |
| `no-cache` | Store it if you like, but validate before every reuse | "Do not cache" |
| `private` | Only a single-user cache may store it | Encryption or confidentiality |
| `public` | May be stored even if normally prohibited | Needed on every cacheable response |
| `must-revalidate` | Once stale, never serve it without validation, even if the origin is down | "Validate every time" |
| `max-age=N` | Fresh for N seconds since the origin generated it | N seconds since this cache received it |
| `s-maxage=N` | Overrides `max-age` in shared caches | Any effect in a browser |

Two informational extensions from RFC 5861 are useful in practice. `stale-while-revalidate=N` allows a stale response to be served while the cache refreshes it in the background. `stale-if-error=N` allows a stale response when the origin returns an error.

### Invalidation is weak on purpose

When a cache sees a successful unsafe request such as `PUT`, it must invalidate the stored responses for that URI (section 4.4). It only knows about requests that pass through it. Other caches elsewhere keep their copies until they expire. HTTP caching is therefore based on time, with bounded staleness, and does not provide coherence. CDN purge interfaces exist because the protocol has no global invalidation.

## The HTTP/1.1 wire format

RFC 9112 maps those semantics onto a reliable, ordered byte stream. This is normally TCP ([[23 - TCP Connections and State]]), usually with TLS on top ([[31 - TLS 1.3, Certificates and DTLS]]).

```text
start-line CRLF
field-line CRLF      (zero or more)
CRLF                 (an empty line ends the header section)
message body         (optional)
```

CRLF is the two bytes `0d 0a`, carriage return and line feed.

| Element | Form | Example |
|---|---|---|
| Request line | method SP request-target SP version | `GET /report?id=7 HTTP/1.1` |
| Status line | version SP status-code SP optional reason | `HTTP/1.1 200 OK` |
| Field line | name ":" optional space, value, optional space | `Host: www.example.com` |

SP is one space, byte `20`. The reason phrase is decoration, and clients should ignore it (section 4).

The request target has four forms (section 3.2). Most requests use the first:

| Form | Used for | Example |
|---|---|---|
| origin-form | Direct requests to a server | `/where?q=now` |
| absolute-form | Requests to a proxy | `http://www.example.com/where?q=now` |
| authority-form | `CONNECT` only | `www.example.com:443` |
| asterisk-form | `OPTIONS` for the whole server | `*` |

### Parsing rules that exist because of attacks

- Parse bytes, not Unicode characters. Some string libraries mishandle invalid sequences that contain the byte `0a` (section 2.2).
- Whitespace between a field name and the colon: a server must reject the request with 400 (section 5.1).
- Line folding (continuing a value on the next line) is obsolete. A server must reject it or replace it with spaces (section 5.2).
- CR, LF or NUL inside a field value: reject the message or replace the byte with a space (RFC 9110, section 5.5).
- A single LF *may* be accepted as a line ending in the start line and fields (section 2.2). It is not accepted around chunk sizes. A proposal to allow it there was rejected as erratum 7633, whose verifier note says the difference was intentional.

There is no fixed maximum for the length of a line or header section. The RFC recommends support for request lines of at least 8000 bytes (section 3). A server that finds a URI too long must answer 414, and one that finds the fields too large must answer with a suitable 4xx code. Silently ignoring oversized fields would help smuggling (RFC 9110, section 5.4).

## Finding the end of a message

A TCP connection is a stream of bytes with no message boundaries, so the receiver must work out where each message ends. This is **framing**, and in HTTP/1.1 it is the most security-sensitive code in the protocol. The rules apply in this order (RFC 9112, section 6.3):

| Order | Condition | Body ends |
|---|---|---|
| 1 | Response to `HEAD`, or status 1xx, 204 or 304 | At the empty line. There is no body, whatever the fields say. |
| 2 | 2xx response to `CONNECT` | No body. The connection becomes a tunnel. |
| 3 | Both `Transfer-Encoding` and `Content-Length` | `Transfer-Encoding` wins. This ought to be treated as an error. |
| 4 | `Transfer-Encoding` with `chunked` last | After the zero-size chunk and trailer section |
| 4 | `Transfer-Encoding` without `chunked` last | Response: when the connection closes. Request: 400, then close. |
| 5 | Invalid `Content-Length` | Unrecoverable error. A server sends 400 and closes. A proxy sends 502 for a bad response. |
| 6 | Valid `Content-Length` | After that many bytes |
| 7 | A request with neither | No body |
| 8 | A response with neither | When the server closes the connection |

Three observations:

- **The receiver of a response needs the request.** Rules 1 and 2 depend on the method. A response cannot be framed on its own.
- **Rule 8 cannot detect truncation.** A server that crashed and a server that finished look the same over plain TCP. With TLS, a proper closure alert is needed before such a response counts as complete (section 9.8).
- **A request can never use rule 8**, because the client must keep its side open to read the answer.

### Chunked transfer

Before HTTP/1.1, a server that did not know the final length in advance had to close the connection to mark the end. Chunked transfer coding removes that need. The body becomes a series of blocks, each with its own length:

```text
chunk          = chunk-size [ chunk-ext ] CRLF chunk-data CRLF
last-chunk     = 1*("0") [ chunk-ext ] CRLF
chunked-body   = *chunk last-chunk trailer-section CRLF
```

The size is in hexadecimal and counts only the data, not the CRLF that follows it. A size of zero ends the data. Optional trailer fields follow, then an empty line. Decimal in `Content-Length` and hexadecimal in chunk sizes is a historical accident that parsers must live with.

Neither length has a maximum, so receivers must guard against integer overflow in both (RFC 9110, section 8.6, and RFC 9112, section 7.1). Chunk extensions carry extra data after a semicolon. Hardly anything uses them, every recipient must ignore the ones it does not know, and parser bugs collect there.

Chunk boundaries carry no meaning. Any intermediary may merge, split or remove them. The same goes for timing: a proxy may buffer a whole message before forwarding it (RFC 9110, section 7.6). An application that needs bytes delivered as they are produced can now ask with `Incremental: ?1` (RFC 10036, 2026), but an intermediary that does not know the field will keep buffering.

### Asking before sending: Expect

A client with a large upload can send its header section with `Expect: 100-continue` and wait. The server answers 100 if it wants the content, or a final status such as 401 if it does not (RFC 9110, section 10.1.1). The client must not wait forever, because an old intermediary may never answer. curl waits 1000 ms by default and adds the field by itself only for bodies larger than 1 MiB or of unknown size (curl 8.24.0).

The trade is one round trip in exchange for not sending data that would be refused. The timeout is the cost of adding a handshake to a protocol whose old members do not know it exists.

## Connections

### Persistence

Early HTTP opened a connection for each request. Each one paid for a TCP handshake, later also a TLS handshake, and began again in slow start ([[25 - Congestion Control]]). HTTP/1.1 connections are **persistent** by default. They stay open unless either side sends `Connection: close` (RFC 9112, section 9.3).

Reuse has a precondition: every message must have a self-defined length. If a server does not read the whole request body, it must close the connection, or the remaining bytes would be read as the next request.

Two details matter on Linux:

- After an idle period of one retransmission timeout, Linux shrinks the congestion window by default. A reused but quiet connection saves handshakes, but not all of the ramp-up.

```properties
net.ipv4.tcp_slow_start_after_idle = 1
```

- Closing carelessly can destroy the response. If the server closes fully and more client data arrives, TCP sends a reset, which can erase data the client has received but not yet read. The RFC describes the cure: close only the write side, keep reading until the client closes, then close fully (section 9.6). nginx calls this lingering close.

### The idle-close race

Either side may close an idle connection at any time. The client can send a request at the same moment. The server sees an idle connection being closed, while the client sees a request that failed with no response (section 9.5). For an idempotent request the client simply retries. For a `POST` it does not know whether the request was processed.

HTTP/1.1 has no way for the server to say "I did not process that". HTTP/2 added one. Until then, the practical defence is to make sure the side that *sends* requests closes first.

> [!tip] Rule of thumb
> Make the idle timeout shorter on the client side of each hop than on the server side, so that the sender of requests is the one who closes. Test it by letting a connection idle past each limit and looking for resets. AWS gives the same advice for Application Load Balancers: the default idle timeout is 60 seconds, and the application's should be larger, otherwise clients may see 502 (read 2026-12-24). Defaults often conflict: nginx keeps idle client connections for 75 seconds, while Go's default transport keeps them for 90 seconds, so here the server closes first.

### Pipelining, and the missing identifier

With persistence alone, a client waits for each response before the next request, so every request costs a round trip. **Pipelining** allows several requests to be sent without waiting. The server must return the responses in the same order, because "HTTP/1.1 does not include a request identifier" (RFC 9112, section 9.2). Matching is purely by position.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: "GET /slow"
    C->>S: "GET /fast1"
    C->>S: "GET /fast2"
    Note over S: "fast1 and fast2 are ready, slow is not"
    S-->>C: "response to /slow"
    S-->>C: "response to /fast1"
    S-->>C: "response to /fast2"
```

One slow response holds up all the others. This is **head-of-line blocking** at the application layer. There are further problems. A failure in the middle leaves the client unsure which requests ran, so it should not pipeline anything after a non-idempotent request (section 9.3.2). And any party that miscounts one message assigns every later response to the wrong request.

Pipelining is still in the standard but is little used. The curl project removed it and kept the option name `CURLMOPT_PIPELINING` for HTTP/2 multiplexing. Clients open several parallel connections instead. RFC 2616 suggested at most 2 per server. The current RFC gives no number, only advice to be conservative (section 9.4). Each connection costs server memory, handshakes and a separate congestion window. All of them together take a larger share of a congested link, so the workaround moves cost onto the network.

## Request smuggling: a framing lesson

Take a proxy in front of a server. The proxy puts requests from many users onto one persistent connection. Both must agree exactly where each request ends. If the proxy thinks a request ends at byte 100 and the server thinks it ends at byte 60, the server reads the last 40 bytes as the start of a *new* request. The sender of those bytes has placed a request on a trusted connection, past the proxy's checks. It may even become the prefix of the next user's request. This is **request smuggling** (RFC 9112, section 11.2).

Neither program needs to be obviously broken. They only need to differ. The published causes fall into a few classes:

| Source of disagreement | Published example |
|---|---|
| Two length fields, each trusted by a different parser | The case that rule 3 above exists for |
| A `Transfer-Encoding` value that one side accepts and the other ignores | CVE-2019-18277, HAProxy before 2.0.6 |
| Integer overflow while handling field lengths | CVE-2021-40346, HAProxy 2.0 to 2.5 |
| Line endings inside chunk-size lines | CVE-2025-22871, Go accepted a bare LF |
| Chunk size and chunk data that do not match | CVE-2025-66373, Akamai edge servers before 2025-11-17 |
| User input copied into a forwarded request line | CVE-2023-25690, Apache httpd 2.4.0 to 2.4.55 |
| Data sent before a protocol switch was accepted | RFC 9931, for `CONNECT` and `Upgrade` |

(CVE descriptions from the US National Vulnerability Database, read 2026-12-24.)

**Response splitting** is the mirror image. Untrusted text that contains CR and LF is copied into a response field, and the receiver sees two responses (section 11.1).

Defences, strongest first:

1. **Remove the ambiguity.** HTTP/2 and HTTP/3 frame every message with binary lengths from one source. Using them between the proxy and the server removes this class on that hop. Translating HTTP/2 back into HTTP/1.1 can bring it back, so the translator must validate every field (RFC 9113, section 10.3).
2. **Reject instead of repairing.** Return 400 and close the connection. RFC 9112 requires closing after a request that had both length fields, even if the server chose to process it (section 6.1).
3. **Re-create, never copy.** A proxy that parses a message and writes a fresh one from its own understanding does not pass on odd syntax.
4. **Do not share upstream connections between users** when the server's parser cannot be trusted. This limits the damage, at the price of more connections.

## Intermediaries

RFC 9110 (section 3.7) names three forms:

| Form | Chosen by | Sees the messages? | Example |
|---|---|---|---|
| Proxy | The client | Yes | A corporate web proxy |
| Gateway, also called reverse proxy | The server's operator | Yes | nginx, an L7 load balancer, a CDN |
| Tunnel | Set up by a request | No, it relays bytes blindly | The result of `CONNECT` |

Load balancing and TLS termination are covered in [[41 - Load Balancing and Proxies]].

### Hop-by-hop and end-to-end

Some information is for the next hop only. HTTP/1.1 makes this explicit: `Connection` lists the names of the fields that belong to this connection. An intermediary must remove those fields, then `Connection` itself, before forwarding (section 7.6.1). It should also remove `Keep-Alive`, `Proxy-Connection`, `TE`, `Transfer-Encoding` and `Upgrade`, listed or not.

This design was a repair. HTTP/1.0 proxies that did not understand `Connection: keep-alive` forwarded it blindly. The server then believed that the *proxy* wanted a persistent connection, and both waited forever (RFC 9112, appendix C.2.2). The lesson: a hop-by-hop signal is safe only if every hop knows it must be removed.

A forwarding proxy must also:

- put its own version in the start line, because the version describes the sender of this hop (RFC 9112, section 2.3);
- add itself to `Via`, which records the chain and helps to stop loops (section 7.6.3);
- leave the order of repeated field lines unchanged, and forward unknown fields.

Two newer fields help diagnosis. `Proxy-Status` (RFC 9209) says which intermediary produced an error and why. `Cache-Status` (RFC 9211) says whether a cache answered, and if not, why the request went forward.

### CONNECT

`CONNECT host:port` asks a proxy to open a TCP connection and then relay bytes in both directions. This is how HTTPS passes through a client-side proxy: the proxy sees the destination name and port, and the rest is encrypted.

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Proxy
    participant O as Origin
    C->>P: "CONNECT www.example.com:443 HTTP/1.1"
    P->>O: "TCP handshake"
    P-->>C: "HTTP/1.1 200 (no body)"
    Note over C,O: "Connection is now a blind tunnel"
    C->>O: "TLS handshake through the tunnel"
    C->>O: "Encrypted HTTP request"
```

Any 2xx switches to tunnel mode immediately after the header section. Any other status means there is no tunnel and the connection is still HTTP. A proxy should limit `CONNECT` to known ports or an allow list, or it becomes an open relay (RFC 9110, section 9.3.6).

It is tempting to save a round trip by sending the first tunnel bytes with the `CONNECT`. If the proxy then refuses, it reads those bytes as the next HTTP request. When they come from an untrusted application, that is smuggling. RFC 9931 (March 2026) therefore updates HTTP/1.1. A proxy client that acts for untrusted applications must wait for the 2xx, send `Connection: close`, or both. A proxy that rejects a `CONNECT` must close the connection (section 8).

### Upgrade

`Upgrade` changes the protocol on an existing connection. The client offers, and the server accepts with 101 or simply ignores the offer:

```text
GET /chat HTTP/1.1
Host: www.example.com
Connection: upgrade
Upgrade: websocket
```

This is optional negotiation done well: an old server ignores the field and answers normally. It has limits. It cannot force a change, and it cannot change the transport underneath (RFC 9110, section 7.8). The field is hop-by-hop, so every intermediary has to cooperate. WebSocket is the main user (RFC 6455), described in [[37 - RPC, Messaging and Real-Time Protocols]]. The token `h2c`, for upgrading to cleartext HTTP/2, is marked obsolete in the IANA registry (read 2026-12-24). HTTP/2 over TLS is instead chosen during the TLS handshake with ALPN (Application-Layer Protocol Negotiation, a TLS extension that names the next protocol), which costs no extra round trip.

## Cookies in outline

HTTP requests are independent, but applications need sessions. Cookies are the patch (RFC 6265). The server sends `Set-Cookie: sid=31d4; Secure; HttpOnly; Path=/`. The browser stores it and returns `Cookie: sid=31d4` with later requests to that host.

| Attribute | Effect |
|---|---|
| `Domain` | Also sends the cookie to subdomains. Without it, only the host that set it gets it. |
| `Path` | Limits which paths receive it. This is not a security boundary (section 8.6). |
| `Expires`, `Max-Age` | Lifetime. Without either, it lasts for the session. |
| `Secure` | Sent only over a secure channel |
| `HttpOnly` | Hidden from scripts |

The design has known weaknesses, which the RFC lists itself (sections 8.5 and 8.6). Cookies are not isolated by port or by scheme. A sibling subdomain can set a cookie that the server cannot tell from its own. The browser attaches them automatically, whoever caused the request. They are also sent with every matching request, so a large cookie is a permanent tax on the uplink.

> [!info] Status
> RFC 6265 (2011) is still the published standard. Its replacement, `draft-ietf-httpbis-rfc6265bis-22`, was in the RFC Editor queue when read on 2026-12-24. It is a draft until published. Browsers already implement behaviour that goes beyond RFC 6265, such as the `SameSite` attribute, so check browser documentation for current rules.

## Worked examples

> [!info] How these were built
> All examples are illustrative. The bytes were assembled offline in Python and decoded with a direct implementation of the pseudocode in RFC 9112, section 7.1.3. Nothing was sent or captured. Lengths count CR and LF as one byte each.

### 1. A request, counted

```text
GET /report?id=7 HTTP/1.1          25 + 2
Host: www.example.com              21 + 2
Accept: application/json           24 + 2
Accept-Encoding: gzip              21 + 2
Connection: close                  17 + 2
(empty line)                        0 + 2
```

The text is 25 + 21 + 24 + 21 + 17 = 108 bytes. Six CRLF pairs add 12, so the total is 120 bytes. The first bytes on the wire are:

```text
47 45 54 20 2f 72 65 70 6f 72 74 3f 69 64 3d 37   GET /report?id=7
20 48 54 54 50 2f 31 2e 31 0d 0a                  _HTTP/1.1 CR LF
48 6f 73 74 3a                                    Host:
...
73 65 0d 0a 0d 0a                                 se CR LF CR LF
```

The parser must look for `0d 0a 0d 0a` to find the end of the header section, and it cannot know in advance how far away that is. A binary protocol with a length in front can allocate once and read once. The smallest legal HTTP/1.1 request for this host, `GET /a` with only `Host`, is 42 bytes.

### 2. A chunked response with a trailer

The server streams 31 bytes in two writes and adds a SHA-256 digest of the content at the end. `Content-Digest` is defined in RFC 9530, which allows it in trailers.

```text
HTTP/1.1 200 OK
Content-Type: text/plain
Transfer-Encoding: chunked
Trailer: Content-Digest

5
hello
1a
, this is a chunked stream
0
Content-Digest: sha-256=:XkB7B+yTTlsQum9qs9WZVWbQWhL61vP329Cj2m0+ZIw=:

```

| Offset in body | Bytes | Meaning |
|---|---|---|
| 0 | `35 0d 0a` | Size line: 0x5 = 5 |
| 3 | `68 65 6c 6c 6f` | 5 bytes of data, `hello` |
| 8 | `0d 0a` | End of chunk, not counted in the size |
| 10 | `31 61 0d 0a` | Size line: 0x1a = 1 × 16 + 10 = 26 |
| 14 | `2c 20 74 ... 61 6d` | 26 bytes of data |
| 40 | `0d 0a` | End of chunk |
| 42 | `30 0d 0a` | Size 0: no more data |
| 45 | 70 bytes, then `0d 0a` | One trailer field |
| 117 | `0d 0a` | Empty line: end of message |

The body is 119 bytes for 5 + 26 = 31 bytes of content. Without the trailer (72 bytes) the framing cost is 119 - 31 - 72 = 16 bytes.

The overhead of each chunk is the number of hex digits plus 4. For 1 MiB of content:

| Chunk size | Chunks | Framing bytes | Overhead |
|---|---|---|---|
| 1 byte | 1,048,576 | 1,048,576 × 5 + 5 = 5,242,885 | 500% |
| 1 KiB | 1,024 | 1,024 × 7 + 5 = 7,173 | 0.68% |
| 8 KiB | 128 | 128 × 8 + 5 = 1,029 | 0.10% |
| 64 KiB | 16 | 16 × 9 + 5 = 149 | 0.01% |

### 3. Two parsers, one message

This request has both length fields. A conforming sender must never produce it (RFC 9112, section 6.2).

```text
POST /submit HTTP/1.1
Host: www.example.com
Content-Length: 11
Transfer-Encoding: chunked

33 0d 0a 61 62 63 0d 0a 30 0d 0a 0d 0a      (13 body bytes: 3, abc, 0, empty line)
```

- A parser that uses `Content-Length` stops after 11 bytes, at `30 0d 0a`. It treats the last two bytes, `0d 0a`, as the start of the next message.
- A parser that uses `chunked` reads the zero chunk and the empty line, and stops after 13 bytes.

They disagree by 2 bytes. Here the leftover is an empty line, which servers should skip, so nothing bad happens. If the leftover were a complete request line, one parser would run a request the other never saw. The defence is not a cleverer choice between the two answers. It is to refuse the message and close the connection.

### 4. What persistence and pipelining save

Assume a 50 ms round trip (RTT), ten small resources, TLS 1.3 with a full handshake, and no server or transmission time. TCP setup costs 1 RTT, TLS 1 RTT, and each request 1 RTT.

| Strategy | Round trips | Time |
|---|---|---|
| New connection for each request, one after another | 10 × (1 + 1 + 1) = 30 | 1500 ms |
| One persistent connection | 2 + 10 = 12 | 600 ms |
| Six parallel persistent connections | 2 + ⌈10 / 6⌉ = 4 | 200 ms |
| One pipelined connection | 2 + 1 = 3 | 150 ms |
| One pipelined connection, first response takes 400 ms to produce | 3 RTT + 400 ms | 550 ms for all ten |

The last row is the whole story of pipelining. It is the best on paper, and one slow response removes the gain for everything behind it.

### 5. Is this cached response still fresh?

A shared cache receives this from another cache upstream:

```text
Date: Thu, 24 Dec 2026 11:59:40 GMT
Age: 30
Cache-Control: max-age=60
```

It sent its request at 12:00:10 and got the response at 12:00:12. Following RFC 9111, section 4.2.3:

```text
apparent_age          = max(0, 12:00:12 - 11:59:40)  = 32
response_delay        = 12:00:12 - 12:00:10          = 2
corrected_age_value   = 30 + 2                       = 32
corrected_initial_age = max(32, 32)                  = 32

at 12:00:30: resident_time = 18, current_age = 32 + 18 = 50, and 60 > 50, so fresh. Send Age: 50.
at 12:00:40: resident_time = 28, current_age = 32 + 28 = 60, and 60 > 60 is false, so stale.
```

A cache that started counting from its own receipt would have kept the response for 60 seconds instead of 28. Also note the two independent estimates. One needs synchronised clocks and the other needs every hop to report `Age`. The algorithm takes the larger, so an error makes the response expire early rather than late. Why clocks are doubtful is covered in [[34 - DHCP, NTP and PTP]].

### 6. Resuming a download

A client has the first 6,000 bytes of a 10,000-byte file with the strong entity tag `"v3"`.

```text
GET /file HTTP/1.1
Host: www.example.com
Range: bytes=6000-
If-Range: "v3"

HTTP/1.1 206 Partial Content
ETag: "v3"
Content-Range: bytes 6000-9999/10000
Content-Length: 4000
```

Byte offsets start at 0, so the client holds 0 to 5999. The length is 9999 - 6000 + 1 = 4000. If the file had changed, the same request would have returned a 200 with the whole new file. There is no failure case that needs an extra round trip.

### 7. One request through a proxy

```text
Received by the proxy                    Sent by the proxy
GET http://www.example.com/a HTTP/1.1    GET /a HTTP/1.1
Host: www.example.com                    Host: www.example.com
Connection: close, X-Trace               Via: 1.1 proxy.example.net
X-Trace: 9                               New-Field: hello
New-Field: hello
```

The proxy changed absolute-form to origin-form, because it is now talking to the origin. It rebuilt `Host` from the target. It removed `X-Trace` because `Connection` named it, and then `Connection` itself. It forwarded `New-Field` without knowing what it means. It added `Via`. Its connection to the origin has its own life: the client's `close` says nothing about it.

## Design lessons

**1. Separate meaning from wire format.** *Decision:* define methods, status codes and fields once, and let each version define only their encoding. *Trade-off:* the wire formats must carry features they might not want, and the abstraction takes discipline to maintain. *Evidence:* RFC 9110 states that all three major versions "rely on the semantics defined by this document" (section 1.2). Applications moved to HTTP/2 and HTTP/3 without being redesigned. If you expect your encoding to be wrong in ten years, write the semantics in a separate document now.

**2. Have exactly one way to express a length.** *Decision:* HTTP/1.1 kept `Content-Length`, chunked and connection close, with a precedence order. *Trade-off:* compatibility with HTTP/1.0 in exchange for an ambiguity that every parser must resolve in the same way. *Evidence:* eight ordered rules in RFC 9112, section 6.3, and a line of smuggling vulnerabilities still being published in 2025. If two fields can disagree, some implementation will believe the wrong one.

**3. Give each request an identifier from the first version.** *Decision:* HTTP/1.1 matches responses by order. *Trade-off:* it saves a few bytes and some state, and costs concurrency. *Evidence:* RFC 9112, section 9.2, and the abandoned state of pipelining. HTTP/2 added a 31-bit stream identifier. An identifier is cheap at the start and cannot be added later without a new version.

**4. State the retry properties of operations in the protocol.** *Decision:* safe and idempotent are part of a method's definition. *Trade-off:* the server must keep the promise. *Evidence:* proxies, caches and client libraries can retry `GET` without knowing the application (RFC 9110, section 9.2.2). `QUERY` was standardised in 2026 partly because `POST` cannot express "this only reads" (RFC 10008, section 1). Also give the receiver a way to say "I did not process this". HTTP/1.1 lacks it, and the idle-close race is the result.

**5. Make unknown things safe to ignore, by class.** *Decision:* unknown fields are ignored and forwarded. Unknown status codes fall back to their class. *Trade-off:* a sender cannot be sure that an extension was understood, so critical extensions need explicit negotiation. *Evidence:* RFC 9110, sections 5.1 and 15. Contrast this with [[15 - NAT, Firewalls and Middleboxes]], where unknown means dropped.

**6. Mark what is for the next hop only.** *Decision:* `Connection` lists the hop-by-hop fields. *Trade-off:* every intermediary must parse it before forwarding. *Evidence:* the hung connections caused by forwarded `keep-alive` (RFC 9112, appendix C.2.2). HTTP/2 went further and banned such fields from messages, moving the signals into frames (RFC 9113, section 8.2.2).

**7. Prefer strict parsing where security depends on agreement.** *Decision:* later documents replaced tolerance with rejection. *Trade-off:* some old or broken peers stop working. *Evidence:* RFC 9112 warns that lenient parsing leads to smuggling when recipients each have their "own unique interpretation of robustness" (section 3). Erratum 7633 kept chunk lines stricter than header lines on purpose. RFC 9651 makes failure the only error handling. The wider debate is in [[50 - Protocol Design - Principles]].

**8. Do not send new-protocol bytes before the switch is confirmed.** *Decision:* RFC 9931 forbids the optimistic use of `CONNECT` with untrusted data in HTTP/1.1. *Trade-off:* one round trip. *Evidence:* RFC 9931, section 4.1. If you want the round trip back, use one of the designs from its section 7: a fixed preamble that the old parser is sure to reject, or masking of the data.

**9. Make optional features degrade to something correct.** *Decision:* a server that ignores `Range`, `Upgrade` or a preference still gives a valid answer. *Trade-off:* the client must handle both outcomes. *Evidence:* RFC 9110, sections 7.8 and 14. Compare `Expect`, where silence from an old hop is ambiguous and forces a timer.

**10. HTTP may be the right substrate for you.** *Decision:* build on HTTP or not. *Trade-off:* you get proxies, caches, authentication, libraries and firewall traversal, and you accept its generic semantics without redefining them. *Evidence:* RFC 9205 (BCP 56) lists the reasons and the rules, for example do not invent application-specific methods or status codes. If your protocol is requests, responses and cacheable data, start there. If it needs unreliable delivery, or messages started by either side, look at [[27 - QUIC]] or [[37 - RPC, Messaging and Real-Time Protocols]].

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Occasional 502 or connection reset on otherwise healthy backends, mostly after quiet periods | Idle-close race: the backend's idle timeout is shorter than the proxy's | Make the backend's timeout longer than the proxy's. Allow retries for idempotent methods only. |
| Client hangs until a timeout, although all data seems to have arrived | `Content-Length` larger than the body, or the final zero chunk is missing | Compare the declared length with the real one. Let the library do the framing. |
| Response is cut short with no error reported | A close-delimited response (rule 8) and a server that died | Use `Content-Length` or chunked. Check for the TLS closure alert. |
| Large uploads pause for about one second before sending | The client sent `Expect: 100-continue` and nobody answered | Fix the server or proxy, or turn the expectation off in the client |
| Users see garbled or wrong-language pages from a CDN | Missing `Vary` on a negotiated response | Send `Vary` with every request field that affects the choice |
| One user sees another user's data | A shared cache stored a personal response, or messages on a shared connection got out of step | Send `Cache-Control: private` or `no-store`. Check for smuggling. Close connections after any framing error. |
| Changes do not appear for minutes | Freshness lifetime, and no global invalidation | Use a shorter `max-age`, `no-cache` with entity tags, or versioned URLs |
| Two editors overwrite each other's work | Unconditional `PUT` | Require `If-Match`. Answer 428 when it is missing. |
| `POST` turns into `GET` after a redirect | 301 or 302 | Use 307 or 308 |
| Streaming works directly but not through a proxy | The proxy buffers whole messages | Turn buffering off at each hop. `Incremental` helps only where it is supported. |
| 400 from one server for a request another server accepts | Different strictness: duplicate `Host`, both length fields, folded lines | Fix the sender. Do not loosen the server. |
| 431 or 400 for some users only | Header section too large, usually cookies | Reduce cookies. Align limits along the chain, with the front no more generous than the back. |

## Debugging

First find out which hop produced the response. Then look at the framing.

| Question | Command or place |
|---|---|
| What exactly was sent and received? | `curl -v https://www.example.com/`. Add `--http1.1` to force the version. |
| What do the raw chunks look like? | `curl --raw --http1.1 ...` leaves the transfer coding undecoded |
| Which bytes, including CR and LF? | `curl --trace - ...` prints a hex dump |
| Is the connection reused? | `curl -v` with two URLs of the same host, and look for the reuse message |
| Where did the time go? | `curl -w` with `%{time_connect}`, `%{time_appconnect}`, `%{time_starttransfer}`, `%{time_total}` |
| Who produced this error? | `Via`, `Server` and `Proxy-Status` fields, and the access log at each hop |
| Did a cache answer? | `Age` and `Cache-Status`. No `Age` does not prove that the origin was contacted (RFC 9111, section 5.1). |
| Who closed the connection? | A capture of FIN and RST direction on that hop. See [[46 - Measuring and Debugging Networks]]. |
| Is revalidation working? | Send `If-None-Match` with the current entity tag and expect a 304 |

Useful server behaviour to know when reading logs:

- nginx 1.31.11 answers 400 when both length fields are present, and 501 when `Transfer-Encoding` is anything other than exactly `chunked`. The reason is written to the error log at level `info`.
- HAProxy 3.5.0, unless configured otherwise, chooses a hardening profile by the source address of the connection. Loopback, private and link-local addresses get `trusted`, where all checks are off. All others get `untrusted`, which rejects several risky constructs. The same request can therefore pass in a test from inside your network and fail from the internet. A load balancer in front of HAProxy also counts as the source, so set the profile explicitly.
- An AWS Application Load Balancer classifies requests for desync risk (AWS's term for this kind of parser disagreement). Its default mode is `defensive`, and non-compliant requests are counted in the metric `DesyncMitigationMode_NonCompliant_Request_Count` (read 2026-12-24).

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| More than one `Host` line | A server must answer 400 (RFC 9112, section 3.2) | HAProxy 3.5.0 drops a repeated line when the value is identical, unless `reject-duplicate-host-header` is on. It is off in all three built-in profiles (`src/h1.c`, configuration manual section 12.10). Different values are rejected. nginx 1.31.11 always answers 400. | Low risk, because the values agree, but a test for strict conformance fails |
| Several `Host` lines at AWS ALB | Same | With "preserve host header" on, the load balancer keeps all of them and applies listener rules only to the first (AWS documentation, read 2026-12-24) | Routing and the target could use different names. Make the target reject duplicates. |
| `Host` that differs from an absolute-form target | Ignore `Host` and use the target (RFC 9112, section 3.2.2) | HAProxy 3.5.0 rejects the request by default when they do not match (`src/h1.c`) | Stricter than the standard, and safer |
| Request with both `Transfer-Encoding` and `Content-Length` | May be rejected or processed as chunked, and the connection must be closed either way (RFC 9112, section 6.1) | nginx rejects. HAProxy rejects under `untrusted`. Under `trusted` it removes `Content-Length`, processes the request and closes. | All allowed, but the result depends on the product and even on the client's address |
| Shared caching when the request had `Authorization` | Not allowed unless the response has `public`, `s-maxage` or `must-revalidate` (RFC 9111, section 3.5) | The nginx 1.31.11 proxy cache code has no check for `Authorization`. The documentation gives `proxy_no_cache` and `proxy_cache_bypass` with `$http_authorization` as examples. | Personal data can be cached unless you configure this or the origin sends `private` |
| Caching a response with `Set-Cookie` | The field does not prevent caching (RFC 9111, section 7.3) | nginx does not cache such responses unless told to ignore the field (`proxy_ignore_headers`) | Stricter than the standard. Do not rely on it elsewhere: send `private`. |
| Replaying idempotent requests | A client may retry any idempotent method (RFC 9110, section 9.2.2) | Go 1.27.5 replays only `GET`, `HEAD`, `OPTIONS` and `TRACE`, or requests with an `Idempotency-Key` field, once any bytes have been written (`net/http/request.go`) | `PUT` and `DELETE` can fail on an idle-close race. Retry them in your own code. |

> [!warning]
> The `Authorization` and duplicate `Host` rows can weaken security. If you run a shared cache in front of authenticated content, make the origin send `Cache-Control: private` or `no-store`, and also configure the cache. Do not depend on either one alone.

## Checklist

- [ ] Every response has `Content-Length` or uses chunked. None depends on connection close.
- [ ] Requests with both length fields, unknown transfer codings or malformed chunk lines are rejected, and the connection is closed.
- [ ] Methods match their effects: nothing changes state on `GET`.
- [ ] Automatic retries are limited to idempotent requests, or use an idempotency key that the server really checks.
- [ ] On each hop, the side that sends requests has the shorter idle timeout.
- [ ] Every cacheable response has an explicit lifetime. Personal responses say `private` or `no-store`.
- [ ] Negotiated responses send `Vary`.
- [ ] Updates to shared documents require `If-Match`.
- [ ] Header and URI size limits are known and consistent along the chain.
- [ ] Proxies write new messages instead of copying bytes, and remove hop-by-hop fields.
- [ ] `CONNECT` is limited to an allow list, and clients wait for the 2xx before sending untrusted data.
- [ ] New fields use Structured Fields and define what happens when they appear twice.

## Try it yourself

1. **Read chunks by hand.** Run a small HTTP server on loopback that streams a response of unknown length. Capture the undecoded body and find every size line, the zero chunk and any trailer. Check that the sizes add up to the content length.
2. **Lose an update, then prevent it.** Write a tiny server that stores one document with an entity tag. Let two clients overwrite each other, then add `If-Match`. Observe which client gets 412 and what it must do next.
3. **See the idle-close race.** On loopback, set a short idle timeout on a server and reuse a connection from a client just around that limit. Observe the FIN or RST and what your client library does for `GET` compared with `POST`.
4. **Feel head-of-line blocking.** Write a server where one path is slow. Send three pipelined requests over one connection, the slow one first. Observe when each response arrives, then repeat with three connections.

## Sources

Standards (each checked in the RFC index for updates and replacements on 2026-12-24):

- RFC 9110, HTTP Semantics (STD 97), with verified errata; RFC 9111, HTTP Caching (STD 98); RFC 9112, HTTP/1.1 (STD 99), with rejected erratum 7633
- RFC 9931, updating RFC 9112 and RFC 9298 on optimistic protocol transitions in HTTP/1.1
- RFC 9113, HTTP/2; RFC 9114, HTTP/3
- RFC 10008, The HTTP QUERY Method; RFC 5789, PATCH Method for HTTP
- RFC 10036, Incremental Forwarding of HTTP Messages
- RFC 9651, Structured Field Values for HTTP (replaces RFC 8941); RFC 9530, Digest Fields
- RFC 9209, The Proxy-Status HTTP Response Header Field; RFC 9211, The Cache-Status HTTP Response Header Field
- RFC 5861, HTTP Cache-Control Extensions for Stale Content (Informational)
- RFC 6585, Additional HTTP Status Codes; RFC 8297, An HTTP Status Code for Indicating Hints (Experimental); RFC 8470, Using Early Data in HTTP
- RFC 6265, HTTP State Management Mechanism; RFC 6455, The WebSocket Protocol
- RFC 9205, Building Protocols with HTTP (BCP 56)
- History only: RFC 2616 and RFC 7230 (obsolete)
- Drafts, not standards: `draft-ietf-httpbis-rfc6265bis-22` and `draft-ietf-httpapi-idempotency-key-header-09`, status read from the IETF Datatracker on 2026-12-24
- IANA registries for HTTP methods, status codes, field names, transfer codings, content codings and upgrade tokens, read 2026-12-24

Implementations:

- The GitHub repository `nginx/nginx` at tag release-1.31.11: `src/http/ngx_http_parse.c`, `ngx_http_request.c`, `ngx_http_upstream.c`, `ngx_http_core_module.c`; nginx documentation for `ngx_http_proxy_module`, read 2026-12-24
- The GitHub repository `haproxy/haproxy` at tag v3.5.0: `src/h1.c`, `src/http.c`, `src/mux_h1.c`, `src/tools.c`, `include/haproxy/http-t.h`, `doc/configuration.txt` section 12.10
- The GitHub repository `golang/go` at tag go1.27.5: `src/net/http/transport.go`, `request.go`, `transfer.go`, `internal/chunked.go`
- The GitHub repository `curl/curl` at tag curl-8_24_0: `lib/http.c`, `lib/http.h`, `docs/libcurl/opts`
- Linux v7.4 `Documentation/networking/ip-sysctl.rst`
- AWS, "Edit attributes for your Application Load Balancer", read 2026-12-24
- NIST National Vulnerability Database entries for CVE-2019-18277, CVE-2021-40346, CVE-2023-25690, CVE-2025-22871 and CVE-2025-66373, read 2026-12-24

## Self-check questions

1. A `DELETE` succeeds, but the connection breaks before the response arrives. May the client retry automatically? What about a `POST`?
2. Why can a receiver not frame an HTTP/1.1 response without knowing the request?
3. A response has `Cache-Control: no-cache` and an entity tag. Can a cache store it, and what does the next request cost?
4. Why does HTTP/1.1 need responses in order, and which single design change removes the need?
5. A proxy and a server both accept requests with `Content-Length` and `Transfer-Encoding` together, but choose different fields. What goes wrong, and why is a smarter rule not the best fix?
6. A client resumes a download with `Range` but forgets `If-Range`. What can happen?
7. Your protocol has a field that only the next hop should read. What must you specify so that old intermediaries do not break it?
8. Why must a proxy client that acts for untrusted applications wait for the 2xx to its `CONNECT`?

> [!success]- Answers
> 1. Yes for `DELETE`: it is idempotent, so a repeat has the same intended effect, although the second status code may differ. No for `POST`, unless the client has another way to know that a retry is harmless, such as an idempotency key.
> 2. A response to `HEAD` and a 2xx response to `CONNECT` have no body even if length fields are present. Those cases depend on the request method.
> 3. Yes, it may be stored. Every reuse must be validated first, so the next request costs a round trip, but only a short 304 if nothing changed.
> 4. It has no request identifier, so matching is by position. An identifier on every request and response, as with HTTP/2 stream identifiers, removes the need.
> 5. They disagree about where the request ends, so leftover bytes are read as a new request that the proxy never checked. A rule only works if every implementation applies it identically. Rejecting the message and closing the connection does not depend on agreement.
> 6. If the file changed in the meantime, the server returns a range of the new version, and the client may join parts of two versions. `If-Range` with a strong entity tag makes the server send the full new file instead.
> 7. How the field is marked as hop-by-hop, that each hop must remove it, and what a receiver does if it arrives from a hop that did not know the rule. HTTP uses `Connection` and tells receivers to ignore a connection-specific field that is not listed there.
> 8. If the proxy refuses, it continues to read HTTP on that connection. Data already sent by the application would be read as a new request made with the client's authority.

**Next:** [[36 - HTTP 2 and HTTP 3]]
