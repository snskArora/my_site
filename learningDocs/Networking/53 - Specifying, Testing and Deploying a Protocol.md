#networking #design

# Specifying, Testing and Deploying a Protocol

> [!abstract] What you will learn
> - What a protocol specification must contain so that a stranger can build a working implementation from it.
> - How to use requirement keywords, state tables, packet diagrams and formal notations, and what each one fails to say.
> - How to write test vectors that catch mistakes, including vectors that must be rejected.
> - How to get a port, protocol number, EtherType or other code point, and what to use before you have one.
> - How the Internet Engineering Task Force (IETF) turns an idea into a standard, and how long that takes.
> - How to test with a model checker, a fuzzer, an emulated network and other people's implementations, and what each can miss.
> - How to roll a protocol out in stages, measure it honestly and switch it off.

## Summary

A design becomes a protocol when two parties who have never spoken can implement it separately and their programs work together. Everything in this file serves that one test.

The work has five parts. **Specify** the messages, the states and, above all, what a receiver does with input that is wrong. **Reserve** the numbers that tell the rest of the world what your packets are. **Check** the design before writing much code, by exploring its states with a model checker. **Test** the code with vectors, fuzzing, emulated networks and independent implementations. **Deploy** in small, reversible steps while measuring a control group.

| Tool | Question it answers | What it cannot tell you |
|---|---|---|
| Written specification | What should happen? | Whether the text is clear to someone else |
| Model checker | Can the design reach a bad state? | Whether the code follows the design, or what happens beyond the limits you set |
| Test vectors | Do both sides agree on these exact bytes? | Anything about bytes you did not list |
| Fuzzer | Does the parser survive hostile input? | Whether an accepted message means the right thing |
| Interoperability test | Do independent readers of the text agree? | How real networks treat the packets |
| Network emulation | Does it cope with this loss, delay and reordering? | Which conditions users really have |
| Staged deployment | Does it work on real paths, for real users? | Why a failure happened, unless you built in the reporting |

No row replaces another. [[50 - Protocol Design - Principles]] and [[51 - Protocol Design - Reliability, Performance and Security]] cover the design choices themselves. This file starts when those choices are made.

> [!info] The running example
> This file uses a small invented protocol called **Tally**. A client reports a counter value to a server, one message at a time, and the server acknowledges it. Tally exists only for teaching. It has no authentication, so it is not fit for a real network. Tally's code, bytes and results below were produced offline for this file. Nothing was sent on a network.

## What a specification must contain

An RFC (Request for Comments, the document series in which internet standards are published) is a useful model even if you never publish one. The IETF's author site lists the sections every draft must have: abstract, status, copyright, introduction, security considerations, IANA considerations, references and authors' addresses. IANA is the Internet Assigned Numbers Authority, which keeps the registries of protocol numbers. That list covers the frame. The content is up to you, and the following order works well.

| Part | What the reader needs from it |
|---|---|
| Problem and scope | What the protocol is for, where it may be used, and where it must not be |
| Overview | The parties, the trust between them, and one normal exchange |
| Message formats | Every field: size, byte order, legal values, and what to do with illegal ones |
| Behaviour | States, events, actions, timers and limits |
| Error handling | One defined reaction to each kind of bad input |
| Versions and extensions | How new features arrive, and what old implementations do with them |
| Operations | Defaults, configuration, what to log and count, how to migrate |
| Security considerations | Attacks in scope, attacks out of scope, and what risk remains |
| Privacy considerations | What an observer learns, and what can be linked |
| Registries | Which numbers you use, and who may add new ones |
| Test vectors | Exact bytes, valid and invalid |

RFC 4101 (Writing Protocol Models) explains why the overview comes before the bit layouts. It says a model must answer three questions: what problem the protocol solves, what messages are sent and what they mean, and which important features are not obvious. Detailed bit diagrams do not belong in that part.

**Documented:** RFC 3552 section 5 requires IETF authors to state which attacks are out of scope and why, which are in scope, and which of those the protocol resists. At least eavesdropping, replay, message insertion, deletion, modification and man-in-the-middle must be considered, and possible denial of service must be identified. It also says that "run it over a lower-layer security protocol" is not enough. You must state which protections you expect from that layer. RFC 6973 gives similar guidance for privacy.

### Say what the receiver does

Most specifications describe the sender well and the receiver poorly. RFC 2360 section 2.9 advises describing the two separately, and says that reception needs the most detail. For each field, answer three questions: what may a sender write, what must a receiver do with every other value, and does the reaction affect one option, one message or the whole connection?

Reserved fields show the difference. RFC 6709 section 4.2 describes the usual rule, "must be zero on transmission, must be ignored on reception". It then names a common mistake: a receiver that checks for zero and rejects anything else. Such code breaks on the day the field gets a meaning. If the text says only "reserved, set to zero", some implementers will make that mistake.

The old advice to be liberal in what you accept does not fill the gap. RFC 9413, from the Internet Architecture Board (IAB), explains how silent tolerance becomes permanent: a flawed sender is accepted, it spreads, and every new receiver must then accept the flaw too. Defined tolerance (ignore unknown options) is healthy. Undefined tolerance (guess what was meant) is not. See [[50 - Protocol Design - Principles]].

## Requirement keywords

RFC 2119 and RFC 8174 together form BCP 14 (Best Current Practice 14), which gives certain capitalised words a fixed meaning.

| Keyword | Meaning | Use it when |
|---|---|---|
| MUST, REQUIRED, SHALL | Absolute requirement | Breaking it breaks interoperability or causes harm |
| MUST NOT, SHALL NOT | Absolute prohibition | Same |
| SHOULD, RECOMMENDED | There may be valid reasons to ignore it, once the full effects are understood | You can name such a reason |
| SHOULD NOT, NOT RECOMMENDED | There may be valid reasons to do it anyway | You can name such a reason |
| MAY, OPTIONAL | Truly optional | Both choices still interoperate |

Three details are often missed.

- Since RFC 8174, the words have the special meaning only in capitals. A lower-case "must" is ordinary English.
- The keywords are not compulsory. RFC 8174 says that much normative text does not use them and is still normative.
- MAY puts a duty on the other side. An implementation without the option MUST be prepared to work with one that has it, and the reverse (RFC 2119 section 5).

RFC 2119 section 6 also limits their use: they must be used only where needed for interoperation or to limit harmful behaviour, and not to impose a particular method on implementers.

> [!tip] Rule of thumb
> Write each MUST so that a test could fail it. "The receiver MUST handle errors correctly" cannot be tested. "The receiver MUST discard the whole message if Length differs from the datagram payload size" can. To test your text, ask someone to write one test per MUST without talking to you. Each question they ask marks a gap. For each SHOULD, add the valid exception to the text. If you cannot think of one, it is probably a MUST.

## Describing messages

### Choosing a notation

