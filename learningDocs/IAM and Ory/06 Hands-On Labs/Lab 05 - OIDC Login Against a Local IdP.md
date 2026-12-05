#iam-ory #labs #hydra

# Lab 05 - OIDC login against a local IdP

> [!abstract] What you will learn
> - How to build an OpenID Connect (OIDC) relying party, a web app that logs users in through an identity provider, in about 250 lines of Go: discovery, the authorization code flow with PKCE, `state`, `nonce`, ID token validation, `at_hash`, UserInfo, a local session and logout.
> - What a complete OIDC login looks like in a real browser against Ory Hydra v26.2.0 as the local identity provider, with every redirect and cookie captured.
> - Why "log out" that only deletes the app's cookie leaves Asha one click away from being logged straight back in, and how RP-initiated logout ends the identity provider's session too.
> - How login cross-site request forgery (login CSRF) works against an OIDC app (Mallory plants her own login in Asha's browser), and that any one of `state`, `nonce` or PKCE stops it on its own.
> - Why a client library's convenience defaults matter: `golang.org/x/oauth2` redeemed the same authorization code twice when its authentication style was left to auto-detection.
> - How enforcing PKCE at the identity provider protects users even from a relying party that skips every check.

## Objective

Write the app side of "Log in with auth.example.com" properly, watch it work in Chrome, then break and fix it twice. The app is PhotoApp, a server-side web app that is a confidential OIDC client of Ory Hydra (Ory's open-source OAuth 2.0 and OpenID Connect server). Hydra delegates the login, consent and logout pages to a small IdP UI you also run. First you trace a full login. Then you break logout (local only) and fix it (RP-initiated). Then you let Mallory attack PhotoApp's callback with login CSRF while you switch its `state`, `nonce` and PKCE checks on and off.

This lab builds on [[Lab 04 - OAuth Code Flow with PKCE by Hand]], where you were the client. Here a real relying party does that work, and OIDC adds the parts that turn "access to an API" into "who just logged in": the ID token and its checks ([[01 - What OIDC Adds to OAuth]], [[02 - ID Tokens and Their Validation]]). [[05 - state, nonce and PKCE - Who Protects Against What]] and [[07 - Session Management and Logout in OIDC]] are the chapters behind the two break-and-fix parts.

> [!danger] Only against your own servers
> Everything runs on `127.0.0.1`. "Mallory" is a second test account on your own identity provider. Never plant login responses in other people's browsers.

> [!warning] Toy code
> Hydra runs in `--dev` mode over plain HTTP with an in-memory database. The IdP UI has two hard-coded users and accepts logout without asking. PhotoApp keeps sessions in memory and runs on plain HTTP, so its cookies cannot use `Secure` or the `__Host-` prefix ([[Lab 01 - Sessions and Cookies from Scratch]] shows the production cookie).

## Prerequisites

- [[Lab 00 - Environment Setup]]: Go 1.27 (the Go modules `github.com/coreos/go-oidc/v3` v3.21.0, `golang.org/x/oauth2` v0.36.0 and `github.com/ory/hydra-client-go/v26` v26.2.0 must be in your module cache or downloadable), curl, Python 3, Google Chrome, and the Hydra v26.2.0 binary from `demos/build-ory.sh` (found through `${ORY_BIN:-../../bin}`). No containers and no Kubernetes.
- [[Lab 04 - OAuth Code Flow with PKCE by Hand]], or the same material in [[03 - Authorization Code Flow with PKCE]].
- Ports 23740 (PhotoApp), 23750 and 23751 (Hydra public and admin) and 23753 (IdP UI) free on `127.0.0.1`.

All files are in `demos/06-labs/lab-05-oidc-login/`.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Asha's browser"]
        C1["Cookies for 127.0.0.1: rp_pending, rp_session, ory_hydra_*"]
    end
    subgraph RP["PhotoApp 127.0.0.1:23740 (app.example.com role, confidential client photo-web)"]
        H["/ /login /callback /logout /logged-out"]
        S["Pending logins: state, nonce, verifier. Sessions: iss, sub, sid, ID token"]
    end
    subgraph OP["OpenID Provider (auth.example.com role)"]
        HP["Hydra public 23750: discovery, JWKS, /oauth2/auth, /oauth2/token, /userinfo, /oauth2/sessions/logout"]
        HA["Hydra admin 23751"]
        UI["IdP UI 23753: /login /consent /logout"]
    end
    Browser -->|"front channel: redirects"| H
    Browser --> HP
    Browser --> UI
    UI -->|"accept login, consent, logout (Ory Hydra Go SDK)"| HA
    H -->|"back channel: token, UserInfo, JWKS"| HP
```

Three parties, two trust boundaries. Everything that reaches PhotoApp through the browser (the callback's `code` and `state`) may come from Mallory. What PhotoApp gets on its own back channel from Hydra (the token response, UserInfo, the JWKS) is trusted only after checks: the ID token must be signed by Hydra's keys, issued by the configured issuer, addressed to `photo-web`, unexpired, and carry the `nonce` PhotoApp generated for *this browser's* login.

```mermaid
sequenceDiagram
    autonumber
    participant B as Asha's browser
    participant RP as PhotoApp
    participant H as Hydra
    participant UI as IdP UI
    B->>RP: GET /login
    Note over RP: new pending login: state, nonce, PKCE verifier (server-side), cookie rp_pending
    RP-->>B: 302 to /oauth2/auth?client_id=photo-web&scope=openid email profile&state&nonce&code_challenge
    B->>H: GET /oauth2/auth
    H-->>B: 302 to UI /login?login_challenge
    B->>UI: GET and POST /login (asha, remember me)
    UI->>H: accept login (subject asha, remember 3600 s)
    UI-->>B: 303 back to /oauth2/auth
    B->>H: GET /oauth2/auth (login_verifier)
    H-->>B: 302 to UI /consent, Set-Cookie ory_hydra_session_dev
    B->>UI: GET and POST /consent (openid email profile)
    UI->>H: accept consent with ID token claims email, email_verified, name
    UI-->>B: 303 back to /oauth2/auth
    B->>H: GET /oauth2/auth (consent_verifier)
    H-->>B: 303 to PhotoApp /callback?code&state
    B->>RP: GET /callback (cookie rp_pending)
    Note over RP: state equals the pending login's state
    RP->>H: POST /oauth2/token (Basic client auth, code, code_verifier)
    H-->>RP: access_token, id_token
    Note over RP: verify ID token: signature, iss, aud, exp, then nonce, then at_hash
    RP->>H: GET /userinfo (Bearer access_token), sub must match
    RP-->>B: 303 to /, Set-Cookie rp_session
```

### Design decisions in PhotoApp

| Decision | Why | Where it is discussed |
|---|---|---|
| Discovery from the issuer URL at start-up (`oidc.NewProvider`) | Endpoints, JWKS and logout URL come from one trusted document; the library checks that the document's `issuer` equals the configured one | [[03 - Discovery, JWKS and Key Rotation]] |
| Confidential client with `client_secret_basic`, and `AuthStyleInHeader` set explicitly | The library must not guess how to authenticate (part 5 shows what guessing costs) | [[02 - Roles, Clients and Client Authentication]] |
| PKCE (`S256`) even though PhotoApp has a secret | RFC 9700 recommends PKCE for confidential clients because it stops code injection | [[03 - Authorization Code Flow with PKCE]] |
| `state`, `nonce` and verifier stored server-side, keyed by a random `rp_pending` cookie, and deleted on the first callback | One login attempt, one callback; nothing secret in the browser | [[05 - state, nonce and PKCE - Who Protects Against What]] |
| ID token verified with an algorithm allow-list (`RS256`), issuer, audience `photo-web` and expiry | The OIDC Core §3.1.3.7 checks that do not depend on the session | [[02 - ID Tokens and Their Validation]] |
| `nonce` and `at_hash` checked by the app | Libraries cannot check what depends on your session; `at_hash` ties the access token to the ID token | [[02 - ID Tokens and Their Validation]] |
| UserInfo called, its `sub` compared with the ID token's | A mismatch means the two responses are not about the same user | [[04 - UserInfo, Claims and Scopes]] |
| User identified by `iss` plus `sub`, never by email | Email is an attribute that can change or be reassigned | [[02 - ID Tokens and Their Validation]] |
| Own session cookie `rp_session` after login (`HttpOnly`, `SameSite=Lax`) | The ID token is a receipt for one login, not a session; the app runs its own session | [[01 - What OIDC Adds to OAuth]] |
| RP-initiated logout with `id_token_hint` and a registered `post_logout_redirect_uri` | Ends Hydra's session too, so the next login asks for the password | [[07 - Session Management and Logout in OIDC]] |

## The files

`hydra.yml`:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 23750
  admin:
    host: 127.0.0.1
    port: 23751
urls:
  self:
    issuer: http://127.0.0.1:23750/
  login: http://127.0.0.1:23753/login
  consent: http://127.0.0.1:23753/consent
  logout: http://127.0.0.1:23753/logout
secrets:
  system:
    - lab05-demo-secret-not-for-production
```

`urls.logout` is new compared with Lab 04: Hydra sends the browser there during logout so that your UI can confirm it. `pkce-enforced.yml` (the same file as in Lab 04) is layered on top for parts 2 to 4 and the last row of part 5:

```yaml
oauth2:
  pkce:
    enforced: true
```

`client.json` registers PhotoApp. `post_logout_redirect_uris` is the allow-list for where Hydra may send the browser after logout:

```json
{
  "client_id": "photo-web",
  "client_name": "PhotoApp",
  "client_secret": "photo-web-lab05-secret",
  "token_endpoint_auth_method": "client_secret_basic",
  "grant_types": ["authorization_code"],
  "response_types": ["code"],
  "scope": "openid email profile",
  "redirect_uris": ["http://127.0.0.1:23740/callback"],
  "post_logout_redirect_uris": ["http://127.0.0.1:23740/logged-out"]
}
```

`go.mod`:

```text
module lab05

go 1.27

require (
	github.com/coreos/go-oidc/v3 v3.21.0
	github.com/ory/hydra-client-go/v26 v26.2.0
	golang.org/x/oauth2 v0.36.0
)

require github.com/go-jose/go-jose/v4 v4.1.4 // indirect
```

## Step 1: read PhotoApp

`rp/main.go` (Go 1.27.4, `go-oidc` v3.21.0, `x/oauth2` v0.36.0):

```go
// Lab 05: a web app (OpenID Connect relying party) that logs users in with Hydra.
// -checks chooses which login-binding checks run (state, nonce, pkce); -logout chooses local or RP-initiated logout.
package main

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"html"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

var (
	addr     = flag.String("addr", "127.0.0.1:23740", "listen address")
	issuer   = flag.String("issuer", "http://127.0.0.1:23750/", "OpenID Provider (Hydra) issuer")
	clientID = flag.String("client-id", "photo-web", "client ID")
	secret   = flag.String("client-secret", "photo-web-lab05-secret", "client secret")
	checks   = flag.String("checks", "state,nonce,pkce", "login-binding checks to run: any of state,nonce,pkce, or none")
	logout   = flag.String("logout", "rp", "logout mode: rp (RP-initiated, ends the IdP session too) or local")
	style    = flag.String("auth-style", "header", "client authentication at the token endpoint: header (Basic) or auto (x/oauth2 probing)")
	logger   = log.New(os.Stdout, "[rp] ", 0)
)

type pending struct{ state, nonce, verifier string }

type session struct{ sub, iss, email, name, sid, rawIDToken, accessToken string }

type app struct {
	mu         sync.Mutex
	pendings   map[string]*pending
	sessions   map[string]*session
	provider   *oidc.Provider
	verifier   *oidc.IDTokenVerifier
	oauth      oauth2.Config
	endSession string
	check      map[string]bool
}

func (a *app) cookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", MaxAge: maxAge, HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

func page(w http.ResponseWriter, status int, title, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	fmt.Fprintf(w, "<!doctype html><title>%s</title>\n%s\n", html.EscapeString(title), body)
}

func (a *app) reject(w http.ResponseWriter, why string) {
	logger.Printf("     REJECT: %s", why)
	page(w, http.StatusBadRequest, "Login failed", "<h1>Login failed</h1><p>"+html.EscapeString(why)+`</p><a href="/login">Try again</a>`)
}

func (a *app) current(r *http.Request) (string, *session) {
	c, err := r.Cookie("rp_session")
	if err != nil {
		return "", nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return c.Value, a.sessions[c.Value]
}

func (a *app) home(w http.ResponseWriter, r *http.Request) {
	_, s := a.current(r)
	if s == nil {
		logger.Printf("GET  /          -> not logged in")
		page(w, 200, "PhotoApp", `<h1>PhotoApp</h1><p id="who">Not logged in.</p><a href="/login">Log in with auth.example.com</a>`)
		return
	}
	logger.Printf("GET  /          -> logged in as sub=%s", s.sub)
	page(w, 200, "PhotoApp", fmt.Sprintf(`<h1>PhotoApp</h1><p id="who">Logged in as %s (%s), sub=%s, iss=%s, sid=%s</p><a href="/logout">Log out</a>`,
		html.EscapeString(s.name), html.EscapeString(s.email), html.EscapeString(s.sub), html.EscapeString(s.iss), html.EscapeString(s.sid)))
}

func (a *app) login(w http.ResponseWriter, r *http.Request) {
	p := &pending{state: rand.Text(), nonce: rand.Text(), verifier: oauth2.GenerateVerifier()}
	id := rand.Text()
	a.mu.Lock()
	a.pendings[id] = p
	a.mu.Unlock()
	a.cookie(w, "rp_pending", id, 600)
	opts := []oauth2.AuthCodeOption{oidc.Nonce(p.nonce)}
	if a.check["pkce"] {
		opts = append(opts, oauth2.S256ChallengeOption(p.verifier))
	}
	u := a.oauth.AuthCodeURL(p.state, opts...)
	logger.Printf("GET  /login     -> 302 to the OP, pending login %s… (state %s…, nonce %s…, pkce=%v)", id[:6], p.state[:6], p.nonce[:6], a.check["pkce"])
	http.Redirect(w, r, u, http.StatusFound)
}

func (a *app) callback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	logger.Printf("GET  /callback  state=%s… code=%s…", q.Get("state")[:min(6, len(q.Get("state")))], q.Get("code")[:min(14, len(q.Get("code")))])
	if e := q.Get("error"); e != "" {
		a.reject(w, "OP returned error="+e+": "+q.Get("error_description"))
		return
	}
	var p *pending
	if c, err := r.Cookie("rp_pending"); err == nil {
		a.mu.Lock()
		p = a.pendings[c.Value]
		delete(a.pendings, c.Value) // one callback per login attempt
		a.mu.Unlock()
		a.cookie(w, "rp_pending", "", -1)
	}
	if a.check["state"] {
		if p == nil || q.Get("state") != p.state {
			a.reject(w, "state does not match the login this browser started")
			return
		}
		logger.Printf("     state matches this browser's pending login")
	}
	ctx := r.Context()
	var opts []oauth2.AuthCodeOption
	if a.check["pkce"] {
		if p == nil {
			a.reject(w, "no pending login, so no PKCE verifier")
			return
		}
		opts = append(opts, oauth2.VerifierOption(p.verifier))
	}
	tok, err := a.oauth.Exchange(ctx, q.Get("code"), opts...)
	if err != nil {
		var re *oauth2.RetrieveError
		if errors.As(err, &re) {
			a.reject(w, "token endpoint: "+re.ErrorCode+": "+re.ErrorDescription)
		} else {
			a.reject(w, "token endpoint: "+err.Error())
		}
		return
	}
	raw, _ := tok.Extra("id_token").(string)
	idt, err := a.verifier.Verify(ctx, raw) // signature (issuer's JWKS), alg RS256, iss, aud contains client_id, exp
	if err != nil {
		a.reject(w, "ID token: "+err.Error())
		return
	}
	logger.Printf("     ID token verified: signature, iss=%s, aud=%v, exp in %s", idt.Issuer, idt.Audience, time.Until(idt.Expiry).Round(time.Minute))
	if a.check["nonce"] {
		if p == nil || idt.Nonce != p.nonce {
			a.reject(w, "ID token nonce does not match the login this browser started")
			return
		}
		logger.Printf("     nonce matches this browser's pending login")
	}
	if err := idt.VerifyAccessToken(tok.AccessToken); idt.AccessTokenHash == "" || err != nil {
		a.reject(w, fmt.Sprintf("at_hash missing or wrong: %v", err))
		return
	}
	var c struct {
		Email, Name, Sid string
	}
	idt.Claims(&c)
	ui, err := a.provider.UserInfo(ctx, oauth2.StaticTokenSource(tok))
	if err != nil || ui.Subject != idt.Subject {
		a.reject(w, "UserInfo failed or its sub differs from the ID token's")
		return
	}
	logger.Printf("     at_hash matches the access token; UserInfo sub=%s email=%s", ui.Subject, ui.Email)
	sid := rand.Text()
	a.mu.Lock()
	a.sessions[sid] = &session{sub: idt.Subject, iss: idt.Issuer, email: c.Email, name: c.Name, sid: c.Sid, rawIDToken: raw, accessToken: tok.AccessToken}
	a.mu.Unlock()
	a.cookie(w, "rp_session", sid, 0)
	logger.Printf("     -> 303 /, new RP session for (iss=%s, sub=%s)", idt.Issuer, idt.Subject)
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (a *app) logoutHandler(w http.ResponseWriter, r *http.Request) {
	id, s := a.current(r)
	a.mu.Lock()
	delete(a.sessions, id)
	a.mu.Unlock()
	a.cookie(w, "rp_session", "", -1)
	if s == nil || *logout == "local" {
		logger.Printf("GET  /logout    -> RP session deleted, IdP session left alone (logout=%s)", *logout)
		http.Redirect(w, r, "/logged-out", http.StatusFound)
		return
	}
	q := url.Values{"id_token_hint": {s.rawIDToken}, "post_logout_redirect_uri": {"http://" + *addr + "/logged-out"}, "state": {rand.Text()}}
	logger.Printf("GET  /logout    -> RP session deleted, 302 to the OP's end_session_endpoint (RP-initiated logout)")
	http.Redirect(w, r, a.endSession+"?"+q.Encode(), http.StatusFound)
}

func main() {
	flag.Parse()
	ctx := context.Background()
	provider, err := oidc.NewProvider(ctx, *issuer) // discovery; issuer must equal the document's issuer exactly
	if err != nil {
		log.Fatal(err)
	}
	var meta struct {
		EndSession string `json:"end_session_endpoint"`
	}
	provider.Claims(&meta)
	ep := provider.Endpoint()
	if *style == "header" {
		ep.AuthStyle = oauth2.AuthStyleInHeader // client_secret_basic, as registered; never let the library guess
	}
	a := &app{pendings: map[string]*pending{}, sessions: map[string]*session{}, provider: provider, endSession: meta.EndSession,
		verifier: provider.Verifier(&oidc.Config{ClientID: *clientID, SupportedSigningAlgs: []string{"RS256"}}),
		oauth: oauth2.Config{ClientID: *clientID, ClientSecret: *secret, Endpoint: ep,
			RedirectURL: "http://" + *addr + "/callback", Scopes: []string{oidc.ScopeOpenID, "email", "profile"}},
		check: map[string]bool{}}
	for _, c := range strings.Split(*checks, ",") {
		a.check[c] = true
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", a.home)
	mux.HandleFunc("GET /login", a.login)
	mux.HandleFunc("GET /callback", a.callback)
	mux.HandleFunc("GET /logout", a.logoutHandler)
	mux.HandleFunc("GET /logged-out", func(w http.ResponseWriter, r *http.Request) {
		logger.Printf("GET  /logged-out")
		page(w, 200, "Logged out", `<h1>Logged out of PhotoApp</h1><a href="/login">Log in again</a>`)
	})
	logger.Printf("listening on http://%s checks=[%s] logout=%s auth-style=%s, OP %s", *addr, *checks, *logout, *style, *issuer)
	log.Fatal((&http.Server{Addr: *addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}).ListenAndServe())
}
```

Read it in this order:

1. **`main`**: discovery (`oidc.NewProvider`), the end-session endpoint from the same document, the ID token verifier (`ClientID` and `SupportedSigningAlgs`), and the `oauth2.Config` with `AuthStyleInHeader`. Which values come from configuration, and which from Hydra?
2. **`login`**: what is stored server-side, what goes into the browser's cookie, and what goes into the URL? (Server: `state`, `nonce`, verifier. Cookie: only a random handle. URL: `state`, `nonce` and the challenge, never the verifier.)
3. **`callback`**: the order of checks. `state` first, before any network call; then the token request with the verifier; then the ID token's signature and claims; then `nonce`; then `at_hash`; then UserInfo. Why is the pending login deleted *before* any check? (So that a callback can be used at most once, whatever its outcome.)
4. **`logoutHandler`**: what `-logout local` does differently from `-logout rp`.

Then predict, for each `-checks` value in part 5 of the run, whether Mallory succeeds.

> [!info] Standard versus implementation
> OIDC Core requires the `nonce` check: "If a nonce value was sent in the Authentication Request, a nonce Claim MUST be present and its value checked to verify that it is the same value as the one that was sent in the Authentication Request" ([OIDC Core §3.1.3.7](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation)). `go-oidc`'s `Verify` does not do it for you, because it does not know which login the token belongs to; PhotoApp compares `idt.Nonce` itself. The same is true of `state`, which belongs to OAuth (RFC 6749 §10.12: "The client MUST implement CSRF protection for its redirection URI").

## Step 2: read the IdP UI

`idp-ui/main.go` is Hydra's login, consent and logout provider ([[03 - The Login and Consent Challenge Flow]]), written with the Ory Hydra Go SDK:

```go
// Lab 05: login, consent and logout UI for Ory Hydra (the IdP's own pages), using the Ory Hydra Go SDK.
package main

import (
	"flag"
	"html/template"
	"log"
	"net/http"
	"os"

	hydra "github.com/ory/hydra-client-go/v26"
)

var (
	users = map[string]struct{ pw, email, name string }{
		"asha":    {"correct-horse-battery", "asha@example.com", "Asha"},
		"mallory": {"mallory-pass", "mallory@evil.example", "Mallory"},
	}
	logger = log.New(os.Stdout, "[idp-ui] ", 0)
	api    hydra.OAuth2API
)

var loginPage = template.Must(template.New("login").Parse(`<!doctype html><title>Sign in</title>
<h1>Sign in to continue to {{.Client}}</h1>
<form method="post" action="/login"><input type="hidden" name="challenge" value="{{.Challenge}}">
<input name="username" autocomplete="username"> <input name="password" type="password" autocomplete="current-password">
<label><input type="checkbox" name="remember"> Remember me on this device</label> <button>Sign in</button></form>`))

var consentPage = template.Must(template.New("consent").Parse(`<!doctype html><title>Allow access</title>
<h1>{{.Client}} wants to know who you are</h1>
<form method="post" action="/consent"><input type="hidden" name="challenge" value="{{.Challenge}}">
{{range .Scopes}}<label><input type="checkbox" name="scope" value="{{.}}" checked> {{.}}</label>
{{end}}<button name="action" value="allow">Allow</button> <button name="action" value="deny">Deny</button></form>`))

func clientName(c *hydra.OAuth2Client) string {
	if c != nil && c.ClientName != nil && *c.ClientName != "" {
		return *c.ClientName
	}
	return c.GetClientId()
}

func fail(w http.ResponseWriter, err error) {
	logger.Printf("error: %v", err)
	http.Error(w, err.Error(), http.StatusBadGateway)
}

func acceptLogin(w http.ResponseWriter, r *http.Request, ch, subject string, remember bool) {
	body := hydra.AcceptOAuth2LoginRequest{Subject: subject, Amr: []string{"pwd"}, Remember: &remember}
	if remember {
		body.RememberFor = hydra.PtrInt64(3600)
	}
	red, _, err := api.AcceptOAuth2LoginRequest(r.Context()).LoginChallenge(ch).AcceptOAuth2LoginRequest(body).Execute()
	if err != nil {
		fail(w, err)
		return
	}
	logger.Printf("login accepted subject=%s remember=%v", subject, remember)
	http.Redirect(w, r, red.RedirectTo, http.StatusSeeOther)
}

func acceptConsent(w http.ResponseWriter, r *http.Request, cr *hydra.OAuth2ConsentRequest, scopes []string) {
	u := users[cr.GetSubject()]
	claims := map[string]any{}
	for _, s := range scopes {
		switch s {
		case "email":
			claims["email"], claims["email_verified"] = u.email, true
		case "profile":
			claims["name"] = u.name
		}
	}
	body := hydra.AcceptOAuth2ConsentRequest{GrantScope: scopes, GrantAccessTokenAudience: cr.RequestedAccessTokenAudience,
		Session: &hydra.AcceptOAuth2ConsentRequestSession{IdToken: claims}}
	red, _, err := api.AcceptOAuth2ConsentRequest(r.Context()).ConsentChallenge(cr.Challenge).AcceptOAuth2ConsentRequest(body).Execute()
	if err != nil {
		fail(w, err)
		return
	}
	logger.Printf("consent accepted subject=%s scope=%v id_token claims=%v", cr.GetSubject(), scopes, claims)
	http.Redirect(w, r, red.RedirectTo, http.StatusSeeOther)
}

func main() {
	listen := flag.String("listen", "127.0.0.1:23753", "address to listen on")
	admin := flag.String("admin", "http://127.0.0.1:23751", "Hydra admin URL")
	flag.Parse()
	cfg := hydra.NewConfiguration()
	cfg.Servers = hydra.ServerConfigurations{{URL: *admin}}
	api = hydra.NewAPIClient(cfg).OAuth2API
	mux := http.NewServeMux()

	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("login_challenge")
		lr, _, err := api.GetOAuth2LoginRequest(r.Context()).LoginChallenge(ch).Execute()
		if err != nil {
			fail(w, err)
			return
		}
		if lr.Skip { // Hydra already has an authenticated session for this browser
			logger.Printf("GET /login client=%s skip=true subject=%s -> no form, accept", clientName(&lr.Client), lr.Subject)
			acceptLogin(w, r, ch, lr.Subject, false)
			return
		}
		logger.Printf("GET /login client=%s skip=false -> show form", clientName(&lr.Client))
		loginPage.Execute(w, map[string]any{"Client": clientName(&lr.Client), "Challenge": ch})
	})
	mux.HandleFunc("POST /login", func(w http.ResponseWriter, r *http.Request) {
		u, ok := users[r.FormValue("username")]
		if !ok || u.pw != r.FormValue("password") {
			logger.Printf("POST /login username=%q -> wrong password", r.FormValue("username"))
			w.WriteHeader(http.StatusUnauthorized)
			loginPage.Execute(w, map[string]any{"Client": "?", "Challenge": r.FormValue("challenge")})
			return
		}
		acceptLogin(w, r, r.FormValue("challenge"), r.FormValue("username"), r.FormValue("remember") == "on")
	})
	mux.HandleFunc("GET /consent", func(w http.ResponseWriter, r *http.Request) {
		cr, _, err := api.GetOAuth2ConsentRequest(r.Context()).ConsentChallenge(r.URL.Query().Get("consent_challenge")).Execute()
		if err != nil {
			fail(w, err)
			return
		}
		logger.Printf("GET /consent client=%s subject=%s requested_scope=%v", clientName(cr.Client), cr.GetSubject(), cr.RequestedScope)
		consentPage.Execute(w, map[string]any{"Client": clientName(cr.Client), "Challenge": cr.Challenge, "Scopes": cr.RequestedScope})
	})
	mux.HandleFunc("POST /consent", func(w http.ResponseWriter, r *http.Request) {
		ch := r.FormValue("challenge")
		if r.FormValue("action") != "allow" {
			red, _, err := api.RejectOAuth2ConsentRequest(r.Context()).ConsentChallenge(ch).
				RejectOAuth2Request(hydra.RejectOAuth2Request{Error: hydra.PtrString("access_denied")}).Execute()
			if err != nil {
				fail(w, err)
				return
			}
			http.Redirect(w, r, red.RedirectTo, http.StatusSeeOther)
			return
		}
		cr, _, err := api.GetOAuth2ConsentRequest(r.Context()).ConsentChallenge(ch).Execute()
		if err != nil {
			fail(w, err)
			return
		}
		acceptConsent(w, r, cr, r.Form["scope"])
	})
	mux.HandleFunc("GET /logout", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("logout_challenge")
		lr, _, err := api.GetOAuth2LogoutRequest(r.Context()).LogoutChallenge(ch).Execute()
		if err != nil {
			fail(w, err)
			return
		}
		red, _, err := api.AcceptOAuth2LogoutRequest(r.Context()).LogoutChallenge(ch).Execute()
		if err != nil {
			fail(w, err)
			return
		}
		logger.Printf("logout accepted subject=%s sid=%s rp_initiated=%v", lr.GetSubject(), lr.GetSid(), lr.GetRpInitiated())
		http.Redirect(w, r, red.RedirectTo, http.StatusSeeOther)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {})
	logger.Printf("listening on %s, Hydra admin %s", *listen, *admin)
	log.Fatal(http.ListenAndServe(*listen, mux))
}
```

Three things to notice. The login handler accepts without a form when Hydra says `skip`: Hydra already has an authenticated session for this browser, which is what single sign-on (SSO) looks like from the IdP's side ([[06 - SSO Across Two Applications]]). The consent handler decides which claims go into the ID token, from the granted scopes: Hydra signs whatever it is given. And the logout handler accepts at once; the RP-Initiated Logout specification says "At the Logout Endpoint, the OP SHOULD ask the End-User whether to log out of the OP as well", and that the OP "MUST ask the End-User this question if an id_token_hint was not provided" ([OpenID Connect RP-Initiated Logout 1.0 §2](https://openid.net/specs/openid-connect-rpinitiated-1_0.html#RPLogout)). A production logout page asks.

## Step 3: run it

`run.sh` builds both programs, starts Hydra (with PKCE enforced), the IdP UI and PhotoApp, and drives Chrome through every part. `browser.py` (listed at the end of this section) runs one Chrome profile through a sequence of steps, fills the login form (ticking "Remember me" when asked), presses Allow on consent, and prints the Network panel's document requests with cookies sent and set. For Mallory it can cancel a request before it leaves the browser (`--block`), so her callback URL stays unused.

```bash
#!/usr/bin/env bash
# Lab 05: an OIDC relying party (PhotoApp) logs Asha in through Hydra; then logout and login CSRF, broken and fixed.
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
[ -x "$HYDRA" ] || { echo "Hydra not found at $HYDRA: run ../../build-ory.sh or set ORY_BIN"; exit 1; }
PUB=http://127.0.0.1:23750 ADM=http://127.0.0.1:23751 UI=http://127.0.0.1:23753 RP=http://127.0.0.1:23740
GOPROXY=off go build -o bin/ ./rp ./idp-ui || exit 1
rm -f hydra.log idp-ui.log rp.log

HPID= UPID= RPID=
cleanup() { kill $RPID $UPID $HPID 2>/dev/null; wait 2>/dev/null; rm -rf tmp.*; }
trap cleanup EXIT
hydra_up() { # extra config files...
  [ -n "$HPID" ] && { kill $HPID; wait $HPID 2>/dev/null; }
  $HYDRA serve all --dev --sqa-opt-out -c hydra.yml "$@" >> hydra.log 2>&1 & HPID=$!
  for _ in $(seq 50); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.2; done
  curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d @client.json > /dev/null
}
rp_up() { # rp flags...
  [ -n "$RPID" ] && { kill $RPID; wait $RPID 2>/dev/null; }
  : > rp.log; ./bin/rp "$@" >> rp.log 2>&1 & RPID=$!
  until curl -s -o /dev/null $RP/logged-out; do sleep 0.1; done; sleep 0.1; : > rp.log
}
mark() { RPL=$(wc -l < rp.log); UIL=$(wc -l < idp-ui.log); HYL=$(wc -l < hydra.log); }
logs() { sleep 0.3; tail -n +$((RPL + 1)) rp.log | sed 's/^/    /'; [ "${1:-}" = ui ] && tail -n +$((UIL + 1)) idp-ui.log | sed 's/^/    /'; mark; }
b() { python3 browser.py "$@"; }

echo "Hydra $($HYDRA version | sed -n 's/^Version: *//p'), $(go version | cut -d' ' -f3), $(google-chrome --version)"
hydra_up -c pkce-enforced.yml
./bin/idp-ui >> idp-ui.log 2>&1 & UPID=$!
until curl -s -o /dev/null $UI/healthz; do sleep 0.1; done
rp_up; mark

echo; echo "== 1. Discovery, as the RP sees it at start-up"
curl -s $PUB/.well-known/openid-configuration | python3 -c 'import sys,json; d=json.load(sys.stdin); [print(f"{k}: {d[k]}") for k in ("issuer","authorization_endpoint","token_endpoint","userinfo_endpoint","jwks_uri","end_session_endpoint","id_token_signing_alg_values_supported","subject_types_supported")]'

echo; echo "== 2. Asha logs in to PhotoApp (all RP checks on, Hydra enforces PKCE, 'Remember me' ticked)"
b --log --remember visit=$RP/ login=$RP/login
echo "  -- RP and IdP UI logs:"; logs ui

echo; echo "== 3. BREAK: logout that only ends the RP session (-logout local). Log in, log out, log in again"
rp_up -logout local; mark
b --log --remember login=$RP/login visit=$RP/logout login=$RP/login | grep -v 'cookies sent\|form:'
echo "  -- RP and IdP UI logs:"; logs ui

echo; echo "== 4. FIX: RP-initiated logout (-logout rp). Same three steps"
rp_up -logout rp; mark
b --log --remember login=$RP/login visit=$RP/logout login=$RP/login | grep -v 'cookies sent\|form:'
echo "  -- RP and IdP UI logs:"; logs ui

echo; echo "== 5. Login CSRF: Mallory plants her own callback URL in Asha's browser while Asha is mid-login"
echo "   (Hydra restarted without PKCE enforcement, so each RP check can be seen on its own)"
hydra_up
declare -a ROWS
for checks in none state nonce pkce AUTO state,nonce,pkce ENFORCED; do
  case $checks in
    ENFORCED) hydra_up -c pkce-enforced.yml; rp_up -checks none; label="none, Hydra enforces PKCE" ;;
    AUTO) rp_up -checks pkce -auth-style auto; label="pkce, x/oauth2 auth-style auto" ;;
    *) rp_up -checks $checks; label=$checks ;;
  esac
  mark
  echo; echo "---- RP -checks $label"
  echo "  Mallory, in her own browser, logs in to PhotoApp as mallory but stops before her callback:"
  b --user mallory --password mallory-pass --block $RP/callback login=$RP/login > tmp.mallory
  grep BLOCKED tmp.mallory | sed -E 's/(code=[^&]{20})[^&]*/\1.../; s/(state=[^&]{8})[^&]*/\1.../'
  EVIL=$(sed -n 's/^  BLOCKED //p' tmp.mallory)
  echo "  Asha clicks Log in (stops at the IdP's login page), then opens Mallory's link, then PhotoApp:"
  b visit=$RP/login visit="$EVIL" visit=$RP/ | grep -v '^-- \|final URL' | sed -n '2,3p'
  WHO=$(tail -n 1 rp.log | sed -n 's/.*logged in as sub=//p'); WHO=${WHO:-nobody}
  REASON=$(grep -m1 REJECT rp.log | sed 's/.*REJECT: //; s/ The provided authorization grant .* issued to another client\.//; s/ Client authentication failed (e\.g\.,[^)]*)\.//; s/ You must configure.*//; s/ The request is missing.*malformed\.//'); REASON=${REASON:-accepted}
  TOKREQ=$(tail -n +$((HYL + 1)) hydra.log | grep 'msg=completed handling request' | grep 'path:/oauth2/token' | sed -n 's/.* status:\([0-9]*\) .*/\1/p' | paste -sd, -)
  echo "  token requests Hydra answered during this attempt: ${TOKREQ:-none}"
  logs | grep -v 'GET  /login\|GET  /logged-out'
  ROWS+=("| $label | $REASON | ${TOKREQ:-none} | $WHO |")
done

echo; echo "== 6. Summary: who is Asha logged in as after opening Mallory's link?"
echo "| RP checks | What stopped it | Token requests (status) | Asha's PhotoApp session belongs to |"
echo "|---|---|---|---|"
printf '%s\n' "${ROWS[@]}"
```

```bash
cd demos/06-labs/lab-05-oidc-login
./run.sh
```

Output (Ory Hydra v26.2.0 built from source with SQLite, Go 1.27.4, `go-oidc` v3.21.0, `x/oauth2` v0.36.0, Google Chrome 148.0.7778.178 headless, captured 2026-11-29):

```text
Hydra v26.2.0, go1.27.4, Google Chrome 148.0.7778.178 

== 1. Discovery, as the RP sees it at start-up
issuer: http://127.0.0.1:23750/
authorization_endpoint: http://127.0.0.1:23750/oauth2/auth
token_endpoint: http://127.0.0.1:23750/oauth2/token
userinfo_endpoint: http://127.0.0.1:23750/userinfo
jwks_uri: http://127.0.0.1:23750/.well-known/jwks.json
end_session_endpoint: http://127.0.0.1:23750/oauth2/sessions/logout
id_token_signing_alg_values_supported: ['RS256']
subject_types_supported: ['public']

== 2. Asha logs in to PhotoApp (all RP checks on, Hydra enforces PKCE, 'Remember me' ticked)
-- visit http://127.0.0.1:23740/
  GET  http://127.0.0.1:23740/  -> 200
  final URL: http://127.0.0.1:23740/
  page: PhotoApp | Not logged in. | Log in with auth.example.com
-- login http://127.0.0.1:23740/login
  GET  http://127.0.0.1:23740/login  -> 302
       set-cookie: rp_pending (Path=/; Max-Age=600; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=NQd_588MTcrCQTZ_...DO6TVV6NKNB  -> 302
       cookies sent: rp_pending
       set-cookie: ory_hydra_login_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/login?login_challenge=OSQYy4h6Cd7nCk0G06QwD3z6C261UHoM5pPs3MK9G...hAXrg%3D%3D  -> 200
       cookies sent: rp_pending, ory_hydra_login_csrf_dev_3148452036
  POST http://127.0.0.1:23753/login  -> 303
       form: challenge=…, username=asha, password=…, remember=on
       cookies sent: rp_pending, ory_hydra_login_csrf_dev_3148452036
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=NQd_588MTcrCQTZ_...DO6TVV6NKNB  -> 302
       cookies sent: rp_pending, ory_hydra_login_csrf_dev_3148452036
       set-cookie: ory_hydra_session_dev (Path=/; Max-Age=3600; HttpOnly; SameSite=Lax)
       set-cookie: ory_hydra_consent_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/consent?consent_challenge=O4Rqy4jTpjUEYuCzEPBchqJbqTH12n3r4bNBS..._EbyQ%3D%3D  -> 200
       cookies sent: rp_pending, ory_hydra_login_csrf_dev_3148452036, ory_hydra_session_dev, ory_hydra_consent_csrf_dev_3148452036
  POST http://127.0.0.1:23753/consent  -> 303
       form: challenge=…, scope=openid, scope=email, scope=profile, action=allow
       cookies sent: rp_pending, ory_hydra_login_csrf_dev_3148452036, ory_hydra_session_dev, ory_hydra_consent_csrf_dev_3148452036
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=NQd_588MTcrCQTZ_...DO6TVV6NKNB  -> 303
       cookies sent: rp_pending, ory_hydra_login_csrf_dev_3148452036, ory_hydra_session_dev, ory_hydra_consent_csrf_dev_3148452036
  GET  http://127.0.0.1:23740/callback?code=ory_ac__X0GBqnk78ZgR9HFEEL8JhuQcMY1z7pV0p1c6gvQH7...DO6TVV6NKNB  -> 303
       cookies sent: rp_pending, ory_hydra_login_csrf_dev_3148452036, ory_hydra_session_dev, ory_hydra_consent_csrf_dev_3148452036
       set-cookie: rp_pending (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
       set-cookie: rp_session (Path=/; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23740/  -> 200
       cookies sent: ory_hydra_login_csrf_dev_3148452036, ory_hydra_session_dev, ory_hydra_consent_csrf_dev_3148452036, rp_session
  final URL: http://127.0.0.1:23740/
  page: PhotoApp | Logged in as Asha (asha@example.com), sub=asha, iss=http://127.0.0.1:23750/, sid=296061c7-44ab-49b4-b45e-b4bb8b62affd | Log out
  -- RP and IdP UI logs:
    [rp] GET  /          -> not logged in
    [rp] GET  /login     -> 302 to the OP, pending login KZJ3TI… (state MJRUEX…, nonce UGEOMZ…, pkce=true)
    [rp] GET  /callback  state=MJRUEX… code=ory_ac__X0GBqn…
    [rp]      state matches this browser's pending login
    [rp]      ID token verified: signature, iss=http://127.0.0.1:23750/, aud=[photo-web], exp in 1h0m0s
    [rp]      nonce matches this browser's pending login
    [rp]      at_hash matches the access token; UserInfo sub=asha email=asha@example.com
    [rp]      -> 303 /, new RP session for (iss=http://127.0.0.1:23750/, sub=asha)
    [rp] GET  /          -> logged in as sub=asha
    [idp-ui] GET /login client=PhotoApp skip=false -> show form
    [idp-ui] login accepted subject=asha remember=true
    [idp-ui] GET /consent client=PhotoApp subject=asha requested_scope=[openid email profile]
    [idp-ui] consent accepted subject=asha scope=[openid email profile] id_token claims=map[email:asha@example.com email_verified:true name:Asha]

== 3. BREAK: logout that only ends the RP session (-logout local). Log in, log out, log in again
-- login http://127.0.0.1:23740/login
  GET  http://127.0.0.1:23740/login  -> 302
       set-cookie: rp_pending (Path=/; Max-Age=600; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=ddP3oTX3vkBYYUbd...5PT7ID2FDZE  -> 302
       set-cookie: ory_hydra_login_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/login?login_challenge=15LBYl04IHT7pkmi9WHMlpmosqYxsOq6G8l0_h3vX...49qNgX3Grg4  -> 200
  POST http://127.0.0.1:23753/login  -> 303
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=ddP3oTX3vkBYYUbd...5PT7ID2FDZE  -> 302
       set-cookie: ory_hydra_session_dev (Path=/; Max-Age=3600; HttpOnly; SameSite=Lax)
       set-cookie: ory_hydra_consent_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/consent?consent_challenge=xOb0dOsJV7lLpe3rfLL8f-Q4gJyIdnSfxi4SQ...HU-UQ%3D%3D  -> 200
  POST http://127.0.0.1:23753/consent  -> 303
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=ddP3oTX3vkBYYUbd...5PT7ID2FDZE  -> 303
  GET  http://127.0.0.1:23740/callback?code=ory_ac_ih0I8baLIVUyf0Vg1IYJEY6x1gtP88iFGMSB1n-qpa...5PT7ID2FDZE  -> 303
       set-cookie: rp_pending (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
       set-cookie: rp_session (Path=/; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23740/  -> 200
  final URL: http://127.0.0.1:23740/
  page: PhotoApp | Logged in as Asha (asha@example.com), sub=asha, iss=http://127.0.0.1:23750/, sid=ed5df56d-5b73-4dc5-9e19-bf01ca26f3ed | Log out
-- visit http://127.0.0.1:23740/logout
  GET  http://127.0.0.1:23740/logout  -> 302
       set-cookie: rp_session (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23740/logged-out  -> 200
  final URL: http://127.0.0.1:23740/logged-out
  page: Logged out of PhotoApp | Log in again
-- login http://127.0.0.1:23740/login
  GET  http://127.0.0.1:23740/login  -> 302
       set-cookie: rp_pending (Path=/; Max-Age=600; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=7xYV0e7_Y2Kx4cvZ...AKQYBT3WFRX  -> 302
       set-cookie: ory_hydra_login_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/login?login_challenge=Q-9u72PXjhosVwxaKN076gTtScC9AncsGlV43Ybv4...qfg3BlOk%3D  -> 303
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=7xYV0e7_Y2Kx4cvZ...AKQYBT3WFRX  -> 302
       set-cookie: ory_hydra_consent_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/consent?consent_challenge=I7CtE0GAeA_APx25gZnenJcIIA9qahp8Vq-m_...7puB4bK0%3D  -> 200
  POST http://127.0.0.1:23753/consent  -> 303
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=7xYV0e7_Y2Kx4cvZ...AKQYBT3WFRX  -> 303
  GET  http://127.0.0.1:23740/callback?code=ory_ac_dJi42aOpguT5vQL02bUs-K3wg9g4tY7E_outLG1PXj...AKQYBT3WFRX  -> 303
       set-cookie: rp_pending (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
       set-cookie: rp_session (Path=/; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23740/  -> 200
  final URL: http://127.0.0.1:23740/
  page: PhotoApp | Logged in as Asha (asha@example.com), sub=asha, iss=http://127.0.0.1:23750/, sid=ed5df56d-5b73-4dc5-9e19-bf01ca26f3ed | Log out
  -- RP and IdP UI logs:
    [rp] GET  /login     -> 302 to the OP, pending login EXEBOE… (state 7RTIMY…, nonce 6TCEIY…, pkce=true)
    [rp] GET  /callback  state=7RTIMY… code=ory_ac_ih0I8ba…
    [rp]      state matches this browser's pending login
    [rp]      ID token verified: signature, iss=http://127.0.0.1:23750/, aud=[photo-web], exp in 1h0m0s
    [rp]      nonce matches this browser's pending login
    [rp]      at_hash matches the access token; UserInfo sub=asha email=asha@example.com
    [rp]      -> 303 /, new RP session for (iss=http://127.0.0.1:23750/, sub=asha)
    [rp] GET  /          -> logged in as sub=asha
    [rp] GET  /logout    -> RP session deleted, IdP session left alone (logout=local)
    [rp] GET  /logged-out
    [rp] GET  /login     -> 302 to the OP, pending login 2SKZD7… (state ZU2A4U…, nonce MDBVUV…, pkce=true)
    [rp] GET  /callback  state=ZU2A4U… code=ory_ac_dJi42aO…
    [rp]      state matches this browser's pending login
    [rp]      ID token verified: signature, iss=http://127.0.0.1:23750/, aud=[photo-web], exp in 1h0m0s
    [rp]      nonce matches this browser's pending login
    [rp]      at_hash matches the access token; UserInfo sub=asha email=asha@example.com
    [rp]      -> 303 /, new RP session for (iss=http://127.0.0.1:23750/, sub=asha)
    [rp] GET  /          -> logged in as sub=asha
    [idp-ui] GET /login client=PhotoApp skip=false -> show form
    [idp-ui] login accepted subject=asha remember=true
    [idp-ui] GET /consent client=PhotoApp subject=asha requested_scope=[openid email profile]
    [idp-ui] consent accepted subject=asha scope=[openid email profile] id_token claims=map[email:asha@example.com email_verified:true name:Asha]
    [idp-ui] GET /login client=PhotoApp skip=true subject=asha -> no form, accept
    [idp-ui] login accepted subject=asha remember=false
    [idp-ui] GET /consent client=PhotoApp subject=asha requested_scope=[openid email profile]
    [idp-ui] consent accepted subject=asha scope=[openid email profile] id_token claims=map[email:asha@example.com email_verified:true name:Asha]

== 4. FIX: RP-initiated logout (-logout rp). Same three steps
-- login http://127.0.0.1:23740/login
  GET  http://127.0.0.1:23740/login  -> 302
       set-cookie: rp_pending (Path=/; Max-Age=600; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=1MrHY347T8twWjlG...XLT4DG4DNYC  -> 302
       set-cookie: ory_hydra_login_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/login?login_challenge=K3HM94zqGRy8bGPqTxl24jio9Z80UylHDObKvbpOu...uAIqg%3D%3D  -> 200
  POST http://127.0.0.1:23753/login  -> 303
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=1MrHY347T8twWjlG...XLT4DG4DNYC  -> 302
       set-cookie: ory_hydra_session_dev (Path=/; Max-Age=3600; HttpOnly; SameSite=Lax)
       set-cookie: ory_hydra_consent_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/consent?consent_challenge=SEnf_21KVBiO0E6u_plAQnnf8jeuuvJ7n9V8k...83rM52Zc%3D  -> 200
  POST http://127.0.0.1:23753/consent  -> 303
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=1MrHY347T8twWjlG...XLT4DG4DNYC  -> 303
  GET  http://127.0.0.1:23740/callback?code=ory_ac_FKQi2ljgXDzeZCXMJaa0yiVjzbIJzLK-mr_FKJs6-3...XLT4DG4DNYC  -> 303
       set-cookie: rp_pending (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
       set-cookie: rp_session (Path=/; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23740/  -> 200
  final URL: http://127.0.0.1:23740/
  page: PhotoApp | Logged in as Asha (asha@example.com), sub=asha, iss=http://127.0.0.1:23750/, sid=4ccd64f3-c891-4f25-90c7-549b883a2c59 | Log out
-- visit http://127.0.0.1:23740/logout
  GET  http://127.0.0.1:23740/logout  -> 302
       set-cookie: rp_session (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23750/oauth2/sessions/logout?id_token_hint=eyJhbGciOiJSUzI1NiIsImtpZC...P2VCVDSJOQX  -> 302
  GET  http://127.0.0.1:23753/logout?logout_challenge=bb142d91-c081-4df2-ab7d-73091bb1cf1a  -> 303
  GET  http://127.0.0.1:23750/oauth2/sessions/logout?logout_verifier=b20264b5-efca-4cc5-9ef5-a847278d272c  -> 302
       set-cookie: ory_hydra_session_dev (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23740/logged-out?state=WY6NGLYPAO6TDF7P2VCVDSJOQX  -> 200
  final URL: http://127.0.0.1:23740/logged-out?state=WY6NGLYPAO6TDF7P2VCVDSJOQX
  page: Logged out of PhotoApp | Log in again
-- login http://127.0.0.1:23740/login
  GET  http://127.0.0.1:23740/login  -> 302
       set-cookie: rp_pending (Path=/; Max-Age=600; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=Z7qoLhYLsGDKn4kE...VFHFDBWKAP6  -> 302
       set-cookie: ory_hydra_login_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/login?login_challenge=VJUQkM-UJ0cJhlNxusiIz99tKbMmL_cX0lePJN-CZ...UlBJUMTX6Uw  -> 200
  POST http://127.0.0.1:23753/login  -> 303
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=Z7qoLhYLsGDKn4kE...VFHFDBWKAP6  -> 302
       set-cookie: ory_hydra_session_dev (Path=/; Max-Age=3600; HttpOnly; SameSite=Lax)
       set-cookie: ory_hydra_consent_csrf_dev_3148452036 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23753/consent?consent_challenge=e9fcfFc9O-9_Y1BK7TDhxsy6z1g-LK7OH5Q2Y...E08Fg%3D%3D  -> 200
  POST http://127.0.0.1:23753/consent  -> 303
  GET  http://127.0.0.1:23750/oauth2/auth?client_id=photo-web&code_challenge=Z7qoLhYLsGDKn4kE...VFHFDBWKAP6  -> 303
  GET  http://127.0.0.1:23740/callback?code=ory_ac_nXzoEJ2JM1rmeVoNKMCvtES5nIP36LMhM1BwYlfI0B...VFHFDBWKAP6  -> 303
       set-cookie: rp_pending (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
       set-cookie: rp_session (Path=/; HttpOnly; SameSite=Lax)
  GET  http://127.0.0.1:23740/  -> 200
  final URL: http://127.0.0.1:23740/
  page: PhotoApp | Logged in as Asha (asha@example.com), sub=asha, iss=http://127.0.0.1:23750/, sid=c395d353-e4c2-4175-9fc8-a3e4ddacff6d | Log out
  -- RP and IdP UI logs:
    [rp] GET  /login     -> 302 to the OP, pending login V2XVLD… (state YA7A6E…, nonce KGAYOQ…, pkce=true)
    [rp] GET  /callback  state=YA7A6E… code=ory_ac_FKQi2lj…
    [rp]      state matches this browser's pending login
    [rp]      ID token verified: signature, iss=http://127.0.0.1:23750/, aud=[photo-web], exp in 1h0m0s
    [rp]      nonce matches this browser's pending login
    [rp]      at_hash matches the access token; UserInfo sub=asha email=asha@example.com
    [rp]      -> 303 /, new RP session for (iss=http://127.0.0.1:23750/, sub=asha)
    [rp] GET  /          -> logged in as sub=asha
    [rp] GET  /logout    -> RP session deleted, 302 to the OP's end_session_endpoint (RP-initiated logout)
    [rp] GET  /logged-out
    [rp] GET  /login     -> 302 to the OP, pending login E6QGLI… (state MPTQ2V…, nonce KEQBX3…, pkce=true)
    [rp] GET  /callback  state=MPTQ2V… code=ory_ac_nXzoEJ2…
    [rp]      state matches this browser's pending login
    [rp]      ID token verified: signature, iss=http://127.0.0.1:23750/, aud=[photo-web], exp in 1h0m0s
    [rp]      nonce matches this browser's pending login
    [rp]      at_hash matches the access token; UserInfo sub=asha email=asha@example.com
    [rp]      -> 303 /, new RP session for (iss=http://127.0.0.1:23750/, sub=asha)
    [rp] GET  /          -> logged in as sub=asha
    [idp-ui] GET /login client=PhotoApp skip=false -> show form
    [idp-ui] login accepted subject=asha remember=true
    [idp-ui] GET /consent client=PhotoApp subject=asha requested_scope=[openid email profile]
    [idp-ui] consent accepted subject=asha scope=[openid email profile] id_token claims=map[email:asha@example.com email_verified:true name:Asha]
    [idp-ui] logout accepted subject=asha sid=4ccd64f3-c891-4f25-90c7-549b883a2c59 rp_initiated=true
    [idp-ui] GET /login client=PhotoApp skip=false -> show form
    [idp-ui] login accepted subject=asha remember=true
    [idp-ui] GET /consent client=PhotoApp subject=asha requested_scope=[openid email profile]
    [idp-ui] consent accepted subject=asha scope=[openid email profile] id_token claims=map[email:asha@example.com email_verified:true name:Asha]

== 5. Login CSRF: Mallory plants her own callback URL in Asha's browser while Asha is mid-login
   (Hydra restarted without PKCE enforcement, so each RP check can be seen on its own)

---- RP -checks none
  Mallory, in her own browser, logs in to PhotoApp as mallory but stops before her callback:
  BLOCKED http://127.0.0.1:23740/callback?code=ory_ac_WZvBrnCW3_Rt3...&scope=openid+email+profile&state=6S3WVPO5...
  page: 127.0.0.1 is blocked | This page has been blocked by Chrome | ERR_BLOCKED_BY_CLIENT | Reload
  Asha clicks Log in (stops at the IdP's login page), then opens Mallory's link, then PhotoApp:
  page: PhotoApp | Logged in as Mallory (mallory@evil.example), sub=mallory, iss=http://127.0.0.1:23750/, sid=3d56fe40-9638-45e4-89d0-a7130855001c | Log out
  page: PhotoApp | Logged in as Mallory (mallory@evil.example), sub=mallory, iss=http://127.0.0.1:23750/, sid=3d56fe40-9638-45e4-89d0-a7130855001c | Log out
  token requests Hydra answered during this attempt: 200
    [rp] GET  /callback  state=6S3WVP… code=ory_ac_WZvBrnC…
    [rp]      ID token verified: signature, iss=http://127.0.0.1:23750/, aud=[photo-web], exp in 1h0m0s
    [rp]      at_hash matches the access token; UserInfo sub=mallory email=mallory@evil.example
    [rp]      -> 303 /, new RP session for (iss=http://127.0.0.1:23750/, sub=mallory)
    [rp] GET  /          -> logged in as sub=mallory
    [rp] GET  /          -> logged in as sub=mallory

---- RP -checks state
  Mallory, in her own browser, logs in to PhotoApp as mallory but stops before her callback:
  BLOCKED http://127.0.0.1:23740/callback?code=ory_ac_IcmdHPRkukh-5...&scope=openid+email+profile&state=6DKPDQER...
  page: 127.0.0.1 is blocked | This page has been blocked by Chrome | ERR_BLOCKED_BY_CLIENT | Reload
  Asha clicks Log in (stops at the IdP's login page), then opens Mallory's link, then PhotoApp:
  page: Login failed | state does not match the login this browser started | Try again
  page: PhotoApp | Not logged in. | Log in with auth.example.com
  token requests Hydra answered during this attempt: none
    [rp] GET  /callback  state=6DKPDQ… code=ory_ac_IcmdHPR…
    [rp]      REJECT: state does not match the login this browser started
    [rp] GET  /          -> not logged in

---- RP -checks nonce
  Mallory, in her own browser, logs in to PhotoApp as mallory but stops before her callback:
  BLOCKED http://127.0.0.1:23740/callback?code=ory_ac_cd4Iu60xXs4Mj...&scope=openid+email+profile&state=VUS67NJN...
  page: 127.0.0.1 is blocked | This page has been blocked by Chrome | ERR_BLOCKED_BY_CLIENT | Reload
  Asha clicks Log in (stops at the IdP's login page), then opens Mallory's link, then PhotoApp:
  page: Login failed | ID token nonce does not match the login this browser started | Try again
  page: PhotoApp | Not logged in. | Log in with auth.example.com
  token requests Hydra answered during this attempt: 200
    [rp] GET  /callback  state=VUS67N… code=ory_ac_cd4Iu60…
    [rp]      ID token verified: signature, iss=http://127.0.0.1:23750/, aud=[photo-web], exp in 1h0m0s
    [rp]      REJECT: ID token nonce does not match the login this browser started
    [rp] GET  /          -> not logged in

---- RP -checks pkce
  Mallory, in her own browser, logs in to PhotoApp as mallory but stops before her callback:
  BLOCKED http://127.0.0.1:23740/callback?code=ory_ac_GfBFIottA7JUW...&scope=openid+email+profile&state=2GDYRFGF...
  page: 127.0.0.1 is blocked | This page has been blocked by Chrome | ERR_BLOCKED_BY_CLIENT | Reload
  Asha clicks Log in (stops at the IdP's login page), then opens Mallory's link, then PhotoApp:
  page: Login failed | token endpoint: invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorizatio
  page: PhotoApp | Not logged in. | Log in with auth.example.com
  token requests Hydra answered during this attempt: 400
    [rp] GET  /callback  state=2GDYRF… code=ory_ac_GfBFIot…
    [rp]      REJECT: token endpoint: invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. The PKCE code challenge did not match the code verifier.
    [rp] GET  /          -> not logged in

---- RP -checks pkce, x/oauth2 auth-style auto
  Mallory, in her own browser, logs in to PhotoApp as mallory but stops before her callback:
  BLOCKED http://127.0.0.1:23740/callback?code=ory_ac_oGnZ96zAZhKgZ...&scope=openid+email+profile&state=C2LZPFIE...
  page: 127.0.0.1 is blocked | This page has been blocked by Chrome | ERR_BLOCKED_BY_CLIENT | Reload
  Asha clicks Log in (stops at the IdP's login page), then opens Mallory's link, then PhotoApp:
  page: Login failed | token endpoint: invalid_client: Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method). The OAuth 2.0 Client supports client authentication method 'client_
  page: PhotoApp | Not logged in. | Log in with auth.example.com
  token requests Hydra answered during this attempt: 400,401
    [rp] GET  /callback  state=C2LZPF… code=ory_ac_oGnZ96z…
    [rp]      REJECT: token endpoint: invalid_client: Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method). The OAuth 2.0 Client supports client authentication method 'client_secret_basic', but method 'client_secret_post' was requested. You must configure the OAuth 2.0 client's 'token_endpoint_auth_method' value to accept 'client_secret_post'.
    [rp] GET  /          -> not logged in

---- RP -checks state,nonce,pkce
  Mallory, in her own browser, logs in to PhotoApp as mallory but stops before her callback:
  BLOCKED http://127.0.0.1:23740/callback?code=ory_ac_a1M4fn2pp6oYI...&scope=openid+email+profile&state=XD3JMIVF...
  page: 127.0.0.1 is blocked | This page has been blocked by Chrome | ERR_BLOCKED_BY_CLIENT | Reload
  Asha clicks Log in (stops at the IdP's login page), then opens Mallory's link, then PhotoApp:
  page: Login failed | state does not match the login this browser started | Try again
  page: PhotoApp | Not logged in. | Log in with auth.example.com
  token requests Hydra answered during this attempt: none
    [rp] GET  /callback  state=XD3JMI… code=ory_ac_a1M4fn2…
    [rp]      REJECT: state does not match the login this browser started
    [rp] GET  /          -> not logged in

---- RP -checks none, Hydra enforces PKCE
  Mallory, in her own browser, logs in to PhotoApp as mallory but stops before her callback:
  BLOCKED http://127.0.0.1:23740/callback?error=invalid_request&error_description=The+request+is+missing+a+required+parameter%2C+includes+an+invalid+parameter+value%2C+includes+a+parameter+more+than+once%2C+or+is+otherwise+malformed.+Clients+must+include+a+code_challenge+when+performing+the+authorize+code+flow%2C+but+it+is+missing.&state=7QATGTKD...
  page: 127.0.0.1 is blocked | This page has been blocked by Chrome | ERR_BLOCKED_BY_CLIENT | Reload
  Asha clicks Log in (stops at the IdP's login page), then opens Mallory's link, then PhotoApp:
  page: Login failed | OP returned error=invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must include a code_challenge when p
  page: PhotoApp | Not logged in. | Log in with auth.example.com
  token requests Hydra answered during this attempt: none
    [rp] GET  /callback  state=7QATGT… code=…
    [rp]      REJECT: OP returned error=invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must include a code_challenge when performing the authorize code flow, but it is missing.
    [rp] GET  /          -> not logged in

== 6. Summary: who is Asha logged in as after opening Mallory's link?
| RP checks | What stopped it | Token requests (status) | Asha's PhotoApp session belongs to |
|---|---|---|---|
| none | accepted | 200 | mallory |
| state | state does not match the login this browser started | none | nobody |
| nonce | ID token nonce does not match the login this browser started | 200 | nobody |
| pkce | token endpoint: invalid_grant: The PKCE code challenge did not match the code verifier. | 400 | nobody |
| pkce, x/oauth2 auth-style auto | token endpoint: invalid_client: The OAuth 2.0 Client supports client authentication method 'client_secret_basic', but method 'client_secret_post' was requested. | 400,401 | nobody |
| state,nonce,pkce | state does not match the login this browser started | none | nobody |
| none, Hydra enforces PKCE | OP returned error=invalid_request: Clients must include a code_challenge when performing the authorize code flow, but it is missing. | none | nobody |
```

A second run (`output.2.txt`) produced the same output, the same RP and IdP UI log lines, the same summary table and the same token-request status codes. Only random values differed: challenges, verifiers, codes, `state` and `nonce` prefixes, pending-login handles, Hydra's `sid` values and the `state` on the logged-out page.

`browser.py` (Python 3.13, standard library only):

```python
#!/usr/bin/env python3
"""Drive one headless Chrome profile through a sequence of steps over the DevTools protocol, for Lab 05.

Standard library only. Chrome is started with --remote-debugging-pipe, so no debugging port is opened.
Steps (run in order, same profile, so cookies carry over):
  login=URL   open URL; fill the login form (username, password, optional remember) and press Allow on consent
  visit=URL   open URL and do nothing else
With --block PREFIX, any request whose URL starts with PREFIX is cancelled before it leaves the browser and printed
as BLOCKED (Mallory uses this to keep her callback URL unused). After each step the final URL and visible text are
printed; with --log, one line per document request as well. Cookie values are never printed.
"""
import argparse
import collections
import fcntl
import json
import os
import select
import shutil
import subprocess
import tempfile
import time
import urllib.parse


class Chrome:
    def __init__(self, args):
        r1, w1 = os.pipe()
        r2, w2 = os.pipe()

        def child_fds():
            a = fcntl.fcntl(r1, fcntl.F_DUPFD, 10)
            b = fcntl.fcntl(w2, fcntl.F_DUPFD, 10)
            os.dup2(a, 3)
            os.dup2(b, 4)

        self.proc = subprocess.Popen(args, pass_fds=(3, 4), preexec_fn=child_fds, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
        os.close(r1)
        os.close(w2)
        self.w, self.r, self.buf, self.next_id = w1, r2, b"", 0
        self.events = collections.deque()

    def send(self, method, params=None, session=None):
        self.next_id += 1
        msg = {"id": self.next_id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        os.write(self.w, json.dumps(msg).encode() + b"\0")
        return self.next_id

    def read(self, timeout):
        while b"\0" not in self.buf:
            ready, _, _ = select.select([self.r], [], [], timeout)
            if not ready:
                return None
            chunk = os.read(self.r, 1 << 20)
            if not chunk:
                return None
            self.buf += chunk
        raw, self.buf = self.buf.split(b"\0", 1)
        return json.loads(raw)

    def call(self, method, params=None, session=None, timeout=10):
        want = self.send(method, params, session)
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = self.read(deadline - time.time())
            if msg is None:
                break
            if msg.get("id") == want:
                return msg.get("result", {})
            if "method" in msg:
                self.events.append(msg)
        return {}

    def next_event(self, timeout):
        if self.events:
            return self.events.popleft()
        msg = self.read(timeout)
        while msg is not None and "method" not in msg:
            msg = self.read(timeout)
        return msg

    def close(self):
        try:
            self.send("Browser.close")
            self.proc.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            pass
        try:
            os.killpg(self.proc.pid, 9)
        except ProcessLookupError:
            pass
        self.proc.wait()


FILL_JS = """(() => {
  const f = document.querySelector('form');
  if (!f) return 'no-form';
  const u = f.querySelector('[name=username]');
  if (u) {
    u.value = %s; f.querySelector('[name=password]').value = %s;
    const r = f.querySelector('[name=remember]'); if (r) r.checked = %s;
    f.submit(); return 'login';
  }
  const allow = f.querySelector('button[value=allow]');
  if (allow) { allow.click(); return 'consent'; }
  return 'other-form';
})()"""


def short(url, width=100):
    return url if len(url) <= width else url[:width - 14] + "..." + url[-11:]


def run_step(chrome, session, kind, url, a):
    hops, rx, sx, last = {}, collections.defaultdict(list), collections.defaultdict(list), time.time()
    order = []
    chrome.call("Page.navigate", {"url": url}, session)
    end = time.time() + a.timeout
    while time.time() < end and time.time() - last < 1.5:
        ev = chrome.next_event(0.2)
        if ev is None or ev.get("sessionId") != session:
            continue
        m, p = ev["method"], ev.get("params", {})
        if m.startswith(("Network.", "Page.", "Fetch.")):
            last = time.time()
        rid = p.get("requestId")
        if m == "Fetch.requestPaused":
            print("  BLOCKED " + p["request"]["url"])
            chrome.call("Fetch.failRequest", {"requestId": p["requestId"], "errorReason": "BlockedByClient"}, session)
        elif m == "Network.requestWillBeSent" and p.get("type") == "Document":
            if p.get("redirectResponse") and hops.get(rid):
                hops[rid][-1]["status"] = p["redirectResponse"]["status"]
            r = p["request"]
            hop = {"method": r["method"], "url": r["url"], "status": None, "post": r.get("postData", "")}
            hops.setdefault(rid, []).append(hop)
            order.append((rid, len(hops[rid]) - 1))
        elif m == "Network.requestWillBeSentExtraInfo":
            rx[rid].append(p)
        elif m == "Network.responseReceivedExtraInfo":
            sx[rid].append(p)
        elif m == "Network.responseReceived" and hops.get(rid):
            hops[rid][-1]["status"] = p["response"]["status"]
        elif m == "Network.loadingFailed" and hops.get(rid):
            hops[rid][-1]["status"] = p.get("errorText", "failed")
        elif m == "Page.loadEventFired" and kind == "login":
            chrome.call("Runtime.evaluate", {"expression": FILL_JS % (json.dumps(a.user), json.dumps(a.password),
                                                                      "true" if a.remember else "false"),
                                             "returnByValue": True}, session)
    if a.log:
        for rid, n in order:
            h = hops[rid][n]
            print(f"  {h['method']:<4} {short(h['url'])}  -> {h['status']}")
            if h["post"]:
                print("       form: " + ", ".join(k + ("=" + v if k in ("username", "action", "scope", "remember") else "=…")
                                                for k, v in urllib.parse.parse_qsl(h["post"])))
            if n < len(rx[rid]):
                sent = [c["cookie"]["name"] for c in rx[rid][n].get("associatedCookies", []) if not c.get("blockedReasons")]
                if sent:
                    print("       cookies sent: " + ", ".join(sent))
            if n < len(sx[rid]):
                hd = {k.lower(): v for k, v in sx[rid][n].get("headers", {}).items()}
                for line in [l for l in hd.get("set-cookie", "").split("\n") if l]:
                    attrs = "; ".join(x.strip() for x in line.split(";")[1:] if not x.strip().lower().startswith("expires"))
                    print(f"       set-cookie: {line.split('=', 1)[0]} ({attrs})")
    res = chrome.call("Runtime.evaluate", {"expression": "location.href + '\\n' + (document.body ? document.body.innerText : '')",
                                           "returnByValue": True}, session)
    final, _, text = res.get("result", {}).get("value", "").partition("\n")
    print("  final URL: " + short(final, 110))
    print("  page: " + " | ".join(l.strip() for l in text.splitlines() if l.strip())[:240])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("steps", nargs="+")
    ap.add_argument("--user", default="asha")
    ap.add_argument("--password", default="correct-horse-battery")
    ap.add_argument("--remember", action="store_true", help="tick 'Remember me' on the login form")
    ap.add_argument("--block", default="", help="cancel requests whose URL starts with this prefix")
    ap.add_argument("--log", action="store_true")
    ap.add_argument("--timeout", type=float, default=20)
    a = ap.parse_args()
    profile = tempfile.mkdtemp(prefix="tmp.chrome.", dir=os.getcwd())
    chrome = Chrome(["google-chrome", "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                     "--remote-debugging-pipe", "--user-data-dir=" + profile, "about:blank"])
    try:
        target = chrome.call("Target.createTarget", {"url": "about:blank"})["targetId"]
        session = chrome.call("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
        for d in ("Network.enable", "Page.enable"):
            chrome.call(d, {}, session)
        if a.block:
            chrome.call("Fetch.enable", {"patterns": [{"urlPattern": a.block + "*"}]}, session)
        for st in a.steps:
            kind, _, url = st.partition("=")
            print(f"-- {kind} {short(url, 90)}")
            run_step(chrome, session, kind, url, a)
    finally:
        chrome.close()
        shutil.rmtree(profile, ignore_errors=True)


if __name__ == "__main__":
    main()
```

## Reading the output

### Part 1: discovery

The issuer is `http://127.0.0.1:23750/`, with the trailing slash, and every other URL hangs off it. `id_token_signing_alg_values_supported` is only `RS256`, matching PhotoApp's allow-list. `end_session_endpoint` is where RP-initiated logout goes. `subject_types_supported: ['public']` means every client sees the same `sub` for Asha (pairwise subjects are off by default, [[04 - UserInfo, Claims and Scopes]]).

### Part 2: a complete login

Follow the requests against the sequence diagram:

- `GET /login` set `rp_pending` (10 minutes, `HttpOnly`, `SameSite=Lax`) and redirected to Hydra with `code_challenge` in the URL.
- Hydra set its login CSRF cookie and sent the browser to the IdP UI, which showed the form (`skip=false`). The form post shows `remember=on`.
- Back at Hydra, two cookies: `ory_hydra_session_dev` with `Max-Age=3600` (the IdP UI accepted with `remember_for: 3600`; this cookie is Hydra's SSO session) and the consent CSRF cookie.
- Consent granted `openid`, `email` and `profile`, and the IdP UI log shows the claims it handed to Hydra for the ID token: `email`, `email_verified`, `name`.
- Hydra's final `303` went to `/callback`. PhotoApp deleted `rp_pending` (`Max-Age=0`) and set `rp_session`, a session cookie (no `Max-Age`).
- The PhotoApp log is the checklist in action: `state matches`, `ID token verified: signature, iss, aud=[photo-web], exp in 1h0m0s`, `nonce matches`, `at_hash matches the access token`, `UserInfo sub=asha`, and a session keyed by `(iss, sub)`.
- The page shows `sid=…`: Hydra's session ID for this login, carried in the ID token. It reappears in part 3.

Cookies ignore ports, so Chrome sent PhotoApp's cookies to Hydra and the IdP UI, and Hydra's cookies to PhotoApp (`cookies sent:` lines). That is harmless here and impossible in production, where the three run on different hostnames ([[03 - Cookies in Depth]]).

### Part 3: the broken logout

PhotoApp ran with `-logout local`. Asha logged in (with "Remember me"), clicked Log out (PhotoApp deleted `rp_session` and showed "Logged out of PhotoApp"), then clicked Log in again. The third step's requests tell the story: `GET /login?login_challenge=…` on the IdP UI answered `303` instead of `200`, with no form post, and the IdP UI log says `skip=true subject=asha -> no form, accept`. Hydra's SSO session (`ory_hydra_session_dev`) was untouched, so Asha was logged back in without a password, *with the same `sid`* as before the "logout". On a shared computer, the next person to click "Log in" is Asha.

### Part 4: RP-initiated logout

With `-logout rp`, Log out took four hops: PhotoApp to Hydra's `/oauth2/sessions/logout?id_token_hint=…`, Hydra to the IdP UI's `/logout?logout_challenge=…` (accepted: `rp_initiated=true` with Asha's `sid`), back to Hydra with `logout_verifier`, which **deleted `ory_hydra_session_dev`** (`Max-Age=0`) and redirected to the registered `post_logout_redirect_uri` with PhotoApp's `state`. The next Log in showed the password form again (`200`, then a form post) and produced a new `sid`.

The `id_token_hint` tells Hydra which session the app wants ended; the specification calls it "RECOMMENDED … ID Token previously issued by the OP to the RP passed to the Logout Endpoint as a hint about the End-User's current authenticated session with the Client" (RP-Initiated Logout §2). Two limits from [[07 - Session Management and Logout in OIDC]] still apply: Hydra's logout revokes no access or refresh tokens, and other apps that Asha logged into through the same Hydra session keep their own sessions unless they take part in front-channel or back-channel logout.

### Part 5: login CSRF

The attack, in each row: Mallory starts a login at PhotoApp in *her own* browser, logs in at Hydra as `mallory`, and her browser is about to load PhotoApp's callback with *her* code and *her* `state`. She stops it (`BLOCKED …`, and her page shows Chrome's "This page has been blocked by Chrome, ERR_BLOCKED_BY_CLIENT") and keeps the URL. Asha, meanwhile, has clicked "Log in" at PhotoApp, so her browser has its own pending login, and she is looking at the IdP's login page. Then she opens Mallory's link (an email, a chat message, an image tag on a page she visits). If PhotoApp accepts it, Asha is now using PhotoApp *as Mallory*: anything she uploads lands in Mallory's account.

- **`none`**: PhotoApp redeemed the code (one token request, `200`), verified the ID token (valid: issued by Hydra, for `photo-web`, unexpired) and created a session. Asha's PhotoApp page reads "Logged in as Mallory (mallory@evil.example)". A perfectly validated ID token, for the wrong browser.
- **`state`**: rejected before any network call (no token request), because Mallory's `state` is not the one stored for Asha's pending login.
- **`nonce`**: the code was redeemed (`200`), the ID token verified, and then rejected: its `nonce` is the one PhotoApp generated for *Mallory's* pending login. The tokens existed for a moment and were thrown away. That is why [[05 - state, nonce and PKCE - Who Protects Against What]] says `nonce` protects only if the client discards tokens until the check passes.
- **`pkce`**: PhotoApp sent Asha's verifier, Hydra compared it with Mallory's challenge, and refused with `invalid_grant` "The PKCE code challenge did not match the code verifier" (one request, `400`). RFC 9700 §4.5.3.1 describes exactly this.
- **`pkce, x/oauth2 auth-style auto`**: the same check, but the error PhotoApp saw was `invalid_client` "…supports client authentication method 'client_secret_basic', but method 'client_secret_post' was requested", and Hydra answered **two** token requests (`400`, then `401`). The cause is in `golang.org/x/oauth2` v0.36.0: when `Endpoint.AuthStyle` is left at its zero value, `RetrieveToken` (`internal/token.go`) sends the client secret in the `Authorization` header first and, on *any* error, retries the same request with the secret in the body ("If we get an error, assume the server wants the clientID & clientSecret in a different form"). So the library redeemed the same authorization code twice and replaced the real error with a misleading one. `go-oidc`'s `provider.Endpoint()` leaves `AuthStyle` unset. Set it explicitly, as PhotoApp does by default.
- **`state,nonce,pkce`**: the cheapest check, `state`, fires first.
- **`none, Hydra enforces PKCE`**: PhotoApp skipped every check, but it also sent no `code_challenge`, so Hydra refused to issue *Mallory* a code at all: her blocked callback URL already carries `error=invalid_request` "Clients must include a code_challenge…". Server-side enforcement protected Asha from a careless relying party.

> [!danger] Production-critical
> A relying party must bind the callback to the browser that started the login. Use all three (`state`, `nonce`, PKCE), store them server-side per login attempt, delete them on first use, and check `state` before redeeming the code. On the identity provider, set `oauth2.pkce.enforced: true` so that a client that forgets PKCE cannot be used for code injection at all.

> [!warning] Trap
> When you use `golang.org/x/oauth2`, set `Endpoint.AuthStyle` to the method your client is registered with (`oauth2.AuthStyleInHeader` for `client_secret_basic`). Left at auto-detection, a failed code exchange is retried with a second authentication style: the code is sent twice and the error you log is not the real one.

## Explore in your own browser

```bash
./lab.sh up                 # or ./lab.sh up -logout local, or ./lab.sh up -checks none
```

`lab.sh` builds everything, starts Hydra with PKCE enforced, registers the client, and starts the IdP UI and PhotoApp with any flags you pass:

```bash
#!/usr/bin/env bash
# Lab 05: start or stop everything for exploring in your own browser.
#   ./lab.sh up [rp flags...]   Hydra (PKCE enforced) + IdP UI + PhotoApp, e.g. ./lab.sh up -logout local
#   ./lab.sh down
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
PUB=http://127.0.0.1:23750 ADM=http://127.0.0.1:23751
down() { [ -f tmp.pids ] && kill $(cat tmp.pids) 2>/dev/null; sleep 0.5; rm -f tmp.pids; }
case "${1:-}" in
  up)
    shift
    [ -x "$HYDRA" ] || { echo "Hydra not found at $HYDRA: run ../../build-ory.sh or set ORY_BIN"; exit 1; }
    GOPROXY=off go build -o bin/ ./rp ./idp-ui || exit 1
    down
    $HYDRA serve all --dev --sqa-opt-out -c hydra.yml -c pkce-enforced.yml >> hydra.log 2>&1 & echo $! > tmp.pids
    for _ in $(seq 50); do curl -sf $PUB/health/ready > /dev/null && break; sleep 0.2; done
    curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d @client.json > /dev/null
    ./bin/idp-ui >> idp-ui.log 2>&1 & echo $! >> tmp.pids
    ./bin/rp "$@" >> rp.log 2>&1 & echo $! >> tmp.pids
    until curl -s -o /dev/null http://127.0.0.1:23740/logged-out; do sleep 0.2; done
    echo "PhotoApp http://127.0.0.1:23740/  (asha / correct-horse-battery, mallory / mallory-pass); logs: rp.log idp-ui.log hydra.log" ;;
  down) down ;;
  *) echo "usage: $0 up [rp flags] | down"; exit 2 ;;
esac
```

Open `http://127.0.0.1:23740/` in a throwaway profile (`google-chrome --user-data-dir="$(mktemp -d)"`) with DevTools open and **Preserve log** ticked, log in as `asha`, log out, log in again. Watch `rp.log` and `idp-ui.log` with `tail -f` in another terminal. Stop everything with `./lab.sh down`.

## Expected browser behaviour

- **Login.** PhotoApp's page with a "Log in with auth.example.com" link; the IdP UI's "Sign in to continue to PhotoApp" form with a "Remember me on this device" checkbox; a consent page "PhotoApp wants to know who you are" with `openid`, `email` and `profile` ticked; then PhotoApp: "Logged in as Asha (asha@example.com), sub=asha, iss=http://127.0.0.1:23750/, sid=…". The Network panel shows the ten document requests listed in part 2, from `/login` to the final `GET /`.
- **Application panel, Cookies, `http://127.0.0.1:23740`.** `rp_session` (`HttpOnly`, `SameSite` `Lax`, expiry "Session"), and, because cookies ignore ports, Hydra's `ory_hydra_session_dev` with an expiry one hour ahead when "Remember me" was ticked.
- **Local logout (`-logout local`).** "Logged out of PhotoApp", and `rp_session` disappears, but `ory_hydra_session_dev` stays. Clicking "Log in again" flashes through Hydra and the IdP UI and lands logged in, with no form.
- **RP-initiated logout (default).** The address bar passes through `/oauth2/sessions/logout?id_token_hint=…`, the IdP UI's `/logout?logout_challenge=…` and back to `/logged-out?state=…`; `ory_hydra_session_dev` is gone; the next login shows the form.
- **Login CSRF (`-checks none`, without `pkce-enforced.yml`).** Reproduce part 5 with two browser profiles: in Mallory's, open DevTools, log in as `mallory`, and copy the `/callback?code=…` URL from the Network panel as Chrome requests it (it will be consumed if the request completes, so use **Network request blocking** on `*/callback*` first). In Asha's, click Log in, then paste Mallory's URL.
- **A failed login.** PhotoApp shows "Login failed" with the reason and a "Try again" link, with status `400`.

## How to verify success

- [ ] Part 2 of your run ends with "Logged in as Asha" and the RP log shows all six checks (state, ID token, nonce, at_hash, UserInfo, session).
- [ ] Part 3 shows `skip=true` in the IdP UI log and the same `sid` before and after the "logout"; part 4 shows `ory_hydra_session_dev` deleted and a new `sid`.
- [ ] Your part 5 summary table matches the captured one: only `none` gives Mallory's session, and the auto-detect row shows two token requests.
- [ ] You can explain why the `nonce` row shows a `200` token request but no session.
- [ ] By hand, you logged in, logged out and logged in again in your own browser and saw the password form return only with RP-initiated logout.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| PhotoApp exits at start with `oidc: issuer URL provided to client (…) did not match the issuer URL returned by provider (…)`, or a connection error | Hydra was not running yet, or `-issuer` differs from `urls.self.issuer` (often the trailing slash) | Start Hydra first; use exactly `http://127.0.0.1:23750/` |
| "Login failed: state does not match" on your own login | The pending login was used up (callback opened twice, back button) or expired (10 minutes), or cookies are blocked | Start again from `/login` in the same browser profile |
| `oidc: id token issued by a different provider, expected … got …` | The token's `iss` differs from the configured issuer | Same issuer string everywhere |
| `invalid_client … 'client_secret_post' was requested` | `x/oauth2` auto-detection retried after an earlier error | Set `Endpoint.AuthStyle`; then read the first error, not the retry's |
| Logout ends with `error=invalid_request` "Logout failed because query parameter post_logout_redirect_uri is not a whitelisted as a post_logout_redirect_uri for the client." (Hydra's wording, captured in [[07 - Session Management and Logout in OIDC]]) | The URI in the logout request is not in the client's `post_logout_redirect_uris` | Register it exactly (`http://127.0.0.1:23740/logged-out`) |
| Callback has `error=invalid_request` "Clients must include a code_challenge" | PhotoApp started with `-checks` without `pkce` while Hydra enforces PKCE | Expected (part 5, last row); include `pkce` or run Hydra without `pkce-enforced.yml` |
| `go build` cannot find `go-oidc` or `hydra-client-go` | Modules not in the cache and `GOPROXY=off` | Run `go mod download` once with network access, then rerun |

## Cleanup

`run.sh` stops all three processes and deletes its Chrome profiles on exit. After exploring by hand:

```bash
./lab.sh down; rm -rf bin hydra.log idp-ui.log rp.log
```

## Extension exercises

1. **Keycloak.** Point PhotoApp at a Keycloak realm instead of Hydra (`-issuer https://…/realms/lab -client-id … -client-secret …`), register the same redirect and post-logout URIs, and run parts 2 to 4 by hand. Which lines of PhotoApp had to change? (The answer should be none.) [[Lab 12 - Federating GitHub and Keycloak via OIDC]] runs Keycloak in a container.
2. **Back-channel logout.** Register `backchannel_logout_uri` for PhotoApp, add a handler that verifies Hydra's logout token and deletes every session with that `sid`, and show that logging out of a second app ends Asha's PhotoApp session. Note what [[07 - Session Management and Logout in OIDC]] found about Hydra's logout tokens (no `exp`) before choosing a validator.
3. **Step-up with `max_age`.** Add `/settings`, which requires a login no older than 60 seconds: send `max_age=60` and check `auth_time` in the ID token ([[05 - Session Lifetimes, Reauthentication and Step-Up]]).
4. **Token storage.** Request `offline_access`, store the refresh token server-side, and refresh the access token when UserInfo returns `401`. Then add the RP-side cleanup that Hydra's logout does not do: revoke the refresh token at `/oauth2/revoke` during logout.
5. **Production cookies.** Put PhotoApp behind TLS as `app.example.com` (as in [[Lab 01 - Sessions and Cookies from Scratch]]) and rename the cookies `__Host-rp_session` and `__Host-rp_pending` with `Secure`.
6. **Replay a callback.** Copy the callback URL of a successful login from the Network panel and open it again. Which check refuses it, and what does Hydra do with the tokens from the first redemption ([[Lab 04 - OAuth Code Flow with PKCE by Hand]], step 8)?

## Key takeaways

- An OIDC relying party is the Lab 04 flow plus an ID token and its checks: signature with the issuer's keys, `iss`, `aud`, `exp`, then `nonce` and `at_hash`, which the app must check itself.
- Identify users by `iss` plus `sub`, and start your own session after login; the ID token is a receipt, not a session.
- Login CSRF plants a valid login for Mallory in Asha's browser. A perfectly validated ID token does not stop it; binding the callback to the browser does. Any one of `state`, `nonce` and PKCE stopped it; use all three.
- `state` is checked before any token is issued; `nonce` only after, so tokens must be discarded on a mismatch.
- Logging out of the app is not logging out of the identity provider. With a remembered Hydra session, local logout left Asha one click from being logged back in; RP-initiated logout ended Hydra's session.
- Library defaults are part of your security posture: `x/oauth2`'s auto-detected authentication style redeemed a code twice and masked the real error.
- Server-side PKCE enforcement protects users even when a relying party skips every check.

## Common misconceptions

- **"If the ID token validates, the login is legitimate."** Mallory's ID token in part 5 was valid in every way except that it belonged to another browser's login.
- **"`state` is optional because the provider checks it."** Hydra requires that `state` is *sent*; only the client can check it.
- **"Logout means deleting the session cookie."** That ends the app's session. The identity provider's session survives and logs the user straight back in (part 3).
- **"RP-initiated logout logs the user out everywhere."** It ends the identity provider's session; other apps keep theirs unless they implement front-channel or back-channel logout, and Hydra revokes no tokens.
- **"The client library handles OIDC security."** It verifies signatures and static claims. `state`, `nonce`, `at_hash` and the session are your code, and its defaults (auth-style auto-detection) can work against you.
- **"PKCE is pointless for a confidential client."** It stopped code injection in part 5 although PhotoApp has a secret.

## Self-check questions

1. Why does PhotoApp delete the pending login at the start of `/callback`, before checking anything?
2. In part 3, which log line proves Asha was logged back in without a password, and which value on the page shows it was the same IdP session?
3. What three things did RP-initiated logout change in the browser and at Hydra, judging by the part 4 requests?
4. In part 5, why did the `nonce` row show a successful token request but still leave Asha logged out?
5. Why did the auto-detect row show two token requests, and why is that dangerous beyond the confusing error?
6. In the last row of part 5, PhotoApp checked nothing. What stopped the attack, and at which point?

> [!success]- Answers
> 1. So that each login attempt can produce at most one callback, whatever happens next. A replayed or second callback finds no pending login and fails the `state`, `nonce` and PKCE checks.
> 2. The IdP UI's `GET /login client=PhotoApp skip=true subject=asha -> no form, accept`, and the request list where `/login?login_challenge=…` answered `303` with no form post. The page shows the same `sid` as the login before the "logout".
> 3. PhotoApp deleted `rp_session`; Hydra received the logout request with `id_token_hint`, the IdP UI accepted it (`rp_initiated=true`), and Hydra deleted `ory_hydra_session_dev` (`Max-Age=0`); the browser landed on the registered `post_logout_redirect_uri` with PhotoApp's `state`. The next login required the password and produced a new `sid`.
> 4. Without PKCE or a `state` check, PhotoApp redeemed Mallory's code and got valid tokens. The ID token's `nonce` was the one generated for Mallory's pending login, not Asha's, so PhotoApp threw the tokens away and created no session.
> 5. With `AuthStyle` unset, `x/oauth2` retries a failed token request with the client secret in the body. The authorization code was sent twice; with servers or configurations where a second attempt behaves differently from the first, retrying a code is exactly what clients must never do ([[03 - Authorization Code Flow with PKCE]]).
> 6. Hydra's `oauth2.pkce.enforced: true`. Mallory's own login through PhotoApp carried no `code_challenge`, so Hydra ended it with `error=invalid_request` instead of issuing a code. There was never a code to plant.

## Exercises

1. Draw PhotoApp's two in-memory tables (pending logins and sessions) after part 2, after the part 3 logout and after the part 4 logout.
2. Change PhotoApp to check `state` *after* the token request. Which row of part 5 changes, and what does Hydra now do for every attack attempt?
3. Add a log line to the IdP UI's consent handler that prints the client's `skip_consent` setting, set it to `true` for PhotoApp, and rerun part 2. Which hop disappears, and what does the user lose?
4. Write the five lines you would add to an incident runbook for "a user reports seeing someone else's photos after logging in", using the part 5 evidence (which log lines prove login CSRF, which configuration to check first).

## What changed in your mental model?

Before: OIDC login is "redirect to the provider, get an ID token back, validate it, done". After: the ID token is the easy part, and the library mostly handles it. The hard parts are the app's own: tying each callback to the browser that started it (`state`, `nonce`, PKCE, stored server-side and used once), running a separate app session, and ending the right sessions at logout. You also saw that the identity provider can protect users from a careless app (PKCE enforcement), and that a client library's defaults can undo a careful app (a code redeemed twice).

## Can you explain this to a teammate?

A teammate says: "We validate the ID token with the provider's JWKS, issuer and audience, so we don't need `state` or `nonce`, and our logout button just clears our cookie." Using the `none` row of part 5 and part 3 of the output, explain in two minutes what Mallory can do to their users, why a valid ID token does not help, and the two changes you would make first.

## Red-team this design

> A team adds "Log in with our IdP" to an internal wiki. The login button links to the authorization URL with a hard-coded `state=wikilogin` (Hydra requires one). The callback exchanges the code with `x/oauth2` defaults, verifies the ID token with `go-oidc`, finds the user by the `email` claim and creates a session. The `nonce` is not sent "because it's only for the implicit flow". Logout deletes the wiki's cookie. Hydra runs with its default configuration, and the IdP UI always accepts login with `remember: true` for 30 days.

What can go wrong?

> [!success]- Discussion
> - **Constant `state`, no `nonce`, no PKCE, default Hydra:** nothing binds the callback to the browser; login CSRF works exactly as in the `none` row. Generate all three per login attempt, store them server-side, check them, and enforce PKCE at Hydra.
> - **Users found by `email`:** if an email address is reused, changed or not verified, the wrong account is opened. Key accounts on `iss` plus `sub`, and use email only as an attribute ([[02 - ID Tokens and Their Validation]]).
> - **`nonce` "only for implicit":** OIDC Core defines it for the code flow too ("to associate a Client session with an ID Token, and to mitigate replay attacks", §3.1.2.1), and part 5 showed it stopping injection on its own.
> - **`x/oauth2` defaults:** failed exchanges are retried with a second authentication style, so codes are sent twice and errors are misleading. Set `AuthStyle`.
> - **Local logout plus 30-day remember:** after "logout", anyone at the same browser is logged back in as the previous user for up to 30 days (part 3). Use RP-initiated logout, and choose a shorter `remember_for` for shared devices.
> - **Better design:** per-attempt `state`, `nonce` and PKCE stored server-side; ID token, `nonce`, `at_hash` and UserInfo checks; accounts keyed by `iss` and `sub`; explicit `AuthStyle`; RP-initiated logout; and `oauth2.pkce.enforced: true` on Hydra.

## Common interview and system-design question

*"Design the login for a web app that uses an external OpenID Provider. What does the app store, what does it check, and how does logout work?"* A strong answer covers discovery from a configured issuer; a confidential client using the authorization code flow with PKCE; per-attempt `state`, `nonce` and verifier stored server-side and used once; `state` checked before the token request; ID token validation (algorithm allow-list, signature from the issuer's JWKS, exact `iss`, `aud` containing the client ID, `exp` with small leeway, then `nonce`, `at_hash`, and `auth_time` when `max_age` was sent); UserInfo with a `sub` comparison; users keyed by `iss` plus `sub`; the app's own session cookie with proper attributes; and RP-initiated logout with `id_token_hint` and a registered post-logout URI, plus front-channel or back-channel logout when several apps share the IdP session. Strong candidates name login CSRF as the attack the binding values prevent, explain that the provider should enforce PKCE too, and mention that logout at the provider does not revoke tokens already issued.

## What to build next

Do extension exercise 2 (back-channel logout), then [[Lab 06 - Decoding and Validating Tokens]], which builds a standalone Python tool that validates the ID tokens and access tokens you saw here, and check it against PhotoApp's log. When you reach Module 04, [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] replaces this lab's toy IdP UI with Ory Kratos.

**Next:** [[Lab 06 - Decoding and Validating Tokens]]
