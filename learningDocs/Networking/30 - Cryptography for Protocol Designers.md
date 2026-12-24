#networking #security

# Cryptography for Protocol Designers

> [!abstract] What you will learn
> - What each cryptographic building block guarantees, what it demands from you in return, and what it does not promise.
> - Why the nonce is the most dangerous field in your packet, and four safe ways to build one.
> - How two strangers agree on a key, how that key becomes many keys, and what forward secrecy really covers.
> - How to rekey without losing packets, and how to calculate when you must.
> - How anti-replay windows work, how to size them, and why encrypted packet numbers change the order of checks.
> - Where post-quantum key exchange stands in December 2026, and what its message sizes do to a handshake.
> - What the Noise framework offers, when to use TLS, QUIC, DTLS or HPKE instead, and which protocol mistakes keep coming back.

## Summary

Cryptography gives a protocol designer a small set of tools with exact contracts. A tool keeps its promise only while you keep yours. Most published failures of secure protocols did not break the mathematics. They broke the contract: a nonce was repeated, a field was left unauthenticated, a key was used for two purposes, or a random number was predictable.

A secure channel is built from five parts:

1. **Key exchange** gives both ends a shared secret that an observer cannot compute.
2. **Authentication** proves who is at the other end, and ties that proof to this exact exchange.
3. **Key derivation** turns the shared secret into separate keys, one per direction and purpose.
4. **Packet protection** encrypts and authenticates each packet with an AEAD (authenticated encryption with associated data, one operation that hides the content and detects any change).
5. **Replay protection and key update** keep the channel safe over time.

The usual advice is not to invent primitives. The advice that matters more often is not to invent the *combination* either. TLS 1.3, QUIC, DTLS 1.3 and Noise are analysed combinations. If you must build your own, copy the structure of one of them and change as little as possible. This file explains the parts so that you can judge that choice. How TLS and DTLS assemble them is in [[31 - TLS 1.3, Certificates and DTLS]], and QUIC is in [[27 - QUIC]].

## Threat model and vocabulary

TLS 1.3 assumes an attacker with complete control over the network between the parties (RFC 9846, appendix F.1). Such an attacker can read, drop, delay, reorder, repeat, change and invent packets. Assume the same unless you can say precisely why not. An attacker who only reads is called **passive**. One who also changes or sends traffic is called **active**.

| Word | Meaning |
|---|---|
| Confidentiality | Others cannot read the content. |
| Integrity | A change to the content is detected. |
| Authentication | You know who produced the content. |
| Freshness | The content is not a copy of something sent earlier. |
| Forward secrecy | A long-term key stolen later does not reveal past sessions. |
| Primitive | One basic cryptographic algorithm, such as a hash function or a cipher. |
| Plaintext and ciphertext | The data before and after encryption. |
| Oracle | Any behaviour of an endpoint, such as an error message or its timing, that answers an attacker's question about secret data. |

Encryption does not provide freshness, does not hide who talks to whom, and by default does not hide the length or timing of messages. RFC 5116 section 1.2 says that anti-replay is outside the AEAD interface. RFC 9846 appendix F.3 says that TLS has padding but no specific defence against traffic analysis.

## The building blocks at a glance

| Primitive | Guarantees | Requires from you | Does not give |
|---|---|---|---|
| Hash function | Any change to the input changes the output; collisions are infeasible to find | A function that is still collision resistant | Any secrecy or proof of origin |
| MAC (message authentication code) | Only a holder of the key could have made the tag | A secret key, and a comparison in constant time | Confidentiality, freshness, or proof of *which* key holder |
| AEAD | Confidentiality of the payload; integrity of the payload and header | A unique nonce per key, and limits on use | Freshness, length hiding |
| Diffie-Hellman exchange | A shared secret unknown to a passive observer | Fresh random private keys, and checks on the received value | Any idea of who the peer is |
| KEM (key encapsulation mechanism) | The same goal, in a one-way form: one side sends a secret to a public key | Fresh randomness for every encapsulation | Any idea of who the peer is |
| Signature | Only the private key holder could have signed; anyone can check | Signing the whole context, not one part | Confidentiality, freshness |
| KDF (key derivation function) | Independent keys from one secret | A distinct label for each purpose | Strength that the input lacked |
| Random generator | Unpredictable output | Proper seeding before first use | Uniqueness, if the machine state is cloned |

The CRC and the Internet checksum are not in this table. They detect accidents, and anyone can recompute them after a change. See [[02 - Bits, Signals and the Physical Link]].

## Hashes and MACs

A **cryptographic hash** turns input of any length into a short fixed-length digest. SHA-256 gives 32 bytes. Protocols need two properties. **Preimage resistance** means that nobody can find an input for a given digest. **Collision resistance** means that nobody can find two different inputs with the same digest.

Finding a collision by brute force on an n-bit hash takes about 2^(n/2) tries, not 2^n. This is the birthday effect: with many samples, some pair is likely to match. So a 256-bit digest gives about 128 bits of collision strength. Do not cut a digest to 128 bits if collisions matter. RFC 9846 appendix F.1.1 asks for at least 256 bits of output in exactly those places.

Two old hashes should not appear in a new design. RFC 6194 warns that SHA-1 offers less collision resistance than expected, and RFC 9846 section 4.5.2 forbids SHA-1 in handshake signatures. RFC 6151 covers the problems of MD5.

A **MAC** is a tag computed with a secret key. The obvious construction, a hash over the key followed by the message, is a trap. With hashes such as SHA-256, someone who knows the digest of a message can compute the digest of a longer message without knowing the start. This is called length extension, and RFC 9054 section 3.2 notes that some SHA-2 variants were added to deal with it. **HMAC** (hash-based message authentication code, RFC 2104) avoids it by hashing twice, with the key mixed in differently each time:

```text
HMAC(K, text) = H( (K XOR opad) || H( (K XOR ipad) || text ) )
```

Here `||` means "followed by". `ipad` is the byte 0x36 and `opad` the byte 0x5C, repeated to the hash's block length.

A MAC proves that a key holder made the message. If two parties share the key, either could have made it. If fifty parties share it, any of the fifty could have.

> [!warning] Compare tags in constant time
> A normal comparison stops at the first wrong byte, so its duration tells an attacker how many bytes were right. RFC 8439 section 4 says that implementations MUST use a constant-time comparison and not `memcmp()`. The Linux kernel uses `crypto_memneq()` for this.

## AEAD: the workhorse

Older protocols combined a cipher and a MAC by hand. The order mattered and was often chosen badly. RFC 7457 section 2.4 traces padding oracle attacks on TLS, including Lucky Thirteen, to computing the MAC first and encrypting second. An AEAD removes that choice. It is one operation with a fixed interface (RFC 5116 section 2):

```text
encrypt(key, nonce, associated data, plaintext)  ->  ciphertext with tag
decrypt(key, nonce, associated data, ciphertext) ->  plaintext, or FAIL
```

- The **key** is secret and uniformly random.
- The **nonce** ("number used once") is not secret but must never repeat under the same key.
- The **associated data** is authenticated but not encrypted. Put header fields here that routers, load balancers or the receiver must read before decryption.
- The **tag** is normally 16 bytes. It is the per-packet cost of authentication.