| Notation | Good at | Blind spots |
|---|---|---|
| Bit diagram, 32 bits wide | Fixed binary headers | Variable or optional fields, and any rule about values |
| QUIC style, `Name (bits)` | Variable-length and optional fields | RFC 9000 section 1.3 says it summarises elements and does not define them. The prose does |
| TLS presentation language | Nested binary structures and length-prefixed lists | Its own RFC calls it "somewhat casually defined" (RFC 9846 section 3) |
| ABNF | Text protocols | Numeric ranges, lengths that depend on other fields, meaning |
| CDDL | Messages encoded in CBOR or JSON | Other encodings |
| ASN.1, protobuf and similar | Generated encoders and decoders | Behaviour. See [[38 - Serialization and Wire Formats]] |

CBOR (Concise Binary Object Representation) is a compact binary data format. CDDL (Concise Data Definition Language, RFC 8610, updated by RFC 9682) describes its structures.

RFC 2360 section 3.1 gives the preferred form for a bit diagram: rows of long words in network byte order with bit numbers on top. Reading them is covered in [[01 - How a Packet Travels]]. The Tally header looks like this.

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|Version| Resv  |     Type      |            Length             |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                           Sequence                            |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                          Options ...
+-+-+-+-+-+-+-+-+-+-+-+-
```

The same message in the QUIC style, where each number is a length in bits:

```text
Tally Message {
  Version (4) = 1,
  Reserved (4),
  Type (8),
  Length (16),
  Sequence (32),
  Option (16..) ...,
}

Option {
  Option Type (8),
  Option Length (8),
  Option Value (..),
}
```

Neither picture is a specification yet. This table is closer, because it says what to do with bad values.

| Field | Bits | Sender | Receiver |
|---|---|---|---|
| Version | 4 | MUST be 1 | MUST discard the message if it is not 1 |
| Reserved | 4 | MUST be 0 | MUST ignore the value |
| Type | 8 | 1 is REPORT, 2 is ACK | MUST discard other values |
| Length | 16 | Size of the whole message in bytes, header included | MUST discard if it differs from the UDP payload size |
| Sequence | 32 | See the state table | See the state table |
| Option Type | 8 | 1 is Counter. Values of 0x80 and above mark critical options | MUST skip an unknown type below 0x80. MUST discard the message for an unknown type of 0x80 or above |
| Option Length | 8 | Size of Option Value only, in bytes | MUST discard the message if the option does not fit, or if a Counter is not 8 bytes long |

Two more rules sit between fields, where diagrams cannot show them. A REPORT MUST contain a Counter option, and an option type MUST NOT appear twice. A receiver MUST discard a message that breaks either rule.

"Length" hides the most common trap in binary formats: does it count the header or not? Tally does both, on purpose. The message Length includes its header and the Option Length does not. State the answer in the field's own definition, and add a test vector for it.

### ABNF for text protocols

ABNF (Augmented Backus-Naur Form) is the standard grammar notation for text in RFCs (RFC 5234, updated by RFC 7405). Suppose Tally also had a text log form.

```text
report   = %s"tally" SP sequence SP counter CRLF
sequence = 1*10DIGIT
counter  = 1*20DIGIT
```

`1*10DIGIT` means one to ten digits. `SP`, `DIGIT` and `CRLF` are core rules that RFC 5234 defines in Appendix B.1. Three points deserve care.

- A plain quoted string is **case-insensitive**. `"tally"` would also match `TALLY`. The `%s` prefix from RFC 7405 makes it case-sensitive.
- White space is never implied. If spaces are allowed, the grammar must say so (RFC 5234 section 3.1).
- The grammar accepts `9999999999`, but the largest 32-bit value is 4294967295. The range limit must be written in prose. So must the treatment of leading zeros.

A grammar tells you which strings are well formed. It does not say what to do with the others.

## Describing behaviour

A state machine lists the states of one endpoint, the events that can happen and the action for each pair. RFC 2360 section 3.3 calls such models adjuncts to the text: if a diagram and the text conflict, the text wins. TCP's famous diagram carries the same warning. RFC 9293 section 3.3.2 says it "is only a summary and must not be taken as the total specification".

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> WAIT: application reports / send REPORT, start timer
    WAIT --> IDLE: matching ACK / stop timer, Sequence + 1
    WAIT --> WAIT: timer expires / resend, double timer
    WAIT --> FAILED: fifth timer expires / tell application
```

A diagram shows only the transitions that someone thought of. A table has a cell for every pair, so an empty cell is a visible question. Here is the Tally sender in full.

| Event | IDLE | WAIT | FAILED |
|---|---|---|---|
| Application reports a value | Send REPORT, set timer to 1 s, go to WAIT | Keep only the newest value, send it after the ACK | Return an error |
| ACK with the current Sequence | Ignore, count as late | Stop timer, add 1 to Sequence modulo 2^32, go to IDLE | Ignore |
| ACK with another Sequence | Ignore, count as stale | Ignore, count as stale | Ignore |
| Timer expires | Cannot happen, no timer runs | Resend and double the timer. At the fifth expiry, go to FAILED | Cannot happen |
| Invalid message | Discard, count | Discard, count | Discard, count |

The receiver is simpler. It remembers the next Sequence it expects. If a REPORT carries that number, it delivers the value and adds 1. In every case it returns an ACK with the Sequence it received, because the earlier ACK may have been lost.

The table forced decisions that the diagram hid. What happens when the application reports a second value while waiting? What happens when an ACK arrives after success? These are the questions on which two implementers would differ.

> [!warning] The table is complete, but the design is still wrong
> This receiver has two flaws. How does a restarted sender agree on a Sequence with a receiver that still expects 5000? And can an old, delayed REPORT be mistaken for a new one? The first example below shows how a model checker finds the second. TCP needs its handshake and its initial sequence number rules for the same reasons ([[23 - TCP Connections and State]]).

## Test vectors

A test vector is an input with the exact expected result. It settles arguments about byte order, padding and what a length covers, which prose rarely does alone.

RFC 9001 Appendix A shows the best practice for a protocol with cryptography. It publishes complete protected QUIC packets **with intermediate values**, so that "implementations can be verified incrementally". A final result alone tells you only that you are wrong. Intermediate values tell you where.

Good vector sets contain four groups:

1. **Valid and typical:** one per message type.
2. **Valid but unusual:** unknown non-critical options, non-zero reserved bits, maximum sizes, the wrap from the highest sequence number to zero.
3. **Invalid, must be rejected:** one per rejection rule in the text. If a rule has no vector, probably nobody tests it.
4. **Intermediate values:** keys, nonces, checksum sums, transcript hashes.

RFC 9000 Appendix A.1 includes a useful example of the second group. The byte `0x25` decodes to 37, and so does the two-byte sequence `0x4025`. The second form surprises implementers who assumed that only the shortest encoding is legal.

