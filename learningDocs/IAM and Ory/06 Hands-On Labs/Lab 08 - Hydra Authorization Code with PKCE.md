#iam-ory #labs #hydra

# Lab 08 - Hydra authorization code with PKCE

> [!abstract] What you will learn
> - How to run Ory Hydra v26.2.0 over HTTPS with a login and consent app and a real OpenID Connect client, and watch a browser go through every redirect of the authorization code flow with PKCE.
> - How a confidential Go web app does its half correctly with `golang.org/x/oauth2` and `go-oidc`: a fresh `state`, `nonce` and PKCE verifier per login attempt kept server-side, single-use, checked on the way back, and an ID token validated including `nonce` and `at_hash`.
> - Why this lab sets `oauth2.pkce.enforced: true`, what it makes Hydra refuse (no challenge, `plain`, a missing method, a wrong verifier), and what the same client gets away with on a default Hydra.
> - Why Hydra reports PKCE errors only after the user has logged in and consented, and what that means for monitoring.
> - What Hydra's own session does: the second sign-in skips both the login form and the consent screen, and signing out of the app does not sign you out of Hydra.
> - Which cookies each party sets, with which attributes, and why the app's callback works with `SameSite=Lax`.

## Objective

Build the flow that produced the tokens in [[Lab 06 - Decoding and Validating Tokens]], this time with real pages: a web app called Reports (`app.example.com`), Hydra as the authorization server (`auth.example.com:23850`) and a small login and consent app (`auth.example.com:23853`). Asha signs in with a real browser; then curl probes exactly what Hydra enforces with PKCE switched on for every client.

PKCE (Proof Key for Code Exchange, RFC 7636) binds the authorization code to the client instance that started the flow: the client sends a hash of a random secret (the `code_challenge`) with the authorization request and the secret itself (the `code_verifier`) with the token request. Someone who steals the code from the redirect cannot redeem it without the verifier. [[03 - Authorization Code Flow with PKCE]] explains the attacks; [[04 - Authorization Code with PKCE in Hydra]] explains Hydra's settings.