Decryption returns the plaintext or nothing. An implementation must not hand over partly decrypted data (RFC 5116 section 2.1). For a protocol this has a direct consequence: the unit of encryption is the unit of delivery. If you encrypt a 16 KB block and split it over twelve packets, none of it is usable until all twelve arrive.

### The common algorithms

| Algorithm | Key | Nonce | Tag | Notes |
|---|---|---|---|---|
| AEAD_AES_128_GCM | 16 | 12 | 16 | The one AEAD that TLS 1.3 makes mandatory in the absence of an application profile (RFC 9846 section 9.1). |
| AEAD_AES_256_GCM | 32 | 12 | 16 | Same structure, longer key. |
| AEAD_CHACHA20_POLY1305 | 32 | 12 | 16 | Built from additions, XORs and rotations, so constant-time software is natural (RFC 8439 section 4). |
| AEAD_AES_128_GCM_SIV | 16 | 12 | 16 | Survives a repeated nonce with little damage. Two passes over the data (RFC 8452). |

All lengths are in bytes. The Noise specification notes that AES-GCM "is hard to implement with high speed and constant time in software" (Noise revision 34, section 13). On processors with AES instructions this is no concern. **Rule of thumb:** support AES-GCM and ChaCha20-Poly1305 if your peers include both servers and small devices. To test it, run `openssl speed -aead -evp aes-128-gcm` and the same with `chacha20-poly1305` on each class of machine, at your real packet size with `-bytes`.

### Associated data must be unambiguous

Put every header field that affects processing into the associated data: version, type, connection identifier, key phase, packet number. A field that is neither encrypted nor authenticated can be changed by anyone on the path.

If the associated data is built from several fields, the receiver must be able to split it in only one way (RFC 5116 section 3.3). Two variable-length strings, `ab` and `c`, joined without lengths look the same as `a` and `bc`. Use fixed-width fields or add length prefixes. The same rule applies to everything you hash, sign or feed to a KDF.

> [!warning] Encryption without authentication is not a cheaper option
> RFC 4303 still allows a confidentiality-only mode for ESP. The newer RFC 8221 section 4 says that encryption without authentication "is not effective and MUST NOT be used". See "Where standards and implementations differ" below.

## The nonce rule

AES-GCM and ChaCha20-Poly1305 both work by generating a stream of pseudorandom bytes from the key and the nonce, and XORing it with the plaintext. The same key and nonce always give the same stream.

If two different messages use the same key and nonce, two things break:

- **Confidentiality.** XORing the two ciphertexts removes the stream and leaves the XOR of the two plaintexts (RFC 8439 section 4). Anyone who knows or guesses one message reads the other.
- **Integrity.** With AES-GCM the attacker can recover the internal hash key. RFC 5116 section 5.1.1 says that later forgeries are then trivial. This damages *every* message under that key, not only the two. With ChaCha20-Poly1305 the one-time authentication key is repeated, but it belongs only to that nonce.

> [!danger] Nonce reuse is the classic real-world failure
> The KRACK attacks on WPA2, published in 2017, forced a device to reinstall a key it already used. This reset the transmit packet number, which was the nonce, and the replay counter. The cipher itself was not broken. The state machine was.

### Four ways to make a nonce

| Method | How | Good for | Watch out for |
|---|---|---|---|
| Counter | Start at 0, add 1 per message | One sender with reliable memory | Counter lost after a restart; clones |
| Counter XOR secret IV | Counter padded to 12 bytes, XORed with a derived per-key value | TLS 1.3 and QUIC style channels | Same as above |
| Fixed part plus counter | Each sender has its own prefix | Several senders sharing one key | Assigning prefixes without collision |
| Random | Fresh random bytes each time | Stateless senders | Birthday collisions; the 12-byte size is small |

RFC 5116 section 3.2 recommends the fixed-part-plus-counter form. TLS 1.3 (RFC 9846 section 5.3) and QUIC (RFC 9001 section 5.3) use the XOR form. The initialization vector (IV) there is a secret value derived with the key. It makes the nonce unpredictable, which helps against an attacker who collects traffic from very many connections and hopes to break any one of them (RFC 9846 appendix F.2).

A counter needs no space of its own if the packet already carries a packet number. That is the reason to make the packet number the nonce: one field gives uniqueness, loss detection and replay detection.

**Random nonces** need arithmetic. After m random nonces of b bits, the chance of a repeat is about m² / 2^(b+1).

- With 96 bits and 2^32 messages, it is 2^64 / 2^97 = 2^-33. NIST SP 800-38D section 8.3 sets exactly this maximum, 2^32 calls per key, for AES-GCM with random nonces.
- With 64 bits and 2^32 messages, the approximation is 2^64 / 2^65 = 1/2, and the exact figure is about 39%. A random 64-bit nonce is not safe.

If you cannot guarantee unique nonces, choose AES-GCM-SIV. When a nonce repeats, it reveals only whether the two messages were equal (RFC 8452 section 1). It must process the whole message before it can emit the first ciphertext byte. The RFC's authors report encryption at about two thirds of the speed of AES-GCM. RFC 8452 still says not to use a fixed nonce on purpose.

### Rules that keep nonces unique

1. Use a separate key for each direction. Otherwise both ends start at counter 0 with the same key.
2. Never load a key from disk and continue. If you must, store a counter value ahead of the one in use (RFC 5116 section 3.1). RFC 4106 section 2 goes further and forbids AES-GCM in ESP with statically configured keys.
3. Retransmit as a *new* packet with a new number. QUIC never reuses a packet number (RFC 9000 section 12.3).
4. Stop before the counter wraps. Rekey or close.
5. Installing the same key again must never reset the counter. This is the KRACK lesson.

## Key exchange

### Diffie-Hellman

In a **Diffie-Hellman** exchange, each side makes a private number and sends a public value computed from it. Each side combines its own private number with the other's public value, and both arrive at the same secret. An observer sees only the public values and cannot compute the secret.

Modern protocols do this on **elliptic curves**, a mathematical group in which short keys are strong. The common choices are X25519 (RFC 7748), with 32-byte public values, and P-256, whose uncompressed public value in TLS is 65 bytes. RFC 9846 section 9.1 makes P-256 mandatory for TLS and recommends X25519.

```mermaid
sequenceDiagram
  participant A as "Alice"
  participant B as "Bob"
  Note over A: "private a, public A = X25519(a, 9)"
  Note over B: "private b, public B = X25519(b, 9)"
  A->>B: "A (32 bytes)"
  B->>A: "B (32 bytes)"
  Note over A,B: "both compute K = X25519(a, B) = X25519(b, A)"
  Note over A,B: "keys = KDF(K, A, B, transcript)"
```

Four rules come with it:

- **It authenticates nobody.** An active attacker can run one exchange with each side. You need signatures, a known public key or a pre-shared key on top.
- **Do not use the raw output as a key.** It is not uniformly random. RFC 5869 section 3.3 says the extract step should not be skipped for a Diffie-Hellman value.
- **Mix in the public values.** Several public values can produce the same X25519 secret, so RFC 7748 section 7 warns against treating knowledge of the secret as proof of owning a public key unless the public keys are part of the key derivation.
- **Check the result or the input.** Some malicious X25519 inputs force an all-zero output. TLS 1.3 requires an abort in that case (RFC 9846 section 7.4.2). For P-256, the receiver must check that the point is on the curve (section 4.3.8.2).

### Key encapsulation

