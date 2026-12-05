#iam-ory #web-security #hydra

# JWT algorithms, keys and JWKS

> [!abstract] What you will learn
> - The difference between symmetric (HMAC, a keyed hash) and asymmetric (RSA, ECDSA, EdDSA) JWT signatures, and why that difference decides who can forge tokens.
> - The common algorithms (`HS256`, `RS256`, `PS256`, `ES256`, `EdDSA`) compared on signature size, speed and determinism, measured in Go.
> - What a JSON Web Key (JWK) and a key set (JWKS) look like, what `kid` is for, and how verifiers find the right key.
> - How to rotate signing keys without breaking verifiers, demonstrated against a live Hydra, including the two ways it goes wrong.
> - Which keys Hydra keeps, how it publishes them, and what to configure.

## The problem

[[11 - JWT Anatomy]] showed that a JSON Web Token's (JWT's) security is a signature over its first two segments. Two questions follow. Which algorithm, and therefore what kind of key, produced the signature? And how does a verifier, possibly in another organisation, get the right key, especially after the issuer changes keys? Getting the first wrong lets the wrong parties forge tokens. Getting the second wrong either breaks every service at the moment of rotation, or keeps compromised keys trusted long after they should be.

## Symmetric versus asymmetric

| | Symmetric (`HS256`, `HS384`, `HS512`) | Asymmetric (`RS*`, `PS*`, `ES*`, `EdDSA`) |
|---|---|---|
| Keys | One shared secret | A private key (signs) and a public key (verifies) |
| Who can verify | Everyone holding the secret | Anyone with the public key, which can be published |
| Who can forge | **Everyone who can verify** | Only the private-key holder |
| Distribution | Secret must be delivered securely to every verifier | Public key can be served over HTTPS (JWKS) |
| Fits | One service signing tokens for itself | An issuer and many verifiers: OAuth, OpenID Connect |

The row that matters is "who can forge". With `HS256`, every resource server that can check a token can also mint one, for any user, with any claims. That is acceptable when issuer and verifier are the same service (a session cookie signed by the app that reads it). It is unacceptable when an authorization server issues tokens to many APIs: compromise any one API, and the attacker can impersonate anyone to all of them. OAuth and OpenID Connect issuers therefore sign with asymmetric keys.