> [!warning] Toy code
> The login app keeps one user with a plain-text password in memory, has no rate limiting and no CSRF (cross-site request forgery) token of its own (Hydra's per-request CSRF cookies protect the round trip). The Reports app keeps its sessions in memory. Both exist to make the protocol visible. [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] replaces the login app with Kratos.

## Why `oauth2.pkce.enforced: true`

Hydra v26.2.0 does not require PKCE by default. It has two switches, both off: `oauth2.pkce.enforced_for_public_clients` (clients with `token_endpoint_auth_method: none`) and `oauth2.pkce.enforced` (every client). This lab turns on the stronger one, for three reasons:

1. **RFC 9700 §2.1.1** (the OAuth 2.0 Security Best Current Practice) says "Public clients MUST use PKCE" and, for confidential clients, "the use of PKCE [RFC7636] is RECOMMENDED, as it provides strong protection against misuse and injection of authorization codes". It adds: "Although PKCE was designed as a mechanism to protect native apps, this advice applies to all kinds of OAuth clients, including web applications." Reports is a confidential web app, so it gets PKCE too.
2. **A client that forgets PKCE should fail loudly.** With enforcement off, a client that stops sending `code_challenge` (a library upgrade, a configuration slip) keeps working and silently loses the protection; step 8 shows exactly that on a default Hydra.
3. **Hydra's PKCE handling has a weakness when PKCE is optional.** In the default configuration, [[03 - Authorization Code Flow with PKCE]] found a way to redeem an intercepted public-client code without a verifier; see that chapter for the details. Requiring a challenge for every authorization request leaves no client in the "PKCE optional" state that the finding depends on.

The capstone decision of whether to enforce PKCE in the homelab Hydra belongs to the user ([[04 - Authorization Code with PKCE in Hydra]]); this lab shows what enforcing it costs (nothing, for a client that already sends S256) and what it buys.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Hydra v26.2.0 binary from `demos/build-ory.sh`, Go 1.27 with the module cache from earlier chapters (the app builds with `GOPROXY=off`; run `go mod download` in `webapp/` once if your cache is empty), openssl, curl, Python 3, Google Chrome and Node (only as the browser driver). No containers and no Kubernetes.
- Reading: [[03 - Authorization Code Flow with PKCE]], [[05 - state, nonce and PKCE - Who Protects Against What]], [[03 - The Login and Consent Challenge Flow]] and [[04 - Authorization Code with PKCE in Hydra]].
- Ports 23850 to 23856 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-08-hydra-pkce/`.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Asha's browser (headless Chrome)"]
        C1["app.example.com cookies: __Host-txn, __Host-session"]
        C2["auth.example.com cookies: ory_hydra_session, ory_hydra_login_csrf_..., ory_hydra_consent_csrf_..."]
    end
    subgraph Reports["Reports: app.example.com:23852 (Go, confidential client)"]
        T["login attempts: state, nonce, PKCE verifier"]
        S["sessions"]
    end
    subgraph Hydra["Hydra v26.2.0: auth.example.com:23850 (oauth2.pkce.enforced: true)"]
        AZ["/oauth2/auth"]
        TK["/oauth2/token, /userinfo, JWKS"]
        AD["admin 127.0.0.1:23851"]
    end
    LA["login and consent app: auth.example.com:23853"]
    Browser -->|"front channel: redirects"| Reports
    Browser -->|"front channel"| AZ
    Browser -->|"forms"| LA
    LA -->|"get and accept login and consent requests"| AD
    Reports -->|"back channel: code + verifier + client secret"| TK
```

Three trust relationships hold this together. Hydra trusts the login app completely: whatever subject, `acr` and `amr` the login app accepts, Hydra puts in the tokens. Reports trusts Hydra's issuer and keys, and trusts nothing that arrives through the browser until it has matched `state` with the attempt it started and validated the ID token. The browser carries everything in the front channel, so codes and parameters there are visible to anyone who can read a URL; that is what PKCE and `state` defend.

The flow, as the browser and the back channel see it:

```mermaid
sequenceDiagram
    participant B as Browser
    participant R as Reports
    participant H as Hydra
    participant L as Login app
    B->>R: GET /login
    Note over R: new state, nonce, verifier, stored under a random txn id
    R-->>B: 303 to H /oauth2/auth?...&code_challenge=S256(verifier)&code_challenge_method=S256, Set-Cookie __Host-txn
    B->>H: GET /oauth2/auth
    H-->>B: 302 to L /login?login_challenge=..., Set-Cookie ory_hydra_login_csrf_...
    B->>L: POST /login (email, password)
    L->>H: PUT /admin/oauth2/auth/requests/login/accept (subject, acr, amr, remember)
    L-->>B: 302 to H /oauth2/auth?...&login_verifier=...
    H-->>B: 302 to L /consent?consent_challenge=...
    B->>L: POST /consent (scopes)
    L->>H: PUT .../consent/accept (granted scopes, ID token claims)
    L-->>B: 302 to H /oauth2/auth?...&consent_verifier=...
    Note over H: PKCE checks happen here, after login and consent
    H-->>B: 303 to R /callback?code=...&state=...
    B->>R: GET /callback with __Host-txn
    R->>H: POST /oauth2/token code, redirect_uri, code_verifier (client_secret_basic)
    H-->>R: access token, ID token
    Note over R: check state, validate ID token, nonce, at_hash, call UserInfo
    R-->>B: 303 to /, Set-Cookie __Host-session
```

### Design decisions in Reports

| Decision | Why | Where it is discussed |
|---|---|---|
| Confidential client with `client_secret_basic` and PKCE S256 | RFC 9700 §2.1.1 recommends PKCE for confidential clients; S256 because "Currently, S256 is the only such method" that does not expose the verifier in the authorization request (RFC 9700 §2.1.1) | [[02 - Roles, Clients and Client Authentication]] |
| `state`, `nonce` and verifier generated per attempt and stored server-side under a random `__Host-txn` cookie (10 minutes) | The PKCE challenge and nonce "MUST be transaction-specific and securely bound to the client and the user agent in which the transaction was started" (RFC 9700 §2.1.1) | [[05 - state, nonce and PKCE - Who Protects Against What]] |
| The attempt is deleted on the first callback, whatever the outcome | A replayed or second callback finds nothing (step 5) | [[08 - Open Redirects, Fixation, Hijacking and Replay]] |
| `state` compared in constant time before anything else | Login CSRF and code injection through the browser | [[06 - CSRF]] |
| ID token checked by `go-oidc` (issuer, audience, expiry, signature, RS256 only), then `nonce` and `at_hash` by the app | `go-oidc` does not check `nonce` or `at_hash` by itself | [[02 - ID Tokens and Their Validation]] |
| `SameSite=Lax` for `__Host-txn` | The callback is a top-level `GET` navigation from Hydra, which `Lax` cookies accompany wherever the authorization server lives. `Strict` works in this lab only because `app.example.com` and `auth.example.com` are the same site (`example.com`); with an authorization server on another site, `Strict` would drop the cookie on that cross-site redirect | [[03 - Cookies in Depth]], [[02 - Origins, Sites and the Same-Origin Policy]] |
| `http.CrossOriginProtection` around the app | `POST /logout` from another site is refused | [[Lab 02 - Break and Fix CSRF]] |
| Local logout only | Ending Hydra's session is RP-initiated logout, a separate flow | [[08 - Logout in Hydra]] |

## Step 1: read the configuration

`hydra.yml`, the Hydra under test:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 23850
    tls:
      enabled: true
      cert: {path: tls.crt}
      key: {path: tls.key}
  admin:
    host: 127.0.0.1
    port: 23851
urls:
  self:
    issuer: https://auth.example.com:23850/
  login: https://auth.example.com:23853/login
  consent: https://auth.example.com:23853/consent
oauth2:
  pkce:
    enforced: true
secrets:
  system:
    - lab-08-system-secret-of-32-chars
log:
  level: info
  format: json
```

`hydra-default.yml` is the same file with other ports and without the `oauth2.pkce` block; step 8 uses it for comparison:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 23854
    tls:
      enabled: true
      cert: {path: tls.crt}
      key: {path: tls.key}
  admin:
    host: 127.0.0.1
    port: 23855
urls:
  self:
    issuer: https://auth.example.com:23854/
  login: https://auth.example.com:23853/login
  consent: https://auth.example.com:23853/consent
secrets:
  system:
    - lab-08-system-secret-of-32-chars
log:
  level: info
  format: json
```

The client is registered through the admin API by `run.sh`: name `Reports`, redirect URI `https://app.example.com:23852/callback`, grant types `authorization_code` and `refresh_token`, response type `code`, scopes `openid email profile offline_access`, and `token_endpoint_auth_method: client_secret_basic`.

## Step 2: read the two apps

`webapp/main.go`, the Reports client (`golang.org/x/oauth2` v0.36.0, `github.com/coreos/go-oidc/v3` v3.21.0):

```go
// Reports: a confidential OpenID Connect client for Lab 08 (golang.org/x/oauth2 for the flow, go-oidc for the ID token).
package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"flag"
	"html/template"
	"log"
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

var (
	issuer = flag.String("issuer", "https://auth.example.com:23850/", "issuer URL, exactly as Hydra publishes it")
	addr   = flag.String("addr", "127.0.0.1:23852", "listen address")
	base   = flag.String("base", "https://app.example.com:23852", "this app's public URL")
)

// txn is one login attempt: what the app must remember between the redirect to Hydra and the callback.
type txn struct {
	state, nonce, verifier string
	created                time.Time
}

type session struct {
	claims   map[string]any
	userinfo map[string]any
	scope    string
}

type app struct {
	mu       sync.Mutex
	txns     map[string]txn
	sessions map[string]session
	oauth    oauth2.Config
	verify   *oidc.IDTokenVerifier
	provider *oidc.Provider
	ctx      context.Context
}

// httpClient trusts the lab certificate and sends auth.example.com to 127.0.0.1, so no /etc/hosts change is needed.
func httpClient() *http.Client {
	pem, err := os.ReadFile("tls.crt")
	if err != nil {
		log.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(pem)
	var d net.Dialer
	return &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: pool},
		DialContext: func(ctx context.Context, network, a string) (net.Conn, error) {
			if host, port, _ := net.SplitHostPort(a); host == "auth.example.com" {
				a = "127.0.0.1:" + port
			}
			return d.DialContext(ctx, network, a)
		},
	}}
}

func setCookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", MaxAge: maxAge, Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

func (a *app) login(w http.ResponseWriter, r *http.Request) {
	t := txn{state: rand.Text(), nonce: rand.Text(), verifier: oauth2.GenerateVerifier(), created: time.Now()}
	id := rand.Text()
	a.mu.Lock()
	a.txns[id] = t
	a.mu.Unlock()
	setCookie(w, "__Host-txn", id, 600)
	u := a.oauth.AuthCodeURL(t.state, oidc.Nonce(t.nonce), oauth2.S256ChallengeOption(t.verifier))
	log.Printf("GET  /login    -> 303 to Hydra (state, nonce and PKCE verifier stored server-side under txn %s...)", id[:6])
	http.Redirect(w, r, u, http.StatusSeeOther)
}

func (a *app) fail(w http.ResponseWriter, status int, msg string) {
	log.Printf("GET  /callback -> %d %s", status, msg)
	http.Error(w, msg, status)
}

func (a *app) callback(w http.ResponseWriter, r *http.Request) {
	c, err := r.Cookie("__Host-txn")
	if err != nil {
		a.fail(w, 400, "no login in progress in this browser")
		return
	}
	a.mu.Lock()
	t, ok := a.txns[c.Value]
	delete(a.txns, c.Value) // single use, whatever happens next
	a.mu.Unlock()
	setCookie(w, "__Host-txn", "", -1)
	q := r.URL.Query()
	switch {
	case !ok || time.Since(t.created) > 10*time.Minute:
		a.fail(w, 400, "login attempt unknown or expired")
		return
	case subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(t.state)) != 1:
		a.fail(w, 400, "state does not match this browser's login attempt")
		return
	case q.Get("error") != "":
		a.fail(w, 400, "authorization server said: "+q.Get("error")+": "+q.Get("error_description"))
		return
	}
	tok, err := a.oauth.Exchange(a.ctx, q.Get("code"), oauth2.VerifierOption(t.verifier))
	if err != nil {
		a.fail(w, 502, "token request failed: "+err.Error())
		return
	}
	raw, _ := tok.Extra("id_token").(string)
	idt, err := a.verify.Verify(a.ctx, raw)
	if err != nil {
		a.fail(w, 401, "ID token rejected: "+err.Error())
		return
	}
	if subtle.ConstantTimeCompare([]byte(idt.Nonce), []byte(t.nonce)) != 1 {
		a.fail(w, 401, "ID token nonce does not match")
		return
	}
	if err := idt.VerifyAccessToken(tok.AccessToken); err != nil {
		a.fail(w, 401, "at_hash does not match the access token")
		return
	}
	var claims map[string]any
	idt.Claims(&claims)
	ui, err := a.provider.UserInfo(a.ctx, oauth2.StaticTokenSource(tok))
	var uiClaims map[string]any
	if err == nil {
		ui.Claims(&uiClaims)
	}
	sid := rand.Text()
	a.mu.Lock()
	a.sessions[sid] = session{claims: claims, userinfo: uiClaims, scope: tok.Extra("scope").(string)}
	a.mu.Unlock()
	setCookie(w, "__Host-session", sid, 0)
	log.Printf("GET  /callback -> 303 / (state ok, code exchanged with the PKCE verifier, ID token valid, nonce ok, at_hash ok, sub=%s)", idt.Subject)
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

var home = template.Must(template.New("h").Parse(`<!doctype html><title>Reports</title>
{{if .}}<h1 id="who">Signed in as {{index .Claims "sub"}}</h1>
<p id="scope">Granted scope: {{.Scope}}</p>
<pre id="claims">{{.ClaimsJSON}}</pre><pre id="userinfo">{{.UserinfoJSON}}</pre>
<form method="post" action="/logout"><button>Sign out of Reports</button></form>
{{else}}<h1 id="who">Reports</h1><p><a id="signin" href="/login">Sign in</a></p>{{end}}`))

func (a *app) home(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var s *session
	if c, err := r.Cookie("__Host-session"); err == nil {
		a.mu.Lock()
		if v, ok := a.sessions[c.Value]; ok {
			s = &v
		}
		a.mu.Unlock()
	}
	if s == nil {
		home.Execute(w, nil)
		return
	}
	cj, _ := json.Marshal(s.claims)
	uj, _ := json.Marshal(s.userinfo)
	home.Execute(w, map[string]any{"Claims": s.claims, "Scope": s.scope, "ClaimsJSON": string(cj), "UserinfoJSON": string(uj)})
}

func (a *app) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie("__Host-session"); err == nil {
		a.mu.Lock()
		delete(a.sessions, c.Value)
		a.mu.Unlock()
	}
	setCookie(w, "__Host-session", "", -1)
	log.Printf("POST /logout   -> 303 / (local session deleted; Hydra's own session is untouched)")
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func main() {
	flag.Parse()
	log.SetFlags(0)
	log.SetPrefix("[app] ")
	ctx := oidc.ClientContext(context.Background(), httpClient())
	provider, err := oidc.NewProvider(ctx, *issuer)
	if err != nil {
		log.Fatal(err)
	}
	a := &app{txns: map[string]txn{}, sessions: map[string]session{}, provider: provider, ctx: ctx,
		oauth: oauth2.Config{
			ClientID: os.Getenv("CLIENT_ID"), ClientSecret: os.Getenv("CLIENT_SECRET"),
			Endpoint: provider.Endpoint(), RedirectURL: *base + "/callback",
			Scopes: []string{oidc.ScopeOpenID, "email", "profile"},
		}}
	a.oauth.Endpoint.AuthStyle = oauth2.AuthStyleInHeader
	a.verify = provider.Verifier(&oidc.Config{ClientID: a.oauth.ClientID, SupportedSigningAlgs: []string{"RS256"}})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", a.home)
	mux.HandleFunc("GET /login", a.login)
	mux.HandleFunc("GET /callback", a.callback)
	mux.HandleFunc("POST /logout", a.logout)
	log.Printf("listening on %s, issuer %s, client %s...", *base, *issuer, a.oauth.ClientID[:8])
	srv := &http.Server{Addr: *addr, Handler: http.NewCrossOriginProtection().Handler(mux), ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(srv.ListenAndServeTLS("tls.crt", "tls.key"))
}
```

`webapp/go.mod`:

```text
module webapp

go 1.27

require (
	github.com/coreos/go-oidc/v3 v3.21.0
	golang.org/x/oauth2 v0.36.0
)

require github.com/go-jose/go-jose/v4 v4.1.4 // indirect
```

Read it in this order:

1. **`login`**: what goes into the authorization URL, and what stays on the server? (`state`, `nonce` and the S256 challenge go to Hydra through the browser; the verifier stays in the server-side `txns` map, found again through the random `__Host-txn` cookie.)
2. **`callback`**: list the checks in order. (Attempt exists and is younger than 10 minutes, `state` matches, no `error` parameter, code exchanged with the verifier, ID token valid, `nonce` matches, `at_hash` matches. Only then is a session created.)
3. **`callback` again**: why is the attempt deleted before any check runs? (So a second callback, a replay or a double click, can never reuse the same `state` and verifier.)
4. **`main`**: where does the issuer's certificate come from? (`httpClient` trusts the lab's `tls.crt` and maps `auth.example.com` to `127.0.0.1`; in production the issuer has a publicly trusted certificate and real DNS.)