A **KEM** has three operations. `KeyGen` makes a key pair. `Encaps(public key)` returns a ciphertext and a fresh secret. `Decaps(private key, ciphertext)` returns the same secret. Post-quantum key exchange has this form.

A KEM looks like Diffie-Hellman on the wire: one value goes each way. But only one side sends a public key, and the other must wait for it. With Diffie-Hellman, two parties who already know each other's long-term public keys can compute a shared secret with no messages at all. KEMs cannot do this. RFC 9958 section 9.1 explains that a KEM-based design therefore needs an extra round trip or gives up a property. If your protocol relies on static Diffie-Hellman, as WireGuard's handshake does, replacing it with a KEM is a redesign, not a substitution.

## Signatures and authentication

A **signature** is made with a private key and checked with the public key. Unlike a MAC, it identifies one signer, and checkers need no secret.

| Algorithm | Public key (bytes) | Signature (bytes) | Notes |
|---|---|---|---|
| Ed25519 | 32 | 64 | Deterministic, so a bad random generator at signing time cannot leak the key (RFC 8032 section 8.2) |
| ECDSA P-256 | 64 | 64 | Needs a secret random value per signature, or the deterministic form of RFC 6979 |
| RSA-2048 | 256 | 256 | Large; still common in certificates |
| ML-DSA-65 (post-quantum) | 1952 | 3309 | FIPS 204 |

Sizes other than Ed25519 are from RFC 9958 section 12, and Ed25519 is from RFC 8032 section 1.

### Sign the transcript, not a value

A signature over only your own key share can be moved to another session. TLS 1.3 signs a hash of the whole handshake so far, called the **transcript hash** (RFC 9846 section 4.1). This single decision gives several properties:

- The signature is fresh, because the transcript contains both sides' new random values.
- The negotiated version and algorithms are covered, so removing the strong options from an offer is detected.
- Both sides know that they saw the same messages.

TLS also places a text label in front of the hash: "TLS 1.3, server CertificateVerify" or the client version (section 4.5.2). This is **domain separation**. It makes sure that a signature made for one purpose is not valid for another. Do the same for every signature, MAC and derived key, and include your protocol's name and version.

### Pre-shared keys

A **pre-shared key (PSK)** is a secret both ends have before they talk. It is cheap and does not depend on public-key mathematics. It has three costs:

- Any holder can impersonate any other holder. RFC 9257 section 4 describes the assumption that exactly one client and one server know the key and never swap roles. When it fails, attackers can reroute handshakes. In the published Selfie attack, a node ends up talking to itself. Bind both identities and roles into the handshake.
- Used alone, it gives no forward secrecy. Combine it with a fresh key exchange.
- A password is not a PSK. An attacker who records one handshake can test guesses offline. If humans type the secret, use a PAKE (password-authenticated key exchange, a handshake that allows only one guess per attempt), such as SPAKE2 (RFC 9382) or OPAQUE (RFC 9807).

## Key derivation

One shared secret must become many keys: two directions, an IV for each, perhaps a header key, and the seed of the next generation. **HKDF** (HMAC-based key derivation function, RFC 5869) does this in two steps.

- **Extract** condenses an uneven secret into one uniform key: `PRK = HMAC(salt, secret)`.
- **Expand** produces as many output bytes as needed, tied to a context string: `HMAC(PRK, previous || info || counter)`, repeated.

The `info` string is where domain separation happens. TLS 1.3 fixes its format in a structure called HkdfLabel, which holds the output length, a label that starts with `tls13 `, and a context (RFC 9846 section 7.1). QUIC reuses it with labels such as `quic key`, so TLS and QUIC never derive the same key from the same secret (RFC 9001 section 9.6).

```mermaid
flowchart TD
  S["shared secret from key exchange"] --> X["Extract"]
  T["transcript hash"] --> E1
  T --> E2
  X --> E1["Expand: client traffic secret"]
  X --> E2["Expand: server traffic secret"]
  E1 --> K1["key, IV, header key"]
  E1 --> N1["next client secret"]
  E2 --> K2["key, IV, header key"]
  E2 --> N2["next server secret"]
```

Three habits make key schedules safe. Use one key for one purpose. Feed the transcript into the derivation, so that a changed handshake leads to different keys. Erase each secret when its children exist.

If your protocol runs on top of TLS and needs keys of its own, do not design a second handshake. TLS **exporters** derive keys for the application from the finished session (RFC 9846 section 7.5).

## Forward secrecy and key update

**Forward secrecy** means that stealing a long-term key does not reveal earlier sessions. You get it by making a fresh, or **ephemeral**, key pair for each connection and erasing it afterwards. The long-term key is then used only to authenticate. Without it, one stolen server key decrypts every recording ever made. RFC 7457 section 2.8 notes that stolen private keys have been used in large-scale monitoring.

Forward secrecy holds only if the keys are really erased. RFC 9846 appendix F.1 warns that ephemeral keys kept around become long-term keys. Session ticket keys and debug logs are the usual leaks.

A **key update** replaces the traffic key inside a running connection. There are two kinds, and they protect against different things:

| Kind | How | Protects traffic *before* a theft | Protects traffic *after* a theft |
|---|---|---|---|
| Ratchet with a KDF | next = KDF(current) | Yes, if the old secret was erased | No; the thief computes every later key |
| New key exchange | A new Diffie-Hellman or KEM run | Yes | Yes, if the thief did not also steal the long-term key. If he did, only as long as he merely listens |

TLS 1.3 and QUIC use the first kind within a connection. RFC 9846 appendix F.1 says that someone who learns one traffic secret can read all later traffic of that connection. WireGuard uses the second kind: it runs a new handshake about every two minutes while traffic flows (`REKEY_AFTER_TIME` is 120 seconds and `REJECT_AFTER_TIME` is 180 seconds in the Linux source).

### Signalling the change

On a reliable stream, a message can say "the next byte uses the new key". TLS does that (section 4.7.3). On datagrams this fails, because packets arrive out of order. Each packet must say which key protects it:

- **QUIC** has one Key Phase bit, which flips at each update. The endpoint must not update again until the peer has acknowledged a packet from the current phase (RFC 9001 section 6.1). That rule is what makes a single bit enough.
- **DTLS 1.3** sends the low 2 bits of a key generation number called the epoch.
- **WireGuard and ESP** use an identifier chosen by the receiver for each key set.

The receiver must accept the old key for a short time, so that delayed packets are not lost. QUIC suggests dropping old keys after no more than three probe timeouts (section 6.5).

A forged packet can carry a flipped key bit. Do not commit to the new key until a packet authenticates under it.

### How much data one key may protect

Every AEAD loses a little security with each use. Two counters matter: packets **encrypted** with a key, and packets that **failed** to authenticate. The second counter matters for datagram protocols, because they ignore bad packets and so let an attacker try again. TLS over TCP closes at the first failure.

| Document | AES-GCM, protected per key | Failed packets allowed |
|---|---|---|
| TLS 1.3, RFC 9846 section 5.5 | 2^24.5 full-size records | One failure ends the connection |
| DTLS 1.3, RFC 9147 section 4.5.3 | Same as TLS | 2^36 per key |
| QUIC, RFC 9001 section 6.6 | 2^23 packets | 2^52 per connection |

