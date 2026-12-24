#networking #security #l7

# Application Security Objects and Group Keys

> [!abstract] What you will learn
> - When protecting the connection is not enough, and what it means to protect the message instead.
> - How JWS, JWE, JWT, COSE and CWT are built, byte by byte, and why the same claims take 332 bytes in one and 175 in the other.
> - Which published token attacks keep coming back, and the short list of checks that stops them.
> - How OAuth hands out tokens, and how DPoP and mutual TLS make a stolen token useless on its own.
> - What Kerberos solved long ago, and which of its costs every timestamp-based design inherits.
> - How Messaging Layer Security (MLS) keeps a changing group on one shared key, and what each change costs by group size.
> - How Oblivious HTTP and Privacy Pass split knowledge between parties.
> - How to build in a change of algorithm without building in a downgrade.

## Summary

TLS, DTLS and QUIC protect a **channel**: the bytes between two endpoints of one connection. When the connection ends, so does the protection. If a proxy, a queue or a gateway ends the connection, it sees everything and can change everything. See [[31 - TLS 1.3, Certificates and DTLS]].

**Object security** protects the message itself. The signature or the encryption is part of the data, so it survives storage, forwarding and a change of transport. The price is that the object must carry, or point to, everything the receiver needs in order to check it: which algorithm, which key, who issued it, whom it is for and until when. A channel gets those answers from its handshake. An object has no handshake, so each missing answer becomes an attack.

This file covers four families:

| Family | Question it answers | Main documents |
|---|---|---|
| Signed and encrypted objects | Is this message genuine, and who may read it? | JOSE, COSE, HTTP Message Signatures |
| Tokens | What may the sender do? | JWT, CWT, OAuth 2.0, Kerberos tickets |
| Group keys | How do many devices share one changing secret? | MLS, RFC 9420 |
| Split-knowledge designs | How can nobody know both who asked and what was asked? | Oblivious HTTP, Privacy Pass |

The primitives (hashes, AEAD, signatures, HPKE) are explained in [[30 - Cryptography for Protocol Designers]]. This file is about how to put them into a message without leaving a gap.

## Why protect the object

### Where channel security ends

```mermaid
flowchart LR
  C["Client"] -- "TLS connection 1" --> P["Proxy or gateway<br/>sees plain text"]
  P -- "TLS connection 2" --> Q["Queue or store<br/>holds plain text"]
  Q -- "TLS connection 3" --> S["Server"]
  C -. "signed or encrypted object: one protection from end to end" .-> S
```

Channel security is not enough in four situations:

1. **A middlebox must read some of the message but not all of it.** CoAP proxies are the standard example. RFC 8613 (section 1) defines OSCORE because DTLS has to end at each proxy, which can then read, inject, delete or reorder. See [[08 - Constrained-Device Networking]].
2. **The receiver is not online.** A stored or queued message outlives every connection. See [[29 - Delay-Tolerant Networking]].
3. **The proof must be shown to a third party.** A server receives a token from a client but needs to know that *another* server issued it.
4. **There are many receivers.** A channel has two ends. A group does not.

### What you lose

This table is this file's own summary of the sections that follow. Only the cells that name an RFC are taken from one.

| Property | TLS 1.3 channel | A signed or encrypted object |
|---|---|---|
| Fresh keys for each session | Yes | No. Long-term keys are used directly, unless you add a protocol |
| Forward secrecy | Yes, with ephemeral key exchange | Usually none towards the receiver. HPKE states this limit openly (RFC 9180, section 9.7.4) |
| Replay protection inside the channel | Yes | None. The object can be copied for as long as it is valid |
| Order and completeness | Yes | None. A missing object is invisible |
| Algorithm agreed by both sides | Yes, and the handshake authenticates the choice | No. The sender chooses, and the object only states the choice |
| Hides who is talking to whom | No | No |

So object security rarely replaces TLS. RFC 9421 (section 7.1.2) says this for HTTP signatures, and RFC 9449 (section 2) says that DPoP must always be used with HTTPS. Use both: the channel for secrecy and freshness on each hop, and the object for the property that has to cross hops.

> [!tip] A test for whether you need it
> Name the party that ends the TLS connection. Then name the party that relies on the claim. If they are the same, channel security is probably enough. If they differ, you need an object, or you must trust everything between the two.

## JOSE: signed and encrypted JSON

**JOSE** (JSON Object Signing and Encryption) is a family of RFCs from 2015. It was made for the web, so everything becomes text that is safe in a URL.

| Name | Meaning | RFC |
|---|---|---|
| JWS | JSON Web Signature: content plus a signature or MAC | 7515 |
| JWE | JSON Web Encryption: encrypted content | 7516 |
| JWK | JSON Web Key: a key written as JSON | 7517 |
| JWA | The algorithm names for all of them | 7518 |
| JWT | JSON Web Token: a set of claims inside a JWS or a JWE | 7519 |

A MAC (message authentication code) is a tag made with a shared secret. Anyone who can check a MAC can also create one. A signature uses a key pair, so a verifier cannot forge. That one difference decides which to use when several servers check the same object.

### JWS: three parts and two dots

The compact form is `header.payload.signature`. Each part is encoded in **base64url**, an encoding that writes 3 bytes as 4 URL-safe characters. JOSE leaves out the `=` padding.

The signature covers the ASCII text `header.payload`, which is the *encoded* form (RFC 7515, section 5.1). This is a clever way out of a hard problem. JSON has many spellings for the same data: different spaces, a different member order, different escapes. If the signature covered the data, both sides would need one canonical spelling. JOSE signs the bytes as sent, and the receiver checks those bytes *before* it parses the JSON inside. The canonical form problem is described in [[38 - Serialization and Wire Formats]].

Header parameters that matter:

| Parameter | Meaning | Danger |
|---|---|---|
| `alg` | The signature or MAC algorithm | Chosen by the sender. Never let it choose your check |
| `kid` | A hint that says which key was used | It is input from outside. It can carry an injection into a database or directory query |
| `jwk`, `jku`, `x5u` | The key itself, or a URL to fetch it from | Following a URL chosen by an attacker makes your server fetch it |
| `typ` | What kind of object this is | Often absent, so one kind can pass for another |
| `crit` | Names of extensions that the receiver must understand | A receiver that does not know a listed name must reject the object (section 4.1.11) |

`crit` is worth copying. Unknown header parameters are normally ignored, which allows growth. `crit` lets a sender say "do not ignore this one".

### JWE: five parts

The compact form is `header.encrypted_key.iv.ciphertext.tag`. The content is encrypted with a fresh random **content encryption key** (CEK). The CEK is then encrypted for the receiver. The `alg` parameter says how the CEK is protected, and `enc` says how the content is. The header is authenticated as associated data.

This two-step method is called **hybrid encryption**. Its benefit is that a message for ten receivers holds the content once and ten small encrypted keys. Compact JWE allows one receiver, and the JSON form allows many (RFC 7516, section 7.2).

> [!warning] Encrypted does not mean signed
> A JWE made with your *public* key proves nothing about the sender, because anyone can have that key. If you need both properties, sign first and encrypt the result, and check both layers. RFC 8725 (section 2.3) reports libraries that decrypted the outer layer and did not always check the inner signature.

### Algorithm status in December 2026

The registry changed in the last two years. Read the current one, not a tutorial.