RFC 7518 (JSON Web Algorithms) grades implementation requirements: `HS256` "Required", `RS256` "Recommended", `ES256` "Recommended+" (expected to become required), `PS256` "Optional", and `none` "Optional" ([RFC 7518 §3.1](https://www.rfc-editor.org/rfc/rfc7518#section-3.1)). Those grades say what libraries should implement, not what you should use. Key size rules from the same RFC: for HMAC, "A key of the same size as the hash output (for instance, 256 bits for "HS256") or larger MUST be used" (§3.2), and for RSA, "A key of size 2048 bits or larger MUST be used" (§3.3, §3.5). RFC 8725 adds that "human-memorizable passwords MUST NOT be directly used as the key to a keyed-MAC algorithm such as "HS256"" ([RFC 8725 §3.5](https://www.rfc-editor.org/rfc/rfc8725#section-3.5)).

## The algorithms

| Name | What it is |
|---|---|
| `HS256` | HMAC with SHA-256 and a shared secret |
| `RS256` | RSA signature with the old PKCS#1 v1.5 padding, SHA-256. The most widely deployed JWT algorithm |
| `PS256` | RSA with the newer PSS padding, SHA-256. Same keys as `RS256`, a more robust padding scheme, randomised signatures |
| `ES256` | ECDSA (Elliptic Curve Digital Signature Algorithm) on the P-256 curve with SHA-256: small keys and signatures. Needs a good random number (or RFC 6979 deterministic nonces) for every signature |
| `EdDSA` | Edwards-curve signatures, usually Ed25519 ([RFC 8037](https://www.rfc-editor.org/rfc/rfc8037)): small, fast, and "Signing and non-batch signature verification are deterministic operations and do not need random numbers of any kind" |

The draft revision of the JWT best current practice warns about ECDSA's randomness: "If even just a few bits of the random value are predictable across multiple messages, then the security of the signature scheme may be compromised. In the worst case, the private key may be recoverable by an attacker", and recommends that "JWT libraries SHOULD implement ECDSA using the deterministic approach defined in [RFC6979]". It also notes that RFC 9864 "defines fully-specified JOSE algorithm identifiers and deprecates polymorphic identifiers such as "EdDSA". New deployments SHOULD prefer fully-specified algorithm identifiers (for example, "Ed25519" rather than "EdDSA")" ([draft-ietf-oauth-rfc8725bis-10](https://datatracker.ietf.org/doc/draft-ietf-oauth-rfc8725bis/), 21 August 2026, §3.2).

> [!question] Verify against current documentation
> Support for the fully-specified identifiers (`Ed25519`, `Ed448`) in JWT libraries, and in Ory, is still arriving. Check what your issuer emits and your verifiers accept before switching.

## Seeing it: the algorithms measured

The program below signs the same JWT signing input with each algorithm using only Go's standard library, verifies it, checks whether two signatures of the same input are identical (deterministic), and takes the median of 201 sign and verify operations.

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"fmt"
	"math/big"
	"slices"
	"time"
)

type alg struct {
	name, family, verifyKey string
	sign                    func([]byte) []byte
	verify                  func([]byte, []byte) bool
}

func median(f func(), n int) time.Duration {
	d := make([]time.Duration, n)
	for i := range d {
		t := time.Now()
		f()
		d[i] = time.Since(t)
	}
	slices.Sort(d)
	return d[n/2]
}

func main() {
	msg := []byte("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhc2hhIn0")
	digest := sha256.Sum256(msg)

	hkey := make([]byte, 32)
	rand.Read(hkey)
	r2048, _ := rsa.GenerateKey(rand.Reader, 2048)
	r4096, _ := rsa.GenerateKey(rand.Reader, 4096)
	ec, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	edPub, edPriv, _ := ed25519.GenerateKey(rand.Reader)
	pss := &rsa.PSSOptions{SaltLength: rsa.PSSSaltLengthEqualsHash}

	rs := func(k *rsa.PrivateKey) (func([]byte) []byte, func([]byte, []byte) bool) {
		return func(m []byte) []byte { s, _ := rsa.SignPKCS1v15(rand.Reader, k, crypto.SHA256, digest[:]); return s },
			func(m, s []byte) bool { return rsa.VerifyPKCS1v15(&k.PublicKey, crypto.SHA256, digest[:], s) == nil }
	}
	rs2048s, rs2048v := rs(r2048)
	rs4096s, rs4096v := rs(r4096)
	algs := []alg{
		{"HS256", "HMAC, shared secret", "the same 32-byte secret",
			func(m []byte) []byte { h := hmac.New(sha256.New, hkey); h.Write(m); return h.Sum(nil) },
			func(m, s []byte) bool { h := hmac.New(sha256.New, hkey); h.Write(m); return hmac.Equal(h.Sum(nil), s) }},
		{"RS256 (2048)", "RSA PKCS#1 v1.5", "256-byte modulus", rs2048s, rs2048v},
		{"RS256 (4096)", "RSA PKCS#1 v1.5", "512-byte modulus", rs4096s, rs4096v},
		{"PS256 (2048)", "RSA-PSS", "256-byte modulus",
			func(m []byte) []byte {
				s, _ := rsa.SignPSS(rand.Reader, r2048, crypto.SHA256, digest[:], pss)
				return s
			},
			func(m, s []byte) bool {
				return rsa.VerifyPSS(&r2048.PublicKey, crypto.SHA256, digest[:], s, pss) == nil
			}},
		{"ES256", "ECDSA P-256", "64-byte point",
			func(m []byte) []byte {
				r, s, _ := ecdsa.Sign(rand.Reader, ec, digest[:])
				return append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...)
			},
			func(m, s []byte) bool {
				return len(s) == 64 && verifyRaw(&ec.PublicKey, digest[:], s)
			}},
		{"EdDSA (Ed25519)", "Edwards curve", "32-byte public key",
			func(m []byte) []byte { return ed25519.Sign(edPriv, m) },
			func(m, s []byte) bool { return ed25519.Verify(edPub, m, s) }},
	}
	fmt.Printf("%-16s %-20s %-24s %-10s %-13s %-10s %s\n", "alg", "family", "verifier needs", "sig bytes", "deterministic", "sign", "verify")
	for _, a := range algs {
		s1, s2 := a.sign(msg), a.sign(msg)
		if !a.verify(msg, s1) {
			panic(a.name)
		}
		det := "yes"
		if string(s1) != string(s2) {
			det = "no"
		}
		sign := median(func() { a.sign(msg) }, 201)
		ver := median(func() { a.verify(msg, s1) }, 201)
		fmt.Printf("%-16s %-20s %-24s %-10d %-13s %-10s %s\n", a.name, a.family, a.verifyKey, len(s1), det, round(sign), round(ver))
	}
}

func round(d time.Duration) string {
	if d < time.Microsecond {
		return fmt.Sprintf("%dns", d.Nanoseconds())
	}
	return fmt.Sprintf("%.0fµs", float64(d.Nanoseconds())/1000)
}

func verifyRaw(pub *ecdsa.PublicKey, digest, sig []byte) bool {
	r := new(big.Int).SetBytes(sig[:32])
	s := new(big.Int).SetBytes(sig[32:])
	return ecdsa.Verify(pub, digest, r, s)
}
```

Output (Go 1.27.4 on an AMD Ryzen 7 7445HS, captured 2026-11-29; timings vary between runs and machines, sizes and determinism do not):

```text
alg              family               verifier needs           sig bytes  deterministic sign       verify
HS256            HMAC, shared secret  the same 32-byte secret  32         yes           320ns      371ns
RS256 (2048)     RSA PKCS#1 v1.5      256-byte modulus         256        yes           744µs      22µs
RS256 (4096)     RSA PKCS#1 v1.5      512-byte modulus         512        yes           4538µs     158µs
PS256 (2048)     RSA-PSS              256-byte modulus         256        no            747µs      23µs
ES256            ECDSA P-256          64-byte point            64         no            23µs       54µs
EdDSA (Ed25519)  Edwards curve        32-byte public key       64         yes           17µs       38µs
```

What the numbers say:

- **Signature size** goes straight into every token and every request header: 512 bytes for `RS256` with a 4096-bit key (Hydra's default size, [[11 - JWT Anatomy]]), 256 for 2048-bit RSA, 64 for `ES256` and `EdDSA`, 32 for `HS256`.
- **RSA is slow to sign and fast to verify.** A 4096-bit `RS256` signature took milliseconds, about six times longer than 2048-bit, while verification stayed far below a millisecond. For an issuer that signs a token per login that rarely matters; for a gateway minting tokens per request it can.
- **ECDSA and EdDSA sign fast** (tens of microseconds) but verify about twice as slowly as 2048-bit RSA; all of them verify in well under a millisecond.
- **Determinism:** `PS256` and Go's `ES256` produced different signatures each time (randomised); `RS256`, `HS256` and `EdDSA` did not. Two different signatures for the same token are both valid; do not compare signatures as strings.

**Choosing:** `RS256` for the broadest compatibility (some libraries and older software support nothing else), `ES256` or `EdDSA` for small tokens and fast signing where every verifier supports them, `PS256` if you are on RSA and your verifiers support it. `HS256` only when the signer and the verifier are the same service.

## JWK and JWKS

A **JSON Web Key** (JWK, [RFC 7517](https://www.rfc-editor.org/rfc/rfc7517)) is a key written as JSON. A public RSA key looks like `{"kty":"RSA","kid":"…","alg":"RS256","use":"sig","n":"…","e":"AQAB"}`: `kty` is the key type, `n` and `e` the modulus and exponent, `alg` the one algorithm this key is for, `use: sig` marks it as a signing key, and `kid` is its identifier. EC keys carry `crv`, `x` and `y`; Ed25519 keys `kty: OKP`, `crv: Ed25519` and `x`.

A **JWK Set** (JWKS) is `{"keys":[…]}`. Issuers publish theirs at a well-known URL, found through discovery (`jwks_uri` in `/.well-known/openid-configuration`). RFC 7517 says that by default "the order of the JWK values within the array does not imply an order of preference among them" (§5.1).

**`kid`** is how a verifier picks the right key from the set: "The "kid" (key ID) parameter is used to match a specific key. This is used, for instance, to choose among a set of keys within a JWK Set during key rollover … When "kid" values are used within a JWK Set, different keys within the JWK Set SHOULD use distinct "kid" values" (§4.5). The token's header carries the `kid` of the key that signed it; the verifier looks that `kid` up in the issuer's JWKS, which it fetched from a URL it was *configured* with. The header's `kid` must only select among keys the verifier already trusts, never point to a new source of keys ([[13 - JWT Validation and Attacks]]).

RFC 8725 §3.1 ties keys to algorithms: "each key MUST be used with exactly one algorithm, and this MUST be checked when the cryptographic operation is performed." A verifier that lets the token's `alg` choose how to use a key is the root of the classic key-confusion attack.

## Rotation without downtime

Keys must change: on a schedule, when someone with access leaves, when a key may have leaked. A safe rotation has four phases:

1. **Publish** the new public key in the JWKS, alongside the old one, *before* signing with it.
2. **Wait** until every verifier has refreshed its cached JWKS.
3. **Switch** signing to the new key.
4. **Retire** the old public key only after every token it signed has expired (the longest token lifetime plus clock-skew margin).

Verifiers must cache the JWKS (fetching it per request is slow and turns the issuer into a single point of failure) and **refetch it when they meet an unknown `kid`**, with a rate limit so that tokens with random `kid` values cannot make them hammer the issuer.

## Seeing it: rotating Hydra's access-token key

The Go program below drives a Hydra configured for JWT access tokens through a rotation, with three verifiers that cache the JWKS:

- **A** downloads the JWKS once and never again.
- **B** refetches the JWKS when a token has an unknown `kid`.
- **C** starts fresh after the old key is deleted, with B's refetch rule.

Steps: issue T1; create a new key in Hydra's `hydra.jwt.access-token` set through the admin API (`POST /admin/keys/{set}`); issue T2; delete the old key (`DELETE /admin/keys/{set}/{kid}`).

`main.go` (Go 1.27.4, `github.com/go-jose/go-jose/v4` v4.1.3):

```go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/go-jose/go-jose/v4"
)

const (
	pub   = "http://127.0.0.1:9443"
	admin = "http://127.0.0.1:9444"
	set   = "hydra.jwt.access-token"
)

type verifier struct {
	name    string
	refetch bool
	keys    jose.JSONWebKeySet
	fetches int
}

func (v *verifier) load() {
	resp, err := http.Get(pub + "/.well-known/jwks.json")
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	json.NewDecoder(resp.Body).Decode(&v.keys)
	v.fetches++
}

func (v *verifier) verify(token string) string {
	jws, err := jose.ParseSigned(token, []jose.SignatureAlgorithm{jose.RS256})
	if err != nil {
		return "reject: " + err.Error()
	}
	kid := jws.Signatures[0].Header.KeyID
	keys := v.keys.Key(kid)
	if len(keys) == 0 && v.refetch {
		v.load()
		keys = v.keys.Key(kid)
	}
	if len(keys) == 0 {
		return "reject: unknown kid " + short(kid)
	}
	if _, err := jws.Verify(keys[0].Public()); err != nil {
		return "reject: " + err.Error()
	}
	return "accept (kid " + short(kid) + ")"
}

func short(kid string) string {
	if len(kid) > 12 {
		return kid[:12]
	}
	return kid
}

func call(method, u string, body any) []byte {
	var r io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, u, r)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		log.Fatalf("%s %s: %d %s", method, u, resp.StatusCode, out)
	}
	return out
}