For ChaCha20-Poly1305, the TLS and QUIC documents say the sender would run out of packet numbers before reaching the confidentiality limit. The failure limit is 2^36 in QUIC and DTLS.

The numbers differ because the documents assume different message sizes and safety margins. If you design your own framing, do not copy a number. Compute one from your maximum packet size. The Internet-Draft `draft-irtf-cfrg-aead-limits-13` (September 2026) collects the formulas. It is a draft, not a standard. On 2026-12-24 its status page said "Waiting for IRTF Chair".

> [!tip] Test key update from the first day
> A mechanism that fires after 2^23 packets will never run in a lab. Make the limit configurable, and update after a few hundred packets in tests. This is a **rule of thumb**: code paths that never run hide their bugs until the day they are needed. [[50 - Protocol Design - Principles]] discusses the same effect in protocols that never exercise their extension points.

## Randomness

Private keys, KEM encapsulations, random nonces and connection identifiers all need unpredictable bytes. If the generator is predictable, everything above it fails while looking normal.

The best-known case is Debian security advisory DSA-1571 from May 2008. A Debian-specific change to the OpenSSL package made its generator predictable, so keys created on affected systems had to be replaced.

On Linux, call `getrandom()` with flags 0. The kernel source calls it "the primary modern interface" (`drivers/char/random.c`). It blocks only until the generator has been seeded once after boot, and then never again. Reading `/dev/urandom` does not wait for seeding, and the same source comment says it should not be used for that reason.

Two situations need care:

- **Early boot.** Embedded devices that make their keys on first start may have collected little randomness. Block, or ship a seed.
- **Clones and snapshots.** Two virtual machines started from one snapshot can hold identical generator state. Linux reseeds when the hypervisor reports a new machine identity (`add_vmfork_randomness()`), but state inside your process, such as a nonce counter, a buffered random pool or a session key, is cloned as well.

RFC 8937 describes a safety net: mix a signature made with the long-term private key into each random value. Output then stays unpredictable even if the generator is weak, as long as the private key is secret.

Do not send raw generator output in public fields if you can avoid it. RFC 9846 appendix C.1 suggests separate generators for public and private values, because with a broken generator the public bytes can reveal its state.

## Replay protection

A replayed packet is a perfect copy. Its tag is valid, so encryption alone accepts it. The receiver must remember what it has seen.

On an ordered, reliable stream this is free. TLS never sends the sequence number. Both ends count, and a repeated or missing record fails to decrypt. On datagrams you need an explicit number in each packet and a **sliding window** at the receiver:

- `top` is the highest number that has been *authenticated*.
- A bitmap records which of the last W numbers have arrived.

| Packet number | Action |
|---|---|
| Greater than `top` | New. After authentication, move the window. |
| Within the last W, bit clear | New. After authentication, set the bit. |
| Within the last W, bit set | Duplicate. Drop. |
| Older than the window | Unknown. Drop. |

> [!danger] Move the window only after the tag checks out
> If a forged packet with a huge number could move the window, one packet from an attacker would make every genuine packet "too old". RFC 4303 section 3.4.3 and RFC 9147 section 4.5.1 both forbid it.

**Size the window from rate and reordering:** W must exceed packet rate multiplied by the largest delay difference you want to tolerate. RFC 4303 suggests 64 as a default and 32 as the minimum, and says faster environments should use more. At 10 Gbit/s with full-size frames, 64 packets cover only 79 microseconds, as the worked example shows. Modern CPUs spread packets over several cores, which causes reordering inside the host itself.

**Implementation.** Shifting a large bitmap for each packet is slow. RFC 6479 uses a ring of words and clears whole words as the window moves. WireGuard in Linux uses this with 8192 bits, of which 8128 are usable on a 64-bit machine.

> [!warning] A window can be switched off without a visible sign
> In Linux, an IPsec state whose `replay_window` is 0 accepts duplicates, and `ip xfrm state add` uses 0 if you do not give a value. See "Where standards and implementations differ" below.

### Hidden packet numbers and order of checks

A cleartext counter lets an observer link a connection across networks and measure its loss. QUIC and DTLS 1.3 therefore encrypt the packet number with a separate key, using a sample of the ciphertext as input. The full QUIC procedure is decoded below.

This changes the order of checks. ESP rejects duplicates *before* the expensive authentication, which saves work. If the number is secret, an early drop is faster than a late one, and the time difference reveals the number. QUIC therefore requires duplicate suppression *after* removing protection (RFC 9000 section 12.3). You trade some resistance to floods for privacy.

### Replay of the first message

The window protects an established session. The first message of a handshake arrives before there is a session. If it has an effect, it can be replayed.

| Technique | Cost | Used by |
|---|---|---|
| Wait one round trip and include the receiver's fresh random value | One round trip | TLS 1.3 normal handshake |
| Timestamp that must increase for each known peer | Stored state per peer; a clock that never goes back | WireGuard |
| Store identifiers of recent first messages, plus a time limit | Shared storage across servers | TLS 0-RTT (RFC 9846 section 8.2) |
| Single-use tickets | A database that all servers share | TLS 0-RTT (section 8.1) |
| Allow only operations that are safe to repeat | Limits on the application | HTTP over 0-RTT (RFC 8470) |

Sending data in the first flight, called **0-RTT** (zero round-trip time), always carries this risk. It also lacks full forward secrecy. The time-based methods depend on clocks, which [[34 - DHCP, NTP and PTP]] covers.

## Post-quantum key exchange

A large quantum computer could run Shor's algorithm, which breaks RSA, Diffie-Hellman and elliptic curves completely. No such machine is known to exist. The threat still affects designs today, because an attacker can record traffic now and decrypt it later. This is called **harvest now, decrypt later**.

The effect is uneven:

- **Key exchange is urgent.** Its secrecy must last as long as the data matters.
- **Authentication is less urgent.** A signature that was valid during a handshake in 2026 cannot be attacked backwards. Long-lived roots and firmware signing keys are the exception (RFC 9958 section 7).
- **Symmetric ciphers and hashes are fine.** RFC 9958 section 3.1 states that AES-128 remains secure in practice and that key sizes need not be doubled. Some national guidance still asks for AES-256.

### Status on 2026-12-24

| Item | Purpose | Status |
|---|---|---|
| ML-KEM | Key encapsulation | Standard: NIST FIPS 203, August 2024 |
| ML-DSA | Signatures | Standard: NIST FIPS 204, August 2024 |
| SLH-DSA | Signatures from hashes only, large and slow | Standard: NIST FIPS 205, August 2024 |
| FN-DSA (Falcon) | Smaller signatures | FIPS 206 in development, not published |
| HQC | Second KEM with different mathematics | Selected March 2025, not yet a standard |
| Hybrid key exchange framework for TLS 1.3 | Combining two exchanges | RFC 9954, July 2026, Informational |
| X25519MLKEM768 for TLS 1.3 | Concrete hybrid group, code point 4588 (0x11EC) | RFC 10024, August 2026, Proposed Standard, marked Recommended |
| Hybrid key exchange for SSH | ML-KEM with elliptic curves | RFC 10042, August 2026, Informational |
| Several key exchanges in IKEv2 | Adding post-quantum exchanges to IPsec | RFC 9370, May 2023, Proposed Standard |

### Hybrids

A **hybrid** runs a classical and a post-quantum exchange together and derives the key from both secrets. The result is safe as long as one of them holds. This covers a future quantum computer and also an undiscovered flaw in the young algorithm.