> [!tip] Rule of thumb
> Generate vectors with one implementation and check them with a second one written by someone else. If you generate and check them with the same code, the vectors record its bugs. To test this, count how many published vectors your second implementation failed on the first run. Zero failures from a truly separate team would be unusual.

## Numbers and registries

Your packets need labels that others recognise. Each layer has its own label and its own gatekeeper, and the scarcer the space, the stricter the gate.

| Code point | Size | Who assigns, and how | For experiments |
|---|---|---|---|
| EtherType (protocol above Ethernet) | 16 bits, values from 0x0600 | IEEE Registration Authority, not IANA (RFC 9542) | 0x88B5 and 0x88B6, local experimental |
| IP protocol number | 8 bits | IANA, after IESG Approval or Standards Action (RFC 5237) | 253 and 254 |
| System port | 0-1023 | IANA, after IETF Review or IESG Approval (RFC 6335) | 1021 and 1022 |
| User port | 1024-49151 | IANA, after Expert Review or the IETF procedures (RFC 6335) | Use 1021 or 1022, or configure a dynamic port |
| Dynamic port | 49152-65535 | Never assigned | Free to use, but must not identify a service |
| Service name | 1-15 characters | IANA, normally First Come First Served (RFC 6335) | Not needed |
| TCP option kind | 8 bits | IANA, after Standards Action or IESG Approval | 253 and 254, with an experiment identifier (RFC 6994) |
| ALPN name (application protocol inside TLS) | Byte string | IANA, Expert Review (RFC 7301) | A draft-specific name |
| QUIC version | 32 bits | IANA, provisional or permanent (RFC 9000 section 22) | Provisional registration of a random value |

The IESG is the Internet Engineering Steering Group, which approves IETF standards. ALPN is Application-Layer Protocol Negotiation ([[31 - TLS 1.3, Certificates and DTLS]]).

**The higher your protocol sits, the easier it is to get a label.** On 2026-12-24 the IANA protocol number registry listed 148-252 as unassigned, so 105 values remained for the whole world. A string in ALPN costs nobody anything. A label is also only useful if the network passes it: RFC 9170 section 3.2 describes the IP protocol number as "known to be unreliable" for selecting a new protocol. See [[15 - NAT, Firewalls and Middleboxes]].

### Experimental numbers are shared

RFC 3692 sets values aside for testing, and RFC 4727 lists many of them. Anyone may use them at the same time, so your experiment can meet someone else's. The rules are strict: they are for explicitly configured experiments, are never made permanent and MUST NOT be shipped as defaults (RFC 4727 section 8).

RFC 6994 solves the collision problem for TCP options. The option starts with a 16-bit or 32-bit experiment identifier, registered with IANA first come, first served. The same idea works for any shared number: **begin your payload with a fixed identifier and discard packets that lack it.**

> [!warning] Do not pick an unassigned number
> Squatting on a free value works until the real owner arrives. RFC 6335 section 8.1.1 says that an applicant MUST NOT use a requested port in implementations deployed on the public internet before the assignment is complete. RFC 8126 section 3.1 tells draft authors to write `TBD1` instead of choosing a value.

### Asking for a port

IANA's form (read 2026-12-24) is itself a design review. It asks how a UDP protocol limits its traffic and reacts to congestion, how versions are supported, how security is provided, and why a dynamic or existing port will not do. RFC 6335 section 7.2 and RFC 7605 section 7 give the principles behind it:

- One port per service, and one for all its versions. Put a version number inside the protocol.
- No separate port for an insecure variant.
- Only the transports you really use.
- First ask whether you need a port at all. A service name plus a DNS service record may be enough ([[33 - DNS]]).

> [!warning] Linux may already be using your port
> Linux picks outgoing ports from 32768 to 60999 by default. That range overlaps the assignable user ports, so a client socket can occupy a port in 32768-49151 before your server starts. See "Where standards and implementations differ" below.

### Creating your own registry

If your protocol has a type field, someone must decide who may add types. RFC 8126 (BCP 26, updated by RFC 9907) defines ten well-known policies. These are the main ones, from open to strict.

| Policy | Gate | Suits |
|---|---|---|
| Private Use, Experimental Use | None, and not recorded | A small reserved range in every field |
| First Come First Served | A well-formed request | Large spaces and strings |
| Expert Review | One designated expert | Medium spaces where mistakes could hurt |
| Specification Required | Expert, plus a stable public document | Values that others must implement |
| RFC Required, IETF Review | An RFC, or an RFC with IETF consensus | Small spaces |
| Standards Action | A Standards Track or Best Current Practice RFC | Single bits and very scarce values |

**Documented:** RFC 8126 section 4 tells designers to choose the least strict policy that suits the registry. If registration is too hard, people use values without registering them, and the registry stops describing reality.

QUIC's registries are a modern example (RFC 9000 section 22.1). Provisional registration needs little more than a value and a contact. New values SHOULD be chosen at random, which lowers the chance that two groups pick the same one. Large spaces make this cheap: QUIC can afford it because its type fields can hold up to 62 bits.

## The IETF process in outline

You do not need a standard for a protocol that only you use. The IETF's own guide for new work says "A protocol used by only one party does not need a standard." You need one when independent parties must interoperate, or when you need a scarce number.

```mermaid
flowchart TD
    A["Internet-Draft by an individual"] --> B["Find interest: mailing list, DISPATCH session, side meeting"]
    B --> C["Working group adopts it, or a BOF leads to a new group"]
    C --> D["Revisions, running code, interoperability events"]
    D --> E["Working group last call"]
    E --> F["IETF last call and IESG review"]
    F --> G["RFC Editor, IANA assignments"]
    G --> H["Proposed Standard"]
    H --> I["Internet Standard, if widely deployed"]
```

- An **Internet-Draft** can be posted by anyone and has no formal status. It lapses after six months without an update.
- A **working group** does the main work, mostly by mail. A **BOF** (Birds of a Feather session) is the normal path to a new group.
- The **IETF last call** lasts at least two weeks for a working group document and four weeks otherwise (RFC 2026 section 6.1.2).
- **Proposed Standard** is the first of two levels. It usually requires no implementation, though experience is "highly desirable" (RFC 7127). **Internet Standard** requires at least two independent interoperating implementations with widespread deployment, and no unused features that greatly add complexity (RFC 6410).
- **Patents:** contributors must disclose patents that they reasonably and personally know may cover their contribution (RFC 8179).

An RFC is not always a standard. Its status may be Informational or Experimental, and it may come from a stream other than the IETF. Research work goes through the Internet Research Task Force. The Independent Submission stream can publish a protocol you already deployed. RFC 5742 section 1 warns that documents outside the IETF stream might not be reviewed by the IETF for security, congestion control or bad interaction with deployed protocols.