`loginapp/main.go`, the login and consent app, reused from [[03 - The Login and Consent Challenge Flow]] with a log prefix added:

```go
// Toy login and consent provider for Ory Hydra (Lab 08): stdlib only, talks to Hydra's admin API.
package main

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"html/template"
	"log"
	"net/http"
	"net/url"
	"os"
)

type user struct{ ID, Email, Name, Password string }

var users = map[string]user{
	"asha@example.com": {"user-7f3c2a", "asha@example.com", "Asha", "asha-demo-password"},
}

var admin = os.Getenv("HYDRA_ADMIN_URL")

func call(method, path, challengeParam, challenge string, body any, out any) int {
	u := admin + path + "?" + url.Values{challengeParam: {challenge}}.Encode()
	var rd *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, _ := http.NewRequest(method, u, rd)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	json.NewDecoder(resp.Body).Decode(out)
	log.Printf("-> hydra admin %s %s -> %d", method, path, resp.StatusCode)
	return resp.StatusCode
}

type loginRequest struct {
	Skip    bool   `json:"skip"`
	Subject string `json:"subject"`
	Client  struct {
		ClientID   string `json:"client_id"`
		ClientName string `json:"client_name"`
	} `json:"client"`
	RequestedScope []string `json:"requested_scope"`
}

type consentRequest struct {
	Skip    bool   `json:"skip"`
	Subject string `json:"subject"`
	Client  struct {
		ClientName  string `json:"client_name"`
		SkipConsent bool   `json:"skip_consent"`
	} `json:"client"`
	RequestedScope []string       `json:"requested_scope"`
	RequestedAud   []string       `json:"requested_access_token_audience"`
	Context        map[string]any `json:"context"`
}

type redirect struct {
	RedirectTo string `json:"redirect_to"`
	Error      string `json:"error"`
	ErrorDesc  string `json:"error_description"`
}

var loginForm = template.Must(template.New("l").Parse(`<h1>Sign in to {{.Client}}</h1>
<form method="post" action="/login"><input type="hidden" name="challenge" value="{{.Challenge}}">
<input name="email"> <input name="password" type="password"> <label><input type="checkbox" name="remember" value="1"> Remember me</label>
<button name="action" value="login">Sign in</button> <button name="action" value="deny">Cancel</button></form>{{if .Error}}<p>{{.Error}}</p>{{end}}`))

var consentForm = template.Must(template.New("c").Parse(`<h1>{{.Client}} wants access</h1>
<form method="post" action="/consent"><input type="hidden" name="challenge" value="{{.Challenge}}">
{{range .Scopes}}<label><input type="checkbox" name="scope" value="{{.}}" checked> {{.}}</label>{{end}}
<label><input type="checkbox" name="remember" value="1"> Do not ask again</label>
<button name="action" value="allow">Allow</button> <button name="action" value="deny">Deny</button></form>`))

func byID(id string) user {
	for _, u := range users {
		if u.ID == id {
			return u
		}
	}
	return user{}
}

func claims(u user, scopes []string) map[string]any {
	c := map[string]any{}
	for _, s := range scopes {
		switch s {
		case "email":
			c["email"], c["email_verified"] = u.Email, true
		case "profile":
			c["name"] = u.Name
		}
	}
	return c
}

func login(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		ch := r.URL.Query().Get("login_challenge")
		var lr loginRequest
		call("GET", "/admin/oauth2/auth/requests/login", "login_challenge", ch, nil, &lr)
		if lr.Skip {
			log.Printf("skip=true, subject=%s: Hydra already authenticated this browser, accepting without a form", lr.Subject)
			var rd redirect
			call("PUT", "/admin/oauth2/auth/requests/login/accept", "login_challenge", ch, map[string]any{"subject": lr.Subject}, &rd)
			http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
			return
		}
		log.Printf("skip=false: showing the sign-in form for client %q", lr.Client.ClientName)
		loginForm.Execute(w, map[string]string{"Client": lr.Client.ClientName, "Challenge": ch})
		return
	}
	r.ParseForm()
	ch := r.PostForm.Get("challenge")
	var rd redirect
	if r.PostForm.Get("action") == "deny" {
		call("PUT", "/admin/oauth2/auth/requests/login/reject", "login_challenge", ch,
			map[string]any{"error": "access_denied", "error_description": "The user cancelled the login."}, &rd)
		http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
		return
	}
	u, ok := users[r.PostForm.Get("email")]
	if !ok || subtle.ConstantTimeCompare([]byte(u.Password), []byte(r.PostForm.Get("password"))) != 1 {
		log.Printf("wrong email or password; Hydra is not told anything")
		w.WriteHeader(http.StatusUnauthorized)
		loginForm.Execute(w, map[string]string{"Challenge": ch, "Error": "Wrong email or password"})
		return
	}
	remember := r.PostForm.Get("remember") == "1"
	log.Printf("password ok for %s, accepting login (subject=%s, remember=%v)", u.Email, u.ID, remember)
	call("PUT", "/admin/oauth2/auth/requests/login/accept", "login_challenge", ch, map[string]any{
		"subject": u.ID, "remember": remember, "remember_for": 3600, "amr": []string{"pwd"}, "acr": "urn:example:pwd",
	}, &rd)
	http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
}

func consent(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		ch := r.URL.Query().Get("consent_challenge")
		var cr consentRequest
		call("GET", "/admin/oauth2/auth/requests/consent", "consent_challenge", ch, nil, &cr)
		if cr.Skip || cr.Client.SkipConsent {
			log.Printf("consent skip=%v client.skip_consent=%v: granting %v without asking", cr.Skip, cr.Client.SkipConsent, cr.RequestedScope)
			var rd redirect
			call("PUT", "/admin/oauth2/auth/requests/consent/accept", "consent_challenge", ch, map[string]any{
				"grant_scope": cr.RequestedScope, "grant_access_token_audience": cr.RequestedAud,
				"session": map[string]any{"id_token": claims(byID(cr.Subject), cr.RequestedScope)},
			}, &rd)
			http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
			return
		}
		log.Printf("consent skip=false: asking %s about %v", cr.Subject, cr.RequestedScope)
		consentForm.Execute(w, map[string]any{"Client": cr.Client.ClientName, "Challenge": ch, "Scopes": cr.RequestedScope})
		return
	}
	r.ParseForm()
	ch := r.PostForm.Get("challenge")
	var rd redirect
	if r.PostForm.Get("action") == "deny" {
		call("PUT", "/admin/oauth2/auth/requests/consent/reject", "consent_challenge", ch,
			map[string]any{"error": "access_denied", "error_description": "The user denied the request."}, &rd)
		http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
		return
	}
	var cr consentRequest
	call("GET", "/admin/oauth2/auth/requests/consent", "consent_challenge", ch, nil, &cr)
	granted := r.PostForm["scope"]
	log.Printf("user allowed %v (remember=%v)", granted, r.PostForm.Get("remember") == "1")
	call("PUT", "/admin/oauth2/auth/requests/consent/accept", "consent_challenge", ch, map[string]any{
		"grant_scope": granted, "grant_access_token_audience": cr.RequestedAud,
		"remember": r.PostForm.Get("remember") == "1", "remember_for": 0,
		"session": map[string]any{"id_token": claims(byID(cr.Subject), granted)},
	}, &rd)
	http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
}

func main() {
	log.SetFlags(0)
	log.SetPrefix("[login-app] ")
	http.HandleFunc("/login", login)
	http.HandleFunc("/consent", consent)
	addr := os.Getenv("LISTEN")
	fmt.Fprintln(os.Stderr, "login app on", addr)
	log.Fatal(http.ListenAndServeTLS(addr, "tls.crt", "tls.key", nil))
}
```