func token(id, secret string) string {
	req, _ := http.NewRequest("POST", pub+"/oauth2/token", strings.NewReader(url.Values{"grant_type": {"client_credentials"}}.Encode()))
	req.SetBasicAuth(id, secret)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	var t struct {
		AccessToken string `json:"access_token"`
	}
	json.NewDecoder(resp.Body).Decode(&t)
	return t.AccessToken
}

func jwks() string {
	resp, err := http.Get(pub + "/.well-known/jwks.json")
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	var s jose.JSONWebKeySet
	json.NewDecoder(resp.Body).Decode(&s)
	var kids []string
	for _, k := range s.Keys {
		kids = append(kids, short(k.KeyID))
	}
	return fmt.Sprintf("[%s] Cache-Control=%q", strings.Join(kids, " "), resp.Header.Get("Cache-Control"))
}

func report(vs []*verifier, tokens map[string]string, order []string) {
	for _, v := range vs {
		for _, name := range order {
			fmt.Printf("  %-28s %-3s -> %s\n", v.name, name, v.verify(tokens[name]))
		}
	}
}

func main() {
	var c struct {
		ID     string `json:"client_id"`
		Secret string `json:"client_secret"`
	}
	json.Unmarshal(call("POST", admin+"/admin/clients", map[string]any{"grant_types": []string{"client_credentials"},
		"token_endpoint_auth_method": "client_secret_basic"}), &c)

	tokens := map[string]string{"T1": token(c.ID, c.Secret)}
	fmt.Println("== 1. Hydra issues T1; two verifiers download the JWKS")
	fmt.Println("  JWKS:", jwks())
	never := &verifier{name: "verifier A (never refetch)"}
	onMiss := &verifier{name: "verifier B (refetch on miss)", refetch: true}
	never.load()
	onMiss.load()
	report([]*verifier{never, onMiss}, tokens, []string{"T1"})

	var old jose.JSONWebKeySet
	json.Unmarshal(call("GET", admin+"/admin/keys/"+set, nil), &old)
	oldKid := old.Keys[0].KeyID

	fmt.Println("\n== 2. Rotate: create a new key in", set)
	call("POST", admin+"/admin/keys/"+set, map[string]string{"alg": "RS256", "use": "sig", "kid": "key2-rotated"})
	time.Sleep(200 * time.Millisecond)
	tokens["T2"] = token(c.ID, c.Secret)
	fmt.Println("  JWKS:", jwks())
	report([]*verifier{never, onMiss}, tokens, []string{"T1", "T2"})

	fmt.Println("\n== 3. Delete the old key from Hydra")
	call("DELETE", admin+"/admin/keys/"+set+"/"+oldKid, nil)
	fmt.Println("  JWKS:", jwks())
	fresh := &verifier{name: "verifier C (fresh start)", refetch: true}
	fresh.load()
	report([]*verifier{onMiss, fresh}, tokens, []string{"T1", "T2"})
	fmt.Printf("\n  JWKS downloads: A=%d B=%d C=%d\n", never.fetches, onMiss.fetches, fresh.fetches)
}
```

`hydra.yml`:

```yaml
dsn: memory
serve:
  public:
    port: 9443
    host: 127.0.0.1
  admin:
    port: 9444
    host: 127.0.0.1