| Identifier | Status | Source |
|---|---|---|
| `none` (no protection at all) | Deprecated in the IANA registry | draft-ietf-jose-deprecate-none-rsa15-08, approved and waiting for publication as an RFC |
| `RSA1_5` (old RSA encryption) | Marked `Deprecated-` in the registry | The same draft |
| `EdDSA` | Deprecated, replaced by `Ed25519` and `Ed448` | RFC 9864 (October 2025) |
| `ES256` in JOSE | Current. It names both the curve and the hash | RFC 7518; RFC 9864, section 2.1 |
| `ML-DSA-44`, `-65`, `-87` (post-quantum signatures) | Registered as optional | RFC 9964 (May 2026) |

RFC 9864 makes a point that every designer should know. `EdDSA` was a **polymorphic** identifier: it did not say which curve. Two systems could both announce "EdDSA" and still fail to work together. New registrations must be **fully specified**, so that one name fixes every parameter.

## JWT: claims in a signed envelope

A **claim** is a statement about a subject, written as a name and a value. The registered names in RFC 7519 (section 4.1) are short:

| Claim | Meaning | What the receiver must do |
|---|---|---|
| `iss` | Issuer | Check that the key used belongs to this issuer |
| `sub` | Subject | Read it only together with `iss`. It may be unique only within one issuer |
| `aud` | Audience: who should accept it | Reject the token if you are not in the list |
| `exp` | Expiry time | Reject on or after this time |
| `nbf` | Not before | Reject before this time |
| `iat` | Issued at | Use it to calculate age |
| `jti` | Unique identifier | Use it to detect replay |

> [!danger] All of these claims are optional
> RFC 7519 makes every one of them optional. A token without `exp` never expires, and a token without `aud` fits every server. A correct signature says only that the issuer wrote these words. A **profile** must say which claims are required. RFC 9068 is such a profile for OAuth access tokens: it requires `iss`, `exp`, `aud`, `sub`, `client_id`, `iat` and `jti`, and a `typ` of `at+jwt`.

### Published pitfalls

The current guidance is RFC 8725 (BCP 225). Its replacement, draft-ietf-oauth-rfc8725bis-10, is approved and in the RFC Editor's queue. Items marked "new" below come from that draft.

| Pitfall | Mechanism | Defence |
|---|---|---|
| Unsigned token accepted | The attacker sets `alg` to `none`, and the library "verifies" nothing | The caller passes a list of allowed algorithms |
| Key confusion | The server expects RS256 (RSA). The attacker sends HS256 (HMAC), and the library uses the *public* RSA key as the HMAC secret. That key is public, so the attacker can compute the MAC | Tie each key to exactly one algorithm |
| Blocklist bypass (new) | Code refuses `none`, but `noNE` passes, because one part of the code ignores case | Use an allowlist, never a blocklist |
| Weak secret | A human password is used as the HMAC key and guessed offline from one captured token | Use a random key |
| Wrong recipient | Server A receives a valid token and replays it at server B | `aud`, checked by B |
| Wrong kind | An identity token is accepted as an access token | An explicit `typ`, and rules that exclude each other |
| Key lookup abuse | `kid`, `jku` or `x5u` carries a query fragment or an internal URL | Treat them as untrusted input. Allow only known URLs |
| Expensive header (new) | A huge PBES2 iteration count, or a small compressed JWE that expands to a very large output | Set limits before doing the work |
| Two parsers (new) | One component verifies the JSON form, and another splits the text at the dots and reads a different payload | One parser. Return claims only from the verified bytes |

This file's own summary: most of these share one root. Either the attacker controls a field that steers the check, or two components disagree about what was checked.

### Key distribution and rotation

A receiver normally fetches the issuer's public keys as a **JWK Set**, a JSON list of keys, from an HTTPS address. OAuth servers publish it as `jwks_uri` in their metadata (RFC 8414). The `kid` selects one key from that set.

Rotation is the same problem as a DNS change, because caches hold old copies. **Rule of thumb:** publish the new key first and wait at least one cache lifetime. Then sign with it. Remove the old key only after the last token signed with it has expired. To test this, rotate in a staging system while a client holds a token near its maximum age. The reason for the order is simple: any other order leaves a period in which valid tokens cannot be verified.

### Revocation: the price of offline checks

A self-contained token can be checked without asking anyone. That is its strength, and also the reason why it cannot be withdrawn. RFC 7009 (section 3) describes the choice:

| Design | Check costs | Withdrawal takes effect |
|---|---|---|
| Self-contained token, long life | One signature check | At expiry |
| Self-contained token, short life, with refresh | One signature check, plus a refresh request now and then | Within one token lifetime |
| Opaque reference, looked up at the issuer (introspection, RFC 7662) | A network request, or a cached answer | At once, or after the cache time |

Kubernetes shows both in one product. A service account token is a JWT that is tied to a Pod. The documentation (read 2026-12-25) says that a service which validates the JWT offline treats it as valid until it expires, even if the Pod no longer exists. A service that needs certainty must ask the API server through the TokenReview API.

### Selective disclosure

A signature covers the whole payload, so a holder cannot hide one claim without breaking it. **SD-JWT** (RFC 9901, November 2025) solves this. The issuer signs salted hashes of the claims instead of their values. The holder then reveals only the values it chooses, each with its salt. The salt stops a verifier from guessing hidden values by hashing candidates.

## COSE and CWT: the same idea in binary

**COSE** (CBOR Object Signing and Encryption) is RFC 9052, an Internet Standard. **CBOR** is a compact binary format, covered in [[38 - Serialization and Wire Formats]]. **CWT** (CBOR Web Token, RFC 8392) is the counterpart of JWT.

COSE is not a translation of JOSE. RFC 9052 (section 1.3) lists the design changes. The important differences:

| Topic | JOSE | COSE |
|---|---|---|
| Binary data | base64url, 33% larger | Raw bytes |
| Names | Text such as `"alg"` | Small integers, such as 1 for the algorithm |
| Message kinds | Told apart by counting parts or by reading members | A CBOR tag, or the context |
| MAC and signature | Both are a JWS | Separate structures |
| What is signed | The encoded text as sent | A small structure, `Sig_structure`, that both sides rebuild |
| Data outside the object | Not in the compact form | `external_aad`, an input for context |

### What a COSE signature covers

A single-signer message is an array of four items: `[protected, unprotected, payload, signature]`. The protected header is wrapped as a byte string, so nobody re-encodes it. The signature is not computed over the message but over this structure (RFC 9052, section 4.4):

```text
Sig_structure = [
    "Signature1",      context: which kind of signature this is
    body_protected,    protected header bytes, exactly as sent
    external_aad,      data that both sides know but do not send
    payload
]
```

Two ideas here deserve copying:

- **The context string.** A signature made for one structure cannot be moved to another, because the first field differs. This is called **domain separation**.
- **External data.** You can bind a message to its surroundings, such as the request it answers or the header that a proxy can see, without sending those bytes twice. RFC 9052 (section 4.3) warns that the encoding must be unambiguous: "AB" then "CDE" must not produce the same bytes as "ABC" then "DE".

The unprotected header is *not* covered. RFC 9596 therefore forbids putting the `typ` parameter there. Put nothing in it that would change your decision.

### Status

RFC 8152 was the first COSE document and is obsolete. RFC 9864 deprecates the COSE values for `ES256` (-7) and `EdDSA` (-8), because in COSE neither fixes the curve. The replacements are `ESP256` (-9) and `Ed25519` (-19). Many deployed systems and RFC examples, including the one below, still use -7.

## Signing HTTP messages

A JWS protects a blob. An HTTP request is not a blob. Proxies may legally reorder fields, join repeated ones, add `Via` and convert between HTTP versions (RFC 9421, section 1.3). A signature over the raw bytes would break at the first proxy.

