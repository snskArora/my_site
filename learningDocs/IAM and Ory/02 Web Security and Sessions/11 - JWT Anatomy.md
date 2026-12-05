#iam-ory #web-security #hydra

# JWT anatomy

> [!abstract] What you will learn
> - What a JSON Web Token (JWT) is, part by part: header, payload, signature, and the base64url encoding that holds them together.
> - The JOSE family of standards (JWS, JWE, JWK, JWA) and which one does what.
> - Why a JWT's payload is readable by anyone, and what that means for what you put in it.
> - Why a signature covers exact bytes, not meaning, and what follows from that.
> - The five-part JWE format, nested JWTs, and when encryption is worth it.
> - What a real Hydra v26.2.0 JWT access token contains, and two ways it differs from the IETF JWT access token profile.

## The problem

[[10 - Tokens vs Sessions]] described self-contained tokens: credentials that carry their own facts, which any service can check without calling the issuer. Something has to define the format: how claims are written, how they are protected, how a receiver knows which key and algorithm to use. For OAuth and OpenID Connect that format is almost always the JWT. You will decode JWTs constantly when debugging, and you can only validate them correctly ([[13 - JWT Validation and Attacks]]) if you know exactly what each byte means.

RFC 7519 defines it: "JSON Web Token (JWT) is a compact, URL-safe means of representing claims to be transferred between two parties. The claims in a JWT are encoded as a JSON object that is used as the payload of a JSON Web Signature (JWS) structure or as the plaintext of a JSON Web Encryption (JWE) structure, enabling the claims to be digitally signed or integrity protected with a Message Authentication Code (MAC) and/or encrypted" ([RFC 7519](https://www.rfc-editor.org/rfc/rfc7519)).

## The JOSE family

JWT sits on top of a set of standards collectively called JOSE (JavaScript Object Signing and Encryption):

| Standard | Name | What it defines |
|---|---|---|
| [RFC 7515](https://www.rfc-editor.org/rfc/rfc7515) | JWS, JSON Web Signature | How to sign (or MAC) any payload, and the three-part compact format |
| [RFC 7516](https://www.rfc-editor.org/rfc/rfc7516) | JWE, JSON Web Encryption | How to encrypt any payload, and the five-part compact format |
| [RFC 7517](https://www.rfc-editor.org/rfc/rfc7517) | JWK, JSON Web Key | How to write keys, and sets of keys (JWKS), as JSON ([[12 - JWT Algorithms, Keys and JWKS]]) |
| [RFC 7518](https://www.rfc-editor.org/rfc/rfc7518) | JWA, JSON Web Algorithms | The algorithm names (`HS256`, `RS256`, `ES256`, `RSA-OAEP-256`, `A256GCM`, …) |
| [RFC 7519](https://www.rfc-editor.org/rfc/rfc7519) | JWT, JSON Web Token | That the payload is a JSON object of claims, and the registered claim names |

A JWT is therefore either a JWS whose payload is a claims object (the usual case, a "signed JWT"), or a JWE whose plaintext is a claims object or another JWT (an "encrypted JWT"). When people say "JWT" without qualification they almost always mean a signed one.

## The three parts of a signed JWT

A signed JWT in compact form is three base64url strings separated by dots: `header.payload.signature`.

**The header** (RFC 7515 calls it the JOSE header) is a JSON object describing how the token is protected. The essential member is `alg`, the signature algorithm. Common others: `typ` (what kind of token this is), `kid` (which key signed it), and rarely `cty` (content type, used for nested JWTs).

**The payload** is the claims object. RFC 7519 registers short names so tokens stay compact, while stating that "None of the claims defined below are intended to be mandatory to use or implement in all cases":

| Claim | Meaning |
|---|---|
| `iss` | Issuer: who created and signed the token |
| `sub` | Subject: whom the token is about (a user ID, or a client ID for machine tokens) |
| `aud` | Audience: who the token is for; a string or an array |
| `exp` | Expiration time, in seconds since 1970-01-01 UTC |
| `nbf` | Not before: the token is invalid before this time |
| `iat` | Issued at |
| `jti` | JWT ID: a unique identifier, useful for replay detection and deny-lists |

Profiles such as OpenID Connect and RFC 9068 add their own claims (`nonce`, `auth_time`, `acr`, `amr`, `scope`, `client_id`) and decide which are required ([[14 - Access, ID and Refresh Tokens]]).

**The signature** is computed over the *signing input*, defined in RFC 7515 as `ASCII(BASE64URL(UTF8(JWS Protected Header)) || '.' || BASE64URL(JWS Payload))`: the first two encoded parts joined by a dot, exactly as they appear in the token. For `HS256` it is an HMAC-SHA256 (a hash-based message authentication code built on SHA-256) with a shared secret; for `RS256` and `ES256` a digital signature with a private key, verified with the public key ([[12 - JWT Algorithms, Keys and JWKS]]).

### base64url

RFC 7515 defines base64url as "Base64 encoding using the URL- and filename-safe character set defined in Section 5 of RFC 4648 [RFC4648], with all trailing '=' characters omitted … and without the inclusion of any line breaks, whitespace, or other additional characters." So `+` becomes `-`, `/` becomes `_`, and padding disappears, which is what makes JWTs safe in URLs and headers. Standard base64 decoders choke on the missing padding: add `=` until the length is a multiple of four before decoding, or use a base64url decoder.

Because a JSON object written without leading whitespace starts with `{"`, and its first key starts with a letter, JWT header and payload segments almost always start with `eyJ`. When you see `eyJ` in a log, a URL or a bug report, you are probably looking at a token.

## Seeing it: a JWT built by hand

The Python script below builds an `HS256` JWT using only the standard library, then takes it apart. Fixed timestamps make the output reproducible.

`anatomy.py` (Python 3.13.5, standard library only):

```python
import base64, hashlib, hmac, json, sys


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64url(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def sign_hs256(header: bytes, payload: bytes, key: bytes) -> str:
    signing_input = b64url(header) + "." + b64url(payload)
    sig = hmac.new(key, signing_input.encode(), hashlib.sha256).digest()
    return signing_input + "." + b64url(sig)


def decode(token: str) -> None:
    parts = token.split(".")
    print(f"parts: {len(parts)}")
    for name, p in zip(["header", "payload"], parts):
        print(f"{name}: {unb64url(p).decode()}")
    print(f"signature: {len(unb64url(parts[2]))} bytes")


if len(sys.argv) == 2 and sys.argv[1] == "--decode":
    decode(sys.stdin.read().strip())
    sys.exit()

key = b"demo-hmac-key-of-at-least-32-bytes!!"
header = json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode()
payload = json.dumps({"iss": "https://auth.example.com", "sub": "asha", "aud": "https://api.example.com",
                      "iat": 1795900000, "exp": 1795900600}, separators=(",", ":")).encode()

print("== 1. The three parts, built by hand")
print(f"header JSON:      {header.decode()}")
print(f"header base64url: {b64url(header)}")
print(f"payload JSON:     {payload.decode()}")
print(f"payload base64url:{b64url(payload)}")
token = sign_hs256(header, payload, key)
print(f"signing input:    <header>.<payload> ({len(token.rsplit('.', 1)[0])} ASCII bytes)")
print(f"signature:        HMAC-SHA256(key, signing input) = {len(unb64url(token.split('.')[2]))} bytes")
print(f"token:            {token}")

print("\n== 2. base64url is not base64")
raw = bytes([0xfb, 0xff, 0xfe])
print(f"bytes fb ff fe -> base64 {base64.b64encode(raw).decode()!r}, base64url {b64url(raw)!r}")
print(f"payload length {len(payload)} bytes -> standard base64 needs padding: {base64.b64encode(payload).decode()[-4:]!r}; JWT drops it")

print("\n== 3. Anyone can read the payload; nothing is encrypted")
decode(token)

print("\n== 4. The signature covers bytes, not meaning")
spaced = json.dumps(json.loads(payload), indent=None).encode()
token2 = sign_hs256(header, spaced, key)
print(f"same claims with spaces after ':' and ',' -> identical claims: {json.loads(spaced) == json.loads(payload)}")
print(f"same token: {token == token2}")
print(f"payload segment: {len(token.split('.')[1])} chars before, {len(token2.split('.')[1])} chars after")
print(f"signature: {token.split('.')[2][:12]}... before, {token2.split('.')[2][:12]}... after")

print("\n== 5. Change one claim, keep the old signature")
h, p, s = token.split(".")
forged_payload = payload.replace(b'"sub":"asha"', b'"sub":"ravi"')
forged = h + "." + b64url(forged_payload) + "." + s
expected = b64url(hmac.new(key, (h + "." + b64url(forged_payload)).encode(), hashlib.sha256).digest())
print(f"payload now: {forged_payload.decode()}")
print(f"signature still valid: {hmac.compare_digest(expected, s)}")
```

Output (Python 3.13.5, captured 2026-11-29; repeated runs produce identical output):

```text
== 1. The three parts, built by hand
header JSON:      {"alg":"HS256","typ":"JWT"}
header base64url: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9
payload JSON:     {"iss":"https://auth.example.com","sub":"asha","aud":"https://api.example.com","iat":1795900000,"exp":1795900600}
payload base64url:eyJpc3MiOiJodHRwczovL2F1dGguZXhhbXBsZS5jb20iLCJzdWIiOiJhc2hhIiwiYXVkIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20iLCJpYXQiOjE3OTU5MDAwMDAsImV4cCI6MTc5NTkwMDYwMH0
signing input:    <header>.<payload> (188 ASCII bytes)
signature:        HMAC-SHA256(key, signing input) = 32 bytes
token:            eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL2F1dGguZXhhbXBsZS5jb20iLCJzdWIiOiJhc2hhIiwiYXVkIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20iLCJpYXQiOjE3OTU5MDAwMDAsImV4cCI6MTc5NTkwMDYwMH0.kRnuXj0I8_arZtNiEjc8uiL4xXnZuYDpzRGRQSAyKgk

== 2. base64url is not base64
bytes fb ff fe -> base64 '+//+', base64url '-__-'
payload length 113 bytes -> standard base64 needs padding: 'MH0='; JWT drops it

== 3. Anyone can read the payload; nothing is encrypted
parts: 3
header: {"alg":"HS256","typ":"JWT"}
payload: {"iss":"https://auth.example.com","sub":"asha","aud":"https://api.example.com","iat":1795900000,"exp":1795900600}
signature: 32 bytes

== 4. The signature covers bytes, not meaning
same claims with spaces after ':' and ',' -> identical claims: True
same token: False
payload segment: 151 chars before, 163 chars after
signature: kRnuXj0I8_ar... before, V5W-KSoO77yG... after

== 5. Change one claim, keep the old signature
payload now: {"iss":"https://auth.example.com","sub":"ravi","aud":"https://api.example.com","iat":1795900000,"exp":1795900600}
signature still valid: False
```

### Reading the output

- **Part 1:** the token is literally the encoded header, a dot, the encoded payload, a dot, and the encoded 32-byte HMAC. Both encoded JSON parts start with `eyJ`.
- **Part 2:** the same three bytes are `+//+` in standard base64 and `-__-` in base64url, and the payload's trailing `=` padding is dropped in the token.
- **Part 3:** decoding needs no key. Anyone holding the token, including the browser, every proxy that logs it and every service it is forwarded to, can read every claim. **Signing protects integrity, not confidentiality.** RFC 7519's privacy section says so directly: "A JWT may contain privacy-sensitive information. When this is the case, measures MUST be taken to prevent disclosure of this information to unintended parties … Omitting privacy-sensitive information from a JWT is the simplest way of minimizing privacy issues."
- **Part 4:** the same claims, serialised with spaces, give a different payload segment and therefore a different signature. JSON is not canonicalised before signing: the signature is over the exact bytes in the token. Verifiers must check the signature on the segments as received, and never re-serialise the JSON and then verify.
- **Part 5:** changing `sub` from `asha` to `ravi` while keeping the old signature fails verification. That is the entire value of the signature, and it is only realised if every receiver actually verifies it, with the right key and algorithm ([[13 - JWT Validation and Attacks]]).

## Encrypted JWTs (JWE)

A JWE in compact form has five parts. RFC 7516 defines them as `BASE64URL(UTF8(JWE Protected Header)) || '.' || BASE64URL(JWE Encrypted Key) || '.' || BASE64URL(JWE Initialization Vector) || '.' || BASE64URL(JWE Ciphertext) || '.' || BASE64URL(JWE Authentication Tag)`:

| Part | Contents |
|---|---|
| Protected header | `alg` (how the content key is protected, for example `RSA-OAEP-256`), `enc` (how the content is encrypted, for example `A256GCM`), optionally `cty` and `kid` |
| Encrypted key | A random content-encryption key, encrypted to the recipient's public key (empty for direct encryption with a shared key) |
| Initialization vector | Random per message |
| Ciphertext | The encrypted payload |
| Authentication tag | Proves the ciphertext and header were not modified (JWE only uses authenticated encryption) |

**Nested JWTs.** To get both a signature (who issued it) and confidentiality (who can read it), sign first, then encrypt the signed JWT. RFC 7519 §11.2: "normally producers should sign the message and then encrypt the result (thus encrypting the signature). This prevents attacks in which the signature is stripped, leaving just an encrypted message, as well as providing privacy for the signer." The outer JWE then carries `cty: "JWT"`, which RFC 7519 §5.2 makes mandatory for nested JWTs ("this Header Parameter MUST be present; in this case, the value MUST be "JWT"") and "NOT RECOMMENDED" otherwise.

The Go program below signs a claims object as an `ES256` JWT, encrypts it to an RSA public key with `RSA-OAEP-256` and `A256GCM`, prints the structure of both, then decrypts and verifies.

`jwe/main.go` (Go 1.27.4, `github.com/go-jose/go-jose/v4` v4.1.3):

```go
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"fmt"
	"log"
	"strings"

	"github.com/go-jose/go-jose/v4"
)

func must[T any](v T, err error) T {
	if err != nil {
		log.Fatal(err)
	}
	return v
}

func main() {
	claims := []byte(`{"iss":"https://auth.example.com","sub":"asha","aud":"https://api.example.com","email":"asha@example.com"}`)

	signKey := must(ecdsa.GenerateKey(elliptic.P256(), rand.Reader))
	signer := must(jose.NewSigner(jose.SigningKey{Algorithm: jose.ES256, Key: signKey},
		(&jose.SignerOptions{}).WithType("JWT")))
	jws := must(must(signer.Sign(claims)).CompactSerialize())

	encKey := must(rsa.GenerateKey(rand.Reader, 2048))
	encrypter := must(jose.NewEncrypter(jose.A256GCM, jose.Recipient{Algorithm: jose.RSA_OAEP_256, Key: &encKey.PublicKey},
		(&jose.EncrypterOptions{}).WithContentType("JWT").WithType("JWT")))
	jwe := must(must(encrypter.Encrypt([]byte(jws))).CompactSerialize())

	fmt.Println("== Signed JWT (JWS compact): 3 parts")
	for i, name := range []string{"protected header", "payload", "signature"} {
		p := strings.Split(jws, ".")[i]
		fmt.Printf("%-22s %4d chars  %s\n", name, len(p), preview(p, i < 2))
	}
	fmt.Println("\n== The same JWT, then encrypted (JWE compact): 5 parts")
	for i, name := range []string{"protected header", "encrypted key", "initialization vector", "ciphertext", "authentication tag"} {
		p := strings.Split(jwe, ".")[i]
		fmt.Printf("%-22s %4d chars  %s\n", name, len(p), preview(p, i == 0))
	}
	fmt.Println("\n== Decrypting needs the RSA private key; the result is the signed JWT, verified with the EC public key")
	obj := must(jose.ParseEncrypted(jwe, []jose.KeyAlgorithm{jose.RSA_OAEP_256}, []jose.ContentEncryption{jose.A256GCM}))
	inner := must(obj.Decrypt(encKey))
	sig := must(jose.ParseSigned(string(inner), []jose.SignatureAlgorithm{jose.ES256}))
	fmt.Printf("decrypted == original JWS: %v\n", string(inner) == jws)
	fmt.Printf("verified claims: %s\n", must(sig.Verify(&signKey.PublicKey)))
}

func preview(seg string, decode bool) string {
	if !decode {
		return "(binary)"
	}
	b, err := base64.RawURLEncoding.DecodeString(seg)
	if err != nil {
		return "?"
	}
	return string(b)
}
```

Output (captured 2026-11-29; two runs produced identical output, because only lengths and headers are printed):

```text
== Signed JWT (JWS compact): 3 parts
protected header         36 chars  {"alg":"ES256","typ":"JWT"}
payload                 142 chars  {"iss":"https://auth.example.com","sub":"asha","aud":"https://api.example.com","email":"asha@example.com"}
signature                86 chars  (binary)

== The same JWT, then encrypted (JWE compact): 5 parts
protected header         83 chars  {"alg":"RSA-OAEP-256","cty":"JWT","enc":"A256GCM","typ":"JWT"}
encrypted key           342 chars  (binary)
initialization vector    16 chars  (binary)
ciphertext              355 chars  (binary)
authentication tag       22 chars  (binary)

== Decrypting needs the RSA private key; the result is the signed JWT, verified with the EC public key
decrypted == original JWS: true
verified claims: {"iss":"https://auth.example.com","sub":"asha","aud":"https://api.example.com","email":"asha@example.com"}
```

The signed JWT's header and payload are readable; the JWE's only readable part is its header. The 342-character encrypted key is a 256-byte RSA-2048 ciphertext, the 16-character IV is 12 bytes, and the 22-character tag is 16 bytes. The ciphertext is exactly as long as the encoded signed JWT it contains (36 + 142 + 86 characters plus two dots is 266 bytes, which base64url-encodes to 355 characters). Decryption needs the RSA private key; verification of the inner JWT needs the issuer's elliptic-curve (EC) public key.

Encryption is worth it when the token passes through parties that must not read it, for example an ID token carrying personal data delivered through the browser to a client, when the client is the only intended reader. Most access tokens are not encrypted: they travel over TLS, and resource servers need to read them. The simpler alternatives are opaque tokens with introspection ([[10 - Tokens vs Sessions]]) or simply leaving personal data out of tokens.

## How it looks in Ory

Hydra can issue access tokens as JWTs when `strategies.access_token` is set to `jwt` (the default is `opaque`; the configuration schema describes `jwt` with "jwt is a bad idea, see https://www.ory.sh/docs/oauth2-oidc/jwt-access-token"). The script below starts Hydra with JWT access tokens, registers a `client_credentials` client, fetches a token, decodes it with `anatomy.py --decode`, and lists the public keys Hydra publishes.

`hydra.yml`:

```yaml
dsn: memory
serve:
  public:
    port: 9433
    host: 127.0.0.1
  admin:
    port: 9434
    host: 127.0.0.1
urls:
  self:
    issuer: http://127.0.0.1:9433/
strategies:
  access_token: jwt
secrets:
  system:
    - this-is-a-demo-secret-of-32-chars
```

`hydra.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
PUB=http://127.0.0.1:9433
${ORY_BIN:-../../bin}/hydra serve all --dev -c hydra.yml > hydra.log 2>&1 &
HPID=$!
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
CLIENT=$(curl -s -X POST http://127.0.0.1:9434/admin/clients -H 'Content-Type: application/json' \
  -d '{"client_name":"reports-job","grant_types":["client_credentials"],"scope":"reports.read","audience":["https://api.example.com"],"token_endpoint_auth_method":"client_secret_basic"}')
ID=$(echo "$CLIENT" | python3 -c 'import sys,json; print(json.load(sys.stdin)["client_id"])')
SECRET=$(echo "$CLIENT" | python3 -c 'import sys,json; print(json.load(sys.stdin)["client_secret"])')
TOKEN=$(curl -s -u "$ID:$SECRET" -d grant_type=client_credentials -d scope=reports.read -d audience=https://api.example.com $PUB/oauth2/token \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')
echo "== A Hydra v26.2.0 JWT access token (client_credentials), decoded without verifying"
echo "$TOKEN" | python3 -I anatomy.py --decode | python3 -c '
import sys,json
for line in sys.stdin:
    k,_,v=line.partition(": ")
    if k in ("header","payload"): print(k+":"); print(json.dumps(json.loads(v), indent=2))
    else: print(line.rstrip())'
echo "== The public keys Hydra publishes at /.well-known/jwks.json"
curl -s $PUB/.well-known/jwks.json | python3 -c 'import sys,json; [print({k:v for k,v in key.items() if k in ("kid","kty","alg","use")}) for key in json.load(sys.stdin)["keys"]]'
kill $HPID; wait $HPID 2>/dev/null
```

Output (Hydra v26.2.0 built from source, captured 2026-11-29; two runs produced identical output apart from the random identifiers and timestamps):

```text
== A Hydra v26.2.0 JWT access token (client_credentials), decoded without verifying
parts: 3
header:
{
  "alg": "RS256",
  "kid": "03ceec13-9e8f-4694-8d4a-d4753933190c",
  "typ": "JWT"
}
payload:
{
  "aud": [
    "https://api.example.com"
  ],
  "client_id": "a8e4fd1d-ba03-4c29-91fe-dade91f8aef4",
  "exp": 1795924790,
  "ext": {},
  "iat": 1795921191,
  "iss": "http://127.0.0.1:9433/",
  "jti": "24b0fc1b-fd30-4ba2-bc57-149f1acdcd3e",
  "nbf": 1795921191,
  "scp": [
    "reports.read"
  ],
  "sub": "a8e4fd1d-ba03-4c29-91fe-dade91f8aef4"
}
signature: 512 bytes
== The public keys Hydra publishes at /.well-known/jwks.json
{'use': 'sig', 'kty': 'RSA', 'kid': '0ea05f2b-4d5a-4b85-aad5-03656c819389', 'alg': 'RS256'}
{'use': 'sig', 'kty': 'RSA', 'kid': '03ceec13-9e8f-4694-8d4a-d4753933190c', 'alg': 'RS256'}
```

What to notice:

- **Header:** `RS256`, and a `kid` that matches one of the two keys in the JWKS. Hydra keeps separate key sets for access tokens and ID tokens (`hydra.jwt.access-token` and `hydra.openid.id-token`, `x/const.go`). The signature is 512 bytes because Hydra generates 4096-bit RSA keys for `RS256` (`jwk/generate.go`).
- **`typ` is `JWT`, not `at+jwt`.** RFC 9068, the JWT access token profile, says JWT access tokens "MUST include this media type in the "typ" header parameter" and that resource servers "MUST verify that the "typ" header value is "at+jwt" or "application/at+jwt" and reject tokens carrying any other value" ([RFC 9068 §2.1, §4](https://www.rfc-editor.org/rfc/rfc9068)). A resource server that implements RFC 9068 strictly will reject Hydra v26.2.0's JWT access tokens. The explicit type exists so that an ID token cannot be passed off as an access token ([[13 - JWT Validation and Attacks]]); without it, resource servers must tell them apart by other means, such as `aud` and the signing key.
- **Scopes are in `scp`, as a list.** RFC 9068 specifies a `scope` claim holding a space-separated string. Hydra's `strategies.jwt.scope_claim` setting chooses `list` (the default, giving `scp`), `string` or `both`.
- **`sub` equals `client_id`** for a client-credentials token: the subject is the client itself. `ext` holds extra claims you add in the consent step (empty here).
- **Lifetime:** `exp − iat` is 3599 seconds, the default one-hour `ttl.access_token`.

> [!question] Verify against current documentation
> Whether Hydra emits `typ: at+jwt` and a `scope` string by default may change between versions. Decode a token from the version you deploy and check before relying on either behaviour.

## In the homelab

Tokens in the homelab will be decoded constantly while building the capstone: Grafana's OAuth login, Hydra's ID tokens, Kratos tokenizer JWTs. Keep `anatomy.py --decode` (or an equivalent offline tool) in your toolbox, and never paste production tokens into a website to decode them: the payload is readable by whoever runs the site, and the token itself is a working credential until it expires.

## Failure modes

| Symptom | Likely cause |
|---|---|
| "Incorrect padding" or invalid base64 errors when decoding | Using a standard base64 decoder on base64url without restoring padding |
| A token works in one service and fails in another after "harmless" re-encoding | The signature covers exact bytes; something re-serialised or URL-decoded the token |
| Personal data shows up in logs and analytics | It was put in JWT claims, which are only encoded, not encrypted |
| Headers rejected by a proxy as too large | Large JWTs (many claims, groups, or nested tokens) exceed header size limits |
| A strict library rejects Hydra's JWT access tokens | RFC 9068 `typ` check against `typ: JWT` |
| A token has four dots | It is a JWE (five parts), not a JWS |

## Debugging

- **Count the dots**: two means JWS, four means JWE.
- **Decode offline**: split on `.`, pad, base64url-decode the first two parts. Read `alg`, `kid`, `typ`, then `iss`, `aud`, `exp`.
- **Convert timestamps**: `date -u -d @1795900600` turns `exp` into a readable time. Compare with the server's clock.
- **Match the `kid`** against the issuer's JWKS (`/.well-known/jwks.json` for Hydra).
- **Look for `eyJ` in logs** to find leaked tokens.

## When to use what

| Need | Format |
|---|---|
| A credential that services verify without calling the issuer | Signed JWT (JWS), short-lived |
| A credential that must be revocable instantly | Opaque token with introspection, or a session |
| A token carrying personal data through untrusted intermediaries | Nested JWT (signed, then encrypted), or keep the data out of the token |
| Identity claims for a client (OpenID Connect) | Signed ID token, optionally encrypted |
| Anything human-readable for debugging | Never rely on tokens being secret: assume every claim is public |

## Key takeaways

- A signed JWT is `base64url(header).base64url(payload).base64url(signature)`; the signature covers the first two segments exactly as written.
- JOSE is a family: JWS signs, JWE encrypts, JWK writes keys, JWA names algorithms, JWT defines claims.
- base64url uses `-` and `_` and drops padding. Virtually every JWT starts with `eyJ`.
- Anyone can read a signed JWT's claims. Keep secrets and personal data out, or encrypt.
- Signatures cover bytes, not meaning: verify the segments as received, never re-serialised JSON.
- JWE has five parts; nested JWTs are signed then encrypted, with `cty: JWT`.
- Hydra v26.2.0's JWT access tokens use `typ: JWT` and a `scp` list, both different from RFC 9068, and its own schema calls JWT access tokens "a bad idea".

## Common misconceptions

- **"JWTs are encrypted."** Signed JWTs are only encoded; anyone can read them.
- **"A JWT is a session."** It is a format. It can carry session information, with all the revocation issues of [[10 - Tokens vs Sessions]].
- **"Decoding a JWT validates it."** Decoding proves nothing; only verifying the signature with the right key and algorithm, and then the claims, does.
- **"base64url is a kind of encryption or obfuscation."** It is a reversible encoding.
- **"All JWTs have `exp`."** No claim is mandatory in RFC 7519; profiles and validators must require it.

## Self-check questions

1. What exactly is the input to a JWS signature, and why does that matter for verifiers?
2. Why does every JWT segment you see in a log start with `eyJ`?
3. In the anatomy demo, why did adding spaces to the JSON change the token, and what rule follows for verification?
4. What are the five parts of a compact JWE, and which of them can an observer read?
5. Why should nested JWTs be signed first and then encrypted?
6. Name two ways Hydra v26.2.0's JWT access token differs from RFC 9068, and the practical consequence of one of them.

> [!success]- Answers
> 1. The ASCII bytes of the base64url-encoded header, a dot, and the base64url-encoded payload, exactly as in the token. Verifiers must verify over the received segments; any re-encoding, re-serialisation or normalisation would change the bytes.
> 2. The header and payload are JSON objects, which start with `{"`, and the base64url encoding of `{"` followed by a letter begins with `eyJ`.
> 3. The signature is over the exact bytes of the encoded payload, and JSON is not canonicalised, so different whitespace means different bytes and a different signature. Verify the token as received and parse the JSON only after the signature is valid.
> 4. Protected header, encrypted key, initialization vector, ciphertext and authentication tag. Only the protected header is readable; the rest is random or encrypted data.
> 5. So the signature is encrypted too, which prevents an attacker from stripping it and leaves the signer private; RFC 7519 §11.2 recommends this order.
> 6. `typ` is `JWT` instead of `at+jwt`, and scopes are in a `scp` array instead of a space-separated `scope` string. The first means a strict RFC 9068 resource server rejects the tokens, and that type cannot be used to distinguish access tokens from ID tokens.

## Exercises

1. Extend `anatomy.py` with a `--verify KEY` option that recomputes the HMAC over the received segments and compares in constant time. Feed it the forged token from part 5.
2. Change the JWE demo to encrypt directly with a shared key (`alg: dir`) and explain why the encrypted-key part becomes empty.
3. Set `strategies.jwt.scope_claim: both` in `hydra.yml`, rerun `hydra.sh`, and compare the payload.
4. In [[Lab 06 - Decoding and Validating Tokens]], decode an ID token and an access token from the same login and list every claim that appears in one but not the other.

## What changed in your mental model?

Before: a JWT is an opaque, secure blob that libraries handle. After: a JWT is three readable base64url strings, and the security lives entirely in a signature over exact bytes, verified with the right key and algorithm. Claims are public. Encryption is a separate, five-part format used deliberately. Real issuers, including Hydra, make choices (`typ`, scope format, key size) that your validators must know about.

## Can you explain this to a teammate?

A teammate wants to put the user's address and phone number in the access token "because it is signed, so it is safe". Using part 3 of the anatomy demo, explain in two minutes why that is wrong, and what the alternatives are.

## Red-team this design

> The team decodes JWTs in an API gateway, reads `sub` and `role`, and forwards them as headers. The gateway "validates" tokens by checking that they decode to valid JSON and have three parts. Tokens include email, phone number and internal account flags. Developers paste production tokens into an online decoder when debugging. An internal service re-serialises the payload JSON, re-encodes it, and verifies the signature over the result.

What can go wrong?

> [!success]- Discussion
> - **Decoding is not validating:** anyone can create a three-part token with `"role":"admin"`. The gateway must verify the signature with the issuer's key and an allow-listed algorithm, then the claims ([[13 - JWT Validation and Attacks]]).
> - **Personal data in claims:** visible to the browser, every proxy and every log. Remove it or move it behind an API.
> - **Online decoders:** they receive working credentials and their contents. Decode offline.
> - **Re-serialising before verifying:** the bytes change, so valid tokens fail, and a "fix" that verifies parsed values rather than received bytes can open forgery paths. Verify the received segments.
> - **Forwarding claims as headers:** backend services must only trust those headers if they cannot be reached except through the gateway, and the gateway strips incoming copies of them.

## Common interview and system-design question

*"Walk me through what is inside a JWT and what it guarantees."* A strong answer covers the three base64url parts, the signing input, the registered claims, and the JOSE family; states that signing gives integrity and authenticity but not confidentiality; explains JWE and nested JWTs for confidentiality; and stresses that the guarantee only exists if the receiver verifies the signature with a known key and expected algorithm and checks `iss`, `aud` and `exp`. Strong candidates mention base64url padding, explicit typing (`at+jwt`) and that revocation is outside what a JWT provides.

## What to build next

Do exercise 1, then read [[12 - JWT Algorithms, Keys and JWKS]], which explains where the keys behind the signature come from, how verifiers find them, and how to rotate them without downtime.

**Next:** [[12 - JWT Algorithms, Keys and JWKS]]