urls:
  self:
    issuer: http://127.0.0.1:9443/
strategies:
  access_token: jwt
secrets:
  system:
    - this-is-a-demo-secret-of-32-chars
```

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
GOPROXY=off go build -o rotate . || exit 1
${ORY_BIN:-../../bin}/hydra serve all --dev -c hydra.yml > hydra.log 2>&1 &
HPID=$!
for i in $(seq 1 40); do curl -sf http://127.0.0.1:9443/health/ready >/dev/null && break; sleep 0.5; done
./rotate
kill $HPID; wait $HPID 2>/dev/null
```

Output (Hydra v26.2.0 built from source, captured 2026-11-29; two runs produced identical output apart from the random key IDs; key IDs are shortened to 12 characters):

```text
== 1. Hydra issues T1; two verifiers download the JWKS
  JWKS: [fffa7bc7-7ea 54a00bd0-035] Cache-Control="private, no-cache, no-store, must-revalidate"
  verifier A (never refetch)   T1  -> accept (kid 54a00bd0-035)
  verifier B (refetch on miss) T1  -> accept (kid 54a00bd0-035)

== 2. Rotate: create a new key in hydra.jwt.access-token
  JWKS: [fffa7bc7-7ea key2-rotated 54a00bd0-035] Cache-Control="private, no-cache, no-store, must-revalidate"
  verifier A (never refetch)   T1  -> accept (kid 54a00bd0-035)
  verifier A (never refetch)   T2  -> reject: unknown kid key2-rotated
  verifier B (refetch on miss) T1  -> accept (kid 54a00bd0-035)
  verifier B (refetch on miss) T2  -> accept (kid key2-rotated)

== 3. Delete the old key from Hydra
  JWKS: [fffa7bc7-7ea key2-rotated] Cache-Control="private, no-cache, no-store, must-revalidate"
  verifier B (refetch on miss) T1  -> accept (kid 54a00bd0-035)
  verifier B (refetch on miss) T2  -> accept (kid key2-rotated)
  verifier C (fresh start)     T1  -> reject: unknown kid 54a00bd0-035
  verifier C (fresh start)     T2  -> accept (kid key2-rotated)

  JWKS downloads: A=1 B=2 C=2
```

