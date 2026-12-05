#iam-ory #web-security #kratos

# Tokens vs sessions

> [!abstract] What you will learn
> - The real difference between a server-side session and a self-contained token: where the truth lives, and what that means for revocation, scaling, leakage and expiry.
> - Why "stateless JSON Web Tokens (JWTs) instead of sessions" is usually the wrong framing, and when tokens genuinely are the right tool.
> - Where tokens belong in browsers, mobile apps and command-line tools, following the IETF's current browser-based apps guidance.
> - The backend-for-frontend (BFF) pattern, the token-mediating backend, and the pure browser client, compared by what an attacker with cross-site scripting (XSS) can take.
> - A demo that shows a revoked session stop working instantly while a stolen JWT keeps working until it expires.
> - How Kratos sessions and Hydra tokens map onto these models, and which one the capstone uses where.

## The problem

After login, every following request has to prove who is making it. There are two basic ways to carry that proof.

A **session** is a record on the server ([[04 - Sessions in Depth]]). The client holds only an unguessable identifier, usually in a cookie. On each request the server looks the record up: if it is there and valid, the request is authenticated. The truth lives on the server.

A **self-contained token**, typically a signed JWT ([[11 - JWT Anatomy]]), carries the facts themselves: who the user is, which audience the token is for, when it expires, all signed by the issuer. Any service with the issuer's public key can check it without asking anyone. The truth travels with the token.

Both are bearer credentials ([[08 - Open Redirects, Fixation, Hijacking and Replay]]): whoever holds them is the user. The difference that matters is what happens when you need to change your mind.

## The trade-offs

| Property | Server-side session | Self-contained token (JWT) | Opaque token with introspection |
|---|---|---|---|
| Where the truth lives | Server store | In the token | Authorization server store |
| Validation cost | A lookup per request (cacheable) | Signature check, no network | A call to the authorization server per request (cacheable) |
| Revocation | Delete the record: effective on the next request | Not possible by itself; it is valid until `exp` unless every verifier checks a deny-list | Revoke at the authorization server: effective on the next introspection |
| Who can validate | Only the session owner | Anyone with the public key | Anyone allowed to call introspection |
| Size on the wire | ~40 bytes | Hundreds of bytes to kilobytes | ~40–100 bytes |
| Leakage impact | Usable until revoked or expired | Usable until `exp`, from anywhere | Usable until revoked or expired |
| Contents visible to the holder | No | Yes: the payload is only base64url-encoded, not encrypted | No |
| Expiry | Server-controlled, can be idle-based | Fixed at issuance | Server-controlled |
| Fits best | One application, or several on one site | Many independent services, cross-organisation APIs, short lifetimes | APIs that need instant revocation and can reach the authorization server |

**Revocation is the deciding property.** A signed token is valid until its `exp` for anyone who checks only the signature, so logging out, disabling an account or responding to a stolen token does nothing to tokens already issued. OWASP's JWT cheat sheet: "if you use JWTs for user sessions, you will need a solution for managing session invalidation. This can be achieved using a deny list of revoked sessions/tokens. If your application implements such a deny list, user sessions won't be completely stateless anymore which might defeat the benefits of stateless sessions. You might want to consider using a plain session system" ([OWASP JSON Web Token Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_Cheat_Sheet.html)). The sheet also describes Token Status Lists, an IETF draft in which the token points to a published, compressed revocation list that verifiers fetch, which is again state, just distributed. That is why access tokens are made short-lived (minutes to an hour), with a refresh token that the authorization server *can* revoke ([[05 - Refresh Tokens and Rotation]]). The pattern combines a stateful, revocable credential (the refresh token or session) with a stateless, short-lived one (the access token).

**Scaling is rarely the deciding property.** A session lookup in Redis or a database is a fraction of a millisecond, and caches well. "Stateless for scale" matters across organisations and independent services, not for one application with one database.

## Where tokens belong

The IETF's guidance for browser applications is [RFC 10017, OAuth 2.0 for Browser-Based Applications](https://www.rfc-editor.org/rfc/rfc10017) (August 2026, Best Current Practice BCP 212; it was `draft-ietf-oauth-browser-based-apps` until publication). It analyses three architectures by what malicious JavaScript in the page can do: steal the tokens currently in the page ("single-execution token theft"), steal them repeatedly ("persistent token theft"), run its own OAuth flow to get fresh tokens, or simply send requests through the user's browser ("proxying requests via the user's browser").