TLS 1.3 joins the two secrets and puts the result where the Diffie-Hellman secret used to go. This works because lengths are fixed and because the key schedule also absorbs the full transcript. RFC 10024 section 6 warns that "one cannot assume a similar hybridization is secure in other protocols". If you build a hybrid elsewhere, feed both secrets, both public values, the KEM ciphertext and your context string into the KDF. RFC 9958 section 9.2.2 recommends such binding.

### The cost is bytes

| Exchange | First message carries | Reply carries |
|---|---|---|
| X25519 | 32 | 32 |
| ML-KEM-768 | 1184 | 1088 |
| X25519MLKEM768 | 1216 | 1120 |
| SecP256r1MLKEM768 | 1249 | 1153 |
| SecP384r1MLKEM1024 | 1665 | 1665 |

Sizes are in bytes, from RFC 10024 sections 4.1 and 4.2. A first message that fitted in one packet may now need two. That affects loss, amplification limits and any middlebox that expects a handshake in one packet. A new protocol should allow a handshake message to span packets from the start. IKEv2 did not allow this in its first exchange, and needed an additional exchange to fix it (RFC 9242, described in RFC 9958 section 12).

## The Noise framework

**Noise** is a recipe for building handshakes from Diffie-Hellman, an AEAD and a hash. It has no certificates, no negotiation and no message types. The specification is revision 34 from 2018, by Trevor Perrin. It is a public document and not an IETF standard. WireGuard's handshake is a Noise pattern.

A handshake is written as a pattern of tokens:

| Token | Meaning |
|---|---|
| `e` | Send a fresh ephemeral public key |
| `s` | Send the long-term (static) public key, encrypted if a key already exists |
| `ee`, `es`, `se`, `ss` | Perform Diffie-Hellman between the named initiator and responder keys, and mix the result into the key |
| `psk` | Mix in a pre-shared key |

Internally there are two running values. `h` is a hash of everything sent so far, used as associated data for each encryption. `ck` is a chaining key that absorbs each Diffie-Hellman result through HKDF. Together they give transcript binding without extra effort. A **prologue** lets you add outside context, such as an earlier negotiation, to `h`.

| Pattern | Before the handshake | Messages | Use |
|---|---|---|---|
| NK | Initiator knows the responder's key | 2 | Anonymous client, known server |
| XX | Nothing known | 3 | Peers that learn each other's keys on the way |
| IK | Initiator knows the responder's key | 2 | Known peers, identity sent in the first message |

The specification grades the authentication and confidentiality of *every message* in each pattern (section 7.7). Copy that habit even if you do not use Noise. In IK, for example, the first message can be replayed and lacks forward secrecy against theft of the responder's key. WireGuard, which uses the IK variant with a PSK, adds a timestamp to that message to stop the replay.

What you give up: Noise leaves versioning, length fields, padding, end-of-session signals and deciding which keys to trust to you (section 13). Revision 34 defines only Diffie-Hellman functions for key exchange, so it has no post-quantum key exchange. WireGuard's documentation offers its optional PSK as an added symmetric layer for that purpose.

## Choosing what to build on

| Need | Start with | Reason |
|---|---|---|
| Reliable stream between client and server | TLS 1.3 | Certificates, negotiation, libraries |
| Streams or datagrams across the internet, low handshake delay | QUIC | TLS handshake plus transport, migration and encrypted headers |
| Unreliable datagrams with an existing UDP framing | DTLS 1.3 | Handles handshake loss, epochs and replay |
| Fixed set of peers with known keys, small code | Noise | Small, no certificate handling |
| IP packets between hosts or sites | IPsec or WireGuard, [[16 - Tunnels and Overlays]] | In the kernel already |
| One message to a known public key, no reply | HPKE (hybrid public key encryption, RFC 9180) | One-way by design. No replay protection, and no forward secrecy if the recipient's key is stolen (section 9.7) |
| Keys for your own layer above TLS | TLS exporter | No second handshake |

If none fits, borrow the handshake and design only the record format. QUIC did that with TLS 1.3.

## Worked examples

> [!info] How these examples were made
> All examples are illustrative and were computed offline in Python. The first uses the published test vector in RFC 9001 appendix A.5, recomputed step by step. The ChaCha20-Poly1305 code was first checked against the test vector in RFC 8439 section 2.8.2. No packet was sent.

### 1. Decode a protected QUIC packet byte by byte

This 21-byte packet uses ChaCha20-Poly1305 and an empty connection ID:

```text
4c fe4189 65 5e5cd55c41f69080575d7999c25a5bfb
```

**Step 1: derive the keys.** The traffic secret is `9ac312a7...f30f21632b` (32 bytes). For the key, the `info` input to HKDF-Expand is:

| Bytes | Field | Meaning |
|---|---|---|
| `00 20` | length | 32 bytes of output |
| `0e` | label length | 14 |
| `74 6c 73 31 33 20 71 75 69 63 20 6b 65 79` | label | `tls13 quic key` |
| `00` | context length | empty context |

Changing only the label and length gives three independent values:

```text
key = c6d98ff3441c3fe1b2182094f69caa2ed4b716b65488960a7a984979fb23e1c8
iv  = e0459b3474bdd0e44a41c144
hp  = 25a282b9e82f06f21f488917a4fc8f1b73573685608597d0efcb076b0ab7a7a4
```

**Step 2: find the sample.** The receiver does not yet know how long the packet number is, so it assumes 4 bytes. The packet number starts at offset 1, so the sample starts at 1 + 4 = 5 and is 16 bytes long: `5e5cd55c41f69080575d7999c25a5bfb`.

**Step 3: remove header protection.** ChaCha20 with the `hp` key and this sample gives the mask `aefefe7d03`. The header is short, so only the low 5 bits of the first byte are masked:

```text
0x4c XOR (0xae AND 0x1f) = 0x4c XOR 0x0e = 0x42 = 0100 0010
  bit 7    0   short header
  bit 6    1   fixed bit
  bit 5    0   spin bit
  bits 4-3 00  reserved
  bit 2    0   key phase
  bits 1-0 10  packet number length minus 1, so 3 bytes
fe4189 XOR fefe7d = 00bff4 = 49140
```

**Step 4: recover the full packet number.** Only the low 24 bits were sent. The receiver picks the value closest to the next one it expects. In the test vector this is 654360564, which is 0x2700bff4. Its low 24 bits are 0x00bff4, as decoded.

**Step 5: build the nonce.** Pad the number to 12 bytes and XOR it with the IV:

```text
iv      e0459b34 74bdd0e4 4a41c144
number  00000000 00000000 2700bff4
nonce   e0459b34 74bdd0e4 6d417eb0
```

**Step 6: authenticate and decrypt.** The associated data is the *unprotected* header `4200bff4`. The payload is `65` followed by the 16-byte tag. (With one byte of payload, the tag happens to be the same bytes as the sample.) The tag matches, and the plaintext is `01`, a PING frame.

If someone flips the key phase bit so that the header reads `4600bff4`, the computed tag becomes `0e93a906...` instead of `5e5cd55c...`. The packet is dropped. That is what "authenticated but not encrypted" buys.

**Cost:** one byte of payload took 1 (flags) + 3 (packet number) + 16 (tag) = 20 bytes of overhead, before UDP and IP.