### Reading the output

- **The JWKS has two keys from the start**: one for ID tokens and one for access tokens. Hydra publishes both sets at `/.well-known/jwks.json`.
- **Hydra signed T2 with the new key immediately.** Hydra reads key sets newest first (`ORDER BY created_at DESC` in `persistence/sql/persister_jwk.go`) and signs with the first private key (`FindPrivateKey` in `jwk/helper.go`). Creating a key in Hydra therefore performs phases 1 and 3 at once, with no waiting period in between.
- **Verifier A broke** (`reject: unknown kid key2-rotated`): any verifier that cached the JWKS without refetching on a miss rejects every new token until it restarts. This is the classic rotation outage.
- **Verifier B kept working**: it saw an unknown `kid`, refetched once, and accepted T2. This is the behaviour to require of every verifier, and it is what makes Hydra's "sign immediately" behaviour survivable.
- **After the old key was deleted, B still accepted T1**, because it had the old key cached and never needed to refetch. Fresh verifier C rejected T1. Removing a key from the JWKS does not stop verifiers with cached copies from accepting tokens it signed. If you are rotating because a key leaked, deleting it from Hydra is not enough: verifiers must also refresh on a schedule (or be told to), and tokens signed with the leaked key must be short-lived.
- **`Cache-Control: private, no-cache, no-store, must-revalidate`**: Hydra asks HTTP caches not to store its JWKS. JWT libraries usually cache keys themselves regardless, with their own lifetime, so check what yours does.