Note what it sends to Hydra on a successful password check: `subject`, `remember`, `remember_for: 3600`, `amr: ["pwd"]` and `acr`. On the `skip` path it sends only the subject; step 4 shows the consequence.

## Step 3: read the driver and the run script

`browser.mjs` drives Chrome over the DevTools protocol, prints every document request with its status, decodes the first authorization request, fills the forms and lists the cookies:

```javascript
// Test driver for Lab 08: controls headless Chrome over the DevTools protocol (Node's built-in WebSocket).
// Usage: node browser.mjs DEBUG_PORT APP_URL
const [, , debugPort, app] = process.argv;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const clean = (s) => String(s).replace(uuid, "<client_id>")
  .replace(/(challenge|verifier|code|state|nonce|code_challenge)=[^&\s]+/g, "$1=…");

const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok) => ws.addEventListener("open", ok, { once: true }));
let seq = 0;
const pending = new Map(), waiters = [], docs = new Map();
let firstAuthorize = null, lastCallback = null;
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === "Network.requestWillBeSent" && m.params.type === "Document") {
    const p = m.params;
    if (p.redirectResponse) {
      const prev = docs.get(p.requestId);
      console.log(`  ${prev.method.padEnd(4)} ${clean(prev.url)} -> ${p.redirectResponse.status}`);
    }
    if (!firstAuthorize && p.request.url.includes("/oauth2/auth?")) firstAuthorize = p.request.url;
    if (p.request.url.includes("/callback?")) lastCallback = p.request.url;
    docs.set(p.requestId, { method: p.request.method, url: p.request.url });
  }
  if (m.method === "Network.responseReceived" && m.params.type === "Document") {
    const d = docs.get(m.params.requestId);
    console.log(`  ${d.method.padEnd(4)} ${clean(d.url)} -> ${m.params.response.status}`);
  }
  for (const w of [...waiters]) if (w.method === m.method) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m.params); }
});
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params }));
});
const once = (method) => new Promise((resolve) => waiters.push({ method, resolve }));
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true })).result.result.value;
const settle = () => new Promise((r) => setTimeout(r, 400));
const step = (s) => console.log(`\n== ${s}`);
async function go(url) { const l = once("Page.loadEventFired"); await send("Page.navigate", { url }); await l; await settle(); }
async function click(selector) { const l = once("Page.loadEventFired"); await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); await l; await settle(); }
const text = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ""`);
async function fill(fields) {
  for (const [n, v] of Object.entries(fields)) {
    await evaluate(`(() => { const e = document.querySelector('input[name="${n}"]'); if (e.type === "checkbox") e.checked = ${!!v}; else e.value = ${JSON.stringify(v)}; })()`);
  }
}
async function showApp() {
  console.log(`  page: ${await text("#who")}`);
  const scope = await text("#scope");
  if (scope) {
    console.log(`  page: ${scope}`);
    const c = JSON.parse(await text("#claims"));
    const keep = ["iss", "sub", "aud", "acr", "amr", "email", "email_verified", "name"];
    console.log(`  ID token claims: ${JSON.stringify(Object.fromEntries(keep.filter((k) => k in c).map((k) => [k, c[k]]))).replace(uuid, "<client_id>")}`);
    console.log(`  ID token also has: ${Object.keys(c).filter((k) => !keep.includes(k)).sort().join(", ")}`);
    console.log(`  UserInfo response: ${(await text("#userinfo")).replace(uuid, "<client_id>").replace(/[0-9]{10}/g, "<time>")}`);
  }
}

await send("Page.enable");
await send("Network.enable");

step("1. Asha opens Reports and clicks Sign in");
await go(`${app}/`);
await showApp();
await click("#signin");
const q = new URL(firstAuthorize).searchParams;
console.log("  authorization request parameters:");
for (const [k, v] of q) {
  const shown = ["state", "nonce", "code_challenge"].includes(k) ? `(${v.length} characters)` : v.replace(uuid, "<client_id>");
  console.log(`    ${k.padEnd(22)} ${shown}`);
}
console.log(`  page: ${await text("h1")}`);

step("2. She signs in (Remember me ticked) and allows the requested scopes (Do not ask again ticked)");
await fill({ email: "asha@example.com", password: "asha-demo-password", remember: true });
await click('button[value="login"]');
console.log(`  page: ${await text("h1")}`);
await fill({ remember: true });
await click('button[value="allow"]');
await showApp();
const firstCallback = lastCallback;

step("3. Cookies the browser now holds");
const { cookies } = (await send("Network.getCookies", { urls: [`${app}/`, "https://auth.example.com:23850/", "https://auth.example.com:23853/"] })).result;
for (const c of cookies.sort((a, b) => a.name.localeCompare(b.name))) {
  console.log(`  ${c.name.replace(/_[0-9a-f]{6,}$/, "_<client hash>").padEnd(36)} host=${c.domain.padEnd(16)} httpOnly=${c.httpOnly} secure=${c.secure} sameSite=${(c.sameSite ?? "-").padEnd(4)} ${c.session ? "session" : "expires in " + Math.round((c.expires * 1000 - Date.now()) / 60e3) + " min"}`);
}

step("4. She signs out of Reports only, then signs in again");
await click("form[action='/logout'] button");
await showApp();
await click("#signin");
await showApp();

step("5. The callback URL from step 2 is opened again (a leaked or replayed redirect)");
await go(firstCallback);
console.log(`  page: ${(await evaluate("document.body.innerText")).trim()}`);
ws.close();
```

`result.py` turns a token response or a redirect back to Reports into one line:

```python
"""Summarises a token response (JSON on stdin) or a redirect back to the client (URL on stdin) in one line."""
import json
import sys
import urllib.parse

s = sys.stdin.read().strip()
if s.startswith("{"):
    d = json.loads(s)
    if "access_token" in d:
        print("tokens issued: " + ", ".join(k for k in ("access_token", "id_token", "refresh_token") if k in d))
    else:
        print(f"{d['error']}: {d.get('error_description', '')}")
else:
    q = urllib.parse.parse_qs(urllib.parse.urlsplit(s).query)
    if "code" in q:
        print("redirect to Reports with a code")
    else:
        print(f"redirect to Reports with error={q.get('error', ['?'])[0]}: {q.get('error_description', [''])[0]}")
```

`run.sh` generates a throwaway certificate for both host names, builds the two apps, starts both Hydras, registers the client, runs the browser part, then the curl probes:

```bash
#!/usr/bin/env bash
# Lab 08: authorization code flow with PKCE through Hydra v26.2.0, with oauth2.pkce.enforced: true.
# Part 1: a real browser (headless Chrome) through the Reports app, Hydra and the login and consent app.
# Part 2: curl probes what Hydra enforces, against this Hydra and against one with the default configuration.
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
PUB=https://auth.example.com:23850 ADM=http://127.0.0.1:23851 APP=https://app.example.com:23852
DPUB=https://auth.example.com:23854 DADM=http://127.0.0.1:23855
CB=$APP/callback
RUN=$(mktemp -d -p . tmp.XXXX)
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null; wait 2>/dev/null; rm -rf "$RUN" bin tls.crt tls.key' EXIT
MAP=(--cacert tls.crt --connect-to auth.example.com::127.0.0.1: --connect-to app.example.com::127.0.0.1:)
wait_http() { for _ in $(seq 1 100); do curl -s -o /dev/null "${MAP[@]}" "$1" && return; sleep 0.2; done; echo "timeout: $1"; exit 1; }
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
qp() { python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query).get(sys.argv[2],[""])[0])' "$1" "$2"; }

