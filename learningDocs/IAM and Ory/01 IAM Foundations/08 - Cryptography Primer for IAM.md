#iam-ory #foundations

# Cryptography primer for IAM

> [!abstract] What you will learn
> - The four security properties identity protocols need (integrity, authenticity, confidentiality, freshness) and which primitive gives which.
> - Hash functions, HMAC, authenticated encryption, digital signatures, key exchange and certificates, each with a runnable example and captured output.
> - Why encoding is not encryption, and why "signed" does not mean "secret".
> - How the algorithm names you will meet in JWTs, WebAuthn and SAML map onto these primitives.
> - How TLS and certificate chains establish who you are talking to, including a private CA like the one cert-manager runs in the homelab.
> - Secure randomness and key management, and how Ory Kratos handles its own secrets.

## The problem

Every identity protocol in this book is a careful arrangement of a few cryptographic primitives. JWTs are signatures or MACs over JSON. TOTP is an HMAC of the clock. Passkeys are ECDSA or EdDSA signatures. SAML is XML signatures. Session cookies are random numbers or MAC-protected blobs. OIDC discovery and every redirect depend on TLS certificates.

You do not need to implement any of these, and you should not. You do need to know *what each one proves*, because the classic identity bugs are mismatches between what a primitive proves and what the code assumes: treating a base64-encoded token as encrypted, trusting a signature without checking whose key made it, using a hash where a MAC is needed, reusing a nonce, generating session IDs with a predictable random function.

This chapter covers only what IAM needs, with enough mechanics that the later chapters make sense.

## The mental model: what proves what

| Property | Question it answers | Primitive | Needs a shared secret? |
|---|---|---|---|
| **Integrity** | Has this data changed? | Hash (only against accidental change, or when the hash itself arrives over a trusted path) | No |
| **Authenticity** (shared key) | Did someone holding *our* key produce this? | MAC, such as HMAC | Yes, same key on both sides |
| **Authenticity** (public key) | Did the holder of *this* private key produce this? Anyone can check. | Digital signature | No: sign with private, verify with public |
| **Confidentiality** | Can only the intended party read this? | Encryption: symmetric (AES-GCM) or via public-key key exchange | Symmetric: yes. Public-key: no |
| **Freshness** | Is this new, or a replay of something old? | Nonces, challenges, timestamps, counters, *combined with* one of the above | Depends |
| **Binding a key to a name** | Is this public key really `auth.example.com`'s? | Certificate: a signature by a trusted authority over (name, public key) | No |

Two consequences to remember:

- **A signature or MAC protects integrity and authenticity, not confidentiality.** A signed JWT is readable by anyone who has it.
- **Nothing on this list provides freshness by itself.** A valid signature on an old message is still valid. Protocols add challenges, nonces, `exp` and `iat` claims, or counters, and verifiers must check them.

## Encoding is not encryption

Base64, base64url and hex turn bytes into text so they can travel in headers, URLs and JSON. Anyone can reverse them. JWTs, SAML messages and WebAuthn payloads are all encoded, and none of them are encrypted unless a separate encryption layer is used.

> [!example] Captured: `python3 encoding.py` (in `demos/01-iam-foundations/08-crypto/`), Python 3.13, 2026-11-28
> ```text
> token (signature omitted): eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyOmFzaGEiLCJlbWFpbCI6ImFzaGFAZXhhbXBsZS5jb20iLCJyb2xlIjoidmlld2VyIn0.<sig>
> anyone can read the payload: {"sub":"user:asha","email":"asha@example.com","role":"viewer"}
> ```
> The middle part of a JWT is base64url-encoded JSON. Decoding it needs no key.

## Hash functions

A cryptographic hash function maps input of any length to a fixed-size output (32 bytes for SHA-256) such that:

- **Preimage resistance**: given an output, you cannot find an input that produces it.
- **Second-preimage resistance**: given an input, you cannot find a different input with the same output.
- **Collision resistance**: you cannot find any two inputs with the same output.
- Any change to the input changes the output completely (the *avalanche* effect).