## What each party trusts

| Party | Trusts |
|---|---|
| Issuer | That its private keys stay private (file permissions, database encryption, or a hardware security module) |
| Verifier | The JWKS URL it was configured with, the TLS certificate of that URL, and its own allow-list of algorithms |
| Token | Nothing; its header only *names* a key and algorithm, and the verifier decides whether to accept them |

## How it looks in Ory

- **Key sets.** Hydra stores keys in named sets: `hydra.openid.id-token` for ID tokens and `hydra.jwt.access-token` for JWT access tokens (`x/const.go`). If a set is empty when needed, Hydra generates a key (`GetOrGenerateKeys`, `jwk/helper.go`), `RS256` with 4096 bits by default (`jwk/generate.go`). Its key generator also supports `ES256`, `ES384`, `ES512`, `EdDSA` and `PS*` (`oryx/josex/generate.go`).
- **Admin API.** `GET`, `POST`, `PUT` and `DELETE` on `/admin/keys/{set}` and `/admin/keys/{set}/{kid}` (`jwk/handler.go`). Creating a key makes it the signing key at once.
- **Publication.** `/.well-known/jwks.json` always publishes the public halves of the ID-token and access-token sets (added in code by `WellKnownKeys`, `driver/config/provider.go`), plus any extra sets listed in `webfinger.jwks.broadcast_keys`. To pre-publish a key before signing with it, put it in a separate set listed in `broadcast_keys`, wait for verifiers to refresh, then move it into the signing set.
- **Private key storage.** Private keys are stored in Hydra's database encrypted with AES-GCM under `secrets.system` (`aead.NewAESGCM` in `persistence/sql/persister_jwk.go`); Hydra can also use a hardware security module (the `hsm/` package). Rotating `secrets.system` is a separate procedure from rotating signing keys.
- **Kratos.** Kratos's session tokenizer signs JWTs with keys from a `jwks_url` per template (`session.whoami.tokenizer.templates`), which you generate and rotate yourself.

> [!danger] Production-critical
> Every service that verifies Hydra tokens must refetch the JWKS on an unknown `kid`, because Hydra starts signing with a new key the moment it is created. Test this before your first rotation, not during it.

## In the homelab