| Architecture | What the browser holds | What XSS can take | Draft's verdict |
|---|---|---|---|
| **Backend for frontend (BFF)** | An `HttpOnly` session cookie for the BFF; no tokens | Nothing to steal; can proxy requests through the BFF while the page is open | Mitigates token theft and new-token acquisition: "Even when the attacker gains full control over the application, there are simply no tokens to be stolen" (§6.1.4.2) |
| **Token-mediating backend** | Access tokens, fetched from a backend that keeps the refresh token | Access tokens (usable until they expire) | Refresh tokens are protected; access tokens are exposed by design (§6.2.4) |
| **Browser-based OAuth client** | Access and refresh tokens | Everything, including the ability to keep refreshing | "This architecture is not recommended for business applications, sensitive applications, and applications that handle personal data" (§6.3.4.3) |

RFC 10017 describes the BFF's three responsibilities: it "interacts with the authorization server as a confidential OAuth client", it "manages OAuth access and refresh tokens in the context of a cookie-based session, avoiding the direct exposure of any tokens to the browser-based application", and it "forwards all requests to a resource server, augmenting them with the correct access token" (§6.1). For the cookie it lists `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain`, and a host prefix (it names `__Host-Http-`, from the in-progress `draft-ietf-httpbis-layered-cookies`) (§6.1.3.2). To make CORS (Cross-Origin Resource Sharing) work as a defence against cross-site request forgery (CSRF), "the BFF SHOULD require that the browser-based application includes a custom request header", because a cross-origin request with a custom header always needs a preflight (§6.1.3.3.2).

It also says something many teams miss (§7.1): "Too often, simple applications are made needlessly complex by using OAuth to replace the concept of session management." For a single-domain application, it suggests OpenID Connect to sign the user in, followed by "server-side cookie-based session state" between the frontend and its own backend.

**Mobile apps.** Native apps are public clients: anything shipped in the app can be extracted. They use the authorization code flow with PKCE (Proof Key for Code Exchange) through the system browser, as RFC 8252 requires: "native apps MUST NOT use embedded user-agents to perform authorization requests" ([RFC 8252 §8.12](https://www.rfc-editor.org/rfc/rfc8252#section-8.12)). Tokens go in the platform's protected storage, such as Apple's Keychain ("Securely store small chunks of data on behalf of the user", [Keychain services](https://developer.apple.com/documentation/security/keychain-services)) or the Android Keystore, never in plain preferences files. Refresh tokens for public clients "MUST be sender-constrained or use refresh token rotation" ([RFC 9700 §2.2.2](https://www.rfc-editor.org/rfc/rfc9700#section-2.2.2)).

**Command-line tools.** Use the device authorization grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) or a loopback redirect with PKCE ([[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]). Store tokens in the operating system's credential store where available, otherwise in a file readable only by the user, and never in shell history or environment variables that child processes inherit.

## Seeing it: BFF, token-mediating backend and revocation

The program below runs a toy authorization server, a resource server (`/reports`) that validates short-lived ES256 JWTs locally (10-second lifetime to keep the demo short), and a BFF:

- `POST /login` creates a server-side session holding the access token and sets only `__Host-bff_session` (`Secure; HttpOnly; SameSite=Strict`).
- `/bff/api/reports` requires the `X-BFF: 1` custom header and the session cookie, attaches the access token, and forwards to the API.
- `/tmb/token` imitates a **token-mediating backend**: it hands the access token to JavaScript.
- `/admin/revoke` deletes all of a user's BFF sessions.

`run.sh` first lets Chrome log in and run the page's script, which reports what JavaScript can reach. Then curl plays Asha's browser and Mallory's script: Mallory's injected code calls the token-mediating endpoint, exfiltrates the token, and uses it from her own machine. Ravi, the administrator, revokes Asha's sessions, and the script checks what still works.

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	tokenTTL   = 10 * time.Second
	cookieName = "__Host-bff_session"
	apiBase    = "http://127.0.0.1:9492"
)

var (
	b64    = base64.RawURLEncoding
	signer *ecdsa.PrivateKey
	logger = log.New(os.Stdout, "", 0)
	start  = time.Now()
)

func stamp() string { return fmt.Sprintf("t=%02.0fs", time.Since(start).Seconds()) }

// ---- toy authorization server: issues short-lived ES256 JWT access tokens ----

func issueAccessToken(sub string) string {
	h, _ := json.Marshal(map[string]string{"alg": "ES256", "typ": "at+jwt"})
	now := time.Now()
	c, _ := json.Marshal(map[string]any{"iss": "https://auth.example.com", "sub": sub,
		"aud": "https://api.example.com", "iat": now.Unix(), "exp": now.Add(tokenTTL).Unix()})
	in := b64.EncodeToString(h) + "." + b64.EncodeToString(c)
	sum := sha256.Sum256([]byte(in))
	r, s, _ := ecdsa.Sign(rand.Reader, signer, sum[:])
	sig := append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...)
	return in + "." + b64.EncodeToString(sig)
}