### 2. What a repeated nonce reveals

Two 16-byte messages are encrypted with ChaCha20 under the same key and nonce:

```text
message 1   "pay 0100 to anna"   ->  5a3d638d 0e6bdefb ed454adf c5b3c34b
message 2   "pay 9999 to bob."   ->  5a3d638d 0763d7f2 ed454adf c6b2cf04
XOR of both ciphertexts              00000000 09080909 00000000 03010c4f
XOR of both plaintexts               00000000 09080909 00000000 03010c4f
```

The last two lines are identical, and no key was needed. The zeros show where the messages agree. An observer who knows message 1 XORs it with the third line and reads message 2 in full. With nonces 0 and 1, the second ciphertext becomes `0e0fb8f290be72a6...`, and the XOR shows nothing useful.

### 3. An anti-replay window in motion

The window size is 8, to keep the bitmap readable. The rightmost bit is `top`.

| Arrives | Tag valid | Decision | Window after | Bitmap after |
|---|---|---|---|---|
| 1 | yes | New, advance | 1 to 1 | `00000001` |
| 2 | yes | New, advance | 1 to 2 | `00000011` |
| 5 | yes | New, advance by 3 | 1 to 5 | `00011001` |
| 3 | yes | In window, bit clear: accept | 1 to 5 | `00011101` |
| 5 | yes | Bit set: duplicate, drop | 1 to 5 | `00011101` |
| 12 | yes | New, advance by 7 | 5 to 12 | `10000001` |
| 4 | yes | Left of window: drop | 5 to 12 | `10000001` |
| 6 | yes | In window, bit clear: accept | 5 to 12 | `11000001` |
| 300 | **no** | Forged: drop, window unchanged | 5 to 12 | `11000001` |
| 13 | yes | New, advance by 1 | 6 to 13 | `10000011` |

Packet 4 was genuine and was lost to a window that was too small. If packet 300 had moved the window before its tag was checked, packet 13 and the next 279 packets would have been dropped too.

### 4. Limits at 10 Gbit/s

A 1500-byte packet occupies 1538 bytes of Ethernet time, counting 14 header, 4 check sequence, 8 preamble and 12 gap bytes. That gives 10^10 / (1538 × 8) = 812,744 packets per second.

| Limit | Count | Reached after |
|---|---|---|
| 64-packet replay window | 64 | 79 microseconds of reordering |
| 4096-packet window (largest that Linux IPsec allows) | 4096 | 5.0 milliseconds |
| WireGuard's window | 8128 | 10.0 milliseconds |
| QUIC AES-GCM limit, any packet size | 2^23 | 10.3 seconds |
| QUIC AES-GCM limit, packets up to 2^11 bytes (RFC 9001 appendix B.1.1) | 2^28 | 330 seconds |
| 32-bit sequence number, or random 96-bit GCM nonces | 2^32 | 88 minutes |
| 48-bit sequence number | 2^48 | 11 years |
| 64-bit sequence number | 2^64 | about 719,000 years |

A 32-bit counter was generous when ESP was designed and is a rekeying deadline now. Extended Sequence Numbers fixed this by counting in 64 bits and sending 32.

**How many bits to send.** QUIC says the encoding must cover more than twice the number of packets in flight (RFC 9000 section 17.1). At 10 Gbit/s with a 100 ms round trip, about 81,274 packets are in flight. Twice that is 162,549, which is a little over 2^17. A 2-byte number (2^16) is too short, so 3 bytes are needed.

### 5. What post-quantum does to a datagram handshake

Take the safe UDP payload for IPv6: 1280 - 40 - 8 = 1232 bytes.

- **Client share.** X25519MLKEM768 needs 1216 bytes, leaving 16. The rest of the message cannot fit, so the first flight needs two datagrams.
- **Server reply, classical.** Key share 32, one Ed25519 certificate key 32, the issuer's signature 64, handshake signature 64: 192 bytes.
- **Server reply, post-quantum.** Key share 1120, ML-DSA-65 certificate key 1952, issuer's signature 3309, handshake signature 3309: 9690 bytes, or at least 8 datagrams.
- **Amplification.** A QUIC server may send at most three times what it received until the client's address is validated (RFC 9000 section 8.1). Two client datagrams of 1200 bytes allow 7200 bytes. The 9690-byte reply does not fit, so it costs one more round trip.

The post-quantum key exchange adds a packet. Post-quantum *signatures* can add a round trip. That is one reason why key exchange moved first.

## Design lessons

**1. Make the packet number the nonce.** *Decision:* one per-key counter serves as nonce, replay identifier and acknowledgement number. *Trade-off:* the counter must never repeat or go back, so a retransmission needs a new number, and the content needs its own offset. *Evidence:* QUIC, RFC 9000 section 12.3 and RFC 9001 section 5.3. TLS goes further and sends no number at all, but only because TCP guarantees order.

**2. Authenticate everything the receiver acts on.** *Decision:* the whole header goes into the associated data. *Trade-off:* the network can no longer rewrite those fields. That is usually what you want. List the exceptions deliberately. *Evidence:* RFC 9001 section 5.3 covers the header up to and including the packet number.

**3. Hash the whole handshake into the keys.** *Decision:* keys, signatures and the final confirmation all depend on a transcript hash. *Trade-off:* both ends must agree on the exact bytes, so messages need one exact encoding, and implementations must keep a running hash. *Evidence:* RFC 9846 section 4.1. The triple handshake attack on earlier TLS worked because two connections could share keying material (RFC 7457 section 2.11).

**4. Negotiate suites, not parts, and keep the list short.** *Decision:* one identifier names a full set of algorithms, or the version number fixes them. *Trade-off:* with a list you can migrate gradually but must defend against downgrade. With one fixed suite there is nothing to downgrade, but replacing it means a new protocol version. RFC 7696 warns against both extremes, in sections 3.2 and 3.3, and says the selection should be integrity protected (section 2.4). *Evidence:* TLS negotiates. WireGuard fixes everything.

**5. Plan the key update signal at the start.** *Decision:* a bit or epoch in every packet, limits on how often it may change, and a grace period for old keys. *Trade-off:* a bit in each header, and up to three key sets in memory. *Evidence:* RFC 9001 section 6. A protocol without the signal can only reconnect.

**6. Decide what a bad packet does.** *Decision:* over UDP, drop it silently and count it. Over a reliable stream, close. *Trade-off:* silence hinders debugging but denies the attacker a cheap way to kill connections. It also allows repeated guesses, so it needs a failure limit and a full-length tag. *Evidence:* RFC 9147 sections 4.5.2 and 4.5.3. DTLS forbids the 8-byte tag of AES-128-CCM-8 without additional safeguards.

**7. Do no expensive work for strangers.** *Decision:* before any public-key operation, ask for something cheap that proves the source address. *Trade-off:* one extra round trip under load. *Evidence:* WireGuard answers with a cookie only when busy. QUIC has Retry tokens (RFC 9000 section 8.1.2). See [[51 - Protocol Design - Reliability, Performance and Security]].

**8. Hide what the network does not need.** *Decision:* encrypt packet numbers, key phase and message types. *Trade-off:* one more cipher call per packet, harder troubleshooting, and later duplicate checks. *Evidence:* RFC 9001 section 5.4. Hidden fields also cannot be depended on by middleboxes, so you can still change them later.