Plan for years. RFC 8963 studied 20 RFCs published in 2018. The average time from first draft to publication was 1172 days, about three years and three months, and roughly 80% of it was spent in the working group. The author warns that the sample is small.

Two mechanisms let you ship before the end. **Early allocation** (RFC 7120) gives a stable draft a temporary code point, valid for one year and normally renewable once. The **Implementation Status** section (RFC 7942) lists known implementations in the draft and is removed before publication.

## Building it

### A reference implementation

Write code while you write the text. RFC 9413 section 2.1 puts it plainly: "Imperfect specifications are unavoidable", and a protocol benefits greatly from experience with its use.

Three habits keep the first implementation useful:

- **Separate protocol logic from input and output.** Pass in messages and the current time, and get back messages and the next timer. The same code then runs in a unit test, a fuzzer, a simulator and production.
- **Do not let the code become the specification.** If the code and the text disagree, treat it as a bug in one of them, and decide which. RFC 9413 section 4.1 notes that quirks in early implementations can affect all later ones.
- **Log in a form that tools can read.** QUIC implementations share the qlog format, described in [[46 - Measuring and Debugging Networks]].

Where the code can run (user space, the kernel, eBPF or hardware) is the subject of [[20 - Kernel Bypass and Programmable Data Planes]].

### A Wireshark dissector

A dissector is a plug-in that teaches Wireshark, the packet analyser, to show your fields by name. Write it early, because it is a second and independent reading of the specification. Wireshark accepts dissectors in C or in Lua, and Lua needs no build step.

```lua
local tally = Proto("tally", "Tally Example Protocol")
local types = { [1] = "REPORT", [2] = "ACK" }
local f = {
  version = ProtoField.uint8("tally.version", "Version", base.DEC, nil, 0xF0),
  type    = ProtoField.uint8("tally.type", "Type", base.DEC, types),
  length  = ProtoField.uint16("tally.length", "Length"),
  seq     = ProtoField.uint32("tally.seq", "Sequence"),
  opt     = ProtoField.bytes("tally.option", "Option"),
}
tally.fields = f

function tally.dissector(buf, pkt, tree)
  if buf:len() < 8 then return 0 end
  if buf(0, 1):uint() >= 0x20 or buf(0, 1):uint() < 0x10 then return 0 end
  pkt.cols.protocol:set("TALLY")
  local t = tree:add(tally, buf())
  t:add(f.version, buf(0, 1))
  t:add(f.type, buf(1, 1))
  t:add(f.length, buf(2, 2))
  t:add(f.seq, buf(4, 4))
  local i = 8
  while i + 2 <= buf:len() do
    local size = buf(i + 1, 1):uint()
    if i + 2 + size > buf:len() then break end
    t:add(f.opt, buf(i, 2 + size))
    i = i + 2 + size
  end
  return buf:len()
end

DissectorTable.get("udp.port"):add(1021, tally)
```

The dissector registers itself for UDP port 1021. A dissector should be more forgiving than a receiver, because its job is to show broken packets. It must still check bounds, because it reads hostile input too.

> [!info] What was checked
> This script was run against a small stand-in for the Wireshark interface, with one valid, one wrong-version and one cut-off message. It was not loaded into Wireshark. The functions follow the Lua chapters of the Wireshark Developer's Guide, read 2026-12-24.

If you encrypt, plan for debugging from the start. The analyser needs a way to get keys from a test endpoint. TLS and QUIC implementations write them to a key log file for this purpose.

## Testing it

### Model checking in outline

A model checker takes a small abstract model of your protocol and visits **every** state it can reach. It then checks that a stated property always holds, for example "no report is counted twice". When the property fails, it prints the steps that led there.

TLA+ is a language for such models, and TLC is its explicit-state model checker. The model leaves out packet formats and timing. It keeps only what matters to the question: which messages are in flight, what each side remembers, and what the network may do. The network is a hostile player that may lose, duplicate or reorder at any moment.

This finds errors that tests almost never hit, because it does not depend on luck. Its limits are as important:

- It checks the model, not the code.
- It explores a finite space. You choose how many messages and how much buffering, and a bug beyond that limit stays invisible.
- It checks only the properties you wrote down. Include a liveness property too ("a report is eventually delivered if the network recovers"). A protocol that does nothing is perfectly safe.

Tools for cryptographic protocols answer different questions, such as whether an attacker can learn a key. If you design a handshake, you need that analysis as well. Better still, use an existing handshake ([[30 - Cryptography for Protocol Designers]]).

### Fuzzing

Fuzzing feeds a program large amounts of generated input and watches for crashes, hangs and broken assumptions. A **coverage-guided** fuzzer such as libFuzzer also sees which code each input reached, and keeps the inputs that reached something new. The tested entry point is a small function called a fuzz target. LLVM's documentation says that it must accept any input, never exit, be fast and be as deterministic as possible.

Protocols need some extra care:

- **Checksums and authentication stop the fuzzer at the door.** Almost no random input has a valid tag. Fuzz the parser behind the check, or disable the check in a fuzzing-only build. LLVM's convention for this is the macro `FUZZING_BUILD_MODE_UNSAFE_FOR_PRODUCTION`.
- **Start from valid messages.** Your test vectors are the first corpus. The second example below shows how much this matters.
- **Fuzz sequences, not only messages.** Many errors need a legal message in the wrong state.
- **Compare two implementations.** Give both the same bytes. If one accepts and the other rejects, one of them, or the text, is wrong. This finds errors that never crash.

Run it all the time, not once. Google's OSS-Fuzz does this for open source projects. Its documentation says it was started in 2016 in response to Heartbleed, a simple memory-bounds bug in OpenSSL that fuzzing could have found. Linux kernel code has syzkaller, a coverage-guided kernel fuzzer.

### Interoperability testing

Your own client and server share your misunderstandings. Only an independent implementation tests the text. RFC 6410 dropped the formal interoperability report from the standards process, but still calls such testing important for reliable deployment.

The QUIC Interop Runner shows how to do it continuously. Each implementation is packaged as a container image. The runner tests client and server pairs through a simulated network, and publishes the results as a matrix. Test cases include version negotiation, handshake under loss, key update, retry and address rebinding. If an implementation does not support a test, it must exit with status 127. That small rule lets new tests be added without breaking old participants, so the test system itself is extensible.

The cost grows with the square of the number of implementations, because every client meets every server. Six implementations and 12 tests give 6 x 6 x 12 = 432 runs. Automate it before the third implementation arrives.

When a pair fails, the most valuable result is not "A has a bug". It is "the text allowed both readings". Fix the text and add a vector.

### Emulating the network

The Linux `netem` queueing discipline adds delay, loss, duplication, corruption and reordering to outgoing packets ([[21 - Queues, Scheduling and QoS]]). Combined with network namespaces, it gives you a repeatable bad network on one machine. For TCP itself, Google's `packetdrill` scripts exact packet sequences against a real network stack, and Linux v7.4 carries a set of such scripts in its self-tests.

