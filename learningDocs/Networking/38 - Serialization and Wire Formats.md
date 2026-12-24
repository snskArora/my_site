#networking #l7 #design

# Serialization and Wire Formats

> [!abstract] What you will learn
> - The three families of wire format (fixed layout, TLV, self-describing), and what each one costs in bytes, CPU time and flexibility.
> - How integers, lengths and alignment look on the wire, and how four widely used variable-length integer schemes differ.
> - How Protocol Buffers, CBOR, MessagePack, FlatBuffers, Cap'n Proto, ASN.1 DER and the TLS presentation language encode the same kind of data.
> - How a format survives change: unknown fields, critical bits, reserved values, and numbers that must never be reused.
> - Why "the same data" can have many encodings, and when a protocol needs a canonical form.
> - How parsers fail: length-field bugs, two parsers that disagree, deep nesting and memory exhaustion.
> - Why compression can leak secrets even when the traffic is encrypted.

## Summary

**Serialization** turns values in memory into a sequence of bytes. **Parsing** (or deserialization) turns the bytes back into values. A **wire format** is the exact agreement about those bytes. Transports deliver bytes or datagrams. They do not say what the bytes mean, so every protocol needs a wire format, even if it is only a four-field header.

There are three basic ways to tell a receiver where one value ends and the next begins:

1. **Fixed layout.** Both sides know each field's position in advance. IPv4's first 20 bytes work this way.
2. **Type-length-value (TLV).** Each field carries a number that says which field it is, and a length that says how to skip it. TLS extensions and IPv6 options work this way.
3. **Self-describing.** Each value also carries its data type, and usually its name. JSON and CBOR work this way. A generic tool can print the message without a schema.

Most real protocols mix them: a small fixed header for what every message needs, then TLVs for what may be added later, and sometimes a self-describing body for application data.

| Question | Fixed layout | TLV | Self-describing |
|---|---|---|---|
| Overhead per field | None | Field number and length | Type, length and often a name |
| Can an old receiver skip a new field? | Only at the end, if there is a total length | Yes | Yes |
| Schema needed to read it? | Yes, fully | Yes for meaning, no for skipping | No for structure, yes for meaning |
| Random access to a field | Immediate | Must scan | Must scan |
| Typical use | Packet headers | Options, extensions, handshakes | Application data, configuration |

The choice of format is less important than four rules that must be written down with it: what a receiver does with something it does not know, what limits it applies, whether more than one encoding of a value is allowed, and what happens on error. Most of this file is about those rules.

Many examples come from protocols that other files in this series explain. TLS (Transport Layer Security) encrypts connections. QUIC is an encrypted transport that runs over UDP. HPACK is the header compression of HTTP/2. BGP (Border Gateway Protocol) exchanges routes between networks. DNS (Domain Name System) turns names into addresses. Here they serve only as evidence for format choices.

## The building blocks

### Byte order

A number longer than one byte needs a byte order. **Big-endian** puts the most significant byte first. **Little-endian** puts it last. [[01 - How a Packet Travels]] explains both.

IETF (Internet Engineering Task Force) protocols use big-endian, called network byte order. TLS (RFC 9846, section 3.3), CBOR (RFC 8949, section 3) and QUIC (RFC 9000, section 17) all state it. Formats designed around in-memory access chose little-endian. The FlatBuffers documentation gives the reason: it matches the CPUs in common use. Protocol Buffers uses little-endian for its fixed-width numbers, and Cap'n Proto for everything.

The cost of a byte swap is small. Mixing two orders in one protocol costs much more, in bugs. **Rule of thumb:** use network byte order for anything that sits next to other IETF headers, and choose little-endian only if receivers will read fields in place, without parsing. Test it by measuring your real parser with and without the swap.

### Alignment and padding

A 4-byte integer is **naturally aligned** when its address is divisible by 4. The kernel document `core-api/unaligned-memory-access.rst` lists what happens otherwise: some processors handle it at a cost, some raise an exception, and some silently read the wrong data.

A protocol can handle this in two ways:

- **Pad the format.** XDR (External Data Representation, RFC 4506, section 3) makes every item a multiple of 4 bytes and fills the rest with zero bytes. IPv6 options can demand an alignment, and Pad1 and PadN options fill the gaps (RFC 8200, section 4.2). Linux Netlink attributes are aligned to 4 bytes (`NLA_ALIGNTO`). Cap'n Proto works in 8-byte words.
- **Do not pad, and read byte by byte.** Protocol Buffers, CBOR, MessagePack and QUIC ignore alignment. The receiver assembles integers from bytes.

Even a perfectly aligned format depends on what comes before it. An Ethernet header is 14 bytes, so an IP header right after it is misaligned unless the driver places the frame at an address of the form 4n + 2. Linux has a constant, `NET_IP_ALIGN`, for exactly this.

> [!tip] Padding bytes are part of the format
> State the value of padding and what a receiver does if it is wrong. Unstated padding lets two implementations disagree. If a sender forgets to clear it, it also leaks old memory contents onto the wire.

### In-memory structures are not wire formats

It is tempting to send a C structure as it is. The compiler may insert padding, the byte order is the host's, and field sizes can differ between platforms. Kernel headers for network protocols avoid this with fixed-size types, explicit big-endian types and careful ordering. In application code, write a field at a time, or use a generated encoder.

### Variable-length integers

Most integers in protocols are small, but a few must be large. A **variable-length integer** (varint) spends few bytes on small values. The designs differ mainly in where they put the length.

| Scheme | How the length is shown | Sizes | Range | Byte order of the value |
|---|---|---|---|---|
| Base-128 varint (Protocol Buffers) | Top bit of every byte means "more follows" | 1 to 10 bytes | 64 bits | Least significant group first |
| QUIC (RFC 9000, section 16) | Top 2 bits of the first byte | 1, 2, 4 or 8 bytes | 62 bits | Big-endian |
| CBOR argument (RFC 8949, section 3) | Low 5 bits of the first byte | 1, 2, 3, 5 or 9 bytes, including the type | 64 bits | Big-endian |
| HPACK prefix integer (RFC 7541, section 5.1) | N-bit prefix, then top-bit continuation | 1 byte or more | Limited by the implementation | Least significant group first |

The bytes needed at some boundaries:

| Value | Base-128 | QUIC | CBOR (with type) |
|---|---|---|---|
| 63 | 1 | 1 | 2 |
| 64 | 1 | 2 | 2 |
| 127 | 1 | 2 | 2 |
| 128 | 2 | 2 | 2 |
| 16,383 | 2 | 2 | 3 |
| 16,384 | 3 | 4 | 3 |
| 1,073,741,823 (2^30 - 1) | 5 | 4 | 5 |
| 1,073,741,824 (2^30) | 5 | 8 | 5 |

Three differences matter to a designer.

**Knowing the length early.** With QUIC and CBOR, the first byte tells you how many bytes to read. With base-128, you must test each byte. The first style needs one bounds check, and the second needs one per byte.

**More than one encoding.** QUIC allows a value to use more bytes than necessary, except in the Frame Type field (RFC 9000, section 16). RFC 9000 gives 37 as both `25` and `40 25`. Base-128 has the same freedom in practice. This freedom is useful: a sender can reserve a fixed-size length field, write the payload, then fill in the length. But it means that equal values can have different bytes, which matters for comparison, hashing and signatures.