**HTTP Message Signatures** (RFC 9421) solve this with a list:

1. The signer names the parts to cover: fields such as `content-type`, and derived parts such as `@method`, `@path` and `@authority`.
2. Both sides build the **signature base**, one line of text for each part, in the listed order.
3. The last line, `@signature-params`, contains the list itself plus the creation time and key identifier. The choice of what is covered is therefore also signed.
4. The result travels in two fields, `Signature-Input` and `Signature`.

Three consequences:

- **The body is not covered by default.** Add a `Content-Digest` field (RFC 9530), cover that field, and compare the digest with the content that arrived. Checking the signature alone is not enough (section 7.2.8).
- **Uncovered parts can be changed.** The example in appendix B.4 stays valid after a query parameter is added, because it covers `@path` but not the query.
- **Several signatures can live on one message.** A proxy can verify the client's signature, change the host and add its own signature under another label (section 4.3).

An application must define a profile: required parts, allowed algorithms, how to find the key and the maximum age (section 1.4). Without one, a valid signature over nothing is still valid.

## OAuth 2.0: getting the right token to the right party

**OAuth 2.0** (RFC 6749) lets an application act for a user without knowing the user's password. It defines how tokens are requested. It does not define what is in them. It is about authorisation. OpenID Connect, a separate specification, adds login on top.

| Role | Meaning |
|---|---|
| Resource owner | Usually the user |
| Client | The application that wants access |
| Authorization server | Authenticates the user and issues tokens |
| Resource server | The API that accepts tokens |

| Token | Who reads it | Lifetime | If stolen |
|---|---|---|---|
| Authorization code | Authorization server | Very short, single use | Useless without the PKCE secret |
| Access token | Resource server | Short | Usable until expiry, unless bound to a key |
| Refresh token | Authorization server only | Long | Serious, so rotate it or bind it to a key |

```mermaid
sequenceDiagram
  participant U as "User's browser"
  participant C as "Client"
  participant A as "Authorization server"
  participant R as "Resource server"
  C->>U: "Redirect with code_challenge = SHA-256(secret)"
  U->>A: "Log in and approve"
  A->>U: "Redirect back with a one-time code"
  U->>C: "Code"
  C->>A: "Code + the secret (code_verifier)"
  A->>C: "Access token, refresh token"
  C->>R: "Request + access token"
  R->>C: "Data"
  C->>A: "Refresh token, when the access token has expired"
  A->>C: "New access token"
```

The secret in this flow is **PKCE** (Proof Key for Code Exchange, RFC 7636). The code passes through the browser, where it can leak. PKCE makes the code useless to anyone who does not know the secret behind the challenge.

### Current status

The core is still RFC 6749 of 2012, but do not build from it alone. RFC 9700 (January 2025, BCP 240) updates it. The main rules:

- Authorization servers must support PKCE, and public clients must use it (section 2.1.1). A **public client** is one that cannot keep a secret, such as an app on a phone.
- The password grant must not be used (section 2.4). The implicit grant should not be used (section 2.1.2).
- Redirect addresses are compared as exact strings, apart from port numbers in localhost addresses of native apps.
- Access tokens should be bound to the sender and restricted to an audience (sections 2.2 and 2.3).
- Refresh tokens of public clients must be bound to the sender or replaced at each use (section 2.2.2).

RFC 10017 (August 2026) covers applications that run in browsers. OAuth 2.1 would merge all this into one document. It is still an Internet-Draft (draft-ietf-oauth-v2-1-18, December 2026).

Refresh token **rotation** is a neat detection trick. Each use returns a new refresh token and cancels the old one. If a thief and the real client both use a stolen token, one of them presents a cancelled token. The server cannot tell who is the thief, so it revokes the active token and forces a new login (RFC 9700, section 4.14.2).

### Sender-constrained tokens

A **bearer token** works for whoever holds it, like cash. A **sender-constrained** token also needs a private key. The token contains a hash of the public key in its `cnf` (confirmation) claim, and the client proves with each request that it holds the private half.

| | Mutual TLS (RFC 8705) | DPoP (RFC 9449) |
|---|---|---|
| Where the proof lives | In the TLS handshake | In an HTTP field, as a signed JWT |
| Token contains | `x5t#S256`: hash of the certificate | `jkt`: hash of the public key |
| Extra bytes per request | None | About 530 in the RFC's example |
| Extra signatures | One per connection | One per request |
| Survives a TLS-terminating proxy | Only if the proxy passes on the certificate and is trusted | Yes |
| Replay of a captured proof | Not possible, because the proof is tied to the connection | Possible within the time window for the same method and address |
| When the key changes | Certificate renewal invalidates the tokens (section 6.3) | A new key needs new tokens |

A DPoP proof covers the HTTP method, the address without its query, a time, a unique `jti` and a hash of the access token. It does *not* cover the body or other fields. RFC 9449 (section 4.2) says that this is deliberate, to avoid the difficulty of normalising HTTP messages. If you need the body covered, use HTTP Message Signatures.

> [!warning] Binding helps only if the server insists
> A server that knows only bearer tokens ignores the `cnf` claim and accepts the token without a proof. A server that supports both must reject a DPoP-bound token sent as a bearer token (RFC 9449, section 7.2). This is a downgrade, and the check for it is easy to forget.

## Kerberos: the classic design

**Kerberos** version 5 (RFC 4120) solved a similar problem with symmetric keys only. Every user and every service shares a long-term key with a central server, the **KDC** (key distribution centre).

1. The client asks the KDC for a **ticket-granting ticket**. The answer is encrypted with the client's key.
2. With it, the client asks for a ticket for one service. The reply contains a fresh **session key**.
3. The ticket holds the client's name, the same session key and an end time, all encrypted with the *service's* key. The client cannot read or change it.
4. The client sends the service the ticket plus an **authenticator**: its name and the current time, encrypted with the session key.

The service decrypts the ticket, finds the session key, decrypts the authenticator, and knows that the sender is the client the KDC named. It never contacted the KDC.