// ---- resource server: stateless, validates the JWT locally ----

func validate(tok string) (map[string]any, string) {
	p := strings.Split(tok, ".")
	if len(p) != 3 {
		return nil, "malformed"
	}
	sig, _ := b64.DecodeString(p[2])
	sum := sha256.Sum256([]byte(p[0] + "." + p[1]))
	if len(sig) != 64 || !ecdsa.Verify(&signer.PublicKey, sum[:],
		new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return nil, "bad signature"
	}
	raw, _ := b64.DecodeString(p[1])
	var c map[string]any
	json.Unmarshal(raw, &c)
	if c["aud"] != "https://api.example.com" {
		return nil, "wrong audience"
	}
	if time.Now().Unix() >= int64(c["exp"].(float64)) {
		return nil, "expired"
	}
	return c, ""
}

func api() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		c, why := validate(tok)
		if why != "" {
			logger.Printf("[api] %s %s %s -> 401 (%s)", stamp(), r.Method, r.URL.Path, why)
			w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
			http.Error(w, why, http.StatusUnauthorized)
			return
		}
		logger.Printf("[api] %s %s %s -> 200 sub=%v", stamp(), r.Method, r.URL.Path, c["sub"])
		fmt.Fprintf(w, `{"reports":["q3-revenue"],"for":%q}`, c["sub"])
	})
}

// ---- BFF: holds tokens server-side, gives the browser only a session cookie ----

type session struct {
	user  string
	token string
}

type bff struct {
	mu       sync.Mutex
	sessions map[string]*session
}

func (b *bff) lookup(r *http.Request) *session {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.sessions[c.Value]
	if s != nil {
		if _, why := validate(s.token); why != "" {
			s.token = issueAccessToken(s.user)
		}
	}
	return s
}

var routes = map[string]string{"GET /bff/api/reports": apiBase + "/reports"}