Test at least these conditions. The values are a **rule of thumb** starting point. Replace them with measurements from your own users.

| Condition | Setting to start with | What it exposes |
|---|---|---|
| Long path | 100 ms each way | Extra round trips, small windows |
| Random loss | 1% and 10% | Timer choices, lost acknowledgements |
| Burst loss | `gemodel` | Recovery that assumes single losses |
| Reordering | A few percent, with delay | False loss detection, sequence reuse |
| Duplication | 1% | Actions that are not safe to repeat |
| Small MTU | 1280 bytes | Fragmentation, black holes |
| UDP blocked | Drop all of it | Whether fallback works, and how long it takes |
| Changed source port | Rewrite it in mid-session | NAT rebinding |

Four traps from the `tc-netem` manual page and source:

- The queue holds 1000 packets by default. On a fast, long path, netem then drops packets you did not ask it to drop. The fourth example does the sum.
- Reordering needs some delay. If the delay is less than the gap between packets, nothing is reordered.
- For realistic TCP performance results, netem belongs on the ingress of the receiving host, because of the small-queue limit in the sending TCP.
- Accuracy is limited by the kernel's timer granularity.

Set `seed` to make a random run repeatable, and record it with the result. Remember too that emulated loss is independent of your traffic. Real congestion is caused by it, so a congestion controller also needs competing flows on a shared bottleneck. RFC 9743 lists what to evaluate ([[25 - Congestion Control]]).

## Deploying it

### Stages

| Stage | Who | Question to answer | Reason to go back |
|---|---|---|---|
| 1. Laboratory | Your machines | Does it work, and does it fail cleanly? | Any unexplained failure |
| 2. Opt-in | Developers, by flag | Does it survive real networks? | Data loss, crash |
| 3. Small random sample | A fraction of a percent of users | How often is it blocked or slower? | Worse than control on any key metric |
| 4. Growing sample | 1%, 10%, 50% | Do servers and networks cope with the load? | Capacity or fairness problems |
| 5. Default, with a holdback | Everyone but a small control group | Is it still better a year later? | Slow regressions |

Google's QUIC followed this path, and the 2017 SIGCOMM paper describes it. Support entered Chrome in June 2013 behind a command-line flag. In early 2014 it was turned on for fewer than 0.025% of users. By January 2017 it was on for almost all Chrome users, with a holdback of a few percent for comparison. In December 2015 a vulnerability was found in the implementation, and QUIC was disabled completely until February 2016. The ability to switch it off quickly was part of the design.

RFC 9743 section 3.2 sets a similar rule for congestion control: experimental algorithms SHOULD NOT be deployed as a default, and only where they are actively measured and can be deactivated.

### What every rollout needs

- **A fallback that works.** RFC 9308 section 2 cites studies in which 3% to 5% of networks blocked all UDP. A protocol on UDP must accept failure there or fall back. A fallback must not silently weaken security.
- **A remote off switch,** tested before you need it, that does not itself depend on the new protocol.
- **A version field that is really exercised.** RFC 9170 section 3 explains that extension points stay usable only through active use. Send reserved, meaningless values from the first release ("greasing").
- **Old and new together.** Clients and servers never upgrade at the same moment. Test new client with old server, and the reverse.
- **Operators' needs.** RFC 5706 Appendix A is a ready-made checklist: sensible defaults, migration, fault reporting, and how to verify correct operation.

### Networks react to your protocol

In October 2016 Google changed one bit in the unencrypted flags field of its QUIC packets. One brand of firewall had been blocking QUIC cleanly by recognising that field, so clients fell back to TCP. After the change it let the first packets through and blocked the rest. The fallback logic saw a connection that had started well, and users hit a black hole. Google reverted the change, and the vendor then fixed its classifier.

Two lessons follow. Fields that a middlebox can see will be used, even when nobody promised they would stay stable. And a partial block is worse than a full one, so fallback must also cover "worked at first, then stopped".

## Measuring in the wild

[[46 - Measuring and Debugging Networks]] covers tools and statistics. These points are specific to a new protocol.

- **Randomise, and compare with a control group at the same time.** Comparing this week with last week also measures holidays and other releases.
- **Assign by user or device, not by connection.** Then you count people who fell back, too.
- **Analyse by what was assigned, not by what was used.** Users on bad networks drop out of the new protocol. If you compare only successful sessions, the new protocol looks better because it kept the good networks.
- **Report failures over another path.** A client whose packets are blocked cannot tell you so with the blocked protocol. RFC 9170 section 4.4 stresses feedback for this reason: automatic recovery hides errors.
- **Look at percentiles and at groups.** An average can improve while one network or region breaks completely.
- **Measure what users feel.** The QUIC team used search latency and video rebuffering, not only transport metrics.
- **Collect as little as you can.** Addresses and stable identifiers can link people. RFC 6973 is a good guide here also.

## Worked examples

### A model checker finds the reused sequence number

> [!info] Illustrative
> The results come from a small breadth-first search written in Python for this file, not from TLC. The model has one sender and one receiver using the Tally rules, and at most two REPORTs and two ACKs in flight. The network may lose any message. The sender may retransmit at any moment, which stands for a timer that fires too early. "Modulus" is how many different sequence numbers exist before they repeat.

The property is: the receiver delivers reports 0, 1, 2 and so on, each exactly once and in order.

| Modulus | Network reorders? | Reports modelled | Result |
|---|---|---|---|
| 2 | No | 6 | Holds in all 165 reachable states |
| 2 | Yes | 6 | **Violated**, shortest trace 7 steps |
| 4 | Yes | 6 | **Violated**, shortest trace 13 steps |
| 8 | Yes | 6 | Holds in all 1485 reachable states |
| 8 | Yes | 8 | **Violated**, shortest trace 25 steps |

This is the seven-step trace for modulus 2.

```mermaid
sequenceDiagram
    participant S as Sender
    participant N as Network
    participant R as Receiver
    S->>N: REPORT m0, seq 0
    S->>N: REPORT m0, seq 0 (early retransmission)
    N->>R: one copy of m0
    R-->>S: ACK 0
    S->>N: REPORT m1, seq 1
    N->>R: m1
    Note over R: next expected number is 0 again
    N->>R: old copy of m0, accepted as new
```

What to read from it:

1. One bit of sequence number is enough if the network keeps order. It fails as soon as one old copy can be overtaken.
2. A larger number space does not remove the fault. It moves it further away: the trace grows from 7 to 13 to 25 steps.
3. The fourth row is the dangerous one. The checker said "holds", but only because six reports never wrap a space of eight. **A pass means "no fault within these limits".** Choose limits larger than every wrap in the design.