**Negative numbers.** A plain varint of a negative number is expensive. Protocol Buffers `int32` and `int64` treat -5 as a huge unsigned number and always use 10 bytes for it. Its `sint32` and `sint64` types first apply **ZigZag** encoding, which maps 0, -1, 1, -2 to 0, 1, 2, 3, so small negative values stay small. CBOR instead has a separate type for negative integers and stores -1 minus the value.

> [!warning] A varint decoder needs an upper limit
> A continuation-bit integer has no natural end. RFC 7541 section 5.1 warns that long runs of continuation bytes can waste space and overflow an integer. It says encodings that exceed implementation limits, in value or in length, MUST be treated as decoding errors.

### Lengths, counts and terminators

A variable-size item needs an end. There are three ways to mark it.

| Method | Example | Strength | Weakness |
|---|---|---|---|
| Length in bytes before the data | TLS vectors, Protocol Buffers `LEN` | Can skip without understanding | The sender must know the size first. The length can lie |
| Count of items before the data | CBOR arrays, DNS section counts | Simple to loop over | Cannot skip without parsing each item |
| Terminator after the data | JSON brackets and quotes, CBOR "break" byte | Streaming is easy | The data must be escaped or scanned |

The TLS presentation language counts bytes, not elements, even for a list of 2-byte values (RFC 9846, section 3.4). A receiver can then skip any list, but must check that the byte count is a multiple of the element size. RFC 9846 gives the example of a 17-byte vector of 2-byte integers, which is illegal.

A nested length-prefixed message has a practical cost: the outer length depends on all the inner lengths. An encoder must either compute the sizes first, build the message backwards, reserve space, or copy. CBOR offers indefinite-length strings, arrays and maps for encoders that cannot know the size (RFC 8949, section 3.2). They start with a special length code and end with the byte `ff`.

### Is the message self-delimiting?

A format is **self-delimiting** if the parser can tell from the bytes alone where a message ends. CBOR is, so items can simply be placed one after another. RFC 8742 defines this as a CBOR Sequence. Protocol Buffers is not. Its documentation tells you to write the size of each message before the message. A byte stream such as TCP therefore needs an extra framing layer for it, and [[37 - RPC, Messaging and Real-Time Protocols]] shows how gRPC does it.

There is a surprising result of this. Two concatenated Protocol Buffers messages parse successfully as one merged message. Missing framing does not cause an error. It causes wrong data.

## Fixed layouts

A fixed layout has no per-field overhead and the fastest possible parser, because every offset is a constant. The price is that nothing can move. RFC headers use it where every packet pays for each byte and hardware reads the fields: IPv4, IPv6, UDP, Ethernet.

A fixed layout can still leave room for change:

- **A version field**, checked before anything else.
- **Reserved bits** that senders set to zero and receivers ignore. RFC 6709 section 4.2 calls it a common mistake to reject a packet because a reserved field is not zero. Such software breaks as soon as the bits get a meaning.
- **A header length or total length**, so that new fields can be added at the end and old receivers can skip them. IPv4's IHL and TCP's Data Offset do this.

HTTP/2 shows a good hybrid (RFC 9113, section 4.1). Each frame has a fixed 9-byte header: Length (24 bits), Type (8), Flags (8), one reserved bit and Stream Identifier (31). The payload format depends on the type. The length is always present, so a receiver can discard any frame type it does not know, and it MUST do so.

HTTP/3 made the opposite choice for the same job: Type and Length are QUIC variable-length integers (RFC 9114, section 7.1). Small frames get a 2-byte header, and neither the type space nor the length is capped at 8 or 24 bits. The parser is slightly more complex. See [[36 - HTTP 2 and HTTP 3]].

## TLV formats

### The basic pattern

A TLV item says which field it is, how long it is, and then gives the value. Protocols differ in the details:

| Protocol | Type | Length | What the length covers | Source |
|---|---|---|---|---|
| TLS extension | 16 bits | 16 bits | Value only | RFC 9846, section 4.3 |
| IPv6 option | 8 bits | 8 bits | Value only | RFC 8200, section 4.2 |
| TCP option | 8 bits | 8 bits | The whole option, including type and length | RFC 9293, section 3.1 |
| BGP path attribute | 8 flag bits, 8 type bits | 8 or 16 bits, chosen by a flag | Value only | RFC 4271, section 4.3 |
| QUIC transport parameter | Varint | Varint | Value only | RFC 9000, section 18 |
| Netlink attribute | 16 bits | 16 bits, before the type | Header and value, without the padding | Linux `include/uapi/linux/netlink.h` |

A length that includes its own header, as in TCP and Netlink, has an extra illegal range. For a TCP option that has a length byte, a length of 0 or 1 is impossible, and a parser that adds it to its position without checking can loop forever. If the length covers only the value, zero is an ordinary legal case. That is the safer default for a new design.

### Compact TLV

When many small options are sent, the type and length can share a byte. CoAP (the Constrained Application Protocol, for small devices) packs a 4-bit option delta and a 4-bit length together (RFC 7252, section 3.1). Options must be sent in order, and each one carries only the difference from the previous option number. The values 13 and 14 mean that the real number follows in 1 or 2 more bytes. This saves space, but makes order part of the syntax: one wrong delta changes the meaning of every option after it.

Protocol Buffers packs the field number and a 3-bit wire type into one varint. Field numbers 1 to 15 fit in a single byte, so its guide advises giving those to the most frequent fields.

### Rules to state for every TLV format

- What happens with an unknown type.
- Whether a type may appear twice. TLS says MUST NOT (RFC 9846, section 4.3). Protocol Buffers says the last value wins for scalar fields, and that repeated embedded messages are merged.
- Whether order matters. IPv6 options must be processed strictly in order (RFC 8200, section 4.2).
- Whether data may be left over inside a value. TLS forbids it unless the extension says otherwise. If data remains after parsing, the receiver MUST abort with a `decode_error` alert (RFC 9846, section 4.3).

## Formats you will meet

### ASN.1 and DER

**ASN.1** (Abstract Syntax Notation One) is a language for describing data types. It is separate from the **encoding rules** that turn those types into bytes. BER (Basic Encoding Rules) allows several encodings of a value. **DER** (Distinguished Encoding Rules) is a subset that allows exactly one. RFC 5934 section 1.4 explains why: BER's flexibility "is not desirable when digital signatures are used". Certificates are signed over DER bytes (RFC 5280, section 4.1).

Each element is tag, length, value. A tag byte such as `30` (SEQUENCE) or `02` (INTEGER) comes first. A length below 128 takes one byte. For longer values, the first length byte is `80` plus the number of length bytes that follow, so 300 bytes is `82 01 2c`. BER, but not DER, also allows `80` alone, meaning "indefinite, ends with two zero bytes".

The good idea was to separate the abstract schema from its encoding. The cost was complexity. RFC 8949 appendix E.1 observes that few, if any, IETF protocols adopted the packed encoding rules (PER), and gives one commonly stated reason: PER needs the schema even to find the structure, which requires significant tool support.

### The TLS presentation language

TLS describes its messages in a small notation that looks like C (RFC 9846, section 3). It is deliberately simple: big-endian integers of fixed sizes, structures without padding, and vectors with a length prefix. The size of the prefix comes from the declared maximum:

```text
opaque mandatory<300..400>;   2-byte length, because 400 needs two bytes
uint16 longer<0..800>;        2-byte length, up to 400 elements
opaque Datum[3];              fixed, no length prefix
```

There are no tags inside a structure, so it is compact, but it can only grow where the designers placed an extension list. The notation has no optional fields. A variant is chosen by an earlier enumerated value. For a security handshake this strictness is an advantage: there is little freedom for two implementations to disagree.

### Protocol Buffers

Protocol Buffers (protobuf) is a schema language, a code generator and a binary format. Each field is a record: a varint **tag** equal to `(field_number << 3) | wire_type`, then the value.

| Wire type | Name | Content |
|---|---|---|
| 0 | VARINT | Integers, booleans, enumerations |
| 1 | I64 | 8 bytes, little-endian |
| 2 | LEN | Varint length, then bytes: strings, nested messages, packed arrays |
| 3, 4 | SGROUP, EGROUP | Start and end of a group, deprecated |
| 5 | I32 | 4 bytes, little-endian |

The wire type is just enough for an old parser to skip a new field. It is not enough to know what the field is: a string, a nested message and a packed array all look like `LEN`. The bytes need the `.proto` schema to be understood.

Fields that are not set are simply absent. For a proto3 scalar field without the `optional` keyword, a value equal to the default is not sent, so the receiver cannot tell "zero" from "not set". Decide on purpose for each field whether that difference matters.

Serialized messages must be smaller than 2 GiB, and the documentation suggests another approach for messages larger than a megabyte. RFC 9996 registered the media types `application/protobuf` and `application/protobuf+json` in July 2026. It is an informational RFC about media types. The format itself is defined by the project's own documentation, not by an IETF standard.

### CBOR

CBOR (Concise Binary Object Representation, RFC 8949, an Internet Standard) uses a data model based on JSON's, with byte strings and more number types added. Its goals, in rough order, put small code first and small messages later. Every item starts with one byte: 3 bits of **major type** and 5 bits of additional information.

| Major type | Meaning | The argument is |
|---|---|---|
| 0 | Unsigned integer | The value |
| 1 | Negative integer | -1 minus the value |
| 2 | Byte string | Length in bytes |
| 3 | Text string (UTF-8) | Length in bytes |
| 4 | Array | Number of items |
| 5 | Map | Number of key-value pairs |
| 6 | Tag | A number that adds meaning to the next item |
| 7 | Floats and simple values | Depends on the value |

Additional information 0 to 23 is the argument itself. The values 24, 25, 26 and 27 mean that 1, 2, 4 or 8 more bytes hold it. The values 28 to 30 are reserved, and 31 is for indefinite length.

RFC 8949 separates two ideas that every specification should keep apart. **Well-formed** means the syntax is correct. A decoder MUST NOT return data that is not well-formed. **Valid** means the content also obeys further rules, such as no duplicate map keys and correct UTF-8. A decoder may leave validity checks to the application, but it has to document that choice.

CDDL (Concise Data Definition Language, RFC 8610) describes the structure of CBOR and JSON messages, so a CBOR protocol can still have a formal schema.

### MessagePack

MessagePack also encodes JSON-like data in binary, and its best case is as compact as CBOR's. The first byte mixes type and small values: `00` to `7f` are the integers 0 to 127, `80` to `8f` are small maps, `a0` to `bf` are short strings. Its specification is maintained by the project and is not an IETF standard.

Its history holds a lesson about extension space. The specification uses every first byte except `c1`, which is "never used". Early versions did not separate text from binary data. The upgrade guidelines in the current specification still describe a compatibility mode for that change. RFC 8949 appendix E.2 says that MessagePack's evolution is held back by the need to stay compatible with stored data while only few codes remain.

### FlatBuffers and Cap'n Proto

These two formats remove the parsing step. The message on the wire has the same layout as the message in memory, and generated accessors read a field directly from the receive buffer.

**FlatBuffers** stores a table as an offset to a small **vtable**, which lists where each field is, or 0 if it is absent. Reading a field takes a lookup in the vtable, then a read. Old and new schemas work together because a field missing from the vtable returns its default. Different field orders and layouts are allowed, so two implementations may produce different bytes for the same data.

**Cap'n Proto** gives each field a fixed position in a structure, measured in 8-byte words, with a data section and a pointer section. Values are stored XORed with their defaults, so an all-zero structure means "all defaults", and new fields can be placed in old padding. The unused bytes make messages larger, so an optional "packed" form removes zero bytes.

What you gain is random access. A receiver that needs 2 fields out of 200 touches only those. What you pay is size, and a new kind of parser risk: the message contains offsets that point somewhere else. Both projects are explicit about this. FlatBuffers accessors do not check offsets at run time, so untrusted data must first go through the separate verifier. The Cap'n Proto page says implementations MUST guard against bad pointers, overlapping pointers that make a small message look huge, and deep nesting. Its C++ library limits traversal to 64 MiB and depth to 64 pointers by default.

### JSON and other text formats

JSON (RFC 8259, an Internet Standard) is readable, available everywhere and easy to debug. For a protocol its costs are:

- **Size.** Field names repeat in every record, and numbers are decimal text.
- **No byte strings.** Binary data needs an encoding such as base64, which turns every 3 bytes into 4 characters.
- **Vague numbers.** RFC 8259 section 6 sets no required range. It says integers from -(2^53) + 1 to 2^53 - 1 are interoperable. A 64-bit identifier can silently change when it passes through software that uses double-precision numbers.
- **Undefined duplicates.** Names SHOULD be unique. If they are not, the behaviour of the receiver is "unpredictable" (section 4).

I-JSON (RFC 7493) is a stricter profile for protocols: UTF-8 only, no duplicate names, and large integers sent as strings. If you choose JSON, choose I-JSON.

HTTP header fields had a similar problem, with each field inventing its own syntax. Structured Fields (RFC 9651) now define common types with exact parsing algorithms. Any error makes the whole field fail, and section 1.1 explains that this strictness is intentional.

> [!warning] Two JSON parsers can read different data from the same bytes
> If a gateway checks a request with one parser and a server acts on it with another, a duplicate name can pass the check with one value and be used with another. The differences between common parsers are listed in "Where standards and implementations differ" below.

## Text or binary

| Aspect | Text | Binary |
|---|---|---|
| Debugging | Readable in any capture, if not encrypted | Needs a tool |
| Parsing | Scan every byte, handle escapes and whitespace | Jump by length |
| Ambiguity | Case, whitespace, number formats, escapes | Fewer choices, if well specified |
| Size | Larger, though it compresses well | Smaller |
| Exact numbers | Conversion needed, floats need care | Natural |

Readable captures matter less than they used to. Most traffic is encrypted, so a tool is needed anyway. HTTP moved from text framing in HTTP/1.1 to binary framing in HTTP/2, and [[35 - HTTP Semantics and HTTP 1.1]] shows the framing ambiguities that text allowed. **Rule of thumb:** use binary for framing and transport fields, where ambiguity is dangerous and size is paid on every message. Use text or CBOR for low-rate application data that people inspect. Test it by asking whether an engineer with only the specification could decode a captured message.

## Changing the format later

### Two directions of compatibility

- **Backward compatible:** new software can read old messages.
- **Forward compatible:** old software can read new messages.