The capstone runs Hydra on Postgres (every database option in [[03 - Capstone Identity Schema and Data Model]] uses CloudNativePG), so its keys live in the database, encrypted with `secrets.system` from a Kubernetes secret. Plan rotation early: a documented procedure (create a key in a broadcast-only set, wait for a day, move it to the signing set, delete the old key after the longest token lifetime), and a check that every verifier, your own services and any tool configured to validate Hydra's tokens, refetches the JWKS on an unknown `kid`. Never use `HS256` between Hydra and the homelab tools: the shared secret would let any compromised tool mint tokens for all the others.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every service rejects new tokens right after rotation | Verifiers cache the JWKS and do not refetch on unknown `kid` |
| Old tokens still accepted after a key was "removed" | Verifiers have the old key cached |
| A service can mint tokens accepted by other services | `HS256` with a secret shared among them |
| `kid` not found although the key is in the JWKS | The verifier fetches a different URL (wrong issuer, wrong environment) or caches too long |
| Issuer load spikes with random `kid` values | Refetch-on-miss without rate limiting |
| Tokens rejected by one library, accepted by another | Algorithm allow-lists differ (for example `EdDSA` unsupported) |

## Debugging

- Decode the token's header and note `alg` and `kid`; fetch the JWKS (`curl -s https://auth.example.com/.well-known/jwks.json`) and confirm a key with that `kid` and `alg` exists.
- Check discovery: `jwks_uri` in `/.well-known/openid-configuration` must be the URL your verifier uses.
- Check the verifier's cache lifetime and refetch rule; restarting it "fixes" rotation problems, which is a strong hint.
- In Hydra, list keys with `GET /admin/keys/hydra.jwt.access-token` on the admin port.

## When to use which

| Situation | Choice |
|---|---|
| Authorization server issuing tokens for many APIs | Asymmetric: `RS256` for compatibility, `ES256` or `EdDSA` for size and speed |
| A service signing data only it will read back | `HS256` with a random 256-bit key |
| Hardware-backed keys (a hardware security module, HSM, or a cloud key management service, KMS) | Whatever the hardware supports; often `RS256`/`PS256` or `ES256` |
| New deployment with modern verifiers only | `EdDSA` (or fully-specified `Ed25519` where supported) |

## Key takeaways

- With `HS256`, every verifier can forge tokens. Use asymmetric algorithms whenever issuer and verifier differ.
- `RS256` is the most compatible; `ES256` and `EdDSA` give 64-byte signatures and fast signing; 4096-bit `RS256` gives 512-byte signatures and slow signing.
- A JWKS publishes public keys; `kid` selects among keys the verifier already trusts; each key is tied to one algorithm.
- Rotation: publish, wait, switch, retire. Verifiers cache and refetch on unknown `kid`, with rate limiting.
- Hydra signs with a new key the moment it is created, publishes ID-token and access-token keys together, and asks HTTP caches not to store its JWKS.
- Deleting a key does not stop verifiers that cached it. Short token lifetimes and periodic refresh limit the damage of a leaked key.

## Common misconceptions

- **"`HS256` is less secure than `RS256`."** The cryptography is fine; the problem is that every verifier holds a key that can sign.
- **"Bigger RSA keys are always better."** They make every token larger and signing slower; 2048 bits meets the RFC minimum, and EC keys give comparable security far smaller.
- **"The JWKS order tells you which key is current."** RFC 7517 says order implies no preference by default; use `kid`.
- **"Removing a key from the JWKS revokes it."** Only for verifiers that refetch.
- **"A token's `jku` or embedded `jwk` header tells me where to get the key."** Never: keys come only from configuration ([[13 - JWT Validation and Attacks]]).

## Self-check questions

1. Why must an OAuth authorization server not sign access tokens with `HS256` for many APIs?
2. In the algorithm demo, which algorithms produced different signatures for the same input, and why is that not a problem?
3. What is `kid` for, and what must a verifier never let it do?
4. List the four phases of a safe key rotation.
5. In the rotation demo, why did verifier A reject T2, and why did verifier B still accept T1 after the old key was deleted?
6. How would you pre-publish a new key in Hydra before it signs anything?