| Modern term (this file's own comparison) | Kerberos counterpart |
|---|---|
| Access token with `aud` | Service ticket. The audience is enforced by the key, because only that service can decrypt it |
| Refresh token | Ticket-granting ticket, roughly |
| DPoP proof | Authenticator |
| `cnf` key binding | Session key inside the ticket |

So the sender-constrained token is not a new idea. The basic Kerberos ticket was never a bearer token.

The costs are also instructive:

- **Clocks.** The time in the authenticator must be close to the server's, typically within 5 minutes (section 1.6). Time therefore becomes part of the security system. See [[34 - DHCP, NTP and PTP]].
- **State.** Within that window a copied authenticator would work, so the server must keep a **replay cache**. If it loses the cache, it must reject all requests until the window has passed (section 3.2.3).
- **A central secret store.** The KDC knows every key. It must be online to issue tickets, and its theft is total.
- **Password guessing.** Replies encrypted under a password-derived key can be attacked offline (section 1.6). RFC 6113 adds a protected channel, called FAST, that removes this.

Its algorithm history is a lesson too. DES was deprecated in RFC 6649 (2012), and triple DES and RC4 in RFC 8429 (2018).

## Messaging Layer Security: one key for a changing group

### The problem

A group of N devices wants to exchange encrypted messages. Members join and leave, are offline for days, and sometimes get compromised. The simple way is to choose a group key and encrypt it separately to each member. Each change then costs N − 1 encryptions. For 1024 members, removing one means encrypting a new key about a thousand times.

**MLS** (RFC 9420, 2023, with the architecture in RFC 9750) replaces the list with a tree. It has two goals besides secrecy:

- **Forward secrecy**: stealing a device today does not reveal messages from before.
- **Post-compromise security**: after a stolen device updates its keys, the thief is locked out again. The group heals.

MLS assumes a **Delivery Service** that carries messages, is mostly untrusted and cannot read them. It also assumes an **Authentication Service** that says which signature key belongs to whom. That one is trusted, and its compromise is far worse (section 16.10).

### The ratchet tree

Members are the leaves of a binary tree. Every node can hold a key pair. One rule governs everything, the **tree invariant** (section 4.2): a member knows a node's private key only if the member's leaf is below that node.

```text
                 ABCD                 root: known to all four
               /      \
            AB          CD            AB known to A and B only
           /  \        /  \
          A    B      C    D          leaf: known to one member
```

Suppose B wants fresh keys. B makes a new random secret for the node AB and derives the root's secret from it. Then B sends:

- the new secret of AB, encrypted to A's key;
- the new root secret, encrypted to the key of node CD. C and D both know that key, so *one* encryption reaches both.

That is two encryptions instead of three. In a full tree the count is log2(N): 10 for 1024 members, 16 for 65,536.

### Epochs, proposals and commits

The life of a group is a line of **epochs**. In each epoch all members share one epoch secret.

| Message | Purpose |
|---|---|
| KeyPackage | Published in advance by a client, so that others can add it while it is offline. Meant for single use |
| Proposal | "Add X", "remove Y", "update my key". Changes nothing yet |
| Commit | Applies a set of proposals, sends the new path secrets and starts the next epoch |
| Welcome | Gives a new member the secrets of the epoch it joins, and none from before |

```mermaid
sequenceDiagram
  participant A as "Alice"
  participant D as "Delivery Service"
  participant B as "Bob (member)"
  participant C as "Carol (new)"
  C->>D: "KeyPackage, published earlier"
  A->>D: "Fetch Carol's KeyPackage"
  D->>A: "KeyPackage"
  A->>D: "Commit: add Carol, new path secrets (epoch 7)"
  A->>D: "Welcome, encrypted to Carol"
  D->>A: "Commit accepted"
  D->>B: "Commit (epoch 7)"
  D->>C: "Welcome"
  Note over A,C: "All three derive the secret of epoch 8"
```

The new epoch secret mixes the fresh commit secret with an `init_secret` from the previous epoch (section 8). An outsider who learns one of the two still cannot compute the result. Removed members have the old value but not the new secret. Late joiners get only what comes after the mix.

### Message keys

From the epoch secret, each member derives a separate chain of keys for every sender. Each message uses one key and advances the chain. The key is deleted after use, which gives forward secrecy *inside* an epoch (section 9.2).

Deletion conflicts with reordering. A receiver must keep the keys of skipped messages for a while, and that weakens forward secrecy. The RFC asks applications to set a limit (section 15.3). OpenMLS 0.9.2, one implementation, keeps skipped keys for 5 messages back, allows a jump of 1000 forward, and keeps no past epochs by default.

> [!tip] A cheap guard against lost state
> The key and nonce come from a counter. If a device restores an old backup, it may use the same pair twice, which breaks an AEAD. MLS mixes four random bytes, the `reuse_guard`, into each nonce and sends them encrypted with the sender's identity (section 6.3.1). It is a safety net, not a licence to lose state. See [[49 - Durable State - Write-Ahead Logs and Crash Recovery]].

### What MLS does not do

- **It needs an order.** All members must agree on *one* commit per epoch. If two are sent at once, one must lose, and the application has to decide which (section 14). RFC 9750 (section 5.2) describes a strongly consistent service, which orders commits, and an eventually consistent one, where clients use a tie-break rule. This is a small consensus problem. See [[47 - State Replication, Consensus and Storage Protocols]].
- **It does not hide metadata.** The group identifier, epoch, message length and timing are visible to the Delivery Service (section 16.4).
- **It does not stop suppression.** The service can drop messages, including the very commit that would heal a compromise (section 16.9).
- **It does not stop replay by insiders.** The signature does not cover the message counter. Add your own message identifier (RFC 9750, section 8.6).
- **Idle members hurt everyone.** A device that never processes commits keeps old keys. RFC 9750 (section 8.2.2) recommends removing clients that are idle for too long.

The cipher suites in the registry are all classical. Post-quantum suites are in draft-ietf-mls-pq-ciphersuites-09 (December 2026), which is not yet an RFC.

MLS is not only for chat. Its exporter (section 8.5) gives an application a secret for each epoch, which can protect media streams or your own group protocol.

## Splitting knowledge: Oblivious HTTP and Privacy Pass

Encryption hides content. It does not hide that this address asked this question. RFC 9614 calls the remedy **privacy partitioning**: divide the information so that no single party holds both the identity and the content.

### Oblivious HTTP

**Oblivious HTTP** (RFC 9458) puts two parties between client and server:

| Party | Knows who | Knows what |
|---|---|---|
| Relay | Yes, the client's address | No, it sees an encrypted request |
| Gateway | No, it sees the relay's address | Yes, it decrypts the request |

The client encrypts one HTTP request with HPKE to the gateway's public key and posts it to the relay. Every request uses a fresh encryption context, so the gateway cannot link two requests from one client.

Limits to know:

- If relay and gateway work together, the protection is gone. No protocol can detect that (RFC 9614, section 5.1).
- Cookies or login data inside the request undo it. It suits stateless requests such as DNS queries and telemetry (section 2.1).
- The relay can replay a request. The server must handle that (section 6.5).
- There is no forward secrecy while a key configuration is in use (section 6.6). Rotate the gateway's key.
- All clients must see the same key. A gateway that gives each client a different key can tell them apart.

### Privacy Pass

**Privacy Pass** (RFCs 9576, 9577 and 9578) answers a different question: how can a site learn that a visitor passed some check, without learning which visitor? An issuer signs a token without seeing its final value, a method called a **blind signature** in one of the two token types. The client later shows the token to the site. The issuer's key proves that it is genuine, and nobody can link it to the moment of issue.

A token is spent once, so the site keeps the nonces it has seen. The protection is only as good as the crowd: any extra bit in the token, or any rare issuer key, makes the crowd smaller (RFC 9576, section 6).

Stronger designs against observers of the whole network are in [[40 - Anonymity Overlays]]. HTTP proxying with MASQUE is in [[36 - HTTP 2 and HTTP 3]].

## Algorithm agility without downgrade

**Algorithm agility** is the ability to replace an algorithm. It is needed, because every algorithm ages. It is also dangerous, because the field that selects the algorithm is a target. BCP 201 (RFC 7696) says that a protocol must identify its algorithm or suite, and that the selection should be integrity protected.

An object makes this harder than a channel does. TLS can hash its whole negotiation into the keys. An object arrives alone, and its verifier has to read the algorithm name before it can trust anything.

| Approach (this file's own summary) | Example | Strength | Weakness |
|---|---|---|---|
| Name in the object, chosen by the sender | JOSE `alg` | Flexible | The verifier must have its own allowlist |
| Algorithm fixed by the key | JWK `alg`; required for the AKP key type (RFC 9964) | The attacker cannot choose | A change of algorithm needs a new key |
| One suite for the whole group or session | MLS cipher suite | Few combinations, all analysed | Everyone must support the new suite before the move |
| One algorithm for each protocol version | WireGuard, see [[52 - Protocol Case Studies]] | Nothing to negotiate | A change means a new version |

The safest reading of the JOSE history: use the name in the message only to *find* and *compare*, never to *decide*. Look up the key, take the algorithm from the key, and reject the object if its header disagrees. RFC 9421 (section 7.3.6) gives the same advice for HTTP signatures.

## Worked examples

> [!info] How these examples were built
> All examples are illustrative. The input bytes come from the test vectors in the named RFCs. Hashes, MACs, signature checks and sizes were recomputed offline in Python. Nothing was sent or captured. The MLS sizes are calculated from the structures in RFC 9420, not measured.

### 1. A JWT byte by byte

RFC 7515, appendix A.1, signs these claims with HMAC-SHA-256:

```text
header    {"typ":"JWT",\r\n "alg":"HS256"}                                       30 bytes
payload   {"iss":"joe",\r\n "exp":1300819380,\r\n "http://example.com/is_root":true}   70 bytes

eyJ0eXAiOiJKV1QiLA0KICJhbGciOiJIUzI1NiJ9
.eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ
.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk
```

| Part | Raw bytes | Characters: raw × 4/3, rounded up |
|---|---|---|
| Header | 30 | 40 |
| Payload | 70 | 94 |
| MAC | 32 | 43 |
| Two dots | | 2 |
| **Total** | 132 | **179** |

The first three bytes of the header are `7b 22 74`, the text `{"t`. In base64url they become `eyJ0`. Any text that starts with `{"` and a letter encodes to `eyJ`, so nearly every JWT starts that way. That makes tokens easy to find in logs, for you and for a thief.

Now the lesson about spelling. The header contains a line break and a space. If a proxy parses the JSON and writes it again without them, the data is equal but the text is different:

```text
as sent        eyJ0eXAiOiJKV1QiLA0KICJhbGciOiJIUzI1NiJ9   MAC dBjftJeZ...
written again  eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9       MAC liUd5va9...
```

The check fails, although no claim changed. Keep the original bytes and pass them on untouched.

### 2. The same claims as a CWT

RFC 8392, appendix A.3, has seven claims signed with ECDSA on P-256. The whole object is 175 bytes:

```text
offset  bytes                      meaning
0       d2                         tag 18: COSE_Sign1
1       84                         array of 4 items
2       43 a1 01 26                protected header, 3 bytes: { 1 (alg): -7 (ES256) }
6       a1 04 52 41 73 79 ...      unprotected: { 4 (kid): 18 bytes "AsymmetricECDSA256" }
27      58 50                      payload: byte string, 0x50 = 80 bytes
29      a7                         map of 7 claims
30      01 75 63 6f 61 70 ...      1 (iss): 21 characters, "coap://as.example.com"
53      02 65 65 72 69 6b 77       2 (sub): "erikw"
60      03 78 18 63 6f 61 ...      3 (aud): 24 characters, "coap://light.example.com"
87      04 1a 56 12 ae b0          4 (exp): 1444064944
93      05 1a 56 10 d9 f0          5 (nbf): 1443944944
99      06 1a 56 10 d9 f0          6 (iat): 1443944944
105     07 42 0b 71                7 (cti): the token identifier
109     58 40 54 27 c1 ff ...      signature: byte string, 0x40 = 64 bytes
175     end
```

The verifier does not check the signature over these bytes. It builds the 99-byte `Sig_structure`:

```text
84                              array of 4                      1
6a "Signature1"                 context string             1 + 10
43 a1 01 26                     protected header                4
40                              external data, empty            1
58 50 a7 01 75 ...              payload                    2 + 80
                                                       total   99
```

The recomputed check passes with the public key in the RFC. After changing only the context string to `Signature2`, the same signature fails. That is domain separation at work.

The same seven claims as a JWT, with ES256, the same key name and no spaces:

| | JWT | CWT |
|---|---|---|
| Header | 42 bytes → 56 characters | 25 bytes with framing |
| Claims | 141 bytes → 188 characters | 82 bytes with length |
| Signature | 64 bytes → 86 characters | 66 bytes with length |
| Framing | 2 dots | 2 bytes |
| **Total** | **332** | **175** |

CWT is 47% smaller. A MAC with an 8-byte tag instead of a signature brings it to 114 bytes in appendix A.4, which also has a shorter key name and an extra 2-byte CWT tag.

With post-quantum signatures this gap matters less. ML-DSA-44 has a 2420-byte signature (RFC 9964, table 1). The CWT grows to 2533 bytes and the JWT to 3479. A JWT that used to be a small header field now needs three TCP segments of 1460 bytes, and may exceed the header limit of a server.

### 3. An HTTP signature base

RFC 9421, appendix B.2.5, covers three parts of a request with a shared secret. Both sides build this text, 200 bytes with single line feeds and none at the end:

```text
"date": Tue, 20 Apr 2021 02:07:55 GMT
"@authority": example.com
"content-type": application/json
"@signature-params": ("date" "@authority" "content-type");created=1618884473;keyid="test-shared-secret"
```

HMAC-SHA-256 over it gives `pxcQw6G3AjtMBQjwo8XzkZf/bws5LelbaMk5rGIGtE8=`, the value in the RFC. Now ask what an attacker can change. The method, the path and the body are not in the list. The signature stays valid if `POST /foo` becomes `DELETE /bar`.

A better list for a request that changes something is `("@method" "@path" "@query" "@authority" "content-digest")`. For the body `{"hello": "world"}` the digest is `sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:`. A signature over method, path, authority and digest, with a 32-byte MAC, adds 255 bytes of fields to the request: 119 for `Signature-Input`, 64 for `Signature` and 72 for `Content-Digest`.

### 4. Binding a token to a key with DPoP

The client's public key in RFC 9449 is written as a JWK. To hash a key, both sides must first agree on its spelling. RFC 7638 fixes it: only the required members, in alphabetical order, without spaces.

```text
{"crv":"P-256","kty":"EC","x":"l8tFrhx-34tV3hRICRDY9zCkDlpBhF42UQUfWVAWBFs","y":"9VE4jf_Ok_o64zbTTlcuNJajHmt6v9TDVrU0CdvGRDA"}
SHA-256, base64url:  0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I
```

That value is the `jkt` in the access token. The server's chain of checks is then:

1. The access token is valid and contains `jkt` = `0ZcO...`.
2. The proof's header contains a public key. Its hash is the same `jkt`.
3. The proof's signature verifies with that key.
4. `htm` and `htu` match this request.
5. `ath` equals the hash of this access token: `fUHyO2r2Z3DZ53EsNrWBb0xWXoaNy59IiKCAqksmQEo`.
6. `iat` is recent, and `jti` has not been seen before.

The proof in the RFC is 220 + 216 + 86 characters and two dots, so 524 bytes on every request.

Check 6 needs state. With 2000 requests per second and a window of 60 seconds, the server remembers 2000 × 60 = 120,000 identifiers. At 32 bytes per hash that is 3.84 MB before the overhead of the table. The memory is small. Sharing it between all servers behind one address is the hard part.

### 5. What a commit costs in MLS

Take the mandatory cipher suite, with X25519 keys and SHA-256. One encrypted path secret is an HPKE ciphertext:

```text
KEM output      1 length + 32                     = 33
ciphertext      1 length + 32 secret + 16 tag     = 49
                                            total   82 bytes
```

One node on the path with one ciphertext is the public key (1 + 32), a length (2) and the ciphertext (82): **117 bytes**.

| Members | Levels | Path in a full tree | Encryptions | Path if every parent node is blank | Encryptions |
|---|---|---|---|---|---|
| 8 | 3 | 351 bytes | 3 | 679 bytes | 7 |
| 128 | 7 | 819 bytes | 7 | 10,659 bytes | 127 |
| 1024 | 10 | 1170 bytes | 10 | 84,240 bytes | 1023 |
| 8192 | 13 | 1521 bytes | 13 | 672,127 bytes | 8191 |
| 65,536 | 16 | 1872 bytes | 16 | 5,374,446 bytes | 65,535 |

A commit also carries the sender's new leaf (about 200 bytes with a short identity), a signature and framing.

The right half is the bad case. Removing a member blanks every node on that member's path (section 12.1.3), because the removed member knew those keys. Where a node is blank, the sender must encrypt to the nodes below it. Commits with a path fill the nodes again. So the logarithm is a property of a *healthy* tree. A group that adds a thousand members without path updates starts at the right side of the table.

**Who saves what?** Compare with a plain design in which the sender encrypts a new key to each member and the server hands each member only its own part. For 1024 members with a full tree:

| | Tree | Plain list |
|---|---|---|
| Sender uploads | 1170 bytes | 1023 × 82 = 83,886 bytes |
| Sender's public-key encryptions | 10 | 1023 |
| Each member downloads | 1170 bytes | 82 bytes |

The tree saves the sender's work and upload, which is what a phone cares about. It does not save download. If every member of this group updates once a day, each member processes 1024 commits, or 1024 × 1170 ≈ 1.2 MB per day. For 8192 members it is 12.5 MB. Update frequency, not group size alone, sets the cost.

With the post-quantum hybrid KEM MLKEM768-X25519, the public key is 1216 bytes and the KEM output 1120 (draft-ietf-hpke-pq-05). One node becomes 2391 bytes, and the path for 1024 members becomes 23,910 bytes, 20 times larger.

**A message is cheap by comparison.** A 100-byte text in a PrivateMessage, with a 16-byte group identifier, no padding and an Ed25519 signature, is 246 bytes. It is encrypted once, whatever the group size.

### 6. An Oblivious HTTP request

RFC 9458, appendix A, encapsulates `GET https://example.com/` in 80 bytes:

```text
01                               key identifier                          1
0020                             KEM: X25519 with HKDF-SHA-256           2
0001                             KDF: HKDF-SHA-256                       2
0001                             AEAD: AES-128-GCM                       2
4b28f881 ... c208b472            the client's one-time public key       32
6374e469 ... b4d63525            25 bytes of request + 16 bytes of tag  41
                                                                total   80
```

The appendix prints `Content-Length: 78` for this body. Counting the printed bytes gives 80. See the table under Debugging.

The fixed cost of a request is 7 + 32 + 16 = 55 bytes. The response needs a 16-byte nonce and a 16-byte tag, so 32 bytes. The byte cost is small. The larger cost is the extra HTTP hop for each request.

## Design lessons

1. **Decide which party must be able to check, then pick the layer.**
   - *Trade-off:* object security crosses hops, but gives up the handshake that supplies freshness, fresh keys and an agreed algorithm. You must put back each one that you need.
   - *Evidence:* OSCORE exists because proxies end DTLS (RFC 8613, section 1). RFC 9421 (section 7.1.2) and RFC 9449 (section 2) both still require or expect TLS.

2. **The message may name its algorithm. The verifier's configuration must choose it.**
   - *Trade-off:* a change of algorithm needs a configuration or key update on the verifier. In return, an attacker cannot pick the check.
   - *Evidence:* RFC 8725, sections 2.1 and 3.1. The draft that deprecates `none` cites a public list with 19 reports of accepted unsigned tokens.

3. **Make every identifier complete.**
   - *Trade-off:* more code points in the registry, and no free mixing.
   - *Evidence:* RFC 9864 had to replace `EdDSA` in JOSE and `ES256` in COSE, because the names did not fix the curve and negotiation failed.

4. **Bind the purpose into the signature.** Put a context string, a type and an audience under every signature and in every key derivation.
   - *Trade-off:* a few bytes, and you can no longer reuse one object for two jobs. That is the aim.
   - *Evidence:* `"Signature1"` in COSE and the `"MLS 1.0 "` label prefix. RFC 10070 (November 2026) shows what a loose audience does. RFC 7523 had allowed several values for the same authorization server, and researchers turned that ambiguity into an attack. Now only the issuer identifier is accepted for client authentication.

5. **Sign the bytes you send, or define exactly how to rebuild them.** There are three working answers. JOSE signs the encoded text. COSE wraps the header as an opaque byte string. HTTP signatures define a canonical line for each part.
   - *Trade-off:* the first two cost size or readability. The third costs a long specification full of edge cases, but it is the only one that survives proxies that rewrite.
   - *Evidence:* RFC 7515, section 5.1; RFC 9052, section 4.4; RFC 9421, section 2.5. DPoP avoided the problem by signing only the method and the address (RFC 9449, section 4.2).

6. **State what is not covered.**
   - *Trade-off:* a list of covered parts is more work for the reader than "the message is signed", but the short sentence is false.
   - *Evidence:* RFC 9421, sections 7.2.1 and 7.2.8. The COSE unprotected header is another case.

7. **Choose between offline checks and fast revocation. You cannot have both.** The lifetime of the object is the dial.
   - *Trade-off:* a short life means more refresh traffic and a harder dependency on the issuer. A long life means a longer theft.
   - *Evidence:* RFC 7009, section 3; the Kubernetes TokenReview advice.

8. **If you use timestamps against replay, you have chosen clocks and a cache.** Prefer a server nonce if you can afford a round trip.
   - *Trade-off:* a nonce costs one exchange at the start. In return the client's clock no longer matters, and proofs cannot be made in advance.
   - *Evidence:* the Kerberos replay cache and its rule for lost state (RFC 4120, section 3.2.3); the DPoP nonce (RFC 9449, sections 8 and 11.2).

9. **Bind credentials to a key from the start.** Adding it later means years of servers that ignore the binding.
   - *Trade-off:* the client must keep a key, and each request or connection needs a signature.
   - *Evidence:* Kerberos had it from the beginning. OAuth added it in 2020 and 2023, and RFC 9449 (section 7.2) has to explain how unaware servers accept a bound token as a bearer token.

10. **For groups, move work from the sender to a shared structure.** A tree turns N encryptions into log2(N).
    - *Trade-off:* every member must process every change in the same order, and removals damage the tree until later commits repair it.
    - *Evidence:* example 5; RFC 9420, sections 7.5, 12.1.3 and 14.

11. **Treat key deletion as a protocol action with a schedule.**
    - *Trade-off:* the faster you delete, the less reordering you tolerate.
    - *Evidence:* RFC 9420 has a deletion schedule (section 9.2) and asks for limits on skipped keys (section 15.3).

12. **To protect privacy, split roles instead of promising not to look.**
    - *Trade-off:* extra hops, two operators, and trust that they do not cooperate.
    - *Evidence:* RFC 9614, sections 2 and 5.1; RFC 9458, section 2.1.

### Which object format should a new protocol use?

**Rule of thumb**, not taken from a standard. The reasons are in the last column. Test a choice by writing the profile it needs and counting the rules.

| Situation | Start with | Reason |
|---|---|---|
| Web APIs, JSON already in use | JWS or JWT with a strict profile | Libraries everywhere. The profile removes the sharp edges |
| Binary protocol or small devices | COSE or CWT | Half the size, context string and external data built in |
| HTTP requests through proxies | HTTP Message Signatures | Defined for messages that get rewritten |
| Encrypt to one public key, no reply needed | HPKE | Analysed, small, and used by MLS and Oblivious HTTP |
| A group with changing members | MLS | The hard parts are done. Use its exporter for your own data |
| CoAP | OSCORE | A finished profile of COSE |

**Rule of thumb:** if you need more than one of "signed, encrypted, fresh and in order" between the same two live endpoints, stop building objects and use a channel. To test this, list the properties you had to add by hand. If the list looks like the features of TLS, use TLS.

## Failure modes

This table is this file's own summary. The causes follow from the mechanisms above. It is not taken from one source.

| Symptom | Likely cause | Fix |
|---|---|---|
| Tokens are rejected right after a key rotation | The verifier has cached the old JWK Set, or the issuer signed before publishing | Publish first, sign later. On an unknown `kid`, refetch at a limited rate |
| Random "not yet valid" or "expired" errors on some hosts | Clock difference | Fix time synchronisation. Allow a leeway of at most a few minutes |
| All requests fail after a proxy was added | It rewrote a covered field, or parsed and re-encoded the object | Cover only stable parts, or let the proxy verify and sign again. Pass objects as opaque bytes |
| HTTP signature is valid but the body was changed | The digest was signed but never compared | Recompute `Content-Digest` over the received content |
| A token from the test system works in production | No `iss` or `aud` check, or shared keys | Separate issuers and keys. Require both claims |
| A deleted user still has access | A self-contained token is valid until it expires | Shorter lifetime, or introspection for sensitive actions |
| Requests fail with status 431 or 400 as users join more groups | The token outgrew the header limit | Put a reference in the token instead of the list |
| Bound tokens stop working after certificate renewal | The token holds the hash of the old certificate | Get new tokens on renewal (RFC 8705, section 6.3) |
| DPoP requests fail once, then succeed | The server demanded a nonce with `use_dpop_nonce` | Expected. Keep the latest nonce and retry once |
| Kerberos fails for one server only | Clock skew above 5 minutes, or a stale service key | Check time first, then the key version |
| A group member cannot decrypt after coming back online | It missed a commit, or accepted the losing one | Fetch commits in order. If the state has forked, rejoin with an external commit |
| MLS commits become large and slow | Many removals or joins left blank nodes | Let members commit with a path now and then |

## Debugging

Work from the outside in. Most failures are about context, not about mathematics.

1. **Get the exact bytes.** Copy the object as received, before any logging or framework has touched it.
2. **Decode without verifying**, and look at the algorithm, key identifier, issuer, audience and times. Never use this output for a decision in code.
3. **Compare the times** with the clock of the machine that *checks*.
4. **Find the key** by its identifier, and check that its type fits the algorithm.
5. **Rebuild the signed input.** For JWS it is the first two parts with the dot. For COSE print the `Sig_structure` in hex. For HTTP print the signature base from both sides and compare them line by line. A difference there explains nearly every HTTP signature failure.
6. **Only then** suspect the signature code. Run it against the test vectors in the RFC.

```text
# show the payload of a compact token in the shell variable T, without checking it
printf '%s' "$T" | cut -d. -f2 | tr '_-' '/+' | base64 -d 2>/dev/null
```

The missing padding makes `base64` complain at the end, which the example hides.

> [!warning] Tokens in logs are credentials
> A bearer token works for whoever reads the log. Log the `jti` or a hash instead. Do not paste production tokens into websites that decode them. RFC 9700 (section 4.9.3) requires resource servers to treat tokens like other secrets.

Test the negative cases as well. A verifier that accepts everything passes every positive test (RFC 9421, section 7.1.1). Useful cases: a changed payload, no signature, another algorithm, the wrong audience, an expired time, an unknown critical extension, and a valid object of another type.

Counters worth exporting: rejections by reason, age of objects at arrival, unknown key identifiers, key fetches, replays detected and, for groups, the current epoch of each member. If members report different epochs for long, the group has split. Comparing the `epoch_authenticator` value over another path shows this too (RFC 9750, section 5.2).

### Where standards and implementations differ

| Topic | What the standard says | What the implementation or other text does | What it means for you |
|---|---|---|---|
| Required claims | RFC 7519 makes all claims optional. RFC 9068 (section 2.2) requires seven for access tokens | PyJWT 2.15.1 checks `exp` only if it is present (`jwt/api_jwt.py`, `_validate_claims`) | Name the required claims yourself, with the `require` option |
| Token type | RFC 9068 (section 4): the server must check that `typ` is `at+jwt` | PyJWT 2.15.1 has no check of `typ` in its decode functions | Read the header and compare it in your own code |
| `iat` in the future | RFC 7519 (section 4.1.6) defines no rejection rule. Reported erratum 7720 asks to forbid rejection | PyJWT 2.15.1 rejects it, with a default leeway of 0 (`_validate_iat`) | A slightly fast issuer clock breaks logins. Set a small leeway |
| Unknown header parameters | RFC 7519 (section 7.2, step 5) can be read as "reject if not understood" | Verified erratum 8060: follow RFC 7515, which ignores them unless they are in `crit` | Ignore unknown ones, enforce `crit` |
| Status of `none` | RFC 7518 (section 3.1): optional | The IANA registry says "Deprecated" (read 2026-12-25), citing the approved draft | Refuse it |
| `ES256` in COSE | RFC 9864 deprecates value -7 and recommends -9 | The examples in RFC 8392 use -7 | Use -9 in new designs. Expect -7 from existing peers |
| Outer and inner algorithm in COSE_Encrypt | RFC 9052 (section 5.1): the message header describes content encryption, and the recipient structure describes key protection | RFC 9864 (section 3) describes the two the other way round. No erratum was listed on 2026-12-25 | Follow RFC 9052, which defines the format |
| Audience for client authentication | RFC 7523 allowed the token endpoint address | RFC 10070 updates it: only the issuer identifier, as the sole value | Change both clients and servers |
| Name of the last line in an HTTP signature base | RFC 9421 (section 2.3): `@signature-params` | The example in section 7.2.8 prints `@signature-input`. Verified erratum 8102 corrects it | Do not copy that example |
| HMAC in HTTP signatures | RFC 9421 (section 3.3.3) can be read as hashing first and then applying HMAC | Reported erratum 9395. The RFC's own test vector matches plain HMAC-SHA-256, as recomputed in example 3 | Use plain HMAC over the signature base |
| Length in the Oblivious HTTP example | The printed request is 80 bytes and the printed response 35 | RFC 9458, appendix A, prints `Content-Length` 78 and 38. Reported erratum 7781 covers the response | Trust the bytes, not the header |
| Kerberos replay cache | RFC 4120 (section 3.2.3): servers that share a service key must share the cache, and a server that lost its cache must reject requests until the skew has passed | MIT krb5 1.22.5 uses a local file for each user and creates it if it is missing (`src/lib/krb5/rcache/rc_dfl.c`) | See the warning below |

> [!warning] A shared Kerberos service key behind a load balancer
> From the code and documentation of MIT krb5, the default cache belongs to one host. Two hosts with the same service key do not see each other's entries. An authenticator captured on the way to one host could be replayed to the other within the clock window. Give each host its own key, or use a protocol on top that adds its own challenge, which RFC 4120 accepts as an alternative.

## Checklist

**Any object**

- [ ] You have named who creates it, who checks it, and everyone who can see it in between.
- [ ] The verifier has an allowlist of algorithms, and each key works with exactly one.
- [ ] Type, issuer, audience and expiry are required, and checked.
- [ ] The signature covers a context string that no other message type uses.
- [ ] The specification lists the parts that are *not* covered.
- [ ] Limits on size, iteration count and decompression apply before any expensive work.
- [ ] Claims are read only from the bytes that were verified.
- [ ] Negative tests exist for each check.

**Tokens**

- [ ] The lifetime matches the longest theft you accept.
- [ ] Tokens are bound to a key where the client can hold one, and unbound use of a bound token is rejected.
- [ ] Key rotation has been tested with old tokens still in use.
- [ ] Tokens do not appear in logs or URLs.

**Groups**

- [ ] There is one agreed rule that decides which commit wins.
- [ ] Members update on a schedule, and idle members are removed.
- [ ] Limits for skipped keys and old epochs are set on purpose.
- [ ] State survives a restart, and restoring an old backup is handled.
- [ ] Messages have an application identifier against replay.

**Privacy**

- [ ] Relay and gateway are run by different organisations.
- [ ] All clients see the same key configuration.
- [ ] Messages are padded if their length says something.

## Try it yourself

1. Write a small JWT verifier for HS256 with only a standard library. Then write the test cases that it should reject, and see how many it accepts at first.
2. Encode the claims of example 2 in CBOR by hand and compare your bytes with the RFC. Change the order of two claims and observe which check fails.
3. Run an HTTP server behind a reverse proxy on loopback. Sign a request with a covered list of your choice, and find out which proxy settings break the signature.
4. Simulate a ratchet tree with 64 leaves, tracking only which nodes are blank. Remove random members and let random members commit. Plot the number of encryptions for each commit over time.

## Sources

**RFCs: objects and tokens**

- RFC 7515, JSON Web Signature; RFC 7516, JSON Web Encryption; RFC 7517, JSON Web Key; RFC 7518, JSON Web Algorithms; RFC 7519, JSON Web Token (with errata 8060 and 7720); RFC 7638, JWK Thumbprint; RFC 7800, Proof-of-Possession Key Semantics for JWTs.
- RFC 8725 (BCP 225), JSON Web Token Best Current Practices; RFC 9864, Fully-Specified Algorithms for JOSE and COSE; RFC 9964, ML-DSA for JOSE and COSE; RFC 9901, Selective Disclosure for JSON Web Tokens.
- RFC 9052 (STD 96), COSE: Structures and Process; RFC 9053, COSE: Initial Algorithms; RFC 8392, CBOR Web Token; RFC 9596, COSE "typ" Header Parameter. RFC 8152 is obsolete and named as history.
- RFC 9421, HTTP Message Signatures (with errata 8102 and 9395); RFC 9530, Digest Fields.
- RFC 8613, Object Security for Constrained RESTful Environments (OSCORE).

**RFCs: OAuth and Kerberos**

- RFC 6749, The OAuth 2.0 Authorization Framework; RFC 7636, Proof Key for Code Exchange; RFC 7009, Token Revocation; RFC 7662, Token Introspection; RFC 8414, Authorization Server Metadata.
- RFC 9700 (BCP 240), Best Current Practice for OAuth 2.0 Security; RFC 10017 (BCP 212), OAuth 2.0 for Browser-Based Applications; RFC 9068, JWT Profile for OAuth 2.0 Access Tokens.
- RFC 8705, Mutual-TLS Client Authentication and Certificate-Bound Access Tokens; RFC 9449, Demonstrating Proof of Possession (DPoP).
- RFC 7523, JWT Profile for Client Authentication and Authorization Grants, as updated by RFC 10070.
- RFC 4120, The Kerberos Network Authentication Service (V5); RFC 6113, Generalized Framework for Kerberos Pre-Authentication; RFC 6649 (BCP 179) and RFC 8429 (BCP 218), on deprecated algorithms.

**RFCs: groups, privacy and agility**

- RFC 9420, The Messaging Layer Security (MLS) Protocol; RFC 9750, The MLS Architecture; RFC 9180, Hybrid Public Key Encryption.
- RFC 9458, Oblivious HTTP (with erratum 7781); RFC 9576, The Privacy Pass Architecture; RFC 9577, The Privacy Pass HTTP Authentication Scheme; RFC 9578, Privacy Pass Issuance Protocols; RFC 9614, Partitioning as an Architecture for Privacy.
- RFC 7696 (BCP 201), Guidelines for Cryptographic Algorithm Agility; RFC 6585, Additional HTTP Status Codes (status 431).

**Internet-Drafts (not standards), status read on the IETF datatracker 2026-12-25**

- draft-ietf-oauth-rfc8725bis-10 and draft-ietf-jose-deprecate-none-rsa15-08 (both in the RFC Editor's queue).
- draft-ietf-oauth-v2-1-18; draft-ietf-mls-pq-ciphersuites-09; draft-ietf-hpke-pq-05.

**Registries and documentation**

- IANA registries "JSON Web Signature and Encryption Algorithms", "COSE Algorithms" and "MLS Cipher Suites" (read 2026-12-25). RFC errata pages on rfc-editor.org (read 2026-12-25).
- Kubernetes documentation, "Managing Service Accounts" (read 2026-12-25).

**Source code**

- PyJWT: the GitHub repository `jpadilla/pyjwt` at tag 2.15.1, `jwt/api_jwt.py` and `jwt/api_jws.py`.
- OpenMLS: the GitHub repository `openmls/openmls` at tag v0.9.2, `openmls/src/tree/sender_ratchet.rs` and `openmls/src/group/mls_group/config.rs`.
- MIT Kerberos: the GitHub repository `krb5/krb5` at tag krb5-1.22.5-final, `src/lib/krb5/rcache/rc_dfl.c` and `doc/basic/rcache_def.rst`.

## Self-check questions

1. A load balancer ends TLS and forwards requests with a signed token. Which properties of TLS does the token bring to the backend, and which does it not?
2. Why does JWS sign the encoded text and not the JSON data?
3. A library checks that `alg` is not `none`. Name two attacks that this does not stop.
4. A token has a correct signature from a trusted issuer. Give three reasons to reject it.
5. A thief copies one complete HTTP request that uses DPoP. What can the thief still do, and what limits it?
6. Why does Kerberos need both synchronised clocks and a replay cache?
7. A group has 4096 members and a full ratchet tree. How many encryptions does one commit need? What changes right after a member is removed?
8. Why must an MLS group agree on the order of commits, but not on the order of chat messages?

> [!success]- Answers
> 1. It brings proof of who issued the claims and that they were not changed. It does not bring secrecy on the inner hop, freshness, protection of the rest of the request, or proof that the sender is the rightful holder, unless the token is bound to a key.
> 2. JSON allows many spellings of the same data. Signing the bytes as sent avoids the need for one canonical form, and lets the receiver verify before it parses.
> 3. Any two of: a different spelling such as `noNE`; key confusion, where a public RSA key is used as an HMAC secret; a weak secret guessed offline; a valid token meant for another audience.
> 4. Any three of: it is expired or not yet valid; the audience is someone else; it is another type of token; its algorithm is not on the allowlist; it is bound to a key and no proof came with it; its identifier was already used.
> 5. Replay the same method and address with the same token while the proof is fresh, if the server does not track `jti`. The body is not covered and could be changed. The time window, `jti` tracking and a server nonce limit this. The thief cannot create a proof for another address or a later time.
> 6. The clock limits how long an authenticator is acceptable. Inside that window a copy looks just as fresh as the original, so the server must remember what it has seen. The clock keeps that memory finite.
> 7. log2(4096) = 12. A removal blanks the nodes on the removed member's path. Until commits fill them again, senders must encrypt to the nodes below each blank one, so the count rises.
> 8. Each commit is computed from the state of one epoch and produces the next, so two different orders give two different keys and the group splits. Chat messages carry their sender, epoch and counter, so a receiver can find the key for each one in any order.

**Next:** [[33 - DNS]]
