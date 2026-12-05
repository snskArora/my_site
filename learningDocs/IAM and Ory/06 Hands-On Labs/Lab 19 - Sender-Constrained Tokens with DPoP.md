#iam-ory #labs #hydra

# Lab 19 - Sender-constrained tokens with DPoP

> [!abstract] What you will learn
> - How DPoP (Demonstrating Proof of Possession, RFC 9449) binds an access token, a refresh token and an authorization code to a key the client holds, built from scratch in Go so every check is visible.
> - Why a stolen bearer token works for anyone, and how each way Mallory tries to use a stolen DPoP-bound token fails: as a bearer token, with her own key, by replaying a captured request, on another URL, with an old proof.
> - How server nonces work at the authorization server and the resource server, why they stop pre-generated proofs, and how stateless nonces let several server instances share them.
> - What the `jti` replay cache must remember, for how long, and why a cache that is not shared between instances lets a replay through.
> - That Ory Hydra v26.2.0 ignores a DPoP header and issues a plain bearer token, and what that means for your design.
> - How to read and debug DPoP errors: `use_dpop_nonce`, `invalid_dpop_proof` and `invalid_token` with their `WWW-Authenticate` challenges.

## Objective

Asha uses a command-line tool, `cli`, a public client of `auth.example.com`. Her access tokens and refresh tokens sit in a file on her laptop and pass through proxies and logs. Mallory has found tokens in such logs before. In this lab you make those tokens useless to anyone who does not hold the private key that Asha's client generated, and you watch every attempt Mallory makes fail for a specific, named reason.

Hydra v26.2.0, the authorization server of this book, does not implement DPoP ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]). So this lab builds a small authorization server and resource server that do, following RFC 9449 section by section, and then shows Hydra receiving the same proof. The toy servers extend the demo of the chapter (`demos/03-protocols/04-04-dpop-mtls/`) with server nonces, refresh-token and authorization-code binding, a bounded replay cache and multiple resource-server instances.

> [!warning] Toy code
> The authorization server logs Asha in automatically, keeps codes, refresh tokens and replay caches in memory, signs access tokens with a key that the resource server reads from the same process, accepts only ES256, and runs over plain HTTP on `127.0.0.1`. DPoP does not replace TLS: in production every hop is HTTPS, and proofs, tokens and nonces are as sensitive as any credential. Use a maintained library or an authorization server that implements RFC 9449 for anything real.

## Prerequisites

- [[Lab 00 - Environment Setup]]: Go 1.27, curl, and the Hydra v26.2.0 binary from `demos/build-ory.sh` (or `ORY_BIN` pointing at one). No containers, no Kubernetes.
- Reading: [[04 - Sender-Constrained Tokens - DPoP and mTLS]] for the concepts, [[05 - Refresh Tokens and Rotation]] for refresh tokens, and [[03 - Authorization Code Flow with PKCE]] for the flow this lab binds.
- Ports 24210 to 24215 free on `127.0.0.1`. Port 24219 is only used as a redirect URI string; nothing listens on it.

All files are in `demos/06-labs/lab-19-dpop/`.

## Architecture

```mermaid
flowchart LR
    subgraph Laptop["Asha's laptop"]
        CLI["cli (public client): DPoP private key, never leaves, tokens in a file"]
    end
    AS["Toy authorization server 127.0.0.1:24210: /authorize, /token, metadata. AS nonce, period 30 s"]
    subgraph RS["Resource server for http://127.0.0.1:24211 (api.example.com)"]
        A["instance A :24211, replay cache 1"]
        B["instance B :24212, its own replay cache"]
        C["instance C :24215, shares cache 1"]
    end
    M["Mallory: has copies of tokens and captured requests, not the key"]
    H["Hydra v26.2.0 :24213 / :24214"]
    CLI -->|"authorize with dpop_jkt, token request with DPoP proof"| AS
    AS -->|"token_type DPoP, access token with cnf.jkt, bound refresh token"| CLI
    CLI -->|"Authorization DPoP token + DPoP proof (ath, nonce)"| A
    M -.->|"stolen token, replays, own key"| A
    M -.->|"replay"| B
    M -.->|"replay"| C
    CLI -->|"same proof, part 2"| H
```

Three things are bound to Asha's key, each by a different mechanism:

| What | Bound how | Checked where | RFC 9449 |
|---|---|---|---|
| Authorization code | `dpop_jkt` (the key's thumbprint) in the authorization request | Token endpoint compares it with the proof key | §10 |
| Access token | `cnf.jkt` claim inside the token | Resource server compares it with the proof key on every request | §6.1, §7.1 |
| Refresh token | Stored with the key's thumbprint at the authorization server | Token endpoint on every refresh (public clients only) | §5 |

The resource server is three instances behind one public URL: a client cannot tell them apart, and the proof's `htu` names the public URL. Instances share the nonce secret. Instance B has its own replay cache; C shares A's. That difference is the point of step 8.

The flow, with both nonce round trips:

```mermaid
sequenceDiagram
    participant C as cli (Asha)
    participant AS as Authorization server
    participant RS as Resource server
    C->>AS: GET /authorize ... code_challenge, dpop_jkt=thumbprint(pub)
    AS-->>C: 303 redirect_uri?code=...
    C->>AS: POST /token + DPoP proof (no nonce)
    AS-->>C: 400 use_dpop_nonce, DPoP-Nonce n1
    C->>AS: POST /token + DPoP proof (nonce n1)
    AS-->>C: 200 token_type DPoP, access token with cnf.jkt, refresh token, DPoP-Nonce
    C->>RS: GET /accounts, Authorization DPoP at, DPoP proof (ath, no nonce)
    RS-->>C: 401 WWW-Authenticate DPoP error use_dpop_nonce, DPoP-Nonce r1
    C->>RS: GET /accounts, DPoP proof (ath, nonce r1)
    RS-->>C: 200, DPoP-Nonce for the next request
```

### Design decisions

| Decision | Choice here | Alternative | Why |
|---|---|---|---|
| Proof algorithm | ES256 only | Any asymmetric JWS algorithm | RFC 9449 §4.3 check 5 lets local policy restrict algorithms; one algorithm is one code path |
| Proof age window | 60 s, plus 5 s for clocks ahead | Minutes | §11.1: "preferably only for a relatively brief period on the order of seconds or minutes" |
| Replay cache | Hash of `jti` and `htu`, kept 65 s | Keep every `jti` forever | A proof older than the window fails the `iat` check, so the cache only needs the window; hashing bounds memory per entry (§11.1) |
| Nonces | Required at both servers; stateless `<time slot>.<HMAC>`, current and previous slot accepted; AS period 30 s, RS period 10 s (short so step 7 fits in a lab run) | A random nonce stored per client | Stateless nonces need no shared store between instances, are unpredictable without the secret (§8: "Nonce values MUST be unpredictable"), and carry the server's time, so a proof's freshness does not depend on the client's clock (§11.1) |
| Next nonce | Sent in every successful response (`DPoP-Nonce` on 200) | Only after an error | §8.2: saves a round trip; the client uses the newest nonce it has |
| Access token | ES256 JWT, `typ: at+jwt`, 5 minutes, `cnf.jkt` | Opaque token with introspection | The resource server checks the binding without calling the AS; RFC 9449 §6.2 defines `cnf` in introspection for the opaque case |
| Refresh token | Bound to the key for the public client `cli`, rotated on use | Unbound | §5: for a public client presenting a valid proof, "the refresh token MUST be bound to the respective public key" |
| Bearer fallback | The resource server still accepts unbound tokens with the Bearer scheme (the `legacy-batch` client) | DPoP only | Shows the contrast; §7.2 requires that such a server "MUST reject a DPoP-bound access token received as a bearer token" |

## Step 1: read the DPoP building blocks

`dpop.go` holds everything both servers share: ES256 signing and verification, the RFC 7638 thumbprint, proof creation, the stateless nonce source, the replay cache, and `checker.check`, which performs the checks of RFC 9449 §4.3. The numbers in its comments are the check numbers in that section.

```go
// DPoP building blocks (RFC 9449): ES256 JOSE helpers, proof creation, the proof checks of Section 4.3,
// a jti replay cache and stateless server nonces. Standard library only. Toy code: see the lab.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

var b64 = base64.RawURLEncoding

func randStr(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return b64.EncodeToString(b)
}

func pubJWK(k *ecdsa.PublicKey) map[string]any {
	return map[string]any{"kty": "EC", "crv": "P-256",
		"x": b64.EncodeToString(k.X.FillBytes(make([]byte, 32))), "y": b64.EncodeToString(k.Y.FillBytes(make([]byte, 32)))}
}

// thumbprint is the RFC 7638 JWK SHA-256 thumbprint: required members only, lexicographic order, no spaces.
func thumbprint(j map[string]any) string {
	canon := fmt.Sprintf(`{"crv":%q,"kty":%q,"x":%q,"y":%q}`, j["crv"], j["kty"], j["x"], j["y"])
	sum := sha256.Sum256([]byte(canon))
	return b64.EncodeToString(sum[:])
}

func signJWT(k *ecdsa.PrivateKey, header, payload map[string]any) string {
	h, _ := json.Marshal(header)
	p, _ := json.Marshal(payload)
	in := b64.EncodeToString(h) + "." + b64.EncodeToString(p)
	sum := sha256.Sum256([]byte(in))
	r, s, _ := ecdsa.Sign(rand.Reader, k, sum[:])
	return in + "." + b64.EncodeToString(append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...))
}

func parseJWT(jwt string) (h, p map[string]any, input string, sig []byte, err error) {
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		return nil, nil, "", nil, errors.New("not a JWS")
	}
	hb, e1 := b64.DecodeString(parts[0])
	pb, e2 := b64.DecodeString(parts[1])
	sig, e3 := b64.DecodeString(parts[2])
	if e1 != nil || e2 != nil || e3 != nil || json.Unmarshal(hb, &h) != nil || json.Unmarshal(pb, &p) != nil {
		return nil, nil, "", nil, errors.New("malformed JWT")
	}
	return h, p, parts[0] + "." + parts[1], sig, nil
}

func verifyES256(pub *ecdsa.PublicKey, input string, sig []byte) bool {
	if len(sig) != 64 {
		return false
	}
	sum := sha256.Sum256([]byte(input))
	return ecdsa.Verify(pub, sum[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
}

func keyFromJWK(j map[string]any) (*ecdsa.PublicKey, error) {
	if j == nil || j["kty"] != "EC" || j["crv"] != "P-256" {
		return nil, errors.New("jwk must be a P-256 public key")
	}
	if _, private := j["d"]; private {
		return nil, errors.New("jwk contains a private key")
	}
	x, e1 := b64.DecodeString(str(j, "x"))
	y, e2 := b64.DecodeString(str(j, "y"))
	if e1 != nil || e2 != nil {
		return nil, errors.New("bad jwk coordinates")
	}
	pub := &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(x), Y: new(big.Int).SetBytes(y)}
	if !pub.Curve.IsOnCurve(pub.X, pub.Y) {
		return nil, errors.New("jwk point not on curve")
	}
	return pub, nil
}

func str(m map[string]any, k string) string { s, _ := m[k].(string); return s }

func ath(accessToken string) string {
	sum := sha256.Sum256([]byte(accessToken))
	return b64.EncodeToString(sum[:])
}

// makeProof builds a DPoP proof JWT (RFC 9449 Section 4.2). accessToken and nonce may be empty.
func makeProof(k *ecdsa.PrivateKey, method, uri, accessToken, nonce string, iat time.Time) string {
	p := map[string]any{"jti": randStr(12), "htm": method, "htu": uri, "iat": iat.Unix()}
	if accessToken != "" {
		p["ath"] = ath(accessToken)
	}
	if nonce != "" {
		p["nonce"] = nonce
	}
	return signJWT(k, map[string]any{"typ": "dpop+jwt", "alg": "ES256", "jwk": pubJWK(&k.PublicKey)}, p)
}

// ---------- server nonces (RFC 9449 Sections 8 and 9) ----------

// nonces are stateless: "<slot>.<HMAC(secret, slot)>", where slot counts periods since the epoch.
// Every instance that shares the secret accepts the current and the previous slot, so a load-balanced
// resource server needs no shared nonce store. Unpredictable without the secret, as Section 8 requires.
type nonceSource struct {
	secret []byte
	period time.Duration
}

func (n *nonceSource) forSlot(slot int64) string {
	m := hmac.New(sha256.New, n.secret)
	fmt.Fprint(m, slot)
	return strconv.FormatInt(slot, 10) + "." + b64.EncodeToString(m.Sum(nil)[:16])
}

func (n *nonceSource) current() string { return n.forSlot(time.Now().UnixNano() / int64(n.period)) }

func (n *nonceSource) valid(v string) bool {
	slot := time.Now().UnixNano() / int64(n.period)
	return hmac.Equal([]byte(v), []byte(n.forSlot(slot))) || hmac.Equal([]byte(v), []byte(n.forSlot(slot-1)))
}

// ---------- jti replay cache (RFC 9449 Section 11.1) ----------

// replayCache remembers hash(jti + htu) for as long as a proof is acceptable (the iat window); older proofs
// fail the iat check, so older entries can be dropped. Storing a hash bounds memory per entry.
type replayCache struct {
	mu   sync.Mutex
	seen map[string]time.Time // key: SHA-256 of jti and htu, as raw bytes
	ttl  time.Duration
}

func newReplayCache(ttl time.Duration) *replayCache {
	return &replayCache{seen: map[string]time.Time{}, ttl: ttl}
}

// firstUse records the key and reports whether it was new.
func (c *replayCache) firstUse(jti, htu string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	for k, t := range c.seen {
		if now.Sub(t) > c.ttl {
			delete(c.seen, k)
		}
	}
	sum := sha256.Sum256([]byte(jti + " " + htu))
	k := string(sum[:])
	if _, dup := c.seen[k]; dup {
		return false
	}
	c.seen[k] = now
	return true
}

func (c *replayCache) size() int { c.mu.Lock(); defer c.mu.Unlock(); return len(c.seen) }

// ---------- proof checks (RFC 9449 Section 4.3) ----------

var errUseNonce = errors.New("use_dpop_nonce")

type checker struct {
	window time.Duration // how old (or how far in the future) iat may be
	nonces *nonceSource  // nil: no nonce required
	cache  *replayCache
}

// check validates the DPoP proof on r for the URI htu. With accessToken set it also checks ath.
// It returns the RFC 7638 thumbprint of the proof key, or errUseNonce, or another error.
func (c *checker) check(r *http.Request, htu, accessToken string) (string, error) {
	vals := r.Header.Values("DPoP")
	if len(vals) != 1 { // 1
		return "", errors.New("exactly one DPoP header required")
	}
	h, p, input, sig, err := parseJWT(vals[0]) // 2
	if err != nil {
		return "", err
	}
	for _, k := range []string{"jti", "htm", "htu", "iat"} { // 3
		if p[k] == nil {
			return "", fmt.Errorf("claim %s missing", k)
		}
	}
	if accessToken != "" && p["ath"] == nil {
		return "", errors.New("claim ath missing")
	}
	if h["typ"] != "dpop+jwt" { // 4
		return "", errors.New("typ is not dpop+jwt")
	}
	if h["alg"] != "ES256" { // 5: one asymmetric algorithm accepted by local policy
		return "", fmt.Errorf("alg %v not accepted", h["alg"])
	}
	j, _ := h["jwk"].(map[string]any)
	pub, err := keyFromJWK(j) // 7
	if err != nil {
		return "", err
	}
	if !verifyES256(pub, input, sig) { // 6
		return "", errors.New("signature does not verify with the jwk in the header")
	}
	if p["htm"] != r.Method { // 8
		return "", fmt.Errorf("htm %v does not match %s", p["htm"], r.Method)
	}
	if got, _, _ := strings.Cut(str(p, "htu"), "?"); got != htu { // 9: query and fragment ignored
		return "", fmt.Errorf("htu %v does not match %s", p["htu"], htu)
	}
	iat, _ := p["iat"].(float64)
	if age := time.Since(time.Unix(int64(iat), 0)); age > c.window || age < -5*time.Second { // 11
		return "", fmt.Errorf("iat is %ds from now, outside the %ds window", int(age.Seconds()), int(c.window.Seconds()))
	}
	if accessToken != "" && p["ath"] != ath(accessToken) { // 12, first half; the caller compares the key
		return "", errors.New("ath does not match the access token")
	}
	if c.nonces != nil && !c.nonces.valid(str(p, "nonce")) { // 10
		return "", errUseNonce
	}
	if !c.cache.firstUse(str(p, "jti"), htu) { // Section 11.1
		return "", errors.New("jti already used: replayed proof")
	}
	return thumbprint(j), nil
}
```

Points to notice:

- **The thumbprint** hashes only the required members of the key in a fixed order (RFC 7638), so the same key always gives the same `jkt` however the JSON was written.
- **Check order.** The section says the checks "may be performed in any order". This code checks the signature before trusting any claim, and checks the nonce and the replay cache last, so a proof that fails for another reason does not occupy a cache slot and a nonce error does not burn the proof's `jti`.
- **`ath`** is the base64url SHA-256 of the access token. It stops a proof made for one token from being used with another (step 6, D7).
- **`htu`** is compared without query or fragment, as check 9 requires; the resource server compares it with its public URL, not with whatever host header arrived.

## Step 2: read the servers

`servers.go` is the authorization server (`/authorize`, `/token`, metadata) and the resource server (`GET /accounts`, `POST /transfer`).

```go
// Toy authorization server and resource server with DPoP (RFC 9449). Toy code: see the lab.
package main

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	asURL      = "http://127.0.0.1:24210"
	rsURL      = "http://127.0.0.1:24211" // the public URL of the resource server; instance B also answers for it
	redirect   = "http://127.0.0.1:24219/cb"
	atLifetime = 5 * time.Minute
)

var asKey *ecdsa.PrivateKey // signs access tokens; the resource server knows the public half

type code struct {
	client, challenge, jkt, sub string
	exp                         time.Time
}

type refresh struct {
	client, sub, jkt string
}

type authServer struct {
	mu       sync.Mutex
	codes    map[string]code
	refresh  map[string]refresh
	checker  *checker
	nonces   *nonceSource
	clients  map[string]string // client_id -> secret ("" for a public client)
	issueLog []string
}

func newAuthServer() *authServer {
	n := &nonceSource{secret: []byte(randStr(32)), period: 30 * time.Second}
	return &authServer{codes: map[string]code{}, refresh: map[string]refresh{}, nonces: n,
		checker: &checker{window: 60 * time.Second, nonces: n, cache: newReplayCache(65 * time.Second)},
		clients: map[string]string{"cli": "", "legacy-batch": "legacy-secret"}}
}

func jsonOut(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func oauthErr(w http.ResponseWriter, status int, e, desc string) {
	jsonOut(w, status, map[string]string{"error": e, "error_description": desc})
}

func (a *authServer) issue(client, sub, jkt string) map[string]any {
	c := map[string]any{"iss": asURL, "sub": sub, "aud": rsURL, "client_id": client, "scope": "accounts",
		"iat": time.Now().Unix(), "exp": time.Now().Add(atLifetime).Unix(), "jti": randStr(12)}
	tokenType := "Bearer"
	if jkt != "" {
		c["cnf"] = map[string]any{"jkt": jkt} // RFC 9449 Section 6.1
		tokenType = "DPoP"
	}
	out := map[string]any{"access_token": signJWT(asKey, map[string]any{"alg": "ES256", "typ": "at+jwt"}, c),
		"token_type": tokenType, "expires_in": int(atLifetime.Seconds()), "scope": "accounts"}
	if a.clients[client] == "" { // public client: issue a refresh token, bound to the DPoP key if there is one
		rt := randStr(24)
		a.refresh[rt] = refresh{client, sub, jkt}
		out["refresh_token"] = rt
	}
	return out
}

func (a *authServer) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/oauth-authorization-server", func(w http.ResponseWriter, r *http.Request) {
		jsonOut(w, 200, map[string]any{"issuer": asURL, "authorization_endpoint": asURL + "/authorize",
			"token_endpoint": asURL + "/token", "dpop_signing_alg_values_supported": []string{"ES256"},
			"code_challenge_methods_supported": []string{"S256"}})
	})
	// Toy: no login page. Asha is "logged in" and consents automatically.
	mux.HandleFunc("GET /authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("client_id") != "cli" || q.Get("redirect_uri") != redirect || q.Get("code_challenge_method") != "S256" {
			http.Error(w, "bad authorization request", 400)
			return
		}
		c := randStr(16)
		a.mu.Lock()
		a.codes[c] = code{"cli", q.Get("code_challenge"), q.Get("dpop_jkt"), "asha", time.Now().Add(time.Minute)}
		a.mu.Unlock()
		http.Redirect(w, r, redirect+"?code="+c+"&state="+url.QueryEscape(q.Get("state")), http.StatusSeeOther)
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		f := r.PostForm
		client := f.Get("client_id")
		if id, secret, ok := r.BasicAuth(); ok {
			if want, known := a.clients[id]; !known || want == "" || want != secret {
				oauthErr(w, 401, "invalid_client", "client authentication failed")
				return
			}
			client = id
		} else if secret, known := a.clients[client]; !known || secret != "" {
			oauthErr(w, 401, "invalid_client", "unknown public client")
			return
		}
		jkt := ""
		if r.Header.Get("DPoP") != "" {
			var err error
			jkt, err = a.checker.check(r, asURL+"/token", "")
			if err == errUseNonce {
				w.Header().Set("DPoP-Nonce", a.nonces.current())
				oauthErr(w, 400, "use_dpop_nonce", "Authorization server requires nonce in DPoP proof")
				return
			}
			if err != nil {
				oauthErr(w, 400, "invalid_dpop_proof", err.Error())
				return
			}
		}
		a.mu.Lock()
		defer a.mu.Unlock()
		var sub string
		switch f.Get("grant_type") {
		case "authorization_code":
			c, ok := a.codes[f.Get("code")]
			delete(a.codes, f.Get("code")) // single use
			sum := sha256.Sum256([]byte(f.Get("code_verifier")))
			switch {
			case !ok || c.client != client || time.Now().After(c.exp):
				oauthErr(w, 400, "invalid_grant", "unknown, used or expired code")
				return
			case b64.EncodeToString(sum[:]) != c.challenge:
				oauthErr(w, 400, "invalid_grant", "PKCE verification failed")
				return
			case c.jkt != "" && c.jkt != jkt: // RFC 9449 Section 10
				oauthErr(w, 400, "invalid_grant", "DPoP key does not match dpop_jkt of the authorization request")
				return
			}
			sub = c.sub
		case "refresh_token":
			rt, ok := a.refresh[f.Get("refresh_token")]
			switch {
			case !ok || rt.client != client:
				oauthErr(w, 400, "invalid_grant", "unknown refresh token")
				return
			case rt.jkt != "" && rt.jkt != jkt: // RFC 9449 Section 5: bound refresh token of a public client
				oauthErr(w, 400, "invalid_grant", "refresh token is bound to a different DPoP key")
				return
			}
			delete(a.refresh, f.Get("refresh_token")) // rotation
			sub = rt.sub
		case "client_credentials":
			if a.clients[client] == "" {
				oauthErr(w, 400, "unauthorized_client", "public clients cannot use client_credentials")
				return
			}
			sub = client
		default:
			oauthErr(w, 400, "unsupported_grant_type", f.Get("grant_type"))
			return
		}
		if jkt != "" {
			w.Header().Set("DPoP-Nonce", a.nonces.current()) // Section 8.2: next nonce on success
		}
		jsonOut(w, 200, a.issue(client, sub, jkt))
	})
	return mux
}

// ---------- resource server ----------

type resourceServer struct {
	name    string
	checker *checker
}

func deny(w http.ResponseWriter, status int, challenge, why string) {
	w.Header().Set("WWW-Authenticate", challenge)
	http.Error(w, why, status)
}

func verifyAT(tok string) (map[string]any, bool) {
	h, p, in, sig, err := parseJWT(tok)
	if err != nil || h["typ"] != "at+jwt" || !verifyES256(&asKey.PublicKey, in, sig) {
		return nil, false
	}
	exp, _ := p["exp"].(float64)
	return p, p["iss"] == asURL && p["aud"] == rsURL && int64(exp) > time.Now().Unix()
}

func (s *resourceServer) handler() http.Handler {
	mux := http.NewServeMux()
	serve := func(w http.ResponseWriter, r *http.Request) {
		scheme, tok, _ := strings.Cut(r.Header.Get("Authorization"), " ")
		c, ok := verifyAT(tok)
		if !ok {
			deny(w, 401, `DPoP algs="ES256", Bearer error="invalid_token"`, "invalid or expired access token")
			return
		}
		cnf, _ := c["cnf"].(map[string]any)
		switch {
		case cnf != nil && !strings.EqualFold(scheme, "DPoP"): // RFC 9449 Section 7.2: no downgrade to Bearer
			deny(w, 401, `DPoP error="invalid_token", algs="ES256"`, "DPoP-bound token presented with scheme "+scheme)
			return
		case cnf == nil && !strings.EqualFold(scheme, "Bearer"):
			deny(w, 401, `Bearer error="invalid_token"`, "unbound token presented with scheme "+scheme)
			return
		case cnf != nil:
			jkt, err := s.checker.check(r, rsURL+r.URL.Path, tok)
			if err == errUseNonce {
				w.Header().Set("DPoP-Nonce", s.checker.nonces.current())
				deny(w, 401, `DPoP error="use_dpop_nonce", error_description="Resource server requires nonce in DPoP proof"`, "nonce required")
				return
			}
			if err != nil {
				deny(w, 401, `DPoP error="invalid_dpop_proof", algs="ES256"`, err.Error())
				return
			}
			if jkt != cnf["jkt"] { // Section 4.3 check 12, second half
				deny(w, 401, `DPoP error="invalid_token", algs="ES256"`, "proof key does not match cnf.jkt")
				return
			}
			w.Header().Set("DPoP-Nonce", s.checker.nonces.current())
		}
		fmt.Fprintf(w, "ok (%s): %s %s for %v via %v", s.name, r.Method, r.URL.Path, c["sub"], c["client_id"])
	}
	mux.HandleFunc("GET /accounts", serve)
	mux.HandleFunc("POST /transfer", serve)
	return mux
}
```

The authorization server only DPoP-binds when a proof is present. That is how RFC 9449 works: the client opts in by sending a `DPoP` header, and a client that requires binding must check that the response says `token_type: DPoP` (§5: "The client MUST discard the response in this case if this protection is deemed important"). `client.go` does exactly that.

The resource server decides by the token, not by the request: a token with `cnf` must come with the `DPoP` scheme and a valid proof for that key, whatever the client sends.

## Step 3: read the driver and the run script

`client.go` plays Asha's `cli` (a client that keeps its key and the latest nonce per server, and retries once on `use_dpop_nonce`), Mallory, and a short probe of Hydra.

```go
// Lab 19 driver: Asha's DPoP client, Mallory's attempts, and a probe of Hydra v26.2.0. Toy code: see the lab.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

var plain = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

type resp struct {
	status int
	body   string
	hdr    http.Header
}

func send(method, u, auth, dpop string, form url.Values) resp {
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	r, _ := http.NewRequest(method, u, body)
	if form != nil {
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	if dpop != "" {
		r.Header.Set("DPoP", dpop)
	}
	res, err := plain.Do(r)
	if err != nil {
		log.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return resp{res.StatusCode, strings.TrimSpace(string(b)), res.Header}
}

func (r resp) String() string {
	out := fmt.Sprintf("%d %s", r.status, r.body)
	if h := r.hdr.Get("WWW-Authenticate"); h != "" {
		out += " | WWW-Authenticate: " + h
	}
	return out
}

func (r resp) json() map[string]any {
	var m map[string]any
	json.Unmarshal([]byte(r.body), &m)
	return m
}

func short(s string) string {
	if len(s) > 14 {
		return s[:14] + "..."
	}
	return s
}

func claimsOf(jwt string) map[string]any { _, p, _, _, _ := parseJWT(jwt); return p }

func compact(v any) string { b, _ := json.Marshal(v); return string(b) }

// dpopClient keeps one key and the last nonce each server gave it, and retries once on use_dpop_nonce.
type dpopClient struct {
	name  string
	key   *ecdsa.PrivateKey
	nonce map[string]string // origin -> nonce
	last  string            // the last proof sent, so the lab can show it being stolen
}

func (c *dpopClient) call(method, u, accessToken string, form url.Values, auth string) resp {
	origin := u[:strings.Index(u[8:], "/")+8]
	for attempt := 1; ; attempt++ {
		htu, _, _ := strings.Cut(u, "?")
		c.last = makeProof(c.key, method, htu, accessToken, c.nonce[origin], time.Now())
		r := send(method, u, auth, c.last, form)
		if n := r.hdr.Get("DPoP-Nonce"); n != "" {
			c.nonce[origin] = n
		}
		isNonceErr := strings.Contains(r.body, "use_dpop_nonce") || strings.Contains(r.hdr.Get("WWW-Authenticate"), "use_dpop_nonce")
		fmt.Printf("       %s attempt %d: %s %s (proof nonce %q) -> %d", c.name, attempt, method, strings.TrimPrefix(htu, origin), nonceLabel(claimsOf(c.last)["nonce"]), r.status)
		if isNonceErr {
			fmt.Printf(" use_dpop_nonce, DPoP-Nonce: %s\n", nonceLabel(r.hdr.Get("DPoP-Nonce")))
		} else {
			fmt.Printf(", DPoP-Nonce in response: %s\n", nonceLabel(r.hdr.Get("DPoP-Nonce")))
		}
		if !isNonceErr || attempt == 2 {
			return r
		}
	}
}

func nonceLabel(v any) string {
	s, _ := v.(string)
	if s == "" {
		return "none"
	}
	slot, mac, _ := strings.Cut(s, ".")
	return slot + "." + mac[:6] + "..."
}

func row(id, label, out string) { fmt.Printf("  %-4s %-58s -> %s\n", id, label, out) }

func run(rsB, rsBShared string) {
	asha := &dpopClient{"Asha", mustKey(), map[string]string{}, ""}
	malloryKey := mustKey()

	fmt.Println("== 1. Authorization server metadata")
	md := send("GET", asURL+"/.well-known/oauth-authorization-server", "", "", nil).json()
	fmt.Printf("  dpop_signing_alg_values_supported: %s\n", compact(md["dpop_signing_alg_values_supported"]))

	fmt.Println("\n== 2. Authorization request with PKCE and dpop_jkt = thumbprint of Asha's DPoP public key")
	jkt := thumbprint(pubJWK(&asha.key.PublicKey))
	verifier := randStr(32)
	sum := sha256.Sum256([]byte(verifier))
	authz := func(state string) string {
		q := url.Values{"response_type": {"code"}, "client_id": {"cli"}, "redirect_uri": {redirect}, "state": {state},
			"code_challenge": {b64.EncodeToString(sum[:])}, "code_challenge_method": {"S256"}, "dpop_jkt": {jkt}}
		r := send("GET", asURL+"/authorize?"+q.Encode(), "", "", nil)
		loc, _ := url.Parse(r.hdr.Get("Location"))
		return loc.Query().Get("code")
	}
	fmt.Printf("  dpop_jkt=%s\n", jkt)
	code1 := authz("s1")
	fmt.Printf("  303 to %s?code=%s&state=s1\n", redirect, short(code1))

	fmt.Println("\n== 3. Token request with a DPoP proof (the AS requires a nonce)")
	tr := asha.call("POST", asURL+"/token", "", url.Values{"grant_type": {"authorization_code"}, "client_id": {"cli"},
		"code": {code1}, "redirect_uri": {redirect}, "code_verifier": {verifier}}, "")
	tok := tr.json()
	at, rt := str(tok, "access_token"), str(tok, "refresh_token")
	if str(tok, "token_type") != "DPoP" { // RFC 9449 Section 5: a client that needs DPoP discards other token types
		log.Fatalf("expected token_type DPoP, got %v", tok)
	}
	ph, pp, _, _, _ := parseJWT(asha.last)
	ph["jwk"] = map[string]any{"kty": "EC", "crv": "P-256", "x": "...", "y": "..."}
	pp["jti"], pp["iat"], pp["nonce"] = "...", "...", "..."
	fmt.Printf("  proof header:  %s\n  proof payload: %s\n", compact(ph), compact(pp))
	fmt.Printf("  token response: token_type=%s expires_in=%v refresh_token=%s\n", tok["token_type"], tok["expires_in"], short(rt))
	ac := claimsOf(at)
	fmt.Printf("  access token claims: sub=%v client_id=%v cnf=%s\n", ac["sub"], ac["client_id"], compact(ac["cnf"]))

	fmt.Println("\n== 4. Asha calls the resource server (it requires its own nonce)")
	r := asha.call("GET", rsURL+"/accounts", at, nil, "DPoP "+at)
	fmt.Printf("  %s\n", r)
	captured := asha.last // Mallory captures this request: token and proof
	r = asha.call("GET", rsURL+"/accounts", at, nil, "DPoP "+at)
	fmt.Printf("  second call, fresh proof with the nonce from the last response: %s\n", r)

	fmt.Println("\n== 5. Without DPoP: a bearer token copied from a log works for anyone")
	lt := tokenFor("legacy-batch", "legacy-secret")
	legacy := str(lt, "access_token")
	fmt.Printf("  legacy-batch token (client_credentials, no DPoP header): token_type=%v cnf=%v\n", lt["token_type"], claimsOf(legacy)["cnf"])
	row("B1", "legacy-batch calls GET /accounts", send("GET", rsURL+"/accounts", "Bearer "+legacy, "", nil).String())
	row("B2", "Mallory replays the copied token from her machine", send("GET", rsURL+"/accounts", "Bearer "+legacy, "", nil).String())
	row("B3", "Mallory uses it on POST /transfer", send("POST", rsURL+"/transfer", "Bearer "+legacy, "", nil).String())

	fmt.Println("\n== 6. With DPoP: Mallory has Asha's access token (and one captured request)")
	nonce := asha.nonce[rsURL]
	row("D1", "stolen token as a Bearer token", send("GET", rsURL+"/accounts", "Bearer "+at, "", nil).String())
	row("D2", "stolen token, fresh proof signed with Mallory's key", send("GET", rsURL+"/accounts", "DPoP "+at,
		makeProof(malloryKey, "GET", rsURL+"/accounts", at, nonce, time.Now()), nil).String())
	row("D3", "replay of Asha's captured request (token + proof)", send("GET", rsURL+"/accounts", "DPoP "+at, captured, nil).String())
	row("D4", "Asha's captured proof on POST /transfer", send("POST", rsURL+"/transfer", "DPoP "+at, captured, nil).String())
	row("D5", "token with no DPoP header", send("GET", rsURL+"/accounts", "DPoP "+at, "", nil).String())
	row("D6", "proof claiming iat 2 minutes ago", send("GET", rsURL+"/accounts", "DPoP "+at,
		makeProof(asha.key, "GET", rsURL+"/accounts", at, nonce, time.Now().Add(-2*time.Minute)), nil).String())
	row("D7", "proof whose ath is for another token", send("GET", rsURL+"/accounts", "DPoP "+at,
		makeProof(asha.key, "GET", rsURL+"/accounts", legacy, nonce, time.Now()), nil).String())

	fmt.Println("\n== 7. Nonces limit how long a proof can be used, even an unused one")
	unused := makeProof(asha.key, "GET", rsURL+"/accounts", at, nonce, time.Now()) // pre-generated, never sent by Asha
	fmt.Printf("  a proof made now with nonce %s is stolen before use; Mallory waits 21 s (nonce period 10 s, current and previous accepted)\n", nonceLabel(nonce))
	time.Sleep(21 * time.Second)
	row("N1", "Mallory sends the unused proof", send("GET", rsURL+"/accounts", "DPoP "+at, unused, nil).String())
	r = asha.call("GET", rsURL+"/accounts", at, nil, "DPoP "+at)
	fmt.Printf("  Asha after the same wait: %s\n", r)

	fmt.Println("\n== 8. The jti replay cache and a second resource server instance")
	fmt.Printf("  instance A cache: %d entries (each kept 65 s: the 60 s iat window plus skew)\n", rsAChecker.cache.size())
	asha.call("GET", rsURL+"/accounts", at, nil, "DPoP "+at)
	captured2 := asha.last
	row("R1", "replay of that request to instance A", send("GET", rsURL+"/accounts", "DPoP "+at, captured2, nil).String())
	row("R2", "same replay to instance B (its own cache)", send("GET", rsB+"/accounts", "DPoP "+at, captured2, nil).String())
	row("R3", "same replay to instance C (shares A's cache)", send("GET", rsBShared+"/accounts", "DPoP "+at, captured2, nil).String())

	fmt.Println("\n== 9. Refresh token bound to Asha's key (public client)")
	r = send("POST", asURL+"/token", "", makeProof(malloryKey, "POST", asURL+"/token", "", asha.nonce[asURL], time.Now()),
		url.Values{"grant_type": {"refresh_token"}, "client_id": {"cli"}, "refresh_token": {rt}})
	row("F1", "Mallory refreshes with the stolen refresh token, her key", r.String())
	r = send("POST", asURL+"/token", "", "", url.Values{"grant_type": {"refresh_token"}, "client_id": {"cli"}, "refresh_token": {rt}})
	row("F2", "Mallory refreshes without any DPoP proof", r.String())
	r = asha.call("POST", asURL+"/token", "", url.Values{"grant_type": {"refresh_token"}, "client_id": {"cli"}, "refresh_token": {rt}}, "")
	row("F3", "Asha refreshes with her key", fmt.Sprintf("%d token_type=%v new refresh_token=%s", r.status, r.json()["token_type"], short(str(r.json(), "refresh_token"))))

	fmt.Println("\n== 10. Authorization code bound with dpop_jkt")
	code2 := authz("s2")
	r = send("POST", asURL+"/token", "", makeProof(malloryKey, "POST", asURL+"/token", "", asha.nonce[asURL], time.Now()),
		url.Values{"grant_type": {"authorization_code"}, "client_id": {"cli"}, "code": {code2}, "redirect_uri": {redirect}, "code_verifier": {verifier}})
	row("C1", "Mallory redeems a leaked code and verifier, her key", r.String())
}

var rsAChecker *checker

func tokenFor(id, secret string) map[string]any {
	r, _ := http.NewRequest("POST", asURL+"/token", strings.NewReader("grant_type=client_credentials"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.SetBasicAuth(id, secret)
	res, err := plain.Do(r)
	if err != nil {
		log.Fatal(err)
	}
	defer res.Body.Close()
	var m map[string]any
	json.NewDecoder(res.Body).Decode(&m)
	return m
}

func mustKey() *ecdsa.PrivateKey {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		log.Fatal(err)
	}
	return k
}

func listen(addr string, h http.Handler) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatal(err)
	}
	go http.Serve(ln, h)
}

// hydra probes Hydra v26.2.0 on 24213 (public) and 24214 (admin) with a valid DPoP proof.
func hydra() {
	pub, adm := "http://127.0.0.1:24213", "http://127.0.0.1:24214/admin"
	d := send("GET", pub+"/.well-known/openid-configuration", "", "", nil).json()
	fmt.Printf("  discovery dpop_signing_alg_values_supported: %s\n", compact(d["dpop_signing_alg_values_supported"]))
	b, _ := json.Marshal(map[string]any{"grant_types": []string{"client_credentials"}, "scope": "accounts"})
	res, err := http.Post(adm+"/clients", "application/json", strings.NewReader(string(b)))
	if err != nil {
		log.Fatal(err)
	}
	var cl map[string]any
	json.NewDecoder(res.Body).Decode(&cl)
	res.Body.Close()
	r, _ := http.NewRequest("POST", pub+"/oauth2/token", strings.NewReader("grant_type=client_credentials&scope=accounts"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.SetBasicAuth(str(cl, "client_id"), str(cl, "client_secret"))
	r.Header.Set("DPoP", makeProof(mustKey(), "POST", pub+"/oauth2/token", "", "", time.Now()))
	res, err = plain.Do(r)
	if err != nil {
		log.Fatal(err)
	}
	var tok map[string]any
	json.NewDecoder(res.Body).Decode(&tok)
	res.Body.Close()
	at := str(tok, "access_token")
	fmt.Printf("  token request with a valid DPoP proof: HTTP %d token_type=%v\n", res.StatusCode, tok["token_type"])
	in := send("POST", adm+"/oauth2/introspect", "", "", url.Values{"token": {at}}).json()
	fmt.Printf("  introspection (no proof presented): active=%v cnf=%v token_type=%v\n", in["active"], in["cnf"], in["token_type"])
}

func main() {
	log.SetFlags(0)
	if len(os.Args) > 1 && os.Args[1] == "hydra" {
		hydra()
		return
	}
	asKey = mustKey()
	as := newAuthServer()
	listen("127.0.0.1:24210", as.handler())
	rsNonces := &nonceSource{secret: []byte(randStr(32)), period: 10 * time.Second} // shared by all instances
	rsAChecker = &checker{window: 60 * time.Second, nonces: rsNonces, cache: newReplayCache(65 * time.Second)}
	listen("127.0.0.1:24211", (&resourceServer{"instance A", rsAChecker}).handler())
	listen("127.0.0.1:24212", (&resourceServer{"instance B", &checker{window: 60 * time.Second, nonces: rsNonces, cache: newReplayCache(65 * time.Second)}}).handler())
	listen("127.0.0.1:24215", (&resourceServer{"instance C", &checker{window: 60 * time.Second, nonces: rsNonces, cache: rsAChecker.cache}}).handler())
	run("http://127.0.0.1:24212", "http://127.0.0.1:24215")
}
```

`hydra.yml` for part 2 is Hydra with default token settings:

```yaml
# Lab 19, part 2: Hydra v26.2.0 with default token settings, to see what it does with a DPoP header.
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 24213
  admin:
    host: 127.0.0.1
    port: 24214
urls:
  self:
    issuer: http://127.0.0.1:24213
  login: http://127.0.0.1:24219/login
  consent: http://127.0.0.1:24219/consent
secrets:
  system:
    - lab-19-system-secret-of-32-chars
log:
  level: error
```

```bash
#!/usr/bin/env bash
# Lab 19: sender-constrained tokens with DPoP (RFC 9449).
#   Part 1: a toy authorization server (127.0.0.1:24210) and resource server instances A, B and C (24211, 24212, 24215),
#           Asha's DPoP client and Mallory's attempts, all in one Go program (go run is not used: it is built to a temp folder).
#   Part 2: Ory Hydra v26.2.0 (127.0.0.1:24213 public, 24214 admin) receiving a valid DPoP proof.
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
TMP=$(mktemp -d -p . tmp.XXXX)
trap '[ -n "${HPID:-}" ] && kill $HPID 2>/dev/null; rm -rf "$TMP"' EXIT
go build -o "$TMP/lab19" . || exit 1

echo "######## Part 1: toy DPoP authorization server and resource server, $(go env GOVERSION) standard library"
"$TMP/lab19"

echo
echo "######## Part 2: Hydra $($HYDRA version | sed -n 's/^Version: *//p')"
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > "$TMP/hydra.log" 2>&1 & HPID=$!
for _ in $(seq 100); do curl -sf http://127.0.0.1:24214/health/ready >/dev/null && break; sleep 0.3; done
"$TMP/lab19" hydra
```

## Step 4: run it

```bash
cd demos/06-labs/lab-19-dpop
./run.sh
```

Output (Go 1.27.4 standard library, Hydra v26.2.0 built from source, captured 2026-12-03):

```text
######## Part 1: toy DPoP authorization server and resource server, go1.27.4 standard library
== 1. Authorization server metadata
  dpop_signing_alg_values_supported: ["ES256"]

== 2. Authorization request with PKCE and dpop_jkt = thumbprint of Asha's DPoP public key
  dpop_jkt=Fv91aEPle6qIVn-icSnoCigyeSgdsx9VfKqmtG26epY
  303 to http://127.0.0.1:24219/cb?code=-E_9w1lkf11O8t...&state=s1

== 3. Token request with a DPoP proof (the AS requires a nonce)
       Asha attempt 1: POST /token (proof nonce "none") -> 400 use_dpop_nonce, DPoP-Nonce: 59877155.uJ7dfE...
       Asha attempt 2: POST /token (proof nonce "59877155.uJ7dfE...") -> 200, DPoP-Nonce in response: 59877155.uJ7dfE...
  proof header:  {"alg":"ES256","jwk":{"crv":"P-256","kty":"EC","x":"...","y":"..."},"typ":"dpop+jwt"}
  proof payload: {"htm":"POST","htu":"http://127.0.0.1:24210/token","iat":"...","jti":"...","nonce":"..."}
  token response: token_type=DPoP expires_in=300 refresh_token=oGNnhb8F_oYcfs...
  access token claims: sub=asha client_id=cli cnf={"jkt":"Fv91aEPle6qIVn-icSnoCigyeSgdsx9VfKqmtG26epY"}

== 4. Asha calls the resource server (it requires its own nonce)
       Asha attempt 1: GET /accounts (proof nonce "none") -> 401 use_dpop_nonce, DPoP-Nonce: 179631467.FnJlhP...
       Asha attempt 2: GET /accounts (proof nonce "179631467.FnJlhP...") -> 200, DPoP-Nonce in response: 179631467.FnJlhP...
  200 ok (instance A): GET /accounts for asha via cli
       Asha attempt 1: GET /accounts (proof nonce "179631467.FnJlhP...") -> 200, DPoP-Nonce in response: 179631467.FnJlhP...
  second call, fresh proof with the nonce from the last response: 200 ok (instance A): GET /accounts for asha via cli

== 5. Without DPoP: a bearer token copied from a log works for anyone
  legacy-batch token (client_credentials, no DPoP header): token_type=Bearer cnf=<nil>
  B1   legacy-batch calls GET /accounts                           -> 200 ok (instance A): GET /accounts for legacy-batch via legacy-batch
  B2   Mallory replays the copied token from her machine          -> 200 ok (instance A): GET /accounts for legacy-batch via legacy-batch
  B3   Mallory uses it on POST /transfer                          -> 200 ok (instance A): POST /transfer for legacy-batch via legacy-batch

== 6. With DPoP: Mallory has Asha's access token (and one captured request)
  D1   stolen token as a Bearer token                             -> 401 DPoP-bound token presented with scheme Bearer | WWW-Authenticate: DPoP error="invalid_token", algs="ES256"
  D2   stolen token, fresh proof signed with Mallory's key        -> 401 proof key does not match cnf.jkt | WWW-Authenticate: DPoP error="invalid_token", algs="ES256"
  D3   replay of Asha's captured request (token + proof)          -> 401 jti already used: replayed proof | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  D4   Asha's captured proof on POST /transfer                    -> 401 htm GET does not match POST | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  D5   token with no DPoP header                                  -> 401 exactly one DPoP header required | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  D6   proof claiming iat 2 minutes ago                           -> 401 iat is 120s from now, outside the 60s window | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  D7   proof whose ath is for another token                       -> 401 ath does not match the access token | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"

== 7. Nonces limit how long a proof can be used, even an unused one
  a proof made now with nonce 179631467.FnJlhP... is stolen before use; Mallory waits 21 s (nonce period 10 s, current and previous accepted)
  N1   Mallory sends the unused proof                             -> 401 nonce required | WWW-Authenticate: DPoP error="use_dpop_nonce", error_description="Resource server requires nonce in DPoP proof"
       Asha attempt 1: GET /accounts (proof nonce "179631467.FnJlhP...") -> 401 use_dpop_nonce, DPoP-Nonce: 179631469.v2xQs9...
       Asha attempt 2: GET /accounts (proof nonce "179631469.v2xQs9...") -> 200, DPoP-Nonce in response: 179631469.v2xQs9...
  Asha after the same wait: 200 ok (instance A): GET /accounts for asha via cli

== 8. The jti replay cache and a second resource server instance
  instance A cache: 4 entries (each kept 65 s: the 60 s iat window plus skew)
       Asha attempt 1: GET /accounts (proof nonce "179631469.v2xQs9...") -> 200, DPoP-Nonce in response: 179631469.v2xQs9...
  R1   replay of that request to instance A                       -> 401 jti already used: replayed proof | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  R2   same replay to instance B (its own cache)                  -> 200 ok (instance B): GET /accounts for asha via cli
  R3   same replay to instance C (shares A's cache)               -> 401 jti already used: replayed proof | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"

== 9. Refresh token bound to Asha's key (public client)
  F1   Mallory refreshes with the stolen refresh token, her key   -> 400 {"error":"invalid_grant","error_description":"refresh token is bound to a different DPoP key"}
  F2   Mallory refreshes without any DPoP proof                   -> 400 {"error":"invalid_grant","error_description":"refresh token is bound to a different DPoP key"}
       Asha attempt 1: POST /token (proof nonce "59877155.uJ7dfE...") -> 200, DPoP-Nonce in response: 59877156.9ofjKv...
  F3   Asha refreshes with her key                                -> 200 token_type=DPoP new refresh_token=uZ1Ah9zpFKnjwL...

== 10. Authorization code bound with dpop_jkt
  C1   Mallory redeems a leaked code and verifier, her key        -> 400 {"error":"invalid_grant","error_description":"DPoP key does not match dpop_jkt of the authorization request"}

######## Part 2: Hydra v26.2.0
  discovery dpop_signing_alg_values_supported: null
  token request with a valid DPoP proof: HTTP 200 token_type=bearer
  introspection (no proof presented): active=true cnf=<nil> token_type=Bearer
```

The run takes about 25 seconds, 21 of them the deliberate wait in step 7. A second run gave the same lines. Random per run: keys and therefore `dpop_jkt` and `cnf.jkt`, codes, tokens, `jti` values and the HMAC part of each nonce. The number before the dot in a nonce is the time slot (Unix time divided by the period), so it grows between runs; if a slot boundary falls between two requests, a client sees a new nonce one step earlier than shown, which changes nothing else.

## Reading the output

### Steps 1 and 2: discovery and a bound authorization request

The metadata advertises `dpop_signing_alg_values_supported` (RFC 9449 §5.1), which is how a client learns that the authorization server supports DPoP and which algorithms to use. The authorization request carries `dpop_jkt`, the thumbprint of Asha's public key, next to the PKCE challenge. The code the server returns is now usable only with a proof from that key.

### Step 3: the token request and the authorization server's nonce

The first token request is refused with `400 use_dpop_nonce` and a `DPoP-Nonce` header, exactly as in RFC 9449 §8 (Figure 20). The client signs a new proof that includes the nonce and succeeds. The decoded proof shows the required parts: `typ: dpop+jwt`, `alg`, the public `jwk` in the header, and `htm`, `htu`, `iat`, `jti` (plus `nonce`) in the payload. The response says `token_type=DPoP`, and the access token's `cnf.jkt` equals the `dpop_jkt` of step 2: the code, the access token and the refresh token are now all tied to one key.

### Step 4: the resource server's own nonce

The resource server asks for its own nonce with `401` and `WWW-Authenticate: DPoP error="use_dpop_nonce"` (§9, Figure 24). Its nonces are different from the authorization server's, as §9 expects ("nonces will be only accepted by the server that issued them"). Each 200 carries the next nonce, so the second call needs one attempt, not two.

### Step 5: the bearer token

`legacy-batch` obtained its token without a `DPoP` header, so the token is an ordinary bearer token with no `cnf`. Mallory copied it from a log and used it from her machine, for reading and for `POST /transfer`. Nothing in the request distinguishes her from the legitimate client. This is the problem DPoP exists for ([[10 - Calling APIs with Access Tokens]]).

### Step 6: every theft of the DPoP-bound token fails

| Row | Mallory's attempt | Refused by | RFC 9449 |
|---|---|---|---|
| D1 | Send Asha's token with `Authorization: Bearer` | Token has `cnf`, scheme is not DPoP | §7.2 |
| D2 | Make her own valid proof | Proof key thumbprint differs from `cnf.jkt` | §4.3 check 12 |
| D3 | Replay Asha's captured request byte for byte | `jti` already in the replay cache | §11.1 |
| D4 | Reuse the captured proof on `POST /transfer` | `htm` (and `htu`) do not match | §4.3 checks 8 and 9 |
| D5 | Send the token with no proof | Exactly one `DPoP` header required | §7 (a request to a DPoP-protected resource MUST include a proof); §4.3 check 1 rejects more than one |
| D6 | A proof dated 2 minutes ago | Outside the `iat` window | §4.3 check 11 |
| D7 | A proof whose `ath` is for another token | `ath` mismatch | §4.3 check 12 |

The challenge tells a client what went wrong: `invalid_token` for problems with the token or its binding, `invalid_dpop_proof` for problems with the proof.

### Step 7: nonces defeat pre-generated proofs

The scenario is the one in RFC 9449 §11.2: someone with brief access to the key (malware, or a user copying proofs to another machine) makes proofs now and uses them later. The proof in step 7 was perfectly valid when made and was never sent, so the replay cache has never seen it. Twenty-one seconds later its nonce is two periods old, and the resource server answers `use_dpop_nonce`. Asha, who holds the key, simply makes a new proof with the new nonce. Without nonces, the only limit would be the `iat` window, and §11.2 notes that an attacker "can pre-generate DPoP proofs for specific endpoints arbitrarily far into the future by choosing the iat value".

### Step 8: the replay cache must be shared

Instance A's cache held 4 entries, one per proof that passed the proof checks: Asha's three accepted proofs and Mallory's D2 proof, which was a valid proof that failed only the key comparison afterwards. Each entry is dropped after 65 seconds. The same captured request was refused by A (R1) and by C, which shares A's cache (R3), but **accepted by B** (R2), which has its own cache. Both instances accept the same nonces and the same public `htu`, so nothing else distinguishes the replay. RFC 9449 §11.1 names this limit: strict single-use checking "may not always be feasible in practice, e.g., when multiple servers behind a single endpoint have no shared state". Use a shared store (Redis or a database with expiry) keyed by `jti` and `htu`, or keep the window and nonce period short enough that the residual risk is acceptable, and say which in your design.

### Step 9: the refresh token is bound too

The stolen refresh token is useless to Mallory with her key (F1) and without any proof (F2): the authorization server remembers the key the refresh token was issued to. Asha refreshes with her key and receives a new DPoP token and a rotated refresh token. This is the protection RFC 9449 §5 requires for public clients. A confidential client's refresh token is already bound to its client authentication, so the RFC does not bind it to the DPoP key.

### Step 10: the authorization code is bound with `dpop_jkt`

Even with a leaked code and the PKCE verifier, Mallory cannot redeem the code with her key. Without `dpop_jkt`, whoever redeemed the code first would choose the key the tokens are bound to.

### Part 2: Hydra v26.2.0

Hydra's discovery has no `dpop_signing_alg_values_supported`; it accepted the token request carrying a valid proof, ignored the `DPoP` header, and answered `token_type=bearer`. Introspection shows no `cnf`. A client that needs sender-constrained tokens must treat that response as a failure, as `client.go` does for the toy server. With Hydra, tokens stay bearer tokens: keep them short-lived and audience-restricted, keep browser tokens on the server side with a backend for frontend ([[10 - Tokens vs Sessions]]), or use mTLS between services ([[04 - mTLS and SPIFFE]]).

## Expected browser behaviour

This lab has no browser. In a single-page app, the same flow uses a WebCrypto key generated with `extractable: false`, stored in IndexedDB, so script running in the page can sign proofs but cannot read the key. Two browser-specific details follow from the RFC:

- A cross-origin resource or authorization server must list `DPoP-Nonce` in `Access-Control-Expose-Headers`, or the browser hides the header from the app (RFC 9449 §8, last paragraph), and must allow the `DPoP` request header in its CORS preflight response ([[05 - CORS]]).
- An XSS bug still defeats DPoP while the page is open: the attacker's script asks the non-extractable key to sign whatever it wants (RFC 9449 §11.4, [[07 - XSS, Clickjacking and CSP]]).

In DevTools, each API call shows two request headers, `Authorization: DPoP ...` and `DPoP: eyJ...`, and responses carry `DPoP-Nonce` ([[01 - Browser DevTools for Identity]]).

## How to verify success

- [ ] `./run.sh` ends with the three Hydra lines and matches the captured output apart from random values.
- [ ] Step 5 shows Mallory's replay of the bearer token succeeding (B2, B3), and step 6 shows all seven DPoP attempts failing.
- [ ] Step 7 shows the unused proof refused with `use_dpop_nonce` and Asha succeeding after one retry.
- [ ] Step 8 shows R2 succeeding and R1, R3 failing; you can explain why from the instance wiring in `main`.
- [ ] Steps 9 and 10 fail for Mallory with `invalid_grant` and the reason in `error_description`.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `listen tcp 127.0.0.1:2421x: bind: address already in use` | A previous run is still running, or another program uses the port | `pkill -f lab19`; check with `ss -ltnp` |
| `../../bin/hydra: No such file or directory` | Hydra not built | Run `demos/build-ory.sh`, or set `ORY_BIN` |
| Every request fails with `iat ... outside the 60s window` | Client and server clocks differ by more than the window | Sync clocks (NTP); or rely on server nonces for freshness and widen the `iat` window |
| Endless `use_dpop_nonce` | The client does not store the `DPoP-Nonce` from the error, or a proxy strips the header | Store the newest nonce per server; let `DPoP-Nonce` through proxies and CORS |
| `htu ... does not match` behind a proxy | The server compares with its internal URL, or the client signs the internal URL | Compare with the public URL clients use; normalise scheme and host (§4.3 recommends RFC 3986 normalisation) |
| `proof key does not match cnf.jkt` for the real client | The client regenerated its key (for example on restart) after the token was issued | Persist the key for the token's lifetime, or get new tokens with the new key |
| `ath does not match` | Proof made for a different token, often after a refresh | Make the proof after choosing the token |
| `jti already used` for the real client | The client retried a request with the same proof | Make a new proof for every attempt, including retries |
| Hydra returns `token_type=bearer` | Hydra v26.2.0 has no DPoP | Expected; see Part 2 |

## Cleanup

`run.sh` stops Hydra and deletes its temporary folder (the built binary and the Hydra log) on exit. The toy servers run inside the driver process and end with it. Nothing is written outside the lab folder. After an interrupted run: `pkill -f lab19; pkill -f 'hydra serve all --dev --sqa-opt-out -c hydra.yml'; rm -rf demos/06-labs/lab-19-dpop/tmp.*`.

## Extension exercises

1. **Shared replay cache.** Replace instance B's cache with a small shared store (a Go map behind an HTTP endpoint is enough for the exercise) and show R2 now fails. Measure the extra latency per request.
2. **Introspection instead of JWT.** Make the access token opaque and add an introspection endpoint that returns `cnf.jkt` (RFC 9449 §6.2). Change the resource server to introspect, and confirm steps 6 to 8 behave the same.
3. **PAR with DPoP.** Add a pushed authorization request endpoint that accepts a `DPoP` header and binds the code to that key, as RFC 9449 §10.1 describes ([[02 - PAR, JAR and RAR]]).
4. **A browser client.** Write a small page that generates a non-extractable P-256 key with WebCrypto, signs proofs and calls the resource server cross-origin. Add the CORS headers it needs, then show that a script injected into the page can still call the API.
5. **Remove the nonce.** Set the resource server's `nonces` to `nil`, rerun, and record which of steps 6 to 8 change. Write down what limits a pre-generated proof now.
6. **A DPoP gateway for Hydra tokens.** Hydra cannot put `cnf` into its tokens. Sketch, and if you like build, a gateway that exchanges a Hydra token plus a DPoP proof for its own short-lived DPoP-bound token for internal APIs. List what this gains and the new component you now have to secure.

## Key takeaways

- A bearer token is a password with an expiry: whoever holds it can use it. DPoP adds a signature per request with a key that never leaves the client, so a copied token alone is useless.
- A DPoP proof is bound to one method, one URL, one moment and, at resource servers, one access token (`htm`, `htu`, `iat`, `ath`), and its `jti` should be used once.
- The resource server must reject a DPoP-bound token sent as a bearer token; otherwise binding protects nothing.
- Server nonces turn "the proof is recent according to the client" into "the proof is recent according to me", which stops pre-generated proofs. Stateless HMAC nonces work across instances without shared state.
- The replay cache needs to live only as long as the proof window, but it must be shared by every instance behind a URL, or replays to another instance succeed.
- For public clients, bind the refresh token and the authorization code as well (`dpop_jkt`), or the theft just moves to those.
- Hydra v26.2.0 ignores DPoP. Designs that need sender-constrained tokens with Ory must use other controls or another token issuer.

## Common misconceptions

- **"DPoP encrypts the token."** The token is unchanged; DPoP adds a signed proof next to it (step 3).
- **"Signing each request makes replay impossible."** A captured proof replays successfully wherever the `jti` has not been seen, for as long as the window and nonce allow (step 8, R2).
- **"The `iat` check is enough freshness."** The client chooses `iat`. Only a server nonce lets the server decide what is fresh (step 7).
- **"DPoP protects against XSS."** Script running in the client can sign proofs with the client's key (RFC 9449 §11.4).
- **"If the authorization server supports DPoP, every token is bound."** Only tokens requested with a proof are; the client must check `token_type` (step 3, and Hydra in part 2).
- **"Binding the access token is enough."** A stolen refresh token or authorization code would let Mallory mint new tokens bound to her key, unless those are bound too (steps 9 and 10).

## Self-check questions

1. Which four claims of a proof tie it to one request, and which check catches a proof reused on a different endpoint?
2. Why must the resource server reject a DPoP-bound token sent with the Bearer scheme, even though the token's signature is valid?
3. In step 8, why did instance B accept the replay, and what are two ways to fix it?
4. The proof in step 7 was never used. Which mechanism refused it, and what would have refused it without that mechanism?
5. What does `dpop_jkt` protect that PKCE does not?
6. Hydra answered `token_type=bearer` to a request with a valid proof. What should a client that requires DPoP do with that response?

> [!success]- Answers
> 1. `htm`, `htu`, `iat` and `ath` (plus the single-use `jti`). Checks 8 and 9 of §4.3 (method and URI) catch reuse on another endpoint, as D4 shows.
> 2. Otherwise Mallory sends the stolen token as a bearer token and skips every proof check (D1). RFC 9449 §7.2 makes the rejection a MUST for servers that accept both schemes.
> 3. B keeps its own replay cache and accepts the same nonces and `htu`, so it had never seen that `jti`. Share the cache across instances (as C does), or route each client to one instance and accept the residual risk; shorter windows and nonce periods reduce it.
> 4. The server nonce: it was two periods old (`use_dpop_nonce`). Without nonces, only the `iat` window would limit it, and the attacker could have chosen a future `iat` when making it.
> 5. PKCE ties the code to whoever started the flow by knowing the verifier. `dpop_jkt` ties the tokens that the code produces to a key, so even someone with the code and the verifier cannot get tokens bound to their own key (step 10).
> 6. Discard it and treat it as a failure (§5: the client "MUST discard the response in this case if this protection is deemed important"), because the token is an unbound bearer token.

## Exercises

1. From the output, list each nonce value Asha used at the authorization server and at the resource server, and explain each change.
2. Change the resource server's nonce period to 2 seconds and rerun. What happens to Asha's success rate, and why is a very short period bad for real clients on slow networks?
3. Remove `ath` checking from `checker.check` and write a request that now succeeds but should not.
4. Estimate the replay cache size for an API serving 2,000 requests per second with a 60-second window, using a 32-byte hash per entry plus a timestamp, and decide whether a shared Redis instance can hold it.

## What changed in your mental model?

Before: an access token is something you protect by hiding it. After: a token can be made worthless to whoever finds it, by binding it to a key that never travels, and checking that binding at every hop. The hard parts are not the cryptography but the bookkeeping around it: freshness decided by the server (nonces), single use across every instance (a shared replay cache), and closing the side doors (bearer downgrade, refresh tokens, authorization codes). An authorization server that does not implement the binding, like Hydra v26.2.0, silently gives you bearer tokens, so the client must check.

## Can you explain this to a teammate?

A teammate says: "Our tokens are already short-lived and sent over HTTPS, so DPoP adds nothing." Using steps 5, 6 and 9 of the output, explain in two minutes where tokens leak despite HTTPS, what a five-minute bearer token lets Mallory do, and what she can and cannot do with a DPoP-bound token and its refresh token.

## Red-team this design

> A mobile banking app adds DPoP. The app generates a key at install time and stores it in shared preferences. The authorization server binds access tokens but issues unbound refresh tokens "because refresh happens rarely". The API gateway checks proofs with a 10-minute `iat` window and no nonces, keeps the `jti` cache in each of its 12 pods, and accepts tokens with either `Bearer` or `DPoP` "for older app versions". Proof `htu` is compared with the gateway's internal URL `http://gateway.internal/...`.

What can go wrong?

> [!success]- Discussion
> - **Key in shared preferences:** malware or a backup extracts the private key, and then everything bound to it is usable elsewhere. Use the platform keystore with a non-exportable key ([[14 - Threat Model - Token Storage in Browsers and Mobile]]).
> - **Unbound refresh tokens:** Mallory steals the refresh token and obtains new access tokens bound to her own key. RFC 9449 §5 requires binding them for public clients.
> - **Bearer accepted for DPoP-bound tokens:** step 6 D1 succeeds; the binding is decorative. Accept Bearer only for tokens without `cnf`, and set a date to stop issuing unbound tokens.
> - **10-minute window, no nonces, per-pod caches:** a captured request replays on any of the 11 other pods for 10 minutes (step 8), and pre-generated proofs work across that whole window (step 7). Use a shared cache, a short window and nonces.
> - **`htu` compared with the internal URL:** either every legitimate proof fails, or the team "fixes" it by not checking `htu`, which lets a proof for one endpoint be used on another. Compare with the public URL.
> - **No `dpop_jkt`:** an intercepted authorization code can be redeemed with Mallory's key.

## Common interview and system-design question

*"How would you protect access tokens in a mobile app or a CLI against theft?"* A strong answer starts with why bearer tokens are risky (logs, proxies, backups, malware), then proposes sender-constrained tokens: DPoP for public clients (mobile, single-page apps, CLIs) and mTLS for server-to-server where a PKI exists. It explains the proof (`htm`, `htu`, `iat`, `jti`, `ath`), the `cnf.jkt` binding, the resource server's refusal of downgraded bearer use, server nonces against pre-generation, the shared replay cache and its sizing, and binding of refresh tokens and authorization codes (`dpop_jkt`). It notes key storage (hardware-backed keystores, non-extractable WebCrypto keys), that DPoP does not stop code running inside the client, and that the authorization server must support it: Hydra v26.2.0 does not, so with Ory you would rely on short lifetimes, audience restriction, a backend for frontend or mTLS ([[06 - FAPI 2.0 Overview]], [[12 - OAuth Attacks and the Security BCP]]).

## What to build next

This is the last lab. Module 07 starts with [[01 - Browser DevTools for Identity]], where you will read DPoP, cookies and redirect chains in a real browser, and [[02 - Inspecting and Validating Tokens Safely]] for handling the tokens you captured here without leaking them. For the threats DPoP addresses and those it does not, read [[14 - Threat Model - Token Storage in Browsers and Mobile]] and [[15 - Threat Model - CLI Tools and CI Pipelines]]. If you need DPoP with Ory, revisit [[04 - Sender-Constrained Tokens - DPoP and mTLS]] for the open-source routes, and the capstone's [[10 - Securing Your Own Tools, APIs and CLIs]].

**Next:** [[01 - Browser DevTools for Identity]]