A network protocol needs both, because you never upgrade all endpoints at once. Backward compatibility is mostly about defaults for missing fields. Forward compatibility depends entirely on what the *first* version did with things it did not understand. You cannot add it later.

### What to do with something unknown

| Policy | Meaning | Example |
|---|---|---|
| Ignore | Skip it and continue | HTTP/2 and HTTP/3 frames (RFC 9113 section 5.5, RFC 9114 section 9) |
| Preserve | Skip it, but pass it on | Protobuf unknown fields, BGP optional transitive attributes |
| Reject | Stop with an error | Unknown QUIC frame types (RFC 9000, section 12.4) |
| Ask the item | The type number itself says what to do | IPv6 options, CoAP options, BGP attribute flags |

The last policy is the most flexible. An extension's author decides whether old receivers may safely ignore it, and encodes that choice in a place that old receivers can already read:

- **IPv6 options:** the top 2 bits of the type say whether to skip the option, discard the packet, or discard it and send an ICMP error (RFC 8200, section 4.2).
- **CoAP options:** odd option numbers are critical and even ones are elective. Another bit tells proxies whether an unknown option is safe to forward (RFC 7252, section 5.4).
- **BGP attributes:** flag bits say whether an attribute is optional and whether it is passed on (RFC 4271, section 4.3). See [[14 - BGP and How the Internet Is Wired]].

QUIC frames show the opposite trade. They carry no general length, so an endpoint must know every frame type to parse a packet. RFC 9000 section 19.21 states the reason, efficient encoding, and the result: a new frame type must be negotiated first. The negotiation uses transport parameters, which are TLVs with an "ignore if unknown" rule. The hot path is compact, and the handshake is extensible.

Ignoring is wrong when the extension limits or protects something. RFC 6709 section 4.7 warns that silent discard is a problem for security functions, because the sender never learns that the protection was not applied.

### Rules for evolving a schema

| Change | Protobuf | FlatBuffers | Cap'n Proto |
|---|---|---|---|
| Add a field | Safe, with a new number | Safe at the end of a table, or with explicit `id` | Safe with a number larger than all others |
| Remove a field | Stop using it and reserve the number | Not allowed. Mark it `deprecated` | Not in the list of safe changes, so keep it |
| Rename a field | Safe in binary, breaks the JSON form | Safe in binary, breaks JSON | Safe |
| Change its number | Not safe | Not safe | Not safe |
| Change its default | Breaks assumptions between old and new readers | Not safe | Not in the list of safe changes |

> [!danger] Never reuse a field number
> The wire carries only the number. If number 4 once meant "email" and now means "password hint", old data is read as the wrong field with no error. The protobuf guide lists leaked personal data and data corruption among the results. Mark removed numbers as `reserved`, so that the compiler refuses to use them again.

### Unknown fields and intermediaries

Suppose A talks to C through B, and B runs old software. If B decodes a message and encodes it again, does a new field survive? Proto3 messages keep unknown fields and write them out again. The protobuf guide warns that they are lost if B converts the message to JSON or copies it field by field. FlatBuffers and Cap'n Proto share this problem whenever the intermediary rebuilds the message instead of forwarding the bytes.

```mermaid
sequenceDiagram
  participant A as Sender (new schema)
  participant B as Proxy (old schema)
  participant C as Receiver (new schema)
  A->>B: fields 1, 2, 5
  Note over B: 5 is unknown
  alt B preserves unknown fields
    B->>C: fields 1, 2, 5
  else B copies known fields only
    B->>C: fields 1, 2
    Note over C: 5 silently takes its default
  end
```

### Keep the extension point working

An extension point that nobody uses stops working, because some implementation will reject the first unknown value it ever sees. RFC 9413 section 4.1 gives an example: some servers closed the connection if a TLS ClientHello ended with an empty extension, and clients had to avoid sending that order. The remedy is to send unknown values on purpose from the beginning. TLS calls this GREASE (RFC 8701). QUIC reserves transport parameter identifiers of the form 31 × N + 27 for it (RFC 9000, section 18.1). [[50 - Protocol Design - Principles]] covers this in full.

## Canonical forms

### Why equal data can have different bytes

A format may allow several encodings of the same value: varints with extra bytes, map keys in any order, `1.0` or `1`, optional whitespace, lengths with leading zeros. That is harmless when a receiver only parses. It is a problem when someone compares, hashes, signs, caches or removes duplicates based on the bytes.

A **canonical** (or deterministic) form allows exactly one encoding for each value.

| Format | Canonical form |
|---|---|
| ASN.1 | DER. One encoding by design |
| CBOR | Core deterministic encoding (RFC 8949, section 4.2.1): shortest integers, lengths and floats, no indefinite lengths, map keys sorted by their encoded bytes |
| JSON | JCS, the JSON Canonicalization Scheme (RFC 8785, informational): no whitespace, defined number and string output, names sorted by UTF-16 code units |
| Cap'n Proto | Defined by the project: a single segment, preorder layout, trailing zero words removed |
| Protocol Buffers | None. The documentation says serialization "is not (and cannot be) canonical" |

Protobuf's reason is worth understanding. Unknown fields are preserved, but a parser cannot tell whether an unknown `LEN` field is a string or a nested message. It therefore cannot know whether the content should be normalised. **Forward compatibility and canonical form pull against each other.** The option called "deterministic" gives stable output only for one build of one program.

Even RFC 8949 leaves choices to the protocol, such as whether an integer value and an equal floating-point value are the same (section 4.2.2). JCS depends on double-precision numbers. A verified erratum (7920) adds that a parser SHOULD report an error for `-0`, because JCS would write it as `0`.

### Better: sign the bytes you sent

The most robust approach avoids canonicalisation. Sign the exact bytes, transmit those same bytes, and verify them **before** parsing. TLS 1.3 hashes the handshake messages as they were sent (RFC 9846, section 4.1). A certificate carries its signed part in DER and the signature next to it. If the signed data must sit inside another message, carry it as an opaque byte string, not as a nested structure that an intermediary might re-encode.

If you do need a canonical form, make receivers **reject** non-canonical input. Otherwise the rule is only a convention, and attackers will not follow it.

## Parsing safely

RFC 8949 section 10 gives the right starting point: assume all input is hostile, even if it came through a firewall or a secure channel, or is signed. A secure channel proves who sent the bytes. It does not prove that the bytes are well-formed.

### Length fields

A length in a message is a **claim** by the sender. The receiver has its own knowledge: how many bytes really arrived. Every length must be checked against that before use.

The best-known failure is Heartbleed (CVE-2014-0160). A TLS heartbeat message contains a 16-bit `payload_length`, the payload, and at least 16 bytes of padding. The receiver sends the payload back. RFC 6520 section 4 says that if `payload_length` is too large, the message MUST be discarded silently. OpenSSL 1.0.1 before 1.0.1g did not check, and copied memory beyond the message into its reply, which could include private keys. The specification was right. But the format carried the same information twice, in the record length and in the inner length, and that is what made a disagreement possible.

The rules, with the evidence behind them:

1. **Compare with subtraction, not addition.** `offset + length > size` can overflow and pass. `length > size - offset` cannot, if `offset <= size` always holds. The Linux ASN.1 decoder uses this form (`len > datalen - dp` in `lib/asn1_decoder.c`).
2. **An inner length must fit in its outer length,** and the outer content must be used up exactly. HTTP/3 requires a frame's length to match its fields exactly (RFC 9114, section 10.8).
3. **Check counts too.** A record count is not proof that the records exist (RFC 9267, section 6).
4. **Do not allocate from a claimed length.** A 5-byte CBOR head can announce a 4 GiB string. Read in chunks, or limit by the bytes actually received.
5. **Make every loop advance.** An offset that points back can form a cycle. DNS name compression allows pointers inside a message, and RFC 9267 section 2 documents the memory corruption and endless loops that followed in real implementations. See [[33 - DNS]].
6. **Limit depth.** One byte, `81`, opens a CBOR array of one item. A message of a million such bytes asks a recursive parser for a million stack frames. Protobuf's C++ library stops at 100 levels by default, and the kernel's ASN.1 decoder at 10.

### When two parsers disagree

A **parser differential** is one input that two programs read in different ways. It becomes a vulnerability when one program makes the security decision and the other one acts.

- **HTTP request smuggling:** a front end and a back end disagree about where a request ends, because it had both Content-Length and Transfer-Encoding. RFC 9112 section 6.3 now defines which one wins and says such a message ought to be handled as an error.
- **Duplicate keys:** one parser keeps the first value and another keeps the last. RFC 8949 section 5.6 requires a CBOR-based protocol to define what happens. It allows a rule that rejects the map, but not a rule that picks one of the values.
- **Overlong UTF-8:** RFC 3629 section 10 describes `C0 AE` being accepted as a dot, which let "/../" pass a filter. It says this was used by a widespread virus that attacked web servers in 2001.

The common cause is a specification that leaves an outcome open, or a receiver that repairs bad input. RFC 9413 argues for clearly specified, fatal errors: tolerance hides faults until they become part of the protocol.

### Order of work in a receiver

```mermaid
flowchart TD
  A["Bytes arrive"] --> B{"Message size within limit?"}
  B -- "no" --> X["Reject with a defined error"]
  B -- "yes" --> C{"Authentic? (AEAD tag, MAC or signature)"}
  C -- "no" --> Y["Drop"]
  C -- "yes" --> D{"Well-formed? Lengths, depth, counts"}
  D -- "no" --> X
  D -- "yes" --> E{"Valid? Ranges, duplicates, UTF-8, required fields"}
  E -- "no" --> X
  E -- "yes" --> F["Handle unknown items by the stated policy"]
  F --> G["Act on a typed value, never on raw bytes"]
```

Finish all checks before changing any state. If parsing and acting are mixed, a message that fails halfway leaves half of its effects behind. The authentication step uses a MAC (message authentication code, a keyed checksum), a signature, or an AEAD cipher (one that encrypts and authenticates together). [[30 - Cryptography for Protocol Designers]] covers these.

## Compression

### What it saves and what it costs

Compression removes repetition. Text formats gain most, because names and structure repeat. It costs CPU time, memory for the history window, and sometimes delay.

The receiver takes on a risk: a tiny message can expand enormously. DEFLATE (RFC 1951), used by gzip, can reach a limit of 1032:1 according to the zlib authors. Defences that standards already use:

- **State the uncompressed size and enforce it.** TLS certificate compression carries `uncompressed_length`. The receiver MUST limit the output to that size, and MUST abort if it is exceeded (RFC 8879, sections 4 and 5).
- **Limit the window.** RFC 9659 caps the Zstandard window at 8 MB for HTTP, so a sender cannot demand unlimited memory.
- **Count output bytes while decompressing,** and stop at the limit. Do not decompress first and check later.

### Compression leaks through length

Encryption hides content but not length. Compression makes the length depend on the content. If an attacker can put chosen text in the same compressed data as a secret, and can see the size, then a correct guess is repeated text and the message gets shorter.

- **CRIME** (2012) recovered cookies when TLS-level compression was used.
- **BREACH** (2013) did the same to HTTP response bodies compressed with ordinary HTTP compression. No TLS version or cipher prevents it (RFC 7457, section 2.6).

What standards did about it:

- TLS 1.3 removed compression from the record layer.
- HTTP/2 forbids compressing confidential and attacker-controlled data together on a secure channel, unless separate dictionaries are used (RFC 9113, section 10.6).
- HPACK, the HTTP/2 header compressor, matches only whole header values, so an attacker must guess a complete value and not one character at a time. RFC 7541 section 7.1.1 says this mitigates the attack but does not fully prevent it: values that are easy to guess remain at risk.

Padding only raises the number of guesses needed (RFC 7541, section 7.1). The structural fix is to keep secrets and attacker-controlled data in different compression contexts, or not to compress the secret at all.

Shared history has a second cost. If message 2 is compressed using message 1, then losing message 1 blocks message 2. On an unordered transport this brings back head-of-line blocking. It is the reason why HTTP/3 uses QPACK instead of HPACK ([[36 - HTTP 2 and HTTP 3]]).

## Worked examples

> [!info] How these examples were made
> All bytes are illustrative. They were produced offline with small encoders written for this file. The encoders were first checked against the examples in RFC 8949, RFC 9000, RFC 7541 and the protobuf guide. The protobuf bytes were also produced by the Python protobuf library (4.21.12), and the DER bytes were decoded with `openssl asn1parse`. The Cap'n Proto bytes were laid out by hand from the encoding page and were not checked with its compiler. Nothing was sent on a network.

### One record in nine formats

The record is: id = 300, temp = -5, name = "eth0", ok = true.

| Encoding | Bytes | Notes |
|---|---|---|
| TLS-style structure | 12 | uint32, int16, 1-byte length and text, 1 byte |
| Protocol Buffers | 13 | `sint32` for temp |
| CBOR, integer keys | 15 | Keys 1 to 4 |
| MessagePack, integer keys | 15 | Keys 1 to 4 |
| DER SEQUENCE | 18 | No field numbers, order gives the meaning |
| Fixed layout, 16-byte name | 23 | 12 bytes of the name are padding |
| CBOR or MessagePack, text keys | 27 | The names cost 12 bytes more than integer keys |
| Cap'n Proto, with stream header | 40 | 19 when packed |
| JSON, no spaces | 44 | |

The size order is not a ranking. The 12-byte form cannot gain a field without a new version. The 40-byte form can be read without parsing. The 27-byte forms can be printed by a tool that has never seen the schema.

### Protocol Buffers, byte by byte

```text
08 ac 02 10 09 1a 04 65 74 68 30 20 01
```

| Bytes | Decode |
|---|---|
| `08` | 0x08 = 1 × 8 + 0: field 1, VARINT |
| `ac 02` | 0x2c + (0x02 × 128) = 44 + 256 = 300 |
| `10` | 0x10 = 2 × 8 + 0: field 2, VARINT |
| `09` | ZigZag 9 is odd, so -(9 + 1) / 2 = -5 |
| `1a` | 0x1a = 26 = 3 × 8 + 2: field 3, LEN |
| `04` | 4 bytes follow |
| `65 74 68 30` | "eth0" |
| `20` | 0x20 = 32 = 4 × 8 + 0: field 4, VARINT |
| `01` | true |

If temp were declared `int32`, the same -5 would be `10 fb ff ff ff ff ff ff ff ff 01`: 11 bytes in place of 2.