**9. Leave room for large handshakes.** *Decision:* handshake messages can span packets, and length fields allow several kilobytes. *Trade-off:* reassembly state before the peer is authenticated, which must be bounded. *Evidence:* the sizes in worked example 5, and IKEv2's later repair through RFC 9242.

**10. Write down the security property of each message.** *Decision:* the specification has a table that states, for every message, who is authenticated, whether it has forward secrecy, and whether it can be replayed. *Trade-off:* an hour of work, which often finds a mistake. *Evidence:* Noise revision 34 section 7.7, and the property list in RFC 9846 appendix F.1.

### Why not to invent primitives

An algorithm that its designer cannot break proves little. Confidence comes from years of public attack by others. RFC 9954 section 1.2 makes this point even about standardised post-quantum algorithms, which is why hybrids exist. The same applies to combinations and to code: Lucky Thirteen attacked a good cipher and a good MAC in a poor order through timing. Use a maintained library, use its highest-level interface, and have a cryptographer review the handshake before you freeze the format. Formal tools can check a handshake for logical flaws, as [[53 - Specifying, Testing and Deploying a Protocol]] outlines.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Two ciphertexts share a long common prefix at the same position | Nonce repeated with the same key | Derive the nonce from a counter that never goes back; new key after every restart |
| All packets fail authentication right after connecting | The two ends derive different keys: different label, transcript, role or byte order | Compare the transcript hash first, then each derived value, against test vectors |
| Decryption works in one direction only | Send and receive keys swapped on one side | Name keys by role ("client to server"), not "send" and "receive" |
| Bursts of authentication failures at regular intervals | Old key dropped too early at key update | Keep the previous key for a few round trips |
| Connection dies after a constant number of packets | Counter or AEAD limit reached with no key update | Implement and test key update |
| Valid packets dropped on fast or multi-path links | Replay window smaller than the reordering | Enlarge the window; keep one flow on one path |
| Every packet dropped after one strange packet | Window moved before authentication | Update the window only after the tag is verified |
| Commands executed twice | 0-RTT data or a first message was replayed | Allow only repeatable operations, or add a round trip |
| Handshake fails only on some networks after enabling post-quantum | First message now spans two packets, and one is lost or blocked | Test split handshakes; check path MTU and middleboxes |
| Handshake blocks for a long time at boot | Random generator not yet seeded | Provide a seed; do not switch to an insecure source |
| Identical keys or session identifiers on several machines | Cloned image with keys or generator state inside | Generate keys on first start; reseed after cloning |
| Session chooses a weaker algorithm than both ends support | Negotiation not covered by authentication | Include the full offer in the transcript |

## Debugging

A failed tag tells you nothing about the reason, by design. Work from the inside of the key schedule outwards:

1. Do both ends have the same transcript hash? If not, compare the messages byte by byte.
2. Is the shared secret the same? If not, check encoding and byte order. X25519 values are little-endian.
3. Do the derived key and IV match? If not, check the label, the length field and the role.
4. Is the nonce the same? Log the full packet number on both sides, before truncation.
5. Is the associated data the same? A frequent mistake is to authenticate the header before one end fills in a length or flag.

Build a test mode with fixed private keys, and publish the intermediate values as test vectors. RFC 9001 appendix A shows the right level of detail. For a live TLS or QUIC session, log the session secrets on a test machine in the format of RFC 9850 and let Wireshark decrypt the capture. See [[46 - Measuring and Debugging Networks]]. Never enable secret logging in production, because the log removes forward secrecy.

On Linux, the kernel's own secure protocols show these counters:

| Where | What it shows |
|---|---|
| `/proc/net/xfrm_stat`, `XfrmInStateSeqError` | IPsec packets rejected by the replay check |
| `/proc/net/xfrm_stat`, `XfrmInStateProtoError` | IPsec processing failures, for example a wrong key |
| `/proc/net/xfrm_stat`, `XfrmOutStateSeqError` | Sender stopped because the sequence number would overflow |
| `ip -s xfrm state` | Per state: configured window, too-old packets, replays and failed integrity checks |
| `wg show` | Age of the latest handshake. An old one while traffic is being sent means rekeying fails |

### Where standards and implementations differ

| Topic | What the standard says | What the implementation or other document does | What it means for you |
|---|---|---|---|
| Order of replay check | ESP: SHOULD be the first check (RFC 4303 section 3.4.3) | DTLS 1.3: SHOULD be after decryption (RFC 9147 section 4.5.1). QUIC: MUST be after (RFC 9000 section 12.3) | Check early if the number is public. Check late if it is encrypted. |
| Encryption without integrity in ESP | RFC 4303 section 1 allows it as MAY | RFC 8221 section 4, newer and more specific, says MUST NOT | Follow RFC 8221. |
| Default ESP replay window | A window of 64 SHOULD be the default (RFC 4303 section 3.4.3). For manual keys, anti-replay SHOULD NOT be provided (section 3.3.3) | `ip xfrm state add` defaults to 0 (iproute2 `ip/xfrm_state.c`), and the kernel then skips the check (`net/xfrm/xfrm_replay.c`) | This suits manual keys. Key management software must set the window itself. Verify it with `ip -s xfrm state`. |
| All-zero X25519 result | RFC 7748 section 6.1: MAY check. RFC 9846 section 7.4.2: TLS MUST abort | Noise revision 34 discourages the check. The Linux function reports it, and WireGuard aborts the handshake (`drivers/net/wireguard/noise.c`) | Specify one behaviour. Include the public keys in the key derivation in either case. |
| AES-GCM usage limit | TLS: 2^24.5 records (RFC 9846 section 5.5) | QUIC: 2^23 packets (RFC 9001 section 6.6) | Different assumptions. Compute your own. |
| WireGuard replay window | The project page says roughly 2000 packets | Linux v7.4 uses 8192 minus one machine word: 8128 on 64-bit (`drivers/net/wireguard/messages.h`) | Trust the source when you calculate reordering tolerance. |
| ML-KEM-1024 ciphertext size | 1568 bytes (RFC 10024 section 4.2) | Table 4 of RFC 9958 prints 1588; verified erratum 9039 corrects it | Use 1568. |
| `GRND_RANDOM` in `getrandom()` | man-pages 6.9.1 describes a separate source that may return fewer bytes | Linux v7.4 uses the same generator for both (`drivers/char/random.c`) | Use flags 0. |

## Checklist

- [ ] The threat model is written down, including what is *not* protected (length, timing, addresses).
- [ ] An existing protocol was considered first, and the reason for rejecting it is recorded.
- [ ] Only standard primitives are used, through a maintained library.
- [ ] Each direction and each purpose has its own key, derived with a distinct label.
- [ ] The nonce cannot repeat, including after a restart, a clone, a retransmission and a key reinstall.
- [ ] Every header field that affects processing is in the associated data, with an unambiguous encoding.
- [ ] Ephemeral keys provide forward secrecy and are erased.
- [ ] Signatures and confirmation cover the full transcript, including the offered algorithms.
- [ ] Both identities and both roles are bound into the handshake.
- [ ] Received public values are checked.
- [ ] The replay window is sized from rate and reordering, and moves only after authentication.
- [ ] Early data is limited to operations that are safe to repeat.
- [ ] Limits for encrypted and for failed packets are calculated, and key update is tested.
- [ ] Tags are 16 bytes and compared in constant time.
- [ ] Failures give one uniform result, with no detail that an attacker could use.
- [ ] The handshake survives messages of several kilobytes, split over packets.
- [ ] The post-quantum plan is stated: hybrid now, or how it will be added.
- [ ] Test vectors with intermediate values are published.