With 32 bits, the wrap takes 2^32 = 4,294,967,296 reports. At one report per 10 ms round trip that is 42,949,673 s, or about 497 days. A design argument must then say that no copy survives so long. TCP makes this argument with a maximum segment lifetime and, at high speed, with timestamps ([[24 - TCP Reliability and Flow Control]]).

### From field table to decoder, vectors and fuzzer

> [!info] Illustrative
> The code below was run with Python 3.14 to produce every result in this section. The fuzzers used Python's `random` module with seed 1 and no coverage guidance.

Each rejection in the field table becomes one line.

```python
import struct

class Bad(Exception):
    pass

def encode(mtype, seq, options=b""):
    return struct.pack("!BBHI", 0x10, mtype, 8 + len(options), seq) + options

def decode(b):
    if len(b) < 8:
        raise Bad("short header")
    first, mtype, length, seq = struct.unpack("!BBHI", b[:8])
    if first >> 4 != 1:
        raise Bad("unknown version")
    if length != len(b):
        raise Bad("length mismatch")
    if mtype not in (1, 2):
        raise Bad("unknown type")
    options, i = {}, 8
    while i < length:
        if length - i < 2:
            raise Bad("option header cut")
        kind, size = b[i], b[i + 1]
        if size > length - i - 2:
            raise Bad("option overruns message")
        if kind in options:
            raise Bad("duplicate option")
        if kind == 1:
            if size != 8:
                raise Bad("bad Counter size")
        elif kind & 0x80:
            raise Bad("unknown critical option")
        options[kind] = b[i + 2:i + 2 + size]
        i += 2 + size
    if mtype == 1 and 1 not in options:
        raise Bad("REPORT without Counter")
    return mtype, seq, options
```

A REPORT with Sequence 7 and a counter of 1,000,000 encodes to 18 bytes.

| Bytes | Field | Value |
|---|---|---|
| `10` | Version, Reserved | 0x1 and 0x0 |
| `01` | Type | REPORT |
| `00 12` | Length | 0x12 = 18 = 8 header + 2 option header + 8 value |
| `00 00 00 07` | Sequence | 7 |
| `01` | Option Type | Counter |
| `08` | Option Length | 8, value only |
| `00 00 00 00 00 0f 42 40` | Option Value | 0x0F4240 = 1,000,000 |

These vectors cover the rules. Changed bytes are described rather than repeated.

| Vector | Change from the message above | Expected |
|---|---|---|
| V1 | None | Accept |
| V2 | First byte `1f` (reserved bits set) | Accept, ignore the bits |
| V3 | Append `2a 03 61 62 63`, Length `00 17` | Accept, skip unknown option 0x2A |
| V4 | Append `aa 00`, Length `00 14` | Discard: unknown critical option |
| V5 | First byte `20` | Discard: unknown version |
| V6 | Length `00 14`, nothing appended | Discard: Length mismatch |
| V7 | Option Length `09` | Discard: option overruns the message |
| V8 | `10 01 00 08 00 00 00 07` | Discard: REPORT without Counter |

Now the fuzzing. A second, careless decoder reads the same fields without any checks. Both got 100,000 inputs of each kind.

| Input | Strict decoder accepted | Where the rest stopped |
|---|---|---|
| Random bytes, 0 to 40 long | 0 | All at the first three checks: header size, Version, Length |
| Valid messages with 1 to 3 changed bytes, some cut short | 30,226 | Every rejection rule was reached, some only 4 or 5 times |

Random bytes never reached the option parser, which is the risky part. Mutated valid messages did. Even then, the "option header cut" rule was reached only 4 times in 100,000 tries, which is why coverage guidance and hand-written vectors are worth having.

The careless decoder raised an exception on many of the inputs, and a crash is easy to notice. On 11,450 of the mutated inputs it did something worse: it **returned a counter value for a message that the specification says to discard**. A fuzzer that only watches for crashes reports nothing here. Comparing two decoders finds it at once.

### The message inside a frame

> [!info] Illustrative
> Built offline with scapy. Port 1021 is one of the two experimental ports from RFC 4727.

The 18-byte REPORT travels from 192.0.2.10 to 198.51.100.20 in one UDP datagram.

```text
Ethernet  02 00 00 00 00 02  02 00 00 00 00 01  08 00
IPv4      45 00 00 2e 00 01 40 00 40 11 4e 6c c0 00 02 0a c6 33 64 14
UDP       c3 50 03 fd 00 1a f8 a8
Tally     10 01 00 12 00 00 00 07 01 08 00 00 00 00 00 0f 42 40
```

- UDP Length: 8 + 18 = 26 = 0x001A. IPv4 Total Length: 20 + 26 = 46 = 0x002E.
- Destination port: 0x03FD = 1021. Source port: 0xC350 = 50000.
- Frame: 14 + 46 = 60 bytes, plus the 4-byte frame check sequence = 64, exactly the Ethernet minimum.

The UDP checksum, for a vector with intermediate values:

| Part | Sum of 16-bit words |
|---|---|
| Pseudo-header: addresses, protocol 17, length 26 | 0x1EC7C |
| UDP header, with checksum as zero | 0x0C767 |
| Tally message | 0x05371 |
| Total | 0x30754 |
| Fold the carry: 0x0754 + 0x3 | 0x0757 |
| Complement | 0xF8A8 |

Now suppose that Tally ran directly on Ethernet with EtherType 0x88B5. The frame would be 14 + 18 = 32 bytes, so the sender would add 28 bytes of padding to reach 60. The receiver could no longer learn the message size from the frame. The Length field, redundant over UDP, would become essential, and the rule "Length must equal the payload size" would reject every short message. **Where a protocol sits changes what its specification must say.**

### Timer and emulation sums

> [!info] Illustrative
> Plain arithmetic on the Tally rules, the `tc-netem` default and an assumed link.

**How long until Tally gives up?** The timer starts at 1 s and doubles. The sender transmits at 0, 1, 3, 7 and 15 s. The fifth timer lasts 16 s, so failure is reported at 1 + 2 + 4 + 8 + 16 = 31 s. Put that number in the specification. An application with a 10 s deadline must know it.

**Is the emulator dropping packets on its own?** You emulate 100 ms of delay on a 1 Gbit/s link with 1514-byte frames. Packets waiting in netem: 1,000,000,000 x 0.1 / (8 x 1514) = 8256. The default limit is 1000, so the excess is dropped. With that limit, the emulated path carries at most about 1000 x 1514 x 8 / 0.1 = 121 Mbit/s. Raise `limit` above 8256 before you blame your protocol.

**How many users must you test?** You see no failures among n independent users. With 95% confidence, the true failure rate is then below about 3/n. To show that fewer than 0.1% fail, you need about 3000 users with no failure (2995 by the exact formula, ln 0.05 / ln 0.999, rounded up). Failures caused by firewalls come in groups, because everyone behind one firewall fails together. Your users are then not independent, so count networks as well as users.