Two experiments with the same library show rules from the main text. Appending `2a 03 61 62 63` (an unknown field 5) and then `08 07` (field 1 again) still parses. The id becomes 7, because the last value wins, and the unknown field is written out again when the message is serialized. The bytes `08 ac 82 80 80 00`, with an overlong varint, also decode to 300, but are written back as `08 ac 02`. The bytes changed and the meaning did not.

### CBOR, byte by byte

```text
a4 01 19 01 2c 02 24 03 64 65 74 68 30 04 f5
```

| Bytes | Decode |
|---|---|
| `a4` | 101 00100: major type 5 (map), 4 pairs |
| `01` | Key 1 |
| `19 01 2c` | 000 11001: unsigned, 2-byte argument, 0x012c = 300 |
| `02` | Key 2 |
| `24` | 001 00100: negative, argument 4, value -1 - 4 = -5 |
| `03` | Key 3 |
| `64 65 74 68 30` | 011 00100: text of 4 bytes, "eth0" |
| `04` | Key 4 |
| `f5` | true |

This is already deterministic: shortest forms, and keys in byte order. RFC 8949's order can surprise you. It sorts by encoded bytes, so 10 (`0a`) comes before 100 (`18 64`), which comes before -1 (`20`).

### The number 300 in five integer encodings

| Encoding | Bytes | Arithmetic |
|---|---|---|
| Base-128 | `ac 02` | 300 = 2 × 128 + 44. Low group first: 44 + 128 = 0xac, then 2 |
| QUIC | `41 2c` | 300 = 0x012c. Prefix 01 (2 bytes) adds 0x4000, giving 0x412c |
| CBOR | `19 01 2c` | Type 0, code 25, then 2 bytes |
| MessagePack | `cd 01 2c` | uint 16 marker, then 2 bytes |
| HPACK, 5-bit prefix | `1f 8d 02` | Prefix full (31). 300 - 31 = 269 = 2 × 128 + 13. 13 + 128 = 0x8d, then 2 |

### Nested lengths in a TLS extension

The server name extension for example.com, using the structures in RFC 6066 section 3:

```text
00 00 00 10 00 0e 00 00 0b 65 78 61 6d 70 6c 65 2e 63 6f 6d
```

| Bytes | Field | Check |
|---|---|---|
| `00 00` | Extension type 0, server_name | |
| `00 10` | Extension length 16 | 20 bytes in total - 4 of header = 16 |
| `00 0e` | List length 14 | 16 - 2 = 14 |
| `00` | Name type 0, host_name | |
| `00 0b` | Name length 11 | 14 - 1 - 2 = 11 |
| 11 bytes | "example.com" | Ends exactly at the end of all three containers |

Three lengths describe one string. They must agree, and the parser must check each one against its container. If the name length said 200, the check is `200 > 11`, so reject.

### Reading a field without parsing: FlatBuffers

The FlatBuffers internals page documents a 56-byte example buffer for a table with `hp` = 50. To read `hp`:

1. Bytes 0 to 3 hold 20, so the root table starts at byte 20.
2. The table starts with 16. The vtable is at 20 - 16 = 4.
3. `hp` is the third field, so its vtable entry is at 4 + 4 + 2 × 2 = 12. That entry holds 20.
4. The value is at 20 + 20 = 40. The two bytes there are `32 00`, which is 50.

There were four small reads and no scan. But the numbers 20, 16 and 20 all came from the message. An attacker can choose them, which is why the verifier exists.

### A length check that overflows

A 32-bit parser is at offset 0x20 in a 0x100-byte buffer and reads a length of 0xfffffff0.

```text
Wrong:  offset + length = 0x20 + 0xfffffff0 = 0x100000010, truncated to 0x10
        0x10 > 0x100 ?        no, so the check passes
Right:  size - offset   = 0x100 - 0x20 = 0xe0
        0xfffffff0 > 0xe0 ?   yes, so reject
```

### The heartbeat arithmetic

A heartbeat message of 24 bytes has 1 byte of type, 2 bytes of length and at least 16 bytes of padding. The largest honest payload is 24 - 1 - 2 - 16 = 5 bytes. A `payload_length` of 16,384 fails the check `16384 > 5`. This is the only line of code that was needed.

### Compression expansion and compression leakage

**Expansion.** 100,000,000 zero bytes compressed with zlib level 9 became 97,209 bytes. That is 100,000,000 / 97,209 ≈ 1029:1, close to the documented limit. A 1 MB upload limit therefore allows roughly 1 GB after decompression.

**Leakage.** A small invented page contains the secret `token=7f3a9c21` and also repeats the visitor's search text. Each guess has the same length, so the uncompressed page is always 87 bytes:

| Text supplied by the visitor | Compressed size |
|---|---|
| `token=ZQXWVKJP` (nothing right) | 85 bytes |
| `token=7ZQXWVKJ` (first character right) | 85 bytes |
| `token=7f3a9cXY` (first six right) | 80 bytes |
| `token=7f3a9c21` (all right) | 77 bytes |

Encryption would hide the page but not these sizes. One correct character made no visible difference here, because it saved less than a whole byte. That noise makes the attack slower. It does not remove the signal.

## Design lessons

1. **Put a small fixed header in front and an extensible part behind it.**
   - *Decision:* fields that every message needs get fixed positions. Everything else is a TLV or a typed frame.
   - *Trade-off:* fixed fields are cheap and fast but can never change. TLVs cost bytes and a loop.
   - *Evidence:* HTTP/2 uses a 9-byte fixed frame header with a type and length (RFC 9113, section 4.1). TLS 1.3 kept its old fixed ClientHello fields and moved version negotiation into an extension (RFC 9846, section 4.3.1).

2. **Write the unknown-item rule in version 1, and let the item choose.**
   - *Decision:* reserve a bit in the type number that means "reject if you do not understand this".
   - *Trade-off:* it halves the number space, and extension authors must choose correctly.
   - *Evidence:* CoAP's odd and even option numbers (RFC 7252, section 5.4.6), IPv6's two action bits (RFC 8200, section 4.2). RFC 6709 section 4.7 explains why silent discard alone is not enough for security features.

3. **If you drop the length to save bytes, negotiate every new type.**
   - *Decision:* choose between skippable items and compact ones, for each layer separately.
   - *Trade-off:* QUIC frames are smaller, but an endpoint cannot send a frame type that its peer does not know.
   - *Evidence:* RFC 9000 section 19.21 states this trade directly. Transport parameters, which do carry lengths, are used to negotiate.

4. **Do not carry the same fact twice.**
   - *Decision:* one length for each boundary. If a second is unavoidable, say that a mismatch is a fatal error.
   - *Trade-off:* redundancy looks like a helpful check, but only if everyone checks it.
   - *Evidence:* Heartbleed came from an unchecked inner length (RFC 6520 section 4, CVE-2014-0160). Request smuggling comes from two ways to give one body length (RFC 9112, section 6.3).

5. **Allow one encoding per value, or say clearly that bytes are not identity.**
   - *Decision:* either require the shortest form and reject others, or forbid comparing and hashing encoded messages.
   - *Trade-off:* strict minimal encoding stops a sender from reserving space for a length and filling it in later. QUIC allows longer forms, except for frame types.
   - *Evidence:* RFC 9000 section 16, RFC 8949 section 4.2, and the protobuf page on why its serialization is not canonical.