## Try it yourself

1. **Derive the QUIC keys.** Using only HMAC-SHA-256 from a standard library, reproduce the key, IV and header protection key in worked example 1. Goal: observe how one changed character in the label changes the whole output.
2. **Build a replay window.** Write one with a configurable size, and feed it a shuffled sequence with duplicates. Goal: plot how many genuine packets are lost as the window shrinks and as the reordering grows.
3. **Measure the price of protection.** Use `openssl speed` to compare AES-GCM and ChaCha20-Poly1305 at 64, 1350 and 16384 bytes, and X25519 with ML-KEM-768. Goal: find the packet size at which fixed per-packet cost stops dominating on your machine.
4. **Watch the handshake grow.** Between two network namespaces, make a TLS 1.3 connection with X25519 and one with X25519MLKEM768, and capture both. Goal: compare the size of the first message and the number of segments it needs.

## Sources

Standards and RFCs:

- RFC 2104, HMAC: Keyed-Hashing for Message Authentication.
- RFC 4106, The Use of Galois/Counter Mode (GCM) in IPsec Encapsulating Security Payload (ESP).
- RFC 4303, IP Encapsulating Security Payload (ESP).
- RFC 5116, An Interface and Algorithms for Authenticated Encryption.
- RFC 5869, HMAC-based Extract-and-Expand Key Derivation Function (HKDF).
- RFC 6151, Updated Security Considerations for the MD5 Message-Digest and the HMAC-MD5 Algorithms.
- RFC 6194, Security Considerations for the SHA-0 and SHA-1 Message-Digest Algorithms.
- RFC 6479, IPsec Anti-Replay Algorithm without Bit Shifting.
- RFC 7457, Summarizing Known Attacks on Transport Layer Security (TLS) and Datagram TLS (DTLS).
- RFC 7696, Guidelines for Cryptographic Algorithm Agility and Selecting Mandatory-to-Implement Algorithms.
- RFC 7748, Elliptic Curves for Security.
- RFC 8032, Edwards-Curve Digital Signature Algorithm (EdDSA).
- RFC 8221, Cryptographic Algorithm Implementation Requirements and Usage Guidance for ESP and AH.
- RFC 8439, ChaCha20 and Poly1305 for IETF Protocols (obsoletes RFC 7539).
- RFC 8452, AES-GCM-SIV: Nonce Misuse-Resistant Authenticated Encryption.
- RFC 8937, Randomness Improvements for Security Protocols.
- RFC 9000, QUIC: A UDP-Based Multiplexed and Secure Transport.
- RFC 9001, Using TLS to Secure QUIC.
- RFC 9054, CBOR Object Signing and Encryption (COSE): Hash Algorithms.
- RFC 9147, The Datagram Transport Layer Security (DTLS) Protocol Version 1.3.
- RFC 9180, Hybrid Public Key Encryption.
- RFC 9257, Guidance for External Pre-Shared Key (PSK) Usage in TLS.
- RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3 (obsoletes RFC 8446).
- RFC 9850, The SSLKEYLOGFILE Format for TLS.
- RFC 9954, Hybrid Key Exchange in TLS 1.3.
- RFC 9958, Post-Quantum Cryptography for Engineers, with errata read 2026-12-24.
- RFC 10024, Post-Quantum Traditional (PQ/T) Hybrid Key Agreement Mechanisms for TLS 1.3.
- Named for further reading: RFC 6979, RFC 8470, RFC 9242, RFC 9370, RFC 9382, RFC 9807 and RFC 10042.
- NIST SP 800-38D, Recommendation for Block Cipher Modes of Operation: Galois/Counter Mode (GCM) and GMAC, November 2007. NIST has announced that it will be revised.
- NIST publication pages for FIPS 203, FIPS 204 and FIPS 205, and the NIST Post-Quantum Cryptography project pages, read 2026-12-24. The FIPS documents themselves were not read; the sizes come from the RFCs named above.

Draft (not a standard):

- `draft-irtf-cfrg-aead-limits-13`, Usage Limits on AEAD Algorithms, 3 September 2026.

Project documentation and source:

- The Noise Protocol Framework, revision 34, 2018-07-11, read 2026-12-24.
- WireGuard project page "Protocol & Cryptography", read 2026-12-24.
- Linux v7.4 `drivers/net/wireguard/messages.h`, `noise.c` and `receive.c`; `net/xfrm/xfrm_replay.c` and `xfrm_input.c`; `lib/crypto/`; `drivers/char/random.c`; `Documentation/networking/xfrm/xfrm_proc.rst`.
- iproute2 v7.4.0 `ip/xfrm_state.c`.
- Linux man-pages 6.9.1, getrandom(2).

Published attacks and advisories:

- Key Reinstallation Attacks (KRACK) site by the researchers, 2017, read 2026-12-24.
- Debian Security Advisory DSA-1571-1, OpenSSL predictable random number generator, May 2008, read 2026-12-24.

## Self-check questions

1. A device saves its session key and packet counter once a minute, then loses power. What goes wrong when it restarts and continues, and name two fixes.
2. Why does QUIC check for duplicates after decryption, while ESP checks before?
3. Both ends of your protocol use one shared key with counters that start at 0. What is the flaw?
4. An attacker steals the current traffic secret of a TLS 1.3 connection. Which past and future traffic is exposed?
5. Your protocol runs at 10 Gbit/s with full-size packets, and the network can reorder packets by up to 2 milliseconds. How large must the replay window be?
6. Why is replacing Diffie-Hellman with a KEM not always a drop-in change?
7. Why should post-quantum key exchange be deployed before post-quantum signatures?
8. What does a Diffie-Hellman exchange fail to prove, and what does signing the transcript add?

> [!success]- Answers
> 1. It repeats packet numbers used since the last save, so nonces repeat under the same key. Plaintext leaks, and with AES-GCM forgery becomes possible. Fix it with a new handshake after every restart, or by storing a counter value ahead of the ones in use.
> 2. QUIC's packet number is encrypted. Dropping early would take less time and so reveal the number. ESP's number is public, so an early drop reveals nothing and saves work.
> 3. Both directions encrypt their first packet with the same key and nonce. Derive one key per direction.
> 4. All later traffic in that direction on that connection, because the next secret is computed from the current one. Earlier generations stay safe if they were erased. Other connections are not affected.
> 5. 812,744 packets per second × 0.002 seconds = 1626 packets, so at least 1626. Rounded up to a power of two, that is 2048.
> 6. A KEM needs the peer's public key before it can act, and it uses the sender's fresh randomness. Designs in which both sides compute a secret from known static keys without a message do not work, and may need an extra round trip.
> 7. Recorded traffic can be decrypted later, so key exchange is at risk today. A past handshake cannot be impersonated afterwards. Post-quantum signatures also add many more bytes.
> 8. It does not prove who the peer is. A signature over the transcript identifies the signer, is valid only for this session, and covers the negotiated options.

**Next:** [[31 - TLS 1.3, Certificates and DTLS]]