# One throwaway certificate for both lab host names; Chrome trusts it by its public key hash.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=auth.example.com \
  -addext "subjectAltName=DNS:auth.example.com,DNS:app.example.com" -keyout tls.key -out tls.crt 2>/dev/null
SPKI=$(openssl x509 -in tls.crt -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
(cd loginapp && GOPROXY=off go build -o ../bin/loginapp .) || exit 1
(cd webapp && GOPROXY=off go build -o ../bin/webapp .) || exit 1

$HYDRA serve all --sqa-opt-out -c hydra.yml > "$RUN/hydra.log" 2>&1 & PIDS+=($!)
$HYDRA serve all --sqa-opt-out -c hydra-default.yml > "$RUN/hydra-default.log" 2>&1 & PIDS+=($!)
wait_http $ADM/health/ready; wait_http $DADM/health/ready; wait_http $PUB/health/ready
echo "hydra $($HYDRA version | awk '/^Version/{print $2}'), $(go version | cut -d' ' -f3), $(google-chrome --version)"

register() { curl -s -X POST "$1/admin/clients" -H 'Content-Type: application/json' -d '{"client_name":"Reports",
  "redirect_uris":["'$CB'"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],
  "scope":"openid email profile offline_access","token_endpoint_auth_method":"client_secret_basic"}'; }
C=$(register $ADM); ID=$(echo "$C" | j 'd["client_id"]'); SECRET=$(echo "$C" | j 'd["client_secret"]')
echo "registered client Reports: confidential (client_secret_basic), redirect_uri $CB"

echo
echo "######## Part 1: Asha's browser"
HYDRA_ADMIN_URL=$ADM LISTEN=127.0.0.1:23853 ./bin/loginapp > "$RUN/login.log" 2>&1 & PIDS+=($!)
CLIENT_ID=$ID CLIENT_SECRET=$SECRET ./bin/webapp > "$RUN/webapp.log" 2>&1 & PIDS+=($!)
wait_http https://auth.example.com:23853/health; wait_http $APP/
mkdir -p "$RUN/chrome"
google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PWD/$RUN/chrome" \
  --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP auth.example.com 127.0.0.1" \
  --ignore-certificate-errors-spki-list="$SPKI" --remote-debugging-port=23856 about:blank > /dev/null 2>&1 & PIDS+=($!)
wait_http http://127.0.0.1:23856/json/version
node browser.mjs 23856 $APP || exit 1
echo
echo "== What the Reports app logged during part 1, then what the login app logged"
sed -E 's/[0-9a-f]{8}-[0-9a-f-]{27}/<id>/g; s/txn [A-Z2-7]{6}/txn ……/; s/client [0-9a-f]{8}[.][.][.]/client <client_id>/; s/^/  /' "$RUN/webapp.log"
grep -v 'login app on' "$RUN/login.log" | sed 's/^/  /'

echo
echo "######## Part 2: what Hydra enforces (curl plays the browser, the admin API plays the login app)"
# authorize PUBLIC ADMIN EXTRA_QUERY: runs the front channel up to the redirect back to Reports; prints how far it got and that URL
authorize() {
  local jar; jar=$(mktemp -p "$RUN")
  local B=(curl -s "${MAP[@]}" -b "$jar" -c "$jar" -o /dev/null -w '%{redirect_url}')
  local loc; loc=$("${B[@]}" "$1/oauth2/auth?client_id=$ID&response_type=code&scope=openid&redirect_uri=$CB&state=st-$RANDOM$RANDOM$3")
  local ch; ch=$(qp "$loc" login_challenge)
  [ -z "$ch" ] && { echo "before-login $loc"; return; }
  loc=$(curl -s -X PUT "$2/admin/oauth2/auth/requests/login/accept?login_challenge=$ch" -d '{"subject":"user-7f3c2a"}' | j 'd["redirect_to"]')
  loc=$("${B[@]}" "$loc")
  loc=$(curl -s -X PUT "$2/admin/oauth2/auth/requests/consent/accept?consent_challenge=$(qp "$loc" consent_challenge)" -d '{"grant_scope":["openid"]}' | j 'd["redirect_to"]')
  echo "after-consent $("${B[@]}" "$loc")"
}
token() { curl -s "${MAP[@]}" -u "$ID:$SECRET" "$1/oauth2/token" \
  -d grant_type=authorization_code --data-urlencode "code=$(qp "${2#* }" code)" -d "redirect_uri=$CB" "${@:3}"; }
result() { python3 -I result.py; }
show() { printf '  %-50s %s\n' "$1" "$2"; }
front() { echo "${1#* }" | result | sed "s/^/(${1%% *}) /"; }
V=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
CH=$(printf %s "$V" | openssl dgst -sha256 -binary | basenc --base64url | tr -d '=')

echo
echo "== 6. Discovery: what Hydra advertises"
curl -s "${MAP[@]}" $PUB/.well-known/openid-configuration |
  j '"  code_challenge_methods_supported: " + json.dumps(d["code_challenge_methods_supported"]) + "\n  token_endpoint_auth_methods_supported: " + json.dumps(d["token_endpoint_auth_methods_supported"])'
echo
echo "== 7. This Hydra (oauth2.pkce.enforced: true), confidential client Reports"
R=$(authorize $PUB $ADM ""); show "no code_challenge" "$(front "$R")"
R=$(authorize $PUB $ADM "&code_challenge=$V&code_challenge_method=plain"); show "code_challenge_method=plain" "$(front "$R")"
R=$(authorize $PUB $ADM "&code_challenge=$CH"); show "code_challenge without a method" "$(front "$R")"
R=$(authorize $PUB $ADM "&code_challenge=$CH&code_challenge_method=S256"); show "S256: authorization response" "$(front "$R")"
show "S256: token request with a wrong code_verifier" "$(token $PUB "$R" -d "code_verifier=${V%?}A" | result)"
R=$(authorize $PUB $ADM "&code_challenge=$CH&code_challenge_method=S256")
show "S256: token request with the right code_verifier" "$(token $PUB "$R" -d "code_verifier=$V" | result)"
echo
echo "== 8. The same client on a Hydra with the default configuration (no pkce settings)"
C=$(register $DADM); ID=$(echo "$C" | j 'd["client_id"]'); SECRET=$(echo "$C" | j 'd["client_secret"]')
R=$(authorize $DPUB $DADM ""); show "no code_challenge" "$(front "$R")"
show "token request without any code_verifier" "$(token $DPUB "$R" | result)"
echo
echo "== 9. The errors this Hydra logged"
python3 - "$RUN/hydra.log" <<'EOF'
import json, sys
seen = set()
for line in open(sys.argv[1]):
    try:
        d = json.loads(line)
    except ValueError:
        continue
    desc = d.get("error", {}).get("message") if isinstance(d.get("error"), dict) else None
    key = (d.get("msg"), desc)
    if d.get("level") == "error" and key not in seen:
        seen.add(key)
        print(f"  level={d['level']} msg={d.get('msg')!r}" + (f" error={desc!r}" if desc else ""))
EOF
```

In part 2, the `authorize` function is the front channel without a browser: curl requests `/oauth2/auth`, accepts the login and consent through the admin API (as the login app would), and follows Hydra's redirects until Hydra sends the browser back to Reports. It prints `before-login` if Hydra refused before showing the login page, `after-consent` if it got that far.

## Step 4: run it

```bash
cd demos/06-labs/lab-08-hydra-pkce
./run.sh
```

Output (Hydra v26.2.0, Go 1.27.4, Google Chrome 148.0.7778.178, Node v26.2.0, curl 8.14.1, captured 2026-11-29):

```text
hydra v26.2.0, go1.27.4, Google Chrome 148.0.7778.178 
registered client Reports: confidential (client_secret_basic), redirect_uri https://app.example.com:23852/callback

######## Part 1: Asha's browser

== 1. Asha opens Reports and clicks Sign in
  GET  https://app.example.com:23852/ -> 200
  page: Reports
  GET  https://app.example.com:23852/login -> 303
  GET  https://auth.example.com:23850/oauth2/auth?client_id=<client_id>&code_challenge=…&code_challenge_method=S256&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23852%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23853/login?login_challenge=… -> 200
  authorization request parameters:
    client_id              <client_id>
    code_challenge         (43 characters)
    code_challenge_method  S256
    nonce                  (26 characters)
    redirect_uri           https://app.example.com:23852/callback
    response_type          code
    scope                  openid email profile
    state                  (26 characters)
  page: Sign in to Reports

== 2. She signs in (Remember me ticked) and allows the requested scopes (Do not ask again ticked)
  POST https://auth.example.com:23853/login -> 302
  GET  https://auth.example.com:23850/oauth2/auth?client_id=<client_id>&code_challenge=…&code_challenge_method=S256&login_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23852%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23853/consent?consent_challenge=… -> 200
  page: Reports wants access
  POST https://auth.example.com:23853/consent -> 302
  GET  https://auth.example.com:23850/oauth2/auth?client_id=<client_id>&code_challenge=…&code_challenge_method=S256&consent_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23852%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23852/callback?code=…&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23852/ -> 200
  page: Signed in as user-7f3c2a
  page: Granted scope: openid email profile
  ID token claims: {"iss":"https://auth.example.com:23850/","sub":"user-7f3c2a","aud":["<client_id>"],"acr":"urn:example:pwd","amr":["pwd"],"email":"asha@example.com","email_verified":true,"name":"Asha"}
  ID token also has: at_hash, auth_time, exp, iat, jti, nonce, rat, sid
  UserInfo response: {"acr":"urn:example:pwd","amr":["pwd"],"aud":["<client_id>"],"auth_time":<time>,"email":"asha@example.com","email_verified":true,"iat":<time>,"iss":"https://auth.example.com:23850/","name":"Asha","rat":<time>,"sub":"user-7f3c2a"}

== 3. Cookies the browser now holds
  __Host-session                       host=app.example.com  httpOnly=true secure=true sameSite=Lax  session
  ory_hydra_consent_csrf_<client hash> host=auth.example.com httpOnly=true secure=true sameSite=None expires in 30 min
  ory_hydra_login_csrf_<client hash>   host=auth.example.com httpOnly=true secure=true sameSite=None expires in 30 min
  ory_hydra_session                    host=auth.example.com httpOnly=true secure=true sameSite=None expires in 60 min

== 4. She signs out of Reports only, then signs in again
  POST https://app.example.com:23852/logout -> 303
  GET  https://app.example.com:23852/ -> 200
  page: Reports
  GET  https://app.example.com:23852/login -> 303
  GET  https://auth.example.com:23850/oauth2/auth?client_id=<client_id>&code_challenge=…&code_challenge_method=S256&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23852%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23853/login?login_challenge=… -> 302
  GET  https://auth.example.com:23850/oauth2/auth?client_id=<client_id>&code_challenge=…&code_challenge_method=S256&login_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23852%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23853/consent?consent_challenge=… -> 302
  GET  https://auth.example.com:23850/oauth2/auth?client_id=<client_id>&code_challenge=…&code_challenge_method=S256&consent_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23852%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23852/callback?code=…&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23852/ -> 200
  page: Signed in as user-7f3c2a
  page: Granted scope: openid email profile
  ID token claims: {"iss":"https://auth.example.com:23850/","sub":"user-7f3c2a","aud":["<client_id>"],"email":"asha@example.com","email_verified":true,"name":"Asha"}
  ID token also has: at_hash, auth_time, exp, iat, jti, nonce, rat, sid
  UserInfo response: {"aud":["<client_id>"],"auth_time":<time>,"email":"asha@example.com","email_verified":true,"iat":<time>,"iss":"https://auth.example.com:23850/","name":"Asha","rat":<time>,"sub":"user-7f3c2a"}

== 5. The callback URL from step 2 is opened again (a leaked or replayed redirect)
  GET  https://app.example.com:23852/callback?code=…&scope=openid+email+profile&state=… -> 400
  page: no login in progress in this browser

== What the Reports app logged during part 1, then what the login app logged
  [app] listening on https://app.example.com:23852, issuer https://auth.example.com:23850/, client <client_id>
  [app] GET  /login    -> 303 to Hydra (state, nonce and PKCE verifier stored server-side under txn ……...)
  [app] GET  /callback -> 303 / (state ok, code exchanged with the PKCE verifier, ID token valid, nonce ok, at_hash ok, sub=user-7f3c2a)
  [app] POST /logout   -> 303 / (local session deleted; Hydra's own session is untouched)
  [app] GET  /login    -> 303 to Hydra (state, nonce and PKCE verifier stored server-side under txn ……...)
  [app] GET  /callback -> 303 / (state ok, code exchanged with the PKCE verifier, ID token valid, nonce ok, at_hash ok, sub=user-7f3c2a)
  [app] GET  /callback -> 400 no login in progress in this browser
  [login-app] -> hydra admin GET /admin/oauth2/auth/requests/login -> 200
  [login-app] skip=false: showing the sign-in form for client "Reports"
  [login-app] password ok for asha@example.com, accepting login (subject=user-7f3c2a, remember=true)
  [login-app] -> hydra admin PUT /admin/oauth2/auth/requests/login/accept -> 200
  [login-app] -> hydra admin GET /admin/oauth2/auth/requests/consent -> 200
  [login-app] consent skip=false: asking user-7f3c2a about [openid email profile]
  [login-app] -> hydra admin GET /admin/oauth2/auth/requests/consent -> 200
  [login-app] user allowed [openid email profile] (remember=true)
  [login-app] -> hydra admin PUT /admin/oauth2/auth/requests/consent/accept -> 200
  [login-app] -> hydra admin GET /admin/oauth2/auth/requests/login -> 200
  [login-app] skip=true, subject=user-7f3c2a: Hydra already authenticated this browser, accepting without a form
  [login-app] -> hydra admin PUT /admin/oauth2/auth/requests/login/accept -> 200
  [login-app] -> hydra admin GET /admin/oauth2/auth/requests/consent -> 200
  [login-app] consent skip=true client.skip_consent=false: granting [openid email profile] without asking
  [login-app] -> hydra admin PUT /admin/oauth2/auth/requests/consent/accept -> 200

######## Part 2: what Hydra enforces (curl plays the browser, the admin API plays the login app)

== 6. Discovery: what Hydra advertises
  code_challenge_methods_supported: ["plain", "S256"]
  token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "private_key_jwt", "none"]

== 7. This Hydra (oauth2.pkce.enforced: true), confidential client Reports
  no code_challenge                                  (after-consent) redirect to Reports with error=invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must include a code_challenge when performing the authorize code flow, but it is missing.
  code_challenge_method=plain                        (after-consent) redirect to Reports with error=invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must use code_challenge_method=S256, plain is not allowed.
  code_challenge without a method                    (after-consent) redirect to Reports with error=invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must use code_challenge_method=S256, plain is not allowed.
  S256: authorization response                       (after-consent) redirect to Reports with a code
  S256: token request with a wrong code_verifier     invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. The PKCE code challenge did not match the code verifier.
  S256: token request with the right code_verifier   tokens issued: access_token, id_token

== 8. The same client on a Hydra with the default configuration (no pkce settings)
  no code_challenge                                  (after-consent) redirect to Reports with a code
  token request without any code_verifier            tokens issued: access_token, id_token

== 9. The errors this Hydra logged
  level=error msg='An error occurred' error='the OAuth 2.0 Authorization request must be aborted'
  level=error msg='An error occurred' error='invalid_request'
  level=error msg='An error occurred' error='invalid_grant'
```

A second run produced identical output: the driver and the scripts replace every random value (client ID, challenges, codes, `state`, `nonce`, times) before printing.

## Reading the output

### Steps 1 and 2: the flow, redirect by redirect

- **The authorization request** carries `client_id`, `redirect_uri`, `response_type=code`, `scope=openid email profile`, a 26-character `state` and `nonce` (`crypto/rand.Text`), and a 43-character `code_challenge` with `code_challenge_method=S256`: the base64url SHA-256 of a 43-character verifier from `oauth2.GenerateVerifier` (32 random bytes).
- Hydra answered `302` to the login app with a `login_challenge`. After the password, the login app accepted the login and sent the browser back to `/oauth2/auth` with a `login_verifier`; Hydra then sent it to consent with a `consent_challenge`, and after consent back once more with a `consent_verifier`. Only then did Hydra issue the code, with `303` to `/callback?code=…&scope=…&state=…`. The scopes granted are in the redirect so the client can see if fewer were granted than asked.
- The app's log line for the callback lists its checks: state, code exchange with the verifier, ID token, nonce, `at_hash`.
- The ID token has `iss` (with the trailing slash Hydra was configured with), `sub` (the login app's user ID, not the email), `aud` (the client ID), `acr` and `amr` (exactly what the login app sent), and `email`, `email_verified` and `name` (what the consent app put in `session.id_token` for the granted scopes). UserInfo returned the same claims. Hydra never saw a password; everything about Asha came from the login app.

### Step 3: cookies

- Reports: only `__Host-session` remains, a session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`). `__Host-txn` was deleted by the callback.
- Hydra: `ory_hydra_login_csrf_<client hash>` and `ory_hydra_consent_csrf_<client hash>` tie the login and consent round trips to this browser and expire after 30 minutes; `ory_hydra_session` is Hydra's own login session, kept for 60 minutes because the login app sent `remember: true, remember_for: 3600`. All three are `SameSite=None` and `Secure`, Hydra's defaults for HTTPS issuers ([[03 - Cookies in Depth]]).

### Step 4: two sessions, two logouts

Signing out of Reports deleted Reports' session only. The next sign-in went through Hydra, which found `ory_hydra_session` and reported `skip=true` to the login app; the login app accepted without a form. The consent was remembered too (`Do not ask again`), so the consent app accepted without a screen. Asha saw no page between clicking Sign in and being signed in. This is single sign-on with one application, and it is also why "sign out" in one app does not mean signed out ([[06 - Logout and Why It Is Hard]]).

Note the second ID token: it has no `acr` and no `amr`. The login app's `skip` branch accepted with only the subject, and Hydra did not carry over the values from the first login. An app that requires `acr` would refuse this login. A login provider must send the assurance values again on the skip path, typically from what it stored when the user really authenticated; check what yours does ([[09 - Hydra and Kratos Together]] covers Kratos as the login provider). `auth_time` in UserInfo stayed at the first login, as it should: no new authentication happened.

### Step 5: a replayed callback

The callback URL from step 2, with a real code and the real `state`, was opened again. Reports answered `400 no login in progress in this browser`: the attempt was deleted on first use and the `__Host-txn` cookie is gone. Hydra was never asked. If Reports had redeemed the code anyway, Hydra would have refused a second redemption and revoked the tokens from the first ([[03 - Authorization Code Flow with PKCE]]).

### Steps 6 to 8: what enforcement does

- **Discovery** lists `code_challenge_methods_supported: ["plain", "S256"]`, yet the next lines show `plain` refused. Discovery does not describe the PKCE policy, so a client cannot learn from it that PKCE is mandatory or that `plain` is unusable.
- **No challenge**: refused with `invalid_request`, "Clients must include a code_challenge when performing the authorize code flow, but it is missing." This is the line `oauth2.pkce.enforced` adds (`validateNoPKCE` in `fosite/handler/pkce/handler.go`). It applies to Reports although Reports is a confidential client; `enforced_for_public_clients` would not have refused it.
- **`plain`** and **a challenge without a method** are both refused: "Clients must use code_challenge_method=S256, plain is not allowed." A missing method means `plain`, because RFC 7636 §4.3 says `code_challenge_method` "defaults to "plain" if not present in the request". Hydra refuses `plain` regardless of the enforcement setting.
- **Every refusal came after consent** (`after-consent`). Hydra runs these checks on the authorization request only when it is about to issue the code, so Asha logs in, consents, and then the app receives an error. Watch for `invalid_request` errors on the client's callback in monitoring; the user sees only that "something went wrong".
- **Wrong verifier**: `invalid_grant`, "The PKCE code challenge did not match the code verifier." This lab deliberately does not try that code a second time; see [[03 - Authorization Code Flow with PKCE]] for why that matters on Hydra.
- **Right verifier**: tokens issued (access token and ID token; no refresh token because `offline_access` was not requested).
- **Default Hydra** (step 8): the same client without any challenge got a code, and the token request without any verifier got tokens. Nothing failed, and the default Hydra logged nothing about PKCE (only its usual "must be aborted" lines for the login and consent hops); the protection was simply absent.

### Step 9: Hydra's log

Three distinct messages (the script prints each one once, for the whole log of this Hydra, Part 1 included). Only two are refusals: `invalid_request` from the PKCE checks in step 7 and `invalid_grant` from the wrong verifier. The first, "the OAuth 2.0 Authorization request must be aborted", is not a refusal: Hydra logs it at `error` level every time it sends the browser to the login or consent UI (`oAuth2Authorize` in `oauth2/handler.go` logs `consent.ErrAbortOAuth2Request` and returns), so every normal login and consent hop in Part 1 and Part 2 produced it. [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] counts them: one per redirect to the UI. The descriptions in the redirects are more useful than the log lines; [[06 - Reading Ory Logs and Errors]] explains how to get more detail.

## Expected browser behaviour

Run the stack by hand and use a visible browser:

```bash
./run.sh   # once, to check everything builds; then start the pieces by hand, as run.sh does, and keep them running
SPKI=$(openssl x509 -in tls.crt -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
google-chrome --user-data-dir="$(mktemp -d)" --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP auth.example.com 127.0.0.1" \
  --ignore-certificate-errors-spki-list="$SPKI" https://app.example.com:23852/
```

(`run.sh` deletes `tls.crt` on exit; when starting the pieces by hand, generate it with the same `openssl req` line first.)

- **Reports** shows "Reports" and a Sign in link. Clicking it shows "Sign in to Reports" on `auth.example.com:23853`, a bare form with Remember me, then "Reports wants access" with three ticked scopes, then "Signed in as user-7f3c2a" with the claims.
- **Network tab** ("Preserve log" on): the redirect chain from step 1 and 2, the `303` from Hydra to `/callback`, and no request from the browser to `/oauth2/token`: the code exchange is server to server.
- **Application tab**: the cookies from step 3, under two different hosts.
- **Sign out of Reports, then Sign in**: no form appears, as in step 4. To get the form back, delete `ory_hydra_session` or wait an hour.
- **Change `code_challenge_method=S256` to `plain` in the address bar** on Hydra's `/oauth2/auth` URL before it redirects (copy it from the Network tab, edit, paste): you log in and consent, then land on Reports' callback with `error=invalid_request`, and Reports shows its "authorization server said" error.

## How to verify success

- [ ] `./run.sh` output matches the captured output line for line.
- [ ] Step 2 ends with "Signed in as user-7f3c2a" and the ID token claims include `acr` and `amr`; step 4's do not, and you can explain why.
- [ ] Step 7 refuses all three malformed requests `after-consent` and the wrong verifier with `invalid_grant`.
- [ ] Step 8 shows the default Hydra issuing tokens without PKCE.
- [ ] You can explain why Reports uses `SameSite=Lax`, not `Strict`, on `__Host-txn`, and why `Strict` would still work with this lab's host names.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `oidc: issuer URL provided to client (…) did not match the issuer URL returned by provider (…)` at Reports start-up | The `-issuer` flag differs from `urls.self.issuer` (trailing slash) | Use exactly `https://auth.example.com:23850/` |
| Reports start-up fails with `x509: certificate signed by unknown authority` | `tls.crt` regenerated after Hydra started, or missing | Restart everything after generating the certificate |
| `go: ... module lookup disabled by GOPROXY=off` | The modules are not in your Go module cache | Run `go mod download` in `webapp/` once with network access |
| Callback shows `state does not match` | The browser started two logins and finished the older one: the second `/login` replaced the `__Host-txn` cookie | Start one login at a time |
| Callback shows `no login in progress in this browser` on a normal login | `__Host-txn` was not stored or not sent: cookies blocked for `app.example.com`, or the app reached under another host name than the redirect URI's | Allow cookies for `app.example.com`; `__Host-` cookies need HTTPS and the exact host |
| `error=invalid_request ... code_challenge ... missing` for one client only | That client's library does not send PKCE | Enable S256 in the client (`oauth2.S256ChallengeOption` in Go, `use_pkce` in Grafana) |
| `invalid_grant` "does not match the redirection URI" | The token request's `redirect_uri` differs from the authorization request's | Use one constant for both |
| `invalid_client` at the token endpoint | Secret wrong, or `client_secret_post` sent to a `client_secret_basic` client | `AuthStyleInHeader` matches `client_secret_basic` |
| `bind: address already in use` | A previous run is still alive | Stop the old `hydra`, `loginapp` and `webapp` processes |

## Cleanup

`run.sh` stops both Hydras, both apps and Chrome on exit and deletes the binaries, the certificate and its temporary directory. Hydra uses in-memory storage, so nothing persists.

## Extension exercises

1. **Public client.** Register a second client with `token_endpoint_auth_method: none` and a loopback redirect, and reuse the CLI from [[04 - Authorization Code with PKCE in Hydra]] against this Hydra. Confirm it works unchanged with enforcement on.
2. **Refresh tokens.** Request `offline_access`, store the refresh token in the session, and add a `/refresh` endpoint. Use the refresh token twice and observe Hydra revoke the whole family ([[05 - Refresh Tokens and Rotation]]).
3. **Fix the skip path.** Make the login app remember `acr` and `amr` in the login session's `context` (sent on accept) and send them again on the skip path. Rerun step 4 and confirm the claims come back.
4. **RP-initiated logout.** Add a "Sign out everywhere" button that sends the browser to Hydra's `end_session_endpoint` with `id_token_hint` and `post_logout_redirect_uri`, and confirm the next sign-in shows the form again ([[08 - Logout in Hydra]]).
5. **Pushed state.** Replace the in-memory `txns` map with an encrypted, authenticated cookie (AES-GCM with a server key), so that Reports can run as several instances. List what you must still protect against (replay within 10 minutes).
6. **Monitoring.** Write a log query that alerts when Reports' callback receives `error=invalid_request` more than five times in ten minutes, and explain why that would catch a client misconfiguration after a deployment.

## Key takeaways

- The authorization code flow is a sequence of redirects through three parties; the code is the only thing that crosses the front channel, and PKCE ties it to the client instance that asked for it.
- Turn on `oauth2.pkce.enforced: true` in Hydra once every client sends S256. Clients that forget PKCE then fail loudly instead of silently losing protection.
- Hydra refuses `plain` and a missing method in every configuration, but it checks PKCE only after login and consent, so failures surface on the client's callback.
- The client owns `state`, `nonce` and the verifier: per attempt, server-side, single-use, checked before the code is redeemed. Libraries do the exchange and the signature; `nonce` and `at_hash` are your code.
- Hydra signs whatever the login app tells it. The login app's skip path must repeat `acr` and `amr`, or later tokens lose them.
- Signing out of an app does not sign the user out of Hydra; with a remembered login and consent, the next sign-in is invisible.

## Common misconceptions

- **"PKCE is for mobile apps."** RFC 9700 §2.1.1 applies it to "all kinds of OAuth clients, including web applications"; Reports is a confidential web app using it.
- **"If discovery lists `plain`, the server accepts `plain`."** Hydra lists it and refuses it (step 6 and 7).
- **"A confidential client's secret makes PKCE redundant."** The secret proves which client redeems the code, not which browser session it belongs to; PKCE and `state` bind the code to the attempt ([[05 - state, nonce and PKCE - Who Protects Against What]]).
- **"`enforced_for_public_clients` is enough for everyone."** It does not touch confidential clients; step 8's default behaviour still applies to them.
- **"Logging out of the app logs the user out."** Step 4 signed straight back in through Hydra's session.
- **"Hydra authenticates the user."** The login app did; Hydra recorded its decision.

## Self-check questions

1. Which three values does Reports generate per login attempt, where does each travel, and where is each checked?
2. Why are all of step 7's refusals marked `after-consent`, and what does Asha experience when a client sends `plain`?
3. Step 8's default Hydra issued tokens with no PKCE at all. Which RFC 9700 requirement does that leave to the client alone, and what does `oauth2.pkce.enforced` change?
4. Why did the second ID token in step 4 lack `acr` and `amr`, and why did `auth_time` not change?
5. What would happen to the login flow if Reports set `SameSite=Strict` on `__Host-txn`, here and with an authorization server on another site?
6. In step 5, which two independent mechanisms would each stop a replayed callback?

> [!success]- Answers
> 1. `state` (to Hydra and back in the callback URL; compared with the stored value first), `nonce` (to Hydra, back inside the ID token; compared after validation) and the PKCE verifier (only its S256 hash goes to Hydra; the verifier itself goes to the token endpoint, where Hydra compares). All three are stored server-side under the `__Host-txn` cookie.
> 2. Hydra validates the PKCE parameters of the authorization request when it is about to issue the code, which is after the login and consent round trips. Asha signs in and consents, then lands on Reports' callback with `error=invalid_request`, and Reports shows an error.
> 3. "Clients MUST prevent authorization code injection attacks"; with optional PKCE, whether a code is protected depends on each client remembering to send a challenge. `oauth2.pkce.enforced` makes Hydra refuse any authorization request without an S256 challenge, for every client.
> 4. The login app's skip branch accepted the login with only `subject`, and Hydra did not copy the earlier `acr`/`amr`. `auth_time` is the time of the actual authentication, which was the first login; skipping the form is not a new authentication.
> 5. In this lab, nothing: `app.example.com` and `auth.example.com` share the registrable domain `example.com`, so every hop is same-site and the browser sends `Strict` cookies (a rerun with `Strict` on 2026-12-04 signed in normally). With an authorization server on another site (GitHub, for example), the callback is a navigation started from that site, so the browser would not send `__Host-txn` and every login would fail with "no login in progress in this browser". `Lax` works in both cases.
> 6. Reports deletes the attempt on first use, so the second callback finds no `state` or verifier. Independently, Hydra refuses a second redemption of a code and revokes the tokens from the first.

## Exercises

1. From the output, write down every parameter that appeared in the front channel (URLs) and every one that appeared only in the back channel. Which of them would be dangerous in a `Referer` header or a proxy log?
2. Change the login app's `remember_for` to `0` and rerun step 4. Check the `ory_hydra_session` cookie's lifetime and compare with [[03 - The Login and Consent Challenge Flow]].
3. Register Reports with only `scope: openid email` and rerun. What does the consent page show, and what does the `scope` parameter in the callback say?
4. Draw the sequence diagram for step 4 (second sign-in) with only the requests that actually happened.

## What changed in your mental model?

Before: the authorization code flow is "redirect to the login page, get a code, swap it for tokens". After: it is a chain of at least eight redirects across three parties, held together by values the client creates and checks (`state`, `nonce`, the PKCE verifier) and by cookies each party keeps for itself. The authorization server enforces only what it is configured to enforce, and Hydra's most important PKCE switch is off by default. The login app is the real authority on who the user is and how they authenticated, and every sign-in after the first can be invisible to the user.

## Can you explain this to a teammate?

A teammate says: "Our web app is a confidential client with a secret, so we skipped PKCE, and Hydra is happy with that." In two minutes, using steps 7 and 8 of the output and RFC 9700 §2.1.1, explain why you want `oauth2.pkce.enforced: true` and what changes for their app (one option in their OAuth library).

## Red-team this design

> A team runs Hydra with default PKCE settings. Their single-page app is registered as a confidential client and the client secret is in the JavaScript bundle. The app generates `state` once per page load and reuses it for every login attempt, stores the PKCE verifier in `localStorage`, and the login provider accepts every skipped login with only the subject. The callback page reads the `code` from the URL and also logs the full URL to an analytics service. The redirect URI is registered as `https://app.example.com/` and the app routes `/?code=` to the callback handler.

What can go wrong?

> [!success]- Discussion
> - **Secret in the bundle:** it is public, so the client is effectively public but Hydra treats it as confidential. Register it as public (`token_endpoint_auth_method: none`) or move token handling to a backend ([[06 - Threat Model - Backend for Frontend]]).
> - **Default PKCE settings:** nothing forces the app to keep sending a challenge. Set `oauth2.pkce.enforced: true`.
> - **Reused `state`:** it no longer ties a callback to one attempt, so login CSRF and code injection through the browser work. Generate it per attempt and delete it on use.
> - **Verifier in `localStorage`:** any XSS (cross-site scripting) flaw reads it, and with the code from the URL redeems tokens. Keep it in memory or server-side.
> - **Full callback URL to analytics:** the code (and `state`) go to a third party. Strip query parameters before logging; RFC 9700 §4.2 discusses the same leak through the `Referer` header.
> - **Skip path without `acr`/`amr`:** later ID tokens lose the authentication context and step-up decisions break (step 4).
> - **Redirect URI `https://app.example.com/`:** the root page now accepts codes, which widens the attack surface (any open redirect or script on that page sees the code). Use a dedicated callback path.

## Common interview and system-design question

*"Walk me through the OAuth 2.0 authorization code flow with PKCE for a web app, and tell me where each security check happens."* A strong answer draws the three parties and the redirects, then places each check: the client creates `state`, `nonce` and an S256 challenge per attempt and binds them to the browser; the authorization server validates `client_id` and the exact `redirect_uri` before any login, authenticates the user (here through a login app), collects consent, checks the PKCE parameters and issues a short-lived, single-use code; the client checks `state` before redeeming, sends the verifier and its client authentication over the back channel, then validates the ID token including `nonce` and `at_hash`. It mentions refusing `plain`, enforcing PKCE for all clients, code reuse revoking tokens, why the callback cookie should be `SameSite=Lax` rather than `Strict` when the authorization server is on another site, and what single sign-on does to later logins. Strong candidates add how they would monitor failures (callback errors after consent) and that logging out of the client is not logging out of the authorization server.

## What to build next

Do [[Lab 09 - Kratos as Hydra's Login and Consent Provider]], which replaces this lab's toy login app with the Kratos setup from [[Lab 07 - Kratos End to End]]: Asha's Kratos session, with TOTP (time-based one-time passwords), becomes the authentication behind every OAuth client, and `acr` and `amr` come from her real assurance level. Then [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] does the same flow for a command-line tool.

**Next:** [[Lab 09 - Kratos as Hydra's Login and Consent Provider]]