6. **Sign bytes, not structures.**
   - *Decision:* authenticate the exact transmitted bytes, before parsing them.
   - *Trade-off:* intermediaries cannot rewrite the signed part, even harmlessly.
   - *Evidence:* the TLS 1.3 transcript hash covers messages as sent (RFC 9846, section 4.1). JCS needed a complete RFC to canonicalise JSON, and later a verified erratum about negative zero.

7. **Publish limits as part of the protocol.**
   - *Decision:* state maximum message size, nesting depth, item count and decompressed size, and the error for each.
   - *Trade-off:* a limit can become too small one day. Without a stated limit, each implementation invents its own, and large messages work with some peers only.
   - *Evidence:* HTTP/2 negotiates its maximum frame size (RFC 9113, section 4.1). RFC 8879 makes the uncompressed length mandatory. RFC 9659 had to turn a recommended Zstandard window limit into a requirement.

8. **Make code points plentiful and never reuse them.**
   - *Decision:* use 16-bit or varint type numbers, a private-use range, and permanent retirement of old numbers.
   - *Trade-off:* one more byte for each item.
   - *Evidence:* RFC 6709 section 4.4 describes how the 8-bit type space of EAP (Extensible Authentication Protocol) with first-come allocation ran towards exhaustion. MessagePack has one unused first byte left.

9. **Design compression around who controls the data.**
   - *Decision:* never compress a secret together with data from someone else. Keep compression state independent between messages that may be lost or reordered.
   - *Trade-off:* smaller contexts compress less.
   - *Evidence:* CRIME and BREACH (RFC 7457, section 2.6), and the rule in RFC 9113 section 10.6.

10. **Reuse a format unless you can say why not.**
    - *Decision:* start from TLS notation or QUIC-style fields for a transport header, and from CBOR or protobuf for application data.
    - *Trade-off:* a general format wastes some bytes. A private format needs its own specification, parser, fuzzer and dissector.
    - *Evidence:* RFC 6709 section 4.3 says widely supported encodings give better interoperability and easier extension. [[53 - Specifying, Testing and Deploying a Protocol]] shows the full cost of a new one.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Numbers are huge or strange, but constant | Byte order mismatch, or a field read at the wrong offset | Convert in one place. Test with a value whose bytes all differ, such as 0x01020304 |
| Large identifiers are off by a small amount | A JSON parser stored a 64-bit integer as a double | Send integers beyond 2^53 - 1 as strings (RFC 7493, section 2.2) |
| Negative numbers make messages large | Protobuf `int32` or `int64` used for negative values | Use `sint32` or `sint64`. This is not wire-compatible, so use a new field number |
| New field disappears between two updated services | An old intermediary decoded the message and copied only known fields | Forward the original bytes, or use a library that preserves unknown fields |
| Field has valid but wrong content after an upgrade | A field number was reused | Use a new number. Reserve all old ones |
| Two messages arrive as one merged message | Protobuf sent over a stream without framing | Add a length prefix for each message |
| Signature or hash check fails although the data looks equal | The message was decoded and encoded again | Verify the received bytes. Keep the signed part as opaque bytes |
| Cache or duplicate detection misses at random | Serialized bytes were used as a key | Build the key from chosen fields |
| Connection fails only with newer peers | A receiver rejects unknown types or non-zero reserved bits | Ignore them as specified. Test with GREASE-style values |
| Crash or memory leak with malformed input | A length, count or offset was trusted | Check against the bytes received. Fuzz the parser |
| Memory use jumps on small requests | Decompression, or allocation from a claimed length | Limit output while decompressing. Allocate as data arrives |
| A security filter is bypassed | The filter and the application parse the input differently | Use one parser, reject duplicates, and pass on the re-encoded parsed value |

## Debugging

Start with the raw bytes, not with the decoded object. A decoder that is wrong hides its own error.

| Tool | Use |
|---|---|
| `xxd` or `hexdump -C` | See the exact bytes |
| `protoc --decode_raw` | Print protobuf field numbers and values without a schema |
| `protoscope` | Disassemble protobuf into readable text |
| `openssl asn1parse -inform DER -in file` | Show the tag, length and nesting of DER |
| Wireshark dissectors | Decode known protocols inside a capture ([[46 - Measuring and Debugging Networks]]) |
| `flatc --conform old.fbs new.fbs` | Check that a FlatBuffers schema evolved legally |

A method for "the receiver says the message is malformed":

1. Capture the bytes at the sender's encoder and at the receiver's decoder, and compare them. If they differ, the problem is framing or transport, not serialization.
2. Decode by hand to the first wrong item. In TLV formats, the real error is usually the length *before* the place where the parser failed.
3. Check the schema version at both ends, and every intermediary between them.
4. Test with the examples in the specification. RFC 8949 appendix A has encoded values, and appendix F lists inputs that must be rejected.
5. Try the same input with a second implementation. If the results differ, one is wrong or the specification is ambiguous. Both are worth knowing.

### Where standards and implementations differ

| Topic | What the standard says | What the implementation does | What it means for you |
|---|---|---|---|
| Duplicate names in JSON | Names SHOULD be unique, otherwise behaviour is unpredictable (RFC 8259, section 4). I-JSON forbids duplicates (RFC 7493, section 2.3) | Python's `json` module keeps only the last value (Python 3.15 documentation). Go's `encoding/json` replaces or merges with later values. The newer `encoding/json/v2` returns an error (Go package documentation) | Reject duplicates at the edge. Never check with one parser and act with another |
| Letter case of JSON names | Comparing names code unit by code unit is the interoperable way (RFC 8259, section 8.3) | Go's `encoding/json` (v1) prefers an exact match but also accepts a match that ignores case. With Go 1.27.4, `{"role":"user","ROLE":"admin"}` sets a `role` field to "admin" | A filter that looks only for `role` sees "user". Use v2 or strict options for security decisions |
| NaN and Infinity in JSON | Not permitted (RFC 8259, section 6) | Python's `json` accepts and writes them by default. `allow_nan=False` makes the encoder refuse | Other parsers may reject the whole message |
| DER in certificates | Data to be signed is DER encoded (RFC 5280, section 4.1). DER always uses definite lengths (RFC 5934, section 1.4) | The Linux kernel's X.509 parser uses a BER decoder that also accepts indefinite and non-minimal lengths, and refuses input above 65,535 bytes (Linux v7.4 `lib/asn1_decoder.c`, `crypto/asymmetric_keys/x509_cert_parser.c`) | Do not use the kernel's acceptance as proof of strict DER. Do not identify a certificate by its bytes after re-encoding |
| UTF-8 in protobuf strings | The encoding guide says a string is valid UTF-8. RFC 9996 section 6 says validation of string fields is optional | It depends on the language library and the schema's feature settings | Validate text yourself before using it in names, paths or comparisons |

## Checklist