> [!example] Captured: Python 3.13, 2026-11-28
> ```text
> sha256('transfer 100 to asha') = a2199275be31e357a2e084d94ad2c20b69d6779f50a503ca35c391e145041fde
> sha256('transfer 900 to asha') = ff5e860467d76c47444d8e9f35f5e2b2f50a24b3a43e0d8fe9c012d5a1bbc4d5
> ```

Status of the common ones: **SHA-256**, SHA-384, SHA-512 and SHA-3 are fine. **SHA-1** is broken for collisions; a practical collision was published in 2017 ([SHAttered](https://shattered.io/)). **MD5** is thoroughly broken. You still see SHA-1 inside HMAC-based constructions such as TOTP, where collisions do not matter, and as a lookup key in the Pwned Passwords API.

Where IAM uses hashes: fingerprints of certificates and keys, the `rpIdHash` and client data hash in WebAuthn, PKCE's `code_challenge` (Module 03), and as building blocks inside HMAC and signatures. Hashes alone do **not** prove who produced the data: Mallory can change a message and recompute its hash. And plain hashes are not password hashes ([[05 - Passwords Done Right]]).

## HMAC: authenticity with a shared key

A **message authentication code** (MAC) is a short tag computed from a message and a secret key. Anyone with the key can compute and check it; nobody without the key can produce a valid tag for a modified message. **HMAC** builds a MAC from a hash function ([RFC 2104](https://www.rfc-editor.org/rfc/rfc2104)). Use HMAC rather than inventing `hash(key + message)`: with hash functions such as SHA-256, that naive construction allows length-extension attacks, where an attacker appends data and computes a valid tag without the key. HMAC's design avoids this.

```python
import hashlib, hmac, secrets
key = secrets.token_bytes(32)
msg = b'{"user":"asha","role":"viewer"}'
tag = hmac.new(key, msg, hashlib.sha256).hexdigest()
print("hmac tag      :", tag)
forged = b'{"user":"asha","role":"admin"}'
# Mallory does not have `key`, so the best she can do is guess one:
print("forged valid? :", hmac.compare_digest(tag, hmac.new(secrets.token_bytes(32), forged, hashlib.sha256).hexdigest()))
print("original valid:", hmac.compare_digest(tag, hmac.new(key, msg, hashlib.sha256).hexdigest()))
```

> [!example] Captured: Python 3.13, 2026-11-28 (the key is random, so the tag differs on every run)
> ```text
> hmac tag      : d3f4b9c6e9938e51bdc153e414444013f05daae7bfcfd6e4945ffbafd009d87c
> forged valid? : False
> original valid: True
> ```

Always compare tags with a constant-time function (`hmac.compare_digest` in Python, `subtle.ConstantTimeCompare` or `hmac.Equal` in Go). An ordinary `==` returns faster when the first bytes differ, which can leak the correct tag byte by byte to an attacker who measures response times.

Where IAM uses HMAC: TOTP and HOTP codes, HS256 JWTs, signed cookies, webhook signatures (a provider signs the body so you can check it came from them), and peppering password hashes. The limitation is in the name: *shared* key. Every party that can verify can also forge. That is fine between two parts of your own system and wrong whenever the verifier should not be able to create tokens, which is why identity providers sign ID tokens with private keys instead.

## Symmetric encryption: confidentiality with a shared key

Modern symmetric encryption is **authenticated encryption** (AEAD): it provides confidentiality *and* detects tampering. AES-GCM and ChaCha20-Poly1305 are the standard choices. Each encryption needs a **nonce** (a number used once) that must never repeat under the same key.

> [!example] Captured: Go 1.27.4, `crypto/aes` and `crypto/cipher`, 2026-11-28 (key and nonce are random, so the ciphertext differs on every run)
> ```text
> ciphertext+tag (51 bytes): 4bb890eeb2f24741a51d43b0eccc5379...
> decrypt original: {"sub":"user:asha","role":"viewer"} err=<nil>
> decrypt after flipping one bit: err=cipher: message authentication failed
> nonce reused, attacker who knows message A recovers B: {"sub":"user:ravi","role":"admin!"}
> ```
> Flipping a single bit makes decryption fail outright. Reusing a nonce with the same key let an attacker who knew one plaintext recover the other without the key.

The code, for reference:

```go
package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"fmt"
)

func main() {
	key := make([]byte, 32)
	rand.Read(key)
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	nonce := make([]byte, gcm.NonceSize())
	rand.Read(nonce)

	pt := []byte(`{"sub":"user:asha","role":"viewer"}`)
	ct := gcm.Seal(nil, nonce, pt, nil)
	fmt.Printf("ciphertext+tag (%d bytes): %x...\n", len(ct), ct[:16])

	out, err := gcm.Open(nil, nonce, ct, nil)
	fmt.Printf("decrypt original: %s err=%v\n", out, err)

	ct[len(pt)-3] ^= 0x01 // flip one bit inside the ciphertext
	_, err = gcm.Open(nil, nonce, ct, nil)
	fmt.Printf("decrypt after flipping one bit: err=%v\n", err)

	// Nonce reuse: two messages under the same key and nonce.
	a := []byte(`{"sub":"user:asha","role":"viewer"}`)
	b := []byte(`{"sub":"user:ravi","role":"admin!"}`)
	ca := gcm.Seal(nil, nonce, a, nil)
	cb := gcm.Seal(nil, nonce, b, nil)
	x := make([]byte, len(a))
	for i := range a {
		x[i] = ca[i] ^ cb[i] ^ a[i] // attacker knows a; recovers b without the key
	}
	fmt.Printf("nonce reused, attacker who knows message A recovers B: %s\n", x)
}
```

Where IAM uses symmetric encryption: encrypted cookies, encrypted columns (TOTP seeds, stored OAuth tokens), JWE (encrypted JWTs, Module 02), and the bulk data of every TLS connection.

## Digital signatures: authenticity anyone can verify

A **key pair** is a private key, kept secret by its owner, and a public key, shared with everyone. A **digital signature** is computed with the private key and checked with the public key. A valid signature proves that whoever holds the private key signed *exactly these bytes*. Unlike a MAC, verifiers cannot forge, because they never have the private key.

```go
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
)

func main() {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	msg := []byte(`{"sub":"asha","aud":"api.example.com","exp":1795878000}`)
	sig := ed25519.Sign(priv, msg)
	b64 := base64.RawURLEncoding.EncodeToString
	fmt.Println("public key :", b64(pub))
	fmt.Println("signature  :", b64(sig))
	fmt.Println("verify original:", ed25519.Verify(pub, msg, sig))
	tampered := []byte(`{"sub":"asha","aud":"api.example.com","exp":1895878000}`)
	fmt.Println("verify tampered:", ed25519.Verify(pub, tampered, sig))
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	fmt.Println("verify with a different public key:", ed25519.Verify(otherPub, msg, sig))
}
```

> [!example] Captured: Go 1.27.4, 2026-11-28 (the key pair is random, so the key and signature differ on every run)
> ```text
> public key : Fz9xzUq-dQVOtDV3U0HAPH3vW_jJQ_q68cPwsmv2oN8
> signature  : QlC2PN1Tn7bg_k2BKAqmJ8wVQsrEpa_Pj9L81Jhzku6MZow1rU2E6hg2TXI-AegunufviuPwg5LY1gILBJ1zBA
> verify original: true
> verify tampered: false
> verify with a different public key: false
> ```
> Extending the expiry by changing one digit invalidates the signature. A different key does not verify it.

The last line is the one that matters most in practice. **A valid signature is only meaningful if you know whose public key you used.** If an attacker can make your code verify with *their* key, for example by putting a key inside the token itself, or by tricking the code into treating a public key as an HMAC secret, every forged token verifies. [[13 - JWT Validation and Attacks]] covers both of these classic bugs.

### The signature algorithms you will meet

| Family | Notes | JOSE name (JWT) | COSE number (WebAuthn) |
|---|---|---|---|
| **RSA PKCS#1 v1.5** with SHA-256 | Oldest, universally supported. Keys of 2048 bits or more. | `RS256` | `-257` |
| **RSA-PSS** with SHA-256 | A more robust RSA signature padding | `PS256` | `-37` |
| **ECDSA** with P-256 and SHA-256 | Small keys and signatures. Needs a unique random value per signature; reusing it leaks the private key, which is why many libraries use deterministic generation ([RFC 6979](https://www.rfc-editor.org/rfc/rfc6979)). | `ES256` | `-7` |
| **EdDSA** with Ed25519 | Fast, deterministic by design, hard to misuse ([RFC 8032](https://www.rfc-editor.org/rfc/rfc8032)) | `EdDSA` ([RFC 8037](https://www.rfc-editor.org/rfc/rfc8037)) | `-8` |
| **HMAC** with SHA-256 (a MAC, not a signature) | Shared key | `HS256` | |

The JOSE names are defined in [RFC 7518](https://www.rfc-editor.org/rfc/rfc7518) (JSON Web Algorithms). As rough equivalents, RSA-2048 gives about 112 bits of security and P-256 and Ed25519 about 128 bits.

> [!info] Standard versus implementation: "fully specified" algorithm names
> [RFC 9864](https://www.rfc-editor.org/rfc/rfc9864) (October 2025) objects to names that leave a choice open. `EdDSA` does not say which curve (Ed25519 or Ed448), and COSE `-7` does not pin the curve. It registers fully specified replacements: JOSE and COSE `Ed25519` (COSE `-19`), and COSE `ESP256` (`-9`) for ECDSA on P-256. It marks JOSE `EdDSA` and COSE `-7`, `-8`, `-35` and `-36` as *Deprecated*, which it defines as having replacement functionality that "SHOULD be utilized in new deployments in preference to the deprecated identifier", not as forbidden. JOSE `ES256` was already fully specified and is unchanged. WebAuthn Level 3 ([§5.4](https://www.w3.org/TR/webauthn-3/#dictionary-makecredentialoptions)) goes the other way for passkeys: it calls the new `-9` and `-19` "NOT RECOMMENDED" in `pubKeyCredParams` and says to keep using `-7` and `-8`, because "many implementations support the latter identifiers but not the former ones." So in 2026 you will see `EdDSA` slowly become `Ed25519` in JWT libraries, while passkeys keep `-7`, `-8` and `-257`. Checked against the [IANA COSE Algorithms registry](https://www.iana.org/assignments/cose/cose.xhtml#algorithms) on 2026-11-28.

> [!info] Standard versus implementation
> Post-quantum cryptography is arriving: NIST published ML-KEM (FIPS 203) for key exchange and ML-DSA (FIPS 204) for signatures in August 2024, and hybrid post-quantum key exchange is being deployed in TLS. The signature algorithms used by identity protocols in this book (JWT, WebAuthn, SAML) are still classical. Watch for changes in the protocols you run, rather than changing anything yourself.

## Key exchange and TLS

How do a browser and `auth.example.com`, which have never met, agree on an AES key without anyone in between learning it? With **key exchange**: each side generates a temporary key pair (Elliptic-Curve Diffie-Hellman, ECDHE), they swap public halves, and each computes the same shared secret from its own private half and the other's public half. An eavesdropper who sees both public halves cannot compute it. Because the key pairs are thrown away after the connection, recording traffic today and stealing the server's long-term key later does not decrypt it (*forward secrecy*).

Key exchange alone does not tell the browser *who* is on the other end; Mallory could be doing her own key exchange in the middle. That is what the server's **certificate** and a **signature** in the handshake are for. TLS 1.3 ([RFC 9846](https://www.rfc-editor.org/rfc/rfc9846), July 2026, which obsoletes the original [RFC 8446](https://www.rfc-editor.org/rfc/rfc8446)) combines them:

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as auth.example.com
    B->>S: ClientHello: supported versions and ciphers, ECDHE public key
    S-->>B: ServerHello: chosen cipher, ECDHE public key
    Note over B,S: Both compute the shared secret, and the rest is encrypted
    S-->>B: Certificate chain (server's public key, signed by a CA)
    S-->>B: CertificateVerify: signature over the handshake with the server's private key
    S-->>B: Finished
    B->>B: Verify chain to a trusted root, hostname, validity dates, and the CertificateVerify signature
    B->>S: Finished, then encrypted HTTP
```

## Certificates and chains

An **X.509 certificate** ([RFC 5280](https://www.rfc-editor.org/rfc/rfc5280)) is a signed statement: "the public key K belongs to the name N, valid from date A to date B", signed by a **certificate authority** (CA). Your browser and operating system ship with a set of trusted **root CAs**. A server presents its own certificate plus any **intermediate** certificates that link it to a root.

> [!example] Captured: `openssl s_client -connect github.com:443`, OpenSSL 3.5.6, 2026-11-28
> ```text
>  0 s:CN=github.com
>    i:C=GB, O=Sectigo Limited, CN=Sectigo Public Server Authentication CA DV E36
>    a:PKEY: EC, (prime256v1); sigalg: ecdsa-with-SHA256
>    v:NotBefore: Oct 30 00:00:00 2026 GMT; NotAfter: Jan 27 23:59:59 2027 GMT
>  1 s:C=GB, O=Sectigo Limited, CN=Sectigo Public Server Authentication CA DV E36
>    i:C=GB, O=Sectigo Limited, CN=Sectigo Public Server Authentication Root E46
>    a:PKEY: EC, (prime256v1); sigalg: ecdsa-with-SHA384
>    v:NotBefore: Mar 22 00:00:00 2021 GMT; NotAfter: Mar 21 23:59:59 2036 GMT
>  2 s:C=GB, O=Sectigo Limited, CN=Sectigo Public Server Authentication Root E46
>    i:C=US, ST=New Jersey, L=Jersey City, O=The USERTRUST Network, CN=USERTrust ECC Certification Authority
>    a:PKEY: EC, (secp384r1); sigalg: ecdsa-with-SHA384
>    v:NotBefore: Mar 22 00:00:00 2021 GMT; NotAfter: Jan 18 23:59:59 2038 GMT
> Protocol: TLSv1.3
> New, TLSv1.3, Cipher is TLS_AES_128_GCM_SHA256
> ```
> `s:` is the subject, `i:` the issuer, `a:` the key type and signature algorithm, `v:` the validity period. Each certificate is signed by the next one up; the last one chains to a root the client already trusts.

To trust the leaf, a client checks that each certificate's signature verifies with the issuer's public key, up to a trusted root; that every certificate is within its validity period; that the leaf's **Subject Alternative Name** matches the hostname it dialled (the rules are in [RFC 9525](https://www.rfc-editor.org/rfc/rfc9525)); and that the certificate is allowed for this use (key usage and extended key usage).

### A private CA, as in the homelab

Internal services often use certificates from a **private CA** that only your own machines trust. In the homelab, cert-manager plays this role. Here is the same idea by hand:

```bash
# A root CA key and self-signed certificate
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out lab-ca.key
openssl req -x509 -new -key lab-ca.key -sha256 -days 30 -subj "/CN=Example Lab Root CA" -out lab-ca.crt
# A key and certificate signing request for auth.example.com, then sign it with the CA
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out auth.key
openssl req -new -key auth.key -subj "/CN=auth.example.com" -addext "subjectAltName=DNS:auth.example.com" -out auth.csr
openssl x509 -req -in auth.csr -CA lab-ca.crt -CAkey lab-ca.key -CAcreateserial -days 7 -sha256 -copy_extensions copy -out auth.crt
# An unrelated CA, to see verification fail
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -keyout other.key -subj "/CN=Other Lab CA" -days 30 -out other.crt
openssl verify -CAfile lab-ca.crt auth.crt
openssl verify -CAfile other.crt auth.crt
openssl x509 -in auth.crt -noout -subject -issuer -dates -ext subjectAltName -fingerprint -sha256
```

> [!example] Captured: OpenSSL 3.5.6, 2026-11-28 (output of the last three commands only; `openssl verify` also prints the failing certificate's subject, `CN=auth.example.com`, before its error line; dates and fingerprint differ on every run)
> ```text
> auth.crt: OK
> error 20 at 0 depth lookup: unable to get local issuer certificate
> error auth.crt: verification failed
> subject=CN=auth.example.com
> issuer=CN=Example Lab Root CA
> notBefore=Nov 28 14:25:16 2026 GMT
> notAfter=Dec  5 14:25:16 2026 GMT
> X509v3 Subject Alternative Name:
>     DNS:auth.example.com
> sha256 Fingerprint=A6:B3:6A:1E:69:78:90:3A:6F:3A:F4:76:BA:29:38:C9:C3:D6:71:96:95:13:21:7B:A5:3D:0A:22:C7:22:06:5D
> ```
> The certificate verifies against the CA that signed it and fails against an unrelated one. The *fingerprint* (a SHA-256 hash of the certificate) is how you compare certificates by eye.

Certificates matter beyond TLS in identity work: SAML metadata contains signing certificates ([[04 - Metadata and Certificates]]), mutual TLS authenticates clients with certificates ([[04 - mTLS and SPIFFE]]), and OIDC providers publish signing keys as JSON Web Key Sets ([[03 - Discovery, JWKS and Key Rotation]]).

> [!warning] Trap
> "Just disable certificate verification for now" (`curl -k`, `InsecureSkipVerify: true`, `verify=False`) turns TLS into encryption with an unknown party. In identity code it is especially dangerous: an OIDC client that fetches discovery documents or keys without verification will trust Mallory's signing keys. Install your private CA's certificate instead.

## Secure randomness

Session IDs, CSRF tokens, OAuth `state` and `nonce` values, PKCE verifiers, WebAuthn challenges, reset tokens, salts and keys all depend on unpredictable random numbers. Use the operating system's **cryptographically secure** random number generator: `crypto/rand` in Go, the `secrets` module in Python. Never use `math/rand` or Python's `random` module for security values; they are predictable.

> [!example] Captured: Python 3.13, 2026-11-28
> ```text
> session id    : QCsDYa4OGU6CGKiqZo6gRWryDpqEImX93h5NsoYKiqw
> ```
> `secrets.token_urlsafe(32)`: 32 random bytes (256 bits), base64url-encoded. OWASP requires at least 64 bits of entropy for session identifiers ([Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)).

## Key management

Most real-world failures are not broken algorithms but mishandled keys:

- **Storage.** Keys belong in a secrets manager, a KMS or an HSM, injected at runtime; not in code, not in container images, not in Git. The homelab's "key vault" phase is exactly this.
- **Rotation.** Every key must be replaceable without downtime. The standard pattern: introduce the new key for *verification* first, then start *signing* with it, then retire the old one after everything it signed has expired. JWTs and JWKS make this explicit with key IDs (`kid`), covered in [[12 - JWT Algorithms, Keys and JWKS]].
- **Separation.** Use different keys for different purposes (cookie encryption, token signing, data encryption), so a leak in one place does not compromise everything.
- **Inventory and expiry.** Know which keys and certificates exist and when they expire. Expired certificates are one of the most common causes of identity outages.

## How it looks in Ory

Ory components use the primitives in this chapter in predictable places:

- **Kratos** hashes passwords (bcrypt or Argon2), stores TOTP secrets and WebAuthn public keys, generates random session tokens, and uses secrets you provide for cookies and encryption.
- **Hydra** signs ID tokens and (optionally) JWT access tokens with private keys and publishes the public keys as a JWKS. Module 04 covers its key management.
- **Oathkeeper** can verify JWTs against JWKS URLs and sign the tokens it passes upstream.

Kratos's own secrets, from the v26.2.0 config schema (`secrets.*`):

| Key | Purpose | Length |
|---|---|---|
| `secrets.default` | Signing and encrypting general values | At least 16 characters |
| `secrets.cookie` | Encrypting cookies | At least 16 characters |
| `secrets.cipher` | Encrypting data at rest (for example, tokens obtained from social sign-in providers) | Exactly 32 characters |
| `secrets.pagination` | Encrypting pagination tokens | At least 16 characters |

Each is a **list**. For `default`, `cookie` and `cipher` the schema describes the rotation pattern directly: the first entry is used to sign or encrypt, and the remaining entries are only used to verify or decrypt older values. To rotate, put the new secret first and keep the old one second until everything protected by it has expired.

> [!danger] Production-critical
> Generate these secrets with a CSPRNG (`openssl rand -base64 48`), store them in a secrets manager, and never change them by *replacing* the list. Replacing `secrets.cookie` instead of prepending to it invalidates every existing session cookie at once, which shows up as "everyone was logged out after the deploy". [[08 - Session Loss After Deployment and Other Production Surprises]] covers this failure.

## Security notes

- Do not implement cryptographic primitives or protocols yourself. Use the standard library or well-maintained libraries, and use them for the purpose they were designed for.
- Verify signatures with keys you obtained through a trusted path (configuration, a TLS-protected JWKS URL from a configured issuer), never with keys supplied in the message being verified.
- Compare secrets in constant time.
- Never reuse a nonce with the same key.
- Treat certificate verification failures as errors, never as warnings to suppress.

## Debugging

| Symptom | Likely cause | First command |
|---|---|---|
| `x509: certificate signed by unknown authority` | Private CA not in the client's trust store, or a missing intermediate on the server | `openssl s_client -connect host:443 -showcerts` |
| `x509: certificate is valid for X, not Y` | Hostname not in the certificate's Subject Alternative Name | `openssl x509 -noout -ext subjectAltName` |
| `certificate has expired or is not yet valid` | Expiry, or a wrong clock on either machine | `openssl x509 -noout -dates`, then `date -u` on both sides |
| Signature verification fails after a key rotation | Verifier cached old keys, or the signer switched before verifiers had the new key | Compare key IDs in the token and the published key set |
| `message authentication failed` when decrypting | Wrong key, tampered data, or wrong nonce | Check which key version encrypted the data |

## When to use which primitive

- **Hash**: fingerprints and inputs to other constructions. Never alone for authenticity, never for passwords.
- **HMAC**: authenticity between parties that share a key and trust each other, such as one service signing cookies it will read back itself.
- **Signature**: authenticity that many parties must verify without being able to forge, such as ID tokens, SAML assertions and passkeys.
- **AEAD encryption**: confidentiality plus tamper detection for data at rest or in tokens that must not be readable.
- **TLS**: every network hop that carries credentials, tokens or personal data, including internal ones.

## Key takeaways

- Map every primitive to what it proves: hashes detect change, MACs prove possession of a shared key, signatures prove possession of a private key to anyone, encryption hides content, certificates bind keys to names.
- Encoding is not encryption, and signed is not secret: anyone can read a JWT's payload.
- No primitive guarantees freshness on its own; protocols add challenges, nonces, timestamps and counters, and verifiers must check them.
- A signature is only meaningful if you trust the key that verified it.
- AEAD detects tampering; reusing a nonce destroys its confidentiality.
- TLS combines ephemeral key exchange (confidentiality, forward secrecy) with a certificate and a signature (who you are talking to). Chains are checked to a trusted root, with hostname and dates.
- Use a CSPRNG for every security value, and plan key storage and rotation from the start. Kratos's secrets are lists: prepend to rotate.

## Common misconceptions

- **"JWTs are encrypted."** Most are only signed. Anyone holding one can read it.
- **"Base64 hides data."** It is a reversible encoding with no key.
- **"A hash proves who sent the message."** Anyone can recompute a hash. Use a MAC or a signature.
- **"If the signature is valid, the token is valid."** You still need the right key, the right issuer, the right audience, and an unexpired, fresh token.
- **"HMAC and signatures are interchangeable."** With HMAC, every verifier can also forge. With signatures, verifiers cannot.
- **"Self-signed certificates are insecure."** A private CA is fine when every client trusts it deliberately. What is insecure is disabling verification.

## Self-check questions

1. Which primitive would you use for each: (a) a token that many APIs must verify but none may mint; (b) a cookie your own app writes and reads; (c) hiding a TOTP seed in the database?
2. Why is `sha256(key + message)` not a safe MAC?
3. What does the third line of the Ed25519 output ("verify with a different public key: false") teach about JWT validation?
4. What goes wrong if AES-GCM nonces repeat under the same key?
5. What four things does a client check before trusting a server certificate?
6. Why are Kratos's secrets lists rather than single values?
7. Why must a session ID come from `crypto/rand` and not `math/rand`?

> [!success]- Answers
> 1. (a) A digital signature (RS256, ES256 or EdDSA). (b) An HMAC, or AEAD encryption if the content must also be hidden. (c) AEAD encryption, such as AES-GCM, with a key stored outside the database.
> 2. With hash functions such as SHA-256, an attacker can extend the message and compute a valid tag without knowing the key (length extension). HMAC is designed to prevent this.
> 3. A signature is only meaningful with respect to a specific trusted key. The validator must choose the key from trusted configuration, not accept whatever key the token points to.
> 4. An attacker who knows or guesses one plaintext can recover others encrypted with the same key and nonce, and GCM's authentication is weakened as well.
> 5. Each signature in the chain up to a trusted root, the validity dates, the hostname against the Subject Alternative Name, and that the certificate is permitted for this use.
> 6. To allow rotation without downtime: the first entry signs or encrypts, older entries still verify or decrypt values created before the rotation.
> 7. `math/rand` is predictable. An attacker who observes some outputs can predict others and guess valid session IDs.

## Exercises

1. Modify the HMAC example to use `==` instead of `compare_digest`, then explain in a comment why that is a timing leak, even though the output looks the same.
2. Using `openssl`, create an RSA-2048 key pair, sign a file with `openssl dgst -sha256 -sign`, verify it with `-verify`, change one byte, and verify again.
3. Look at the TLS certificate of one of your homelab services (`openssl s_client -connect <host>:443 -servername <host>`). Which CA issued it? When does it expire? Is the chain complete?
4. Generate a set of Kratos secrets with `openssl rand -base64 48` and write down the rotation procedure you will follow.

## What changed in your mental model?

Before: cryptography is a black box that makes things "secure". After: each primitive proves one specific thing: hashes detect change, MACs prove a shared key, signatures prove a private key to anyone, AEAD hides and detects tampering, certificates bind keys to names, and nothing proves freshness without a challenge or timestamp. Most identity vulnerabilities are mismatches between what was proved and what was assumed.

## Can you explain this to a teammate?

Explain why an API that receives a JWT signed with HS256 by the identity provider is in a weaker position than one that receives a JWT signed with ES256, even though both signatures are "valid". Your explanation must use the words *shared key*, *forge* and *public key*.

## Red-team this design

> A service issues session tokens as base64-encoded JSON `{"user":"asha","admin":false}` followed by `.` and `sha256(token_json)`. Password reset tokens are `md5(email + timestamp)`. Internal services call each other over HTTPS with certificate verification disabled "because we use a private CA". The token-signing key is in the Git repository so that local development works.

> [!success]- Discussion
> The session token's "signature" is a plain hash: Mallory edits the JSON to `"admin":true` and recomputes the hash. Use an HMAC or signature with a secret key, or better, an opaque random session ID. Reset tokens built from email and timestamp are guessable; use random tokens from a CSPRNG, stored hashed. Disabling verification lets anyone in the network path impersonate internal services; distribute the private CA's certificate to clients. A key in Git is a key everyone with repository access, and every leaked clone, has; move it to a secrets manager and rotate it now.

## Common interview and system-design question

*"Should our internal service-to-service tokens be HMAC-signed or RSA/EC-signed?"* A strong answer: with HMAC, every service that verifies holds a key that can mint tokens, so a compromise of any service lets it impersonate the issuer; with asymmetric signatures, only the issuer holds the private key and services verify with public keys from a JWKS endpoint, which also simplifies rotation. HMAC is acceptable when issuer and verifier are the same service. Mention key IDs, rotation, and validating issuer and audience regardless of algorithm.

## What to build next

Exercise 4, then store the secrets the way you intend to in production. You will use them in [[Lab 07 - Kratos End to End]]. Keep the Ed25519 example in mind: in [[Lab 03 - Naive JWT Validation and How It Fails]] a hand-written JWT verifier checks RS256 signatures from Hydra's published keys the same way, and you then break it by making it trust the wrong key.

**Next:** [[09 - Identity Providers and the Role Map]]