func (b *bff) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<form method="post" action="/login"><input name="user" value="asha"></form>
<script>document.forms[0].submit()</script>`)
	})
	mux.HandleFunc("POST /login", func(w http.ResponseWriter, r *http.Request) {
		id := make([]byte, 32)
		rand.Read(id)
		sid := b64.EncodeToString(id)
		user := r.FormValue("user")
		b.mu.Lock()
		b.sessions[sid] = &session{user: user, token: issueAccessToken(user)}
		b.mu.Unlock()
		http.SetCookie(w, &http.Cookie{Name: cookieName, Value: sid, Path: "/",
			Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
		logger.Printf("[bff] %s POST /login user=%s -> session created, token kept server-side", stamp(), user)
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, page)
	})
	mux.HandleFunc("/bff/", func(w http.ResponseWriter, r *http.Request) {
		target, ok := routes[r.Method+" "+r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("X-BFF") != "1" {
			logger.Printf("[bff] %s %s %s -> 403 (missing X-BFF header)", stamp(), r.Method, r.URL.Path)
			http.Error(w, "missing X-BFF header", http.StatusForbidden)
			return
		}
		s := b.lookup(r)
		if s == nil {
			logger.Printf("[bff] %s %s %s -> 401 (no session)", stamp(), r.Method, r.URL.Path)
			http.Error(w, "no session", http.StatusUnauthorized)
			return
		}
		out, _ := http.NewRequest(r.Method, target, nil)
		out.Header.Set("Authorization", "Bearer "+s.token)
		resp, err := http.DefaultClient.Do(out)
		if err != nil {
			http.Error(w, "upstream error", http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		w.WriteHeader(resp.StatusCode)
		io.Copy(w, resp.Body)
	})
	mux.HandleFunc("GET /tmb/token", func(w http.ResponseWriter, r *http.Request) {
		s := b.lookup(r)
		if s == nil || r.Header.Get("X-BFF") != "1" {
			http.Error(w, "no session", http.StatusUnauthorized)
			return
		}
		logger.Printf("[bff] %s GET /tmb/token -> access token handed to JavaScript", stamp())
		json.NewEncoder(w).Encode(map[string]string{"access_token": s.token})
	})
	mux.HandleFunc("POST /admin/revoke", func(w http.ResponseWriter, r *http.Request) {
		user := r.FormValue("user")
		b.mu.Lock()
		for id, s := range b.sessions {
			if s.user == user {
				delete(b.sessions, id)
			}
		}
		b.mu.Unlock()
		logger.Printf("[bff] %s POST /admin/revoke user=%s -> sessions deleted", stamp(), user)
	})
	return mux
}

const page = `<pre id="out">running</pre><script>
(async () => {
  const out = [];
  out.push("document.cookie = " + JSON.stringify(document.cookie));
  out.push("localStorage items = " + localStorage.length + ", sessionStorage items = " + sessionStorage.length);
  let r = await fetch("/bff/api/reports", {headers: {"X-BFF": "1"}});
  out.push("fetch /bff/api/reports with X-BFF -> " + r.status + " " + await r.text());
  r = await fetch("/bff/api/reports");
  out.push("fetch /bff/api/reports without X-BFF -> " + r.status);
  r = await fetch("/tmb/token", {headers: {"X-BFF": "1"}});
  const t = (await r.json()).access_token;
  out.push("fetch /tmb/token (token-mediating variant) -> " + t.slice(0, 24) + "..." + t.slice(-6));
  document.getElementById("out").textContent = out.join("\n");
})();
</script>`

func main() {
	signer, _ = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	b := &bff{sessions: map[string]*session{}}
	for addr, h := range map[string]http.Handler{"127.0.0.1:9491": b.handler(), "127.0.0.1:9492": api()} {
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			log.Fatal(err)
		}
		go func() { log.Fatal(http.Serve(ln, h)) }()
	}
	select {}
}
```

> [!warning] Toy code
> The login accepts any username, `/admin/revoke` has no authentication, and the BFF serves plain HTTP on `localhost` (which Chrome treats as a secure context, so `Secure` and `__Host-` cookies work there). A real BFF uses an OAuth library, TLS, and an authenticated admin API.

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
PROFILE=$(mktemp -d -p "$PWD")
JAR="$PROFILE/asha.jar"
B=http://localhost:9491
go build -o bffdemo . || exit 1
./bffdemo > server.log 2>&1 &
SERVER=$!
sleep 1
call() { R=$(curl -s -w '|%{http_code}' "$@"); B_=${R%|*}; echo "HTTP ${R##*|} ${B_%$'\n'}"; }
echo "== 1. Chrome logs in through the BFF, then the page inspects what JavaScript can reach"
google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE/chrome" \
  --virtual-time-budget=3000 --dump-dom "$B/login" 2>/dev/null | sed -n '/<pre id="out">/,/<\/pre>/p' | sed -e 's/<[^>]*>//g' -e 's/&gt;/>/g'