- [ ] Every field has a stated size, byte order, unit and allowed range.
- [ ] The rule for unknown types, unknown enumeration values and reserved bits is written down for version 1.
- [ ] An extension can say "reject me if you do not understand me".
- [ ] Duplicates, ordering and trailing bytes each have one defined outcome.
- [ ] Each boundary is described by one length. Any mismatch is a fatal error.
- [ ] Length checks use subtraction, and every length is compared with the bytes actually received.
- [ ] Limits exist for size, depth, count and decompressed size, and are published.
- [ ] Varint decoding has a maximum length, and overlong forms are either allowed or rejected on purpose.
- [ ] Removed field numbers are reserved forever.
- [ ] Signatures cover transmitted bytes and are verified before parsing.
- [ ] No secret shares a compression context with data that someone else controls.
- [ ] The specification has test vectors, including inputs that must be rejected.
- [ ] The parser has been fuzzed, and two independent implementations agree.

## Try it yourself

1. **Two versions, one proxy.** Define a small schema in any format above and write a sender, a proxy with an older schema, and a receiver, all on loopback. Goal: find out which of your proxy's code paths keep a field it does not know.
2. **Break your own parser.** Write a TLV parser in a language of your choice. Goal: find how it behaves with a zero length, a length one byte too long, 10,000 nested items, and a varint that never ends.
3. **Find a parser differential.** Take two JSON libraries on your machine and feed both the same odd inputs: duplicate names, very large integers, `1e400`, unpaired surrogates. Goal: list every input on which they disagree.
4. **Watch compression leak.** Compress a text that contains a made-up secret together with your own guesses. Goal: see how much of a guess must be right before the size changes, and what random padding does to your measurements.

## Sources

Standards. The status of each RFC was checked in the RFC index. The errata pages for RFC 8785, 8949 and 9000 were read on 2026-12-24.

- RFC 1951, DEFLATE Compressed Data Format Specification version 1.3.
- RFC 3629, UTF-8, a transformation format of ISO 10646.
- RFC 4271, A Border Gateway Protocol 4 (BGP-4).
- RFC 4506, XDR: External Data Representation Standard.
- RFC 5280, Internet X.509 Public Key Infrastructure Certificate and CRL Profile.
- RFC 5934, Trust Anchor Management Protocol (TAMP), section 1.4 on BER and DER.
- RFC 6066, TLS Extensions: Extension Definitions.
- RFC 6520, TLS and DTLS Heartbeat Extension.
- RFC 6709, Design Considerations for Protocol Extensions.
- RFC 7252, The Constrained Application Protocol (CoAP).
- RFC 7457, Summarizing Known Attacks on TLS and DTLS.
- RFC 7493, The I-JSON Message Format.
- RFC 7541, HPACK: Header Compression for HTTP/2.
- RFC 8200, Internet Protocol, Version 6 (IPv6) Specification.
- RFC 8259, The JavaScript Object Notation (JSON) Data Interchange Format.
- RFC 8610, Concise Data Definition Language (CDDL), updated by RFC 9682.
- RFC 8701, Applying GREASE to TLS Extensibility.
- RFC 8742, CBOR Sequences.
- RFC 8785, JSON Canonicalization Scheme (JCS), with verified erratum 7920.
- RFC 8878, Zstandard Compression and the 'application/zstd' Media Type, updated by RFC 9659, Window Sizing for Zstandard Content Encoding.
- RFC 8879, TLS Certificate Compression.
- RFC 8949, Concise Binary Object Representation (CBOR), which replaced RFC 7049.
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport.
- RFC 9112, HTTP/1.1. RFC 9113, HTTP/2. RFC 9114, HTTP/3.
- RFC 9267, Common Implementation Anti-Patterns Related to DNS Resource Record Processing.
- RFC 9293, Transmission Control Protocol (TCP).
- RFC 9413, Maintaining Robust Protocols.
- RFC 9651, Structured Field Values for HTTP, which replaced RFC 8941.
- RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3, which replaced RFC 8446.
- RFC 9996, Media Types for Protocol Buffers.

The ASN.1 encoding rules are defined in ITU-T X.690. That text could not be fetched for this file. The statements about BER and DER rely on RFC 5280, RFC 5934, RFC 8949 appendix E, the Linux decoder source and the output of OpenSSL 3.5.6.

Project documentation, read 2026-12-24:

- Protocol Buffers: the Encoding, Language Guide (proto3), ProtoJSON Format, Techniques, Best Practices and "Proto Serialization Is Not Canonical" pages, from the GitHub repository `protocolbuffers/protocolbuffers.github.io`. The recursion limit is from `protocolbuffers/protobuf` at tag v37.1, `src/google/protobuf/io/coded_stream.cc`.
- MessagePack specification, from the GitHub repository `msgpack/msgpack`.
- FlatBuffers internals and evolution pages, from the GitHub repository `google/flatbuffers`, and the C++ page on flatbuffers.dev.
- Cap'n Proto encoding and schema language pages, capnproto.org.
- Python `json` module documentation, and the Go `encoding/json` package documentation.
- zlib technical details, zlib.net.

Source code: Linux v7.4 `lib/asn1_decoder.c`, `crypto/asymmetric_keys/x509_cert_parser.c`, `include/uapi/linux/netlink.h` and `Documentation/core-api/unaligned-memory-access.rst`.

Security history: the NVD (US National Vulnerability Database) entry for CVE-2014-0160 (read 2026-12-24) and breachattack.com (read 2026-12-24).

## Self-check questions

1. A receiver gets a QUIC frame type it does not know. Why can it not skip the frame, when an HTTP/3 receiver can skip an unknown HTTP/3 frame?
2. Why does protobuf need 10 bytes for the `int32` value -1, and how does `sint32` avoid that?
3. Your protocol signs a protobuf message by re-encoding the decoded object and checking the signature over the result. Name two ways this fails with honest peers.
4. Why is `offset + length > size` a dangerous check?
5. A new option tells the receiver to encrypt its replies. Should an old receiver ignore it?
6. All traffic is encrypted with TLS 1.3. How can compression still reveal a session token in a response body?
7. A CBOR item is well-formed but contains the same map key twice. What may a CBOR-based protocol say about this case?
8. What does FlatBuffers gain by not parsing, and what must a receiver of untrusted data do first?

> [!success]- Answers
> 1. QUIC frames have no general length field, so the end of an unknown frame cannot be found (RFC 9000, section 19.21). HTTP/3 frames always carry a type and a length.
> 2. `int32` sends the value as a 64-bit two's complement number, whose high bits are all ones, and 64 bits need ten 7-bit groups. `sint32` uses ZigZag, which maps -1 to 1, so it takes one byte.
> 3. Field order may differ between libraries, versions or even runs. Unknown fields may be placed elsewhere or be lost. Overlong varints are also rewritten in shorter form. Verify the received bytes instead.
> 4. The sum can overflow the integer type and become small, so the check passes. Compare `length > size - offset`, after making sure that `offset <= size`.
> 5. No. Silent discard would leave the sender believing that the protection is active. The option must be marked critical, so that the receiver rejects it, or be negotiated first (RFC 6709, section 4.7).
> 6. TLS hides content, not length. If the response also contains text chosen by the attacker, a guess that matches the token compresses better, and the message gets shorter. This is BREACH.
> 7. It must define the outcome. It may say that the map is malformed and that decoding stops with an error. It may not choose one of the entries (RFC 8949, section 5.6).
> 8. It gains direct access to single fields without scanning or copying. The offsets come from the message, so the receiver must run the verifier before the first access.

**Next:** [[39 - Peer-to-Peer and Overlay Networks]]