## Design lessons

| Decision | Trade-off | Evidence |
|---|---|---|
| Specify the receiver's reaction to every value | Longer text, but no silent differences between implementations | RFC 2360 section 2.9, RFC 9413 section 4 |
| Say "ignore on reception" for reserved bits, and set them sometimes | Receivers cannot use them to detect corruption | RFC 6709 section 4.2 on the common mistake, RFC 9170 section 3.3 on greasing |
| Mark each extension as skippable or critical in its own number | Costs one bit of the type space | The Tally option rule. IPv6 does this with the two high bits of its option types (RFC 8200 section 4.2) |
| Use the highest layer that meets your needs | More header bytes and less control, but labels are easy to get and pass through networks | 105 free IP protocol numbers against free-form ALPN names. RFC 9170 section 3.2 |
| Make registration cheap and large spaces random | Some low-quality entries | RFC 8126 section 4, RFC 9000 section 22.1.2 |
| Model the state machine before coding | Time spent on a model that is not the product | The seven-step trace above. No test plan would name that order of events by chance |
| Publish vectors that must fail | More work for the author | 11,450 wrong acceptances by the careless decoder, none of them a crash |
| Hide or vary everything the network does not need | Operators see less, so give them another way to diagnose | The one-bit QUIC flags change, SIGCOMM 2017 paper, section 7 |
| Ship the off switch and the fallback first | Delays the interesting part | QUIC disabled from December 2015 to February 2016, same paper |
| Remove features nobody uses before calling it finished | Someone may miss them | RFC 6410 section 2.2, criterion 3 |

The deeper lesson joins them. A specification is an interface for people you will never meet, and every tool in this file finds a different kind of misunderstanding. The cheapest time to find one is before the second implementation ships, because after that both readings are deployed.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Two implementations each work alone, but not together | The text allows two readings | Decide, change the text, add a vector for the case |
| Everything passes in your tests, and the first outside implementation fails | Client and server share code, and so share errors | Independent decoder, cross-testing |
| A new option breaks old peers | They reject unknown types or non-zero reserved bits | Specify ignore rules, publish vectors, grease from the first release |
| Packets are decoded as something else | Collision on an experimental or squatted number | Identifier at the start of the payload, then a real assignment |
| Server cannot bind its port after a reboot, now and then | A client socket got the port first | Reserve the port in Linux, or choose one below 32768 |
| Fuzzer runs for days and finds nothing | It is stopped by a checksum, tag or length check | Seed with valid messages, bypass the check in fuzz builds, inspect coverage |
| Model checker passes, and the fault appears in production | Limits too small, or the network model too kind | Allow loss, duplication and reordering, and exceed every wrap |
| Unexplained loss at high speed in the emulator | netem's queue limit | Raise `limit`, check its drop counter |
| New protocol looks faster, but complaints rise | Only successful sessions were compared | Compare by assigned group, report failures over another path |
| Some users hang instead of falling back | A middlebox passes the first packets, then blocks | Allow fallback after the handshake, and remember bad networks for a while |

## Debugging

When two implementations disagree, work from the bytes up.

1. **Capture once, decode twice.** Take the same capture and run it through your dissector and both decoders. The first field where they differ is the answer in most cases.
2. **Find the sentence.** Look for the rule that decides the case. If there is none, you have found a defect in the specification, not in the code.
3. **Reduce it to a vector.** Cut the message down to the smallest input that still shows the difference, and add it to the published set.
4. **If the bytes agree, compare states.** Write down the events in order on both sides and follow the state table. Look for an event in a state where nobody expected it.
5. **If both agree in the laboratory but fail in the field, suspect the path.** Test the same endpoints through another network, then with another port, then over TCP.

| Question | Where to look |
|---|---|
| Does the packet leave, and arrive? | Capture on both ends, see [[46 - Measuring and Debugging Networks]] |
| Did the kernel drop it, and why? | Drop counters and drop reasons, see [[18 - The Linux Packet Path]] |
| Is something else using the port? | `ss -lunp` for UDP listeners, `ss -unap` for all UDP sockets |
| Is netem dropping? | `tc -s qdisc show dev <name>` |
| Which values are assigned today? | The IANA registry page, not a copy in your code |

### Where standards and implementations differ

| Topic | What the standard says | What the implementation or other document does | What it means for you |
|---|---|---|---|
| Ephemeral ports | Dynamic ports are 49152-65535 (RFC 6335 section 6) | Linux v7.4 uses 32768-60999 by default (`Documentation/networking/ip-sysctl.rst`, `ip_local_port_range`) | A service on an assigned port from 32768 to 49151 can lose it to a client socket. Reserve the port |
| Experimental TCP options | Experimental values MUST NOT be shipped as defaults (RFC 4727 section 8) | Linux v7.4 still recognises TCP Fast Open under experimental option 254 with identifier 0xF989, beside the assigned option 34 (`net/ipv4/tcp_input.c`). The IANA registry describes 253 and 254 as "also improperly used for shipping products" | Temporary numbers become permanent. Obtain the real number before the first release |
| Tolerance of bad input | RFC 791 gives the classic liberal rule. RFC 2360 repeats it with a caution | The newer RFC 9413 (2023, Informational, IAB) says that ignoring faulty or ambiguous input is almost always the wrong solution | Follow RFC 9413 for a new protocol that can be updated |
| Interoperability reports | RFC 5657 describes the reports once needed for Draft Standard | RFC 6410 abolished that level and the formal report | Use RFC 5657 as a template, not as a requirement |

To keep Linux from choosing your service port for outgoing traffic, reserve it. The number is only an example.

```properties
net.ipv4.ip_local_reserved_ports = 40000
```

## Checklist

**Before the first line of production code**
- [ ] The problem, the environment and the places where the protocol must not be used are written down.
- [ ] Every field has a rule for the sender and a rule for the receiver.
- [ ] Every length field says what it counts.
- [ ] The state table has no empty cell, and every timer has a value and a limit.
- [ ] A model with loss, duplication and reordering has been explored past every wrap.
- [ ] Security considerations list the attacks in scope, out of scope and remaining.

**Before anyone else implements it**
- [ ] There are vectors for valid, unusual and invalid messages, with intermediate values where there is arithmetic.
- [ ] A dissector exists, written from the text.
- [ ] A fuzzer runs continuously and reaches the option parser.
- [ ] Every type field has a registry policy, and a range for private or experimental use.

**Before it leaves the laboratory**
- [ ] No squatted numbers. Experimental ones are off by default and carry an identifier.
- [ ] Two independent implementations pass the same test matrix.
- [ ] Fallback works for a full block, and for a block that starts after the handshake.
- [ ] The off switch has been used in a drill.
- [ ] Failures are reported by a path that does not use the new protocol.
- [ ] A control group stays in place after full rollout.