> [!success]- Answers
> 1. Every API would hold the shared secret needed to verify, and that same secret can sign. Compromising one API would let the attacker mint tokens for any user accepted by every API.
> 2. `PS256` and `ES256`. Their signatures include randomness; any of the many valid signatures verifies with the public key. Verifiers verify, they do not compare signatures.
> 3. It selects which key, among those in the issuer's JWKS that the verifier fetched from its configured URL, verifies the token. It must never cause the verifier to fetch keys from a new location or trust a key it did not already have.
> 4. Publish the new public key; wait for verifiers to refresh; switch signing to the new key; retire the old key after all tokens it signed have expired.
> 5. A cached the JWKS once and never refetched, so T2's new `kid` was unknown to it. B had the old key in its cache from the start; T1's `kid` was known, so B never needed to refetch and never learned the key had been removed.
> 6. Create the key in a separate set that is listed in `webfinger.jwks.broadcast_keys` (so it is published but not used for signing), wait for verifiers to refresh, then create or move the key into `hydra.jwt.access-token` or `hydra.openid.id-token`.

## Exercises

1. Add verifier D to the rotation demo that refreshes its JWKS every 5 seconds regardless, and show it rejects T1 shortly after the old key is deleted.
2. Add a rate limit to verifier B's refetch (at most once per 10 seconds) and send it 100 tokens with random `kid` values. Count JWKS downloads with and without the limit.
3. Create an `ES256` key in `hydra.jwt.access-token` instead of `RS256`, issue a token, and compare its length with an `RS256` token.
4. In [[Lab 06 - Decoding and Validating Tokens]], write down where each verifier in your lab gets its keys and how long it caches them.

## What changed in your mental model?

Before: the algorithm is a library default, and keys are configured once. After: the algorithm decides who can forge tokens, so issuer-to-many-verifier systems use asymmetric keys. Keys are a living set, published as a JWKS and selected by `kid` among keys the verifier already trusts. Rotation is a protocol with a waiting period, and Hydra skips the wait unless you pre-publish, so verifiers must refetch on unknown `kid`. Removing a key is not instant revocation.

## Can you explain this to a teammate?

A teammate plans to rotate Hydra's signing key at 2 a.m. "by creating a new key and deleting the old one". Using the three steps of the rotation demo, explain in two minutes what will break and in what order, and give them a safer procedure.

## Red-team this design

> All internal services verify JWTs from the identity service with `HS256` and a secret in a shared configuration repository. The JWKS for external partners is cached by each partner for 30 days. Keys are rotated yearly by replacing the key in place, keeping the same `kid`. Verifiers accept whatever `alg` the token header names.

What can go wrong?

> [!success]- Discussion
> - **Shared `HS256` secret in a repository:** anyone with repository access, and any compromised service, can mint tokens for any user. Use asymmetric keys.
> - **30-day partner caches:** a rotation breaks partners for up to 30 days (unless they refetch on unknown `kid`), and a leaked key stays trusted by them for 30 days after removal.
> - **Same `kid` for a new key:** caches that hold the old key under that `kid` reject new tokens with signature errors, and never refetch because the `kid` is "known".
> - **Yearly rotation:** a leaked key may go unnoticed for a year; rotate more often and automate it.
> - **`alg` taken from the header:** enables `alg: none` and key-confusion attacks; each key must be tied to one algorithm, enforced by the verifier ([[13 - JWT Validation and Attacks]]).

## Common interview and system-design question

*"How do you manage and rotate token signing keys for an identity provider?"* A strong answer chooses asymmetric algorithms (explaining why `HS256` is wrong for many verifiers), publishes public keys as a JWKS discoverable via `jwks_uri`, uses distinct `kid` values, and describes rotation as publish, wait, switch and retire, with verifiers caching and refetching on unknown `kid` under a rate limit. It covers emergency rotation (short token lifetimes, forcing verifier refresh), private-key protection (HSM or KMS), and monitoring. Strong candidates mention that `kid` selects only among pre-trusted keys, and that each key is bound to one algorithm.

## What to build next

Do exercise 2, then read [[13 - JWT Validation and Attacks]], which assembles everything from the last three chapters into the full validation checklist and shows each attack that a missing check allows.

**Next:** [[13 - JWT Validation and Attacks]]