echo
echo "== 2. Asha's browser (curl) logs in; the only thing it receives is a cookie"
curl -s -c "$JAR" -D - -o /dev/null -d user=asha "$B/login" | grep -i '^set-cookie'
echo "== 3. Asha calls the API through the BFF"
call -b "$JAR" -H 'X-BFF: 1' "$B/bff/api/reports"
echo "== 4. Mallory's injected script calls the token-mediating endpoint and exfiltrates the token"
STOLEN=$(curl -s -b "$JAR" -H 'X-BFF: 1' "$B/tmb/token" | sed 's/.*"access_token":"\([^"]*\)".*/\1/')
echo "stolen: ${STOLEN:0:24}...${STOLEN: -6}"
P=$(echo "$STOLEN" | cut -d. -f2 | tr '_-' '/+'); while (( ${#P} % 4 )); do P+="="; done
echo "claims: $(echo "$P" | base64 -d)"
echo "== 5. Mallory uses the stolen token directly against the API, from her own machine"
call -H "Authorization: Bearer $STOLEN" http://127.0.0.1:9492/reports
echo "== 6. Ravi revokes all of Asha's sessions at the BFF"
call -d user=asha "$B/admin/revoke"
echo "== 7. Asha's session cookie, immediately after revocation"
call -b "$JAR" -H 'X-BFF: 1' "$B/bff/api/reports"
echo "== 8. Mallory's stolen JWT, immediately after revocation"
call -H "Authorization: Bearer $STOLEN" http://127.0.0.1:9492/reports
echo "== 9. Mallory's stolen JWT, after waiting for its exp"
sleep 10
call -H "Authorization: Bearer $STOLEN" http://127.0.0.1:9492/reports
kill $SERVER; wait $SERVER 2>/dev/null
echo; echo "== Server log"; cat server.log
rm -rf "$PROFILE"
```

Output (Google Chrome 148.0.7778.178, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output apart from the random token, cookie and timestamp values):

```text
== 1. Chrome logs in through the BFF, then the page inspects what JavaScript can reach
document.cookie = ""
localStorage items = 0, sessionStorage items = 0
fetch /bff/api/reports with X-BFF -> 200 {"reports":["q3-revenue"],"for":"asha"}
fetch /bff/api/reports without X-BFF -> 403
fetch /tmb/token (token-mediating variant) -> eyJhbGciOiJFUzI1NiIsInR5...kIY0Ww

== 2. Asha's browser (curl) logs in; the only thing it receives is a cookie
Set-Cookie: __Host-bff_session=DWCWY5ComA7hskgu16tRaM9blkeFCr9OSiesiqpbhQY; Path=/; HttpOnly; Secure; SameSite=Strict
== 3. Asha calls the API through the BFF
HTTP 200 {"reports":["q3-revenue"],"for":"asha"}
== 4. Mallory's injected script calls the token-mediating endpoint and exfiltrates the token
stolen: eyJhbGciOiJFUzI1NiIsInR5...X98YKw
claims: {"aud":"https://api.example.com","exp":1795920951,"iat":1795920941,"iss":"https://auth.example.com","sub":"asha"}
== 5. Mallory uses the stolen token directly against the API, from her own machine
HTTP 200 {"reports":["q3-revenue"],"for":"asha"}
== 6. Ravi revokes all of Asha's sessions at the BFF
HTTP 200 
== 7. Asha's session cookie, immediately after revocation
HTTP 401 no session
== 8. Mallory's stolen JWT, immediately after revocation
HTTP 200 {"reports":["q3-revenue"],"for":"asha"}
== 9. Mallory's stolen JWT, after waiting for its exp
HTTP 401 expired

== Server log
[bff] t=01s POST /login user=asha -> session created, token kept server-side
[api] t=01s GET /reports -> 200 sub=asha
[bff] t=01s GET /bff/api/reports -> 403 (missing X-BFF header)
[bff] t=01s GET /tmb/token -> access token handed to JavaScript
[bff] t=01s POST /login user=asha -> session created, token kept server-side
[api] t=01s GET /reports -> 200 sub=asha
[bff] t=01s GET /tmb/token -> access token handed to JavaScript
[api] t=01s GET /reports -> 200 sub=asha
[bff] t=01s POST /admin/revoke user=asha -> sessions deleted
[bff] t=01s GET /bff/api/reports -> 401 (no session)
[api] t=01s GET /reports -> 200 sub=asha
[api] t=11s GET /reports -> 401 (expired)
```

### Reading the output

- **Part 1 (Chrome):** the page's JavaScript saw an empty `document.cookie` and empty storage: there was nothing to steal. It could still call the API through the BFF (`200`), which is the "proxying" attack RFC 10017 says no architecture prevents while malicious code runs. Without the custom header the BFF refused (`403`), so a cross-site form or a simple request cannot use the session. The token-mediating endpoint handed a full JWT to the same JavaScript.
- **Part 2:** the browser's only credential is the cookie. No token crosses into the browser in the BFF model.
- **Parts 4 and 5:** with the token-mediating variant, Mallory's script exfiltrated the access token and she called the API directly from her own machine (`200`). No browser, no cookie, no BFF involved.
- **Parts 6 to 8, the core of this chapter:** after Ravi revoked Asha's sessions, Asha's session cookie stopped working *immediately* (`401 no session`), but Mallory's stolen JWT kept working (`200`). The resource server validates the token locally and has no idea a revocation happened.
- **Part 9:** the stolen JWT stopped working only when it expired (`401 expired`). With a typical one-hour access token lifetime, that is up to an hour of access after "revocation".

## What each party trusts

| Party | Session model | Token model |
|---|---|---|
| Resource server | The session store, on every request | The issuer's signing key, and the clock |
| Issuer | That it can end sessions at will | That access tokens are short enough to make non-revocability acceptable |
| Browser | Holds an opaque, `HttpOnly` identifier | Holds a credential JavaScript can read, unless a BFF keeps it server-side |
| Administrator | Revocation takes effect on the next request | Revocation takes effect at `exp` for access tokens, immediately for refresh tokens |

## How it looks in Ory

**Kratos is a session system.** A Kratos session is a server-side record; the browser gets the `ory_kratos_session` cookie and native apps get an `ory_st_…` session token, both opaque identifiers checked with `GET /sessions/whoami` ([[05 - Sessions, Cookies and Tokens in Kratos]]). Revocation (`DELETE /admin/sessions/{id}`, `DELETE /admin/identities/{id}/sessions`) takes effect on the next `whoami`. For services that cannot call Kratos on every request, Kratos can convert a session into a signed JWT with `session.whoami.tokenizer.templates` (each template requires a `jwks_url`, per `embedx/config.schema.json`), after which the usual JWT trade-off applies: the JWT stays valid until its own expiry.

**Hydra issues OAuth tokens.** Its defaults, from the v26.2.0 configuration schema (`.schema/config.schema.json`):

| Setting | Default |
|---|---|
| `strategies.access_token` | `opaque` (alternative: `jwt`) |
| `ttl.access_token` | `1h` |
| `ttl.refresh_token` | `720h` (30 days) |
| `ttl.id_token` | `1h` |
| `ttl.auth_code` | `10m` |

With opaque access tokens, resource servers call Hydra's introspection endpoint (`POST /admin/oauth2/introspect`, on the admin port) and revocation through `POST /oauth2/revoke` takes effect immediately. RFC 7009 defines revocation: it "allows clients to notify the authorization server that a previously obtained refresh or access token is no longer needed" and "will invalidate the actual token and, if applicable, other tokens based on the same authorization grant" ([RFC 7009](https://www.rfc-editor.org/rfc/rfc7009)). Introspection lets "a protected resource … query an OAuth 2.0 authorization server to determine the active state of an OAuth 2.0 token" ([RFC 7662](https://www.rfc-editor.org/rfc/rfc7662)). With `strategies.access_token: jwt`, resource servers validate locally, and revoking an access token no longer stops resource servers that do not introspect: exactly parts 6 to 8 of the demo.

> [!danger] Production-critical
> If you switch Hydra to JWT access tokens, shorten `ttl.access_token` (minutes, not the default hour) and make sure every resource server checks `exp`, `aud` and `iss` ([[13 - JWT Validation and Attacks]]). Otherwise a revoked user keeps API access for up to an hour.

## In the homelab

RFC 10017's §7.1 advice fits the homelab. Every tool lives under `sanskararora.in`, so one design the capstone offers is that the browser carries one Kratos session cookie and the gateway checks it with Kratos (through Oathkeeper or Envoy's external authorization, in later modules), with no access tokens in browsers. Hydra then serves where OAuth is really needed: tools that speak OpenID Connect (Grafana's generic OAuth login, for example) and machine clients. Revoking a user in Kratos takes effect on the next request for every gateway-checked tool, without waiting for any token to expire; a tool that signed the user in through OpenID Connect keeps its own session until that session ends. Which tools take which path is your decision in [[02 - Capstone Architecture Options and Trust Boundaries]].

## Failure modes

| Symptom | Likely cause |
|---|---|
| A disabled user still calls APIs for up to an hour | JWT access tokens validated locally; revocation does not reach resource servers |
| Logout works in the app but the API still accepts the token | Same cause; logout ended the session, not the access token |
| Tokens found in browser storage during a pentest | Pure browser client or token-mediating backend; consider a BFF |
| BFF endpoints usable from other sites | No custom header requirement, or `SameSite=None` on the BFF cookie |
| Mobile app tokens extracted from backups | Tokens in plain preferences instead of the Keychain or Keystore |
| Session store outage takes down every app | Single session store without high availability; JWTs would have kept validating, which is the honest argument for them |

## Debugging

- **Decode, don't guess:** split a JWT on `.` and base64url-decode the middle part to see `exp`, `aud` and `sub` ([[11 - JWT Anatomy]]).
- **Check where the truth lives:** for any credential, ask "what does the resource server consult on each request?" If the answer is "nothing", revocation cannot work.
- **Test revocation end to end:** revoke, then immediately call every API with the old credential, as the demo does. Do it for sessions, access tokens and refresh tokens separately.
- **Introspect Hydra tokens:** `curl -s -X POST -d token=… http://127.0.0.1:4445/admin/oauth2/introspect` shows `active`, `exp`, `scope` and `client_id`.

## When to use which

| Situation | Choice |
|---|---|
| One web app with its own backend | Cookie session; OpenID Connect only for signing in |
| Several web apps on one registrable domain | One shared session (Kratos), checked at the gateway |
| A single-page app calling APIs on other domains | BFF holding OAuth tokens; browser holds a session cookie |
| Mobile app | Authorization code with PKCE through the system browser; tokens in the Keychain or Keystore; refresh rotation |
| CLI | Device flow or loopback with PKCE; OS credential store |
| Service-to-service across many services | Short-lived JWT access tokens, or opaque tokens with introspection where instant revocation matters |
| Third-party API access | OAuth access tokens scoped to that API, with refresh tokens held server-side |

## Key takeaways

- Sessions keep the truth on the server and can be revoked instantly. Self-contained tokens carry the truth and cannot be revoked by themselves.
- The usual answer is both: a revocable long-lived credential (session or refresh token) plus a short-lived access token.
- RFC 10017 ranks BFF over token-mediating backend over pure browser client, and recommends plain cookie sessions for single-domain apps.
- Malicious JavaScript can always use the session while the page is open; a BFF ensures it cannot walk away with tokens.
- Mobile apps use the system browser and platform key storage; CLIs use device flow or loopback PKCE.
- Kratos is a session system; Hydra issues opaque access tokens by default, which makes revocation immediate through introspection. Switching to JWTs trades that away.

## Common misconceptions

- **"JWTs are more secure than sessions."** They are a different trade-off, and worse for revocation.
- **"Stateless tokens are needed to scale."** One session lookup is cheap; statelessness matters across independent services and organisations.
- **"Logging out invalidates the access token."** Only if the resource server introspects or checks a deny-list.
- **"Storing the token in an `HttpOnly` cookie is the same as a BFF."** If the cookie *is* the access token and APIs accept it, you have a bearer token in a cookie with CSRF exposure. A BFF holds the token server-side.
- **"A BFF makes XSS harmless."** It prevents token theft; malicious code can still act through the session while it runs.

## Self-check questions

1. In the demo, why did Asha's cookie stop working immediately after revocation while Mallory's JWT did not?
2. What does a BFF protect against, and what does it explicitly not protect against, according to RFC 10017?
3. Why does the BFF require a custom request header such as `X-BFF: 1`?
4. When does RFC 10017 suggest not using OAuth between a frontend and its backend at all?
5. Hydra issues opaque access tokens by default. What does that change for revocation compared with JWT access tokens?
6. Where should a mobile app store its refresh token, and how should it obtain it?

> [!success]- Answers
> 1. The BFF looks up the session on every request, and revocation deleted it. The resource server validates the JWT locally with the issuer's public key and checks only signature, audience and expiry, so nothing tells it the token was revoked.
> 2. It prevents single-execution and persistent token theft and the acquisition of new tokens by malicious code, because no tokens are in the browser and the BFF is a confidential client. It does not prevent malicious code from sending requests through the BFF while it runs in the page (proxying requests, leading to client hijacking).
> 3. A cross-origin request with a custom header always triggers a CORS preflight, which the BFF will not approve for other origins. Requiring the header on every request makes CORS an effective CSRF defence, closing the gap for simple requests such as body-less `POST`s.
> 4. For single-domain applications, where a frontend talks to its own backend: use OpenID Connect to sign the user in, then traditional cookie-based session state between frontend and backend.
> 5. Resource servers must introspect opaque tokens at Hydra, so revoking a token makes the next introspection return inactive: revocation is immediate. JWT access tokens are validated locally and stay usable until `exp`.
> 6. In the platform's protected store (Keychain on Apple platforms, Keystore on Android), obtained through the authorization code flow with PKCE in the system browser, never an embedded web view. Refresh tokens for public clients must be rotated or sender-constrained (RFC 9700 §2.2.2).

## Exercises

1. Add a deny-list to the demo's resource server (a set of revoked `jti` values that `/admin/revoke` writes to) and rerun. What state have you reintroduced, and what happens if the resource server restarts?
2. Change `tokenTTL` to 1 hour and the BFF to refresh 30 seconds before expiry instead of on expiry. What changes for Mallory?
3. In [[Lab 08 - Hydra Authorization Code with PKCE]], obtain an opaque access token, introspect it, revoke it with `POST /oauth2/revoke`, and introspect again. Then switch Hydra to `strategies.access_token: jwt` and repeat. Record what a local validator would say after revocation.
4. Sketch the capstone's request path for Grafana (browser → gateway → Kratos session check → Grafana) and mark where each credential lives.

## What changed in your mental model?

Before: tokens are the modern replacement for sessions, and JWTs everywhere is the default. After: sessions and tokens answer different questions. Sessions keep authority on the server so it can be withdrawn instantly; tokens move authority to the holder so others can verify it without asking. Most systems need both, joined by a short access-token lifetime. In browsers, the question is not "cookie or `localStorage`" but "does the browser hold a token at all", and the strongest answer is a BFF, or, for a single-domain app, no OAuth tokens in the browser at all.

## Can you explain this to a teammate?

A teammate wants JWTs for the internal dashboard "because they scale and we can drop Redis". Using parts 6 to 9 of the demo, explain in two minutes what happens when someone's laptop is stolen, and what you would build instead.

## Red-team this design

> A single-page app on `app.example.com` gets JWT access tokens (24-hour lifetime) and refresh tokens directly from the authorization server and stores both in `localStorage`. APIs on `api.example.com` validate JWTs locally. Logout clears `localStorage`. Account suspension sets a flag in the user database. The mobile app uses an embedded web view for login and stores tokens in shared preferences.

What can go wrong?

> [!success]- Discussion
> - **24-hour access tokens validated locally:** suspension and logout have no effect on issued tokens for up to a day.
> - **Tokens in `localStorage`:** any XSS takes both, and the refresh token lets Mallory keep minting access tokens; RFC 10017 calls this architecture unsuitable for business or personal-data applications.
> - **Logout clears only local storage:** the stolen copies keep working. Revoke the refresh token at the authorization server.
> - **Suspension flag in the user database:** APIs never consult it. Either introspect, check it on refresh, or shorten access-token lifetimes drastically.
> - **Embedded web view on mobile:** forbidden by RFC 8252; the app can read the user's credentials, and users cannot verify the login page.
> - **Shared preferences:** readable in backups and on rooted devices. Use the Keystore or Keychain.
> - **Better design:** a BFF on `app.example.com` holding tokens server-side with a `__Host-` session cookie, short access tokens (minutes), refresh token rotation, revocation on logout and suspension, system browser with PKCE on mobile, and secure platform storage.

## Common interview and system-design question

*"Sessions or JWTs?"* A strong answer refuses the false choice: it explains where the truth lives in each, makes revocation the deciding property, and proposes the hybrid of a revocable credential plus short-lived access tokens. For browsers it cites the BFF pattern and RFC 10017's ranking, and for single-domain apps the advice to use plain cookie sessions. It covers mobile (system browser, PKCE, platform storage) and CLIs (device flow, loopback). Strong candidates mention opaque tokens with introspection as the middle ground, and that malicious JavaScript can always act through the session while it runs.

## What to build next

Do exercise 3: seeing revocation succeed with opaque tokens and fail with JWTs makes the trade-off concrete. Then read [[11 - JWT Anatomy]], which opens up the token format itself.

**Next:** [[11 - JWT Anatomy]]