## Try it yourself

1. **Find the gaps.** Give the Tally field and state tables to a colleague, or to yourself in a week. Write a second decoder in another language without looking at the Python one. Goal: list every question the text did not answer, and run all eight vectors.
2. **Break the wrap.** Model the Tally sender and receiver in TLA+ or in your own search program, with a sequence space of 4. Goal: get a violation, then change the design so that it disappears. Observe what the change costs in state, time or bytes.
3. **Bad network in a box.** Connect two network namespaces and emulate delay, reordering and loss between them, then run a small UDP request and reply program across. Goal: observe at which settings your retransmission timer fires although nothing was lost.
4. **Read a registry.** Choose a protocol you use every day and find its code points in the IANA registries. Goal: identify the policy for each registry, and say whether you would have chosen the same one.

## Sources

Standards and other RFCs:

- RFC 2119, Key words for use in RFCs to Indicate Requirement Levels, and RFC 8174, Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words (together BCP 14).
- RFC 2360, Guide for Internet Standards Writers (BCP 22). RFC 4101, Writing Protocol Models.
- RFC 5234, Augmented BNF for Syntax Specifications: ABNF, updated by RFC 7405, Case-Sensitive String Support in ABNF (STD 68). RFC 8610, CDDL, updated by RFC 9682.
- RFC 3552, Guidelines for Writing RFC Text on Security Considerations (BCP 72). RFC 6973, Privacy Considerations for Internet Protocols. RFC 5706, Guidelines for Considering Operations and Management of New Protocols and Protocol Extensions.
- RFC 6709, Design Considerations for Protocol Extensions. RFC 9170, Long-Term Viability of Protocol Extension Mechanisms. RFC 9413, Maintaining Robust Protocols.
- RFC 8126, Guidelines for Writing an IANA Considerations Section in RFCs (BCP 26), updated by RFC 9907. RFC 7120, Early IANA Allocation of Standards Track Code Points (BCP 100).
- RFC 6335, IANA Procedures for the Management of the Service Name and Transport Protocol Port Number Registry, and RFC 7605, Recommendations on Using Assigned Transport Port Numbers (BCP 165).
- RFC 5237, IANA Allocation Guidelines for the Protocol Field (BCP 37). RFC 9542, IANA Considerations and IETF Protocol and Documentation Usage for IEEE 802 Parameters (BCP 141).
- RFC 3692, Assigning Experimental and Testing Numbers Considered Useful (BCP 82). RFC 4727, Experimental Values in IPv4, IPv6, ICMPv4, ICMPv6, UDP, and TCP Headers. RFC 6994, Shared Use of Experimental TCP Options.
- RFC 2026, The Internet Standards Process, Revision 3, with updates RFC 6410 and RFC 7127 (BCP 9). RFC 5742, IESG Procedures for Handling of Independent and IRTF Stream Submissions. RFC 8179, Intellectual Property Rights in IETF Technology. RFC 7942, Improving Awareness of Running Code: The Implementation Status Section. RFC 5657, Guidance on Interoperation and Implementation Reports for Advancement to Draft Standard.
- RFC 8963, Evaluation of a Sample of RFCs Produced in 2018.
- RFC 791, Internet Protocol. RFC 8200, Internet Protocol, Version 6 (IPv6) Specification. RFC 9293, Transmission Control Protocol (TCP). RFC 7301, TLS Application-Layer Protocol Negotiation Extension. RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3. RFC 9000, QUIC. RFC 9001, Using TLS to Secure QUIC. RFC 9308, Applicability of the QUIC Transport Protocol. RFC 9743, Specifying New Congestion Control Algorithms (BCP 133).

Registries and official pages, read 2026-12-24:

- IANA registries: Assigned Internet Protocol Numbers, Service Name and Transport Protocol Port Number Registry, TCP Option Kind Numbers, TLS ALPN Protocol IDs, IEEE 802 Numbers, QUIC. IANA application form for service names and user port numbers.
- IETF pages: "Bringing new work to the IETF", "Internet-Drafts", and "Required content" on the Internet-Draft author resources site.
- Wireshark Developer's Guide, Lua chapters. LLVM libFuzzer documentation. OSS-Fuzz documentation. TLA+ home page and TLA+ Wiki page on TLC.
- The GitHub repositories `quic-interop/quic-interop-runner`, `google/packetdrill` and `google/syzkaller`, README files on the default branch.

Code and papers:

- Linux v7.4 `Documentation/networking/ip-sysctl.rst`, `net/ipv4/tcp_input.c`, `net/sched/sch_netem.c`, `tools/testing/selftests/net/packetdrill`.
- iproute2 v7.4.0 `man/man8/tc-netem.8`, `tc/q_netem.c`.
- A. Langley and others, "The QUIC Transport Protocol: Design and Internet-Scale Deployment", SIGCOMM 2017. Used for history and measurements only.

The IEEE 802 standards and the IEEE Registration Authority pages could not be read for this file. EtherType statements rely on RFC 9542 and the IANA registry.

## Self-check questions

1. A specification says "the reserved bits are set to zero". What is missing, and what goes wrong without it?
2. When is SHOULD the right keyword, and when is it a sign of indecision?
3. Why should a specification publish messages that must be rejected?
4. You want to test a new protocol directly on IP. Which numbers may you use, and what must you add to your payload?
5. A model checker explores every state and reports no violation. Name two reasons why the protocol may still be wrong.
6. Random input never crashes your decoder. Why is this weak evidence, and how do you improve the test?
7. Your new protocol shows better latency among sessions that used it. Why might it still be worse for users?
8. Why was a clean block by a firewall better for QUIC users than a partial one?

> [!success]- Answers
> 1. The receiver's rule. Without "ignore on reception", some implementations will reject non-zero values, and the bits can never be given a meaning.
> 2. When there are valid reasons to deviate, and you can describe one. If you cannot, you probably mean MUST, or you have not decided.
> 3. Because wrong acceptance is silent. A valid-only set passes a decoder that has no checks at all.
> 4. Protocol numbers 253 and 254, in explicitly configured experiments only. Start the payload with an identifier, because others use the same numbers.
> 5. The limits may be too small to reach the fault, such as a sequence wrap. The model may differ from the code, treat the network too kindly, or lack the property that matters.
> 6. Almost all random input fails the first header checks, so the deeper code never runs. Start from valid messages, use coverage guidance, bypass checksums in fuzzing builds and compare two decoders.
> 7. Sessions on networks that block it are missing from the comparison, as is the time they lost before falling back. Compare everyone assigned to each group.
> 8. With a clean block the client noticed at once and used TCP. With a partial block the connection seemed to start, so the fallback logic did not trigger and the user waited.

**Next:** [[54 - Implementing a Protocol]]
