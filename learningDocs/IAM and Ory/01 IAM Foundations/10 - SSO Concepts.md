#iam-ory #foundations

# SSO concepts

> [!abstract] What you will learn
> - What single sign-on precisely is, and the look-alikes that are not SSO at all.
> - The four different things people mean when they say "we need SSO", and what each one requires.
> - Why SSO always involves several separate sessions with separate lifetimes, and why that one fact explains most SSO surprises.
> - How SSO and its logout gaps behave, shown with a working identity provider and two apps in about 200 lines of Go.
> - What logout can and cannot do across applications, and which OpenID Connect specifications try to close the gap.
> - What SSO does to your security, for better and for worse.
> - Which Ory components provide each kind of SSO.

## The problem

"We need SSO" is one of the most ambiguous sentences in software. Four people in the same company can say it and mean four different projects:

- A developer means: "When I log in to `app.example.com`, I should already be logged in to `admin.example.com`."
- An IT administrator means: "Every internal tool should log in through our identity provider, so that I can disable one account when someone leaves."
- A sales lead means: "Our enterprise customers want their employees to log in to our product with their company's Okta. It is blocking a deal."
- Someone on a Windows laptop means: "I logged in to my computer this morning. Why does the intranet ask for my password?"

Each needs different protocols, different infrastructure and a different security review. Each also comes with a logout question that someone will ask after launch: "I clicked log out, so why am I still logged in?" This chapter gives you the vocabulary to tell the four apart in the first meeting, and the session model to answer the logout question before anyone asks it.

## A precise definition

**Single sign-on** means that one authentication event is reused to log the user in to several independent applications, without asking for their credentials again. Each application still decides for itself what the user may do.

NIST describes the mechanism in federation terms: "At the time of a federated transaction request, the subscriber could have a pre-existing authenticated session at the IdP that MAY be used to generate an assertion to the RP" ([SP 800-63C-4 §4.7](https://pages.nist.gov/800-63-4/sp800-63c.html#federation-session)). In plain terms: the user logged in once at the identity provider, the identity provider remembers that, and every application that asks afterwards gets an answer without another password prompt.

Three things are often called SSO but are not:

| Look-alike | What it really is | Why it is not SSO |
|---|---|---|
| **Same password everywhere**, because every app checks it against the same LDAP or Active Directory | Centralised credentials, sometimes called "same sign-on" | The user types the password into every app, and every app sees it. One authentication per app. |
| **A password manager** filling in a different password for each app | Credential storage | Still one authentication per app, with separate credentials. Good practice, but not SSO. |
| **A shared login** that a whole team uses | A shared account | Nobody can tell who did what. It breaks auditing ([[02 - Authentication, Authorization and Auditing]]). |

The test is simple: does the second application ever see the user's credential? If yes, it is not SSO.

## The four things people mean

| | 1. Shared session | 2. Federated SSO | 3. Enterprise (B2B) SSO | 4. Device SSO |
|---|---|---|---|---|
| **Typical request** | "Stay logged in across our subdomains" | "All internal tools log in through one IdP" | "Customers log in with their company's IdP" | "My computer login should be enough" |
| **Who owns the IdP** | You (it is barely an IdP) | You | Each customer | The organisation's directory |
| **Mechanism** | One session cookie scoped to a parent domain | Redirects to a central IdP; OIDC or SAML | Same protocols, but you are the RP and the customer's IdP is upstream | The OS login yields tickets or tokens (Kerberos, platform SSO) that the browser presents |
| **Apps must** | Share a registrable domain and trust one session store | Each speak OIDC or SAML, or sit behind a proxy that does | Support many IdPs, one per customer, with per-tenant configuration | Accept the OS-level mechanism, usually HTTP `Negotiate` |
| **Where it lives in Ory** | Kratos session cookie with a parent `domain` | Hydra as the OpenID Provider, with Kratos handling login | Polis, connected to Kratos through the `generic` OIDC provider | Not provided |
| **Deep dive** | [[03 - Cookies in Depth]] | [[01 - What SSO Really Means]] | [[07 - Social, Enterprise and B2B SSO]] | [[07 - Kerberos, SPNEGO and NTLM]] |

### 1. Shared session on one site

The simplest form: all your apps live under one registrable domain (`app.example.com`, `admin.example.com`, `api.example.com`), and one session cookie set with `Domain=example.com` is sent to all of them. Each app checks the cookie against the same session store. There are no redirects, assertions or protocols; it is one session that several apps read.

It works only when you control every app, and every app can call your session service. It cannot reach Grafana or any other off-the-shelf software that has its own login, and it cannot cross to a different domain such as `example.net`. Its biggest risk is that the cookie goes to *every* host under the parent domain, including one you forgot about, a test box, or a subdomain whose DNS record now points at a resource someone else controls. [[03 - Cookies in Depth]] covers the cookie rules, and [[02 - Origins, Sites and the Same-Origin Policy]] covers why `app.example.com` and `api.example.com` are the same *site* but different *origins*.

In Ory, this is Kratos with `session.cookie.domain` (or the more general `cookies.domain`) set to the parent domain. The Kratos v26.2.0 configuration schema describes the setting as "Useful when dealing with subdomains. Use with care!" ([config.schema.json](https://github.com/ory/kratos/blob/v26.2.0/embedx/config.schema.json)). Apps then call Kratos's `/sessions/whoami` with the cookie to find out who the user is, or a proxy such as Oathkeeper does it for them.

### 2. Federated SSO through a central identity provider

This is what most people mean. Every application is a relying party ([[09 - Identity Providers and the Role Map]]). When a user arrives without a session, the app redirects them to the IdP. The IdP either asks for credentials or, if it already has a session for them, answers immediately. It sends the user back with an assertion or a code, and the app creates its own local session.

```mermaid
sequenceDiagram
    autonumber
    actor A as Asha's browser
    participant G as grafana.example.com (RP)
    participant I as auth.example.com (IdP)
    participant W as wiki.example.com (RP)
    A->>G: GET /
    G-->>A: 302 to IdP (no Grafana session)
    A->>I: GET /authorize?client_id=grafana...
    I-->>A: login form (no IdP session)
    A->>I: password + second factor
    Note over I: IdP session starts
    I-->>A: 302 back to Grafana with a code
    A->>G: GET /callback?code=...
    G->>I: exchange code (back channel)
    I-->>G: who the user is
    Note over G: Grafana session starts
    A->>W: GET / (later, a different app)
    W-->>A: 302 to IdP (no wiki session)
    A->>I: GET /authorize?client_id=wiki...
    Note over I: IdP session exists: no prompt
    I-->>A: 302 back to the wiki with a code
    A->>W: GET /callback?code=...
    W->>I: exchange code (back channel)
    Note over W: wiki session starts
```

Steps 10 to 15 are the "single" in single sign-on: the second app gets a full login without a password prompt, because at step 12 the IdP recognised its own session cookie. The user may see the browser flicker through `auth.example.com` for a fraction of a second.

**Social login** ("Sign in with GitHub") is the same pattern with someone else's IdP. It gives your users SSO between *your* apps and GitHub, if they are already logged in to GitHub. In your homelab, GitHub sits *upstream* of your own IdP, so there are two IdP sessions in the chain. More on that below.

### 3. Enterprise (B2B) SSO

When a business customer asks your product for SSO, they want *their* employees to log in through *their* IdP (Okta, Microsoft Entra ID, Google Workspace, a Keycloak). For that customer, your product becomes a relying party (OIDC) or service provider (SAML) to their IdP. You have one connection per customer, each with its own metadata, keys, attribute mapping and domain, and you must route each user to the right connection, usually by email domain or by a per-customer login URL.

From the customer's employee's point of view, this is ordinary federated SSO: they log in to their company IdP once and your product is one of many apps. From your point of view, it is a multi-tenant integration problem. It is also the reason many SaaS vendors put SSO only in their most expensive plan, which critics call the "SSO tax".

In open-source Ory, this is Polis, which "implements SSO as an OAuth 2.0 flow, abstracting away the complexities of the underlying SAML or OIDC protocol" ([Polis introduction](https://www.ory.com/docs/polis)). Kratos's own organizations feature, which does this inside Kratos, is Ory Network and OEL only. [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] and [[Lab 13 - SAML SSO Through Polis]] build it.

### 4. Device and desktop SSO

On a managed laptop, logging in to the operating system can count as the authentication event. In Windows domains, the OS login obtains Kerberos tickets, and the browser presents a ticket to intranet sites through the HTTP `Negotiate` scheme ([RFC 4559](https://www.rfc-editor.org/rfc/rfc4559)), so the user never sees a login page. Modern platforms have similar features that connect the device login to a cloud IdP.

Ory does not provide device SSO; it is the territory of Active Directory, Kerberos and the platform vendors. It matters for this book in two ways: it explains why enterprise users expect *no* login prompt at all, and it is what an enterprise IdP upstream of Polis might be doing before it ever sends you an assertion. [[07 - Kerberos, SPNEGO and NTLM]] covers it.

## Sessions are layered

Here is the single most useful idea in this chapter: **SSO never means one session. It means several sessions, each owned by a different party, each with its own lifetime, connected only at login time.**

NIST spells this out: "An assertion is created during an authenticated session at the IdP, and processing an assertion creates an authenticated session at the RP. ... after the RP consumes the assertion, the validity of the RP's session is independent of the validity of the assertion. In most cases, the authenticated session at the RP will far outlive the validity of the assertion" ([SP 800-63C-4 §4.7](https://pages.nist.gov/800-63-4/sp800-63c.html#federation-session)). And about logout: "The IdP terminating the subscriber's session at the IdP will not necessarily terminate any sessions that subscriber might have at downstream RPs."

In the homelab you are going to build, a user logged in to Grafana holds four sessions at once:

```mermaid
flowchart TB
    GH["GitHub session<br/>owned by GitHub, cookie on github.com<br/>lifetime: GitHub's choice"]
    K["Kratos session: your IdP session<br/>cookie ory_kratos_session<br/>default lifespan 24h"]
    H["Hydra remembered login<br/>cookie ory_hydra_session<br/>lifetime: remember_for, set by the login app"]
    G["Grafana session<br/>Grafana's own cookie<br/>lifetime: Grafana's settings"]
    GH -- "used once, at Kratos login" --> K
    K -- "used at each Hydra login request" --> H
    H -- "used once, at Grafana login" --> G
```

| Session | Owner | Default lifetime | Ended by |
|---|---|---|---|
| GitHub | GitHub | GitHub's choice | Logging out of github.com |
| Kratos (`ory_kratos_session`) | Your Kratos | `session.lifespan` 24h, persistent cookie by default (`session.cookie.persistent: true`) | Kratos logout (`/self-service/logout/browser` returns a logout URL; following it ends the session), revocation through the admin API, expiry |
| Hydra (`ory_hydra_session`, with a `_dev` suffix in dev mode) | Your Hydra | Set per login by the login app with `remember` and `remember_for`; the API docs say `remember_for: 0` means "the duration of the browser session", but v26.2.0 then sets the cookie `Max-Age` to `ttl.authentication_session` (default 720h), so it is not a browser-session cookie (`consent/strategy_default.go`) | Hydra logout (`/oauth2/sessions/logout`), revoking login sessions, expiry |
| Grafana | Grafana | Grafana's configuration | Grafana logout, expiry, or a back-channel logout message if Grafana supports it |

Defaults are from the Kratos and Hydra v26.2.0 configuration schemas and source (`session.lifespan` and `session.cookie` in [Kratos config.schema.json](https://github.com/ory/kratos/blob/v26.2.0/embedx/config.schema.json); `serve.cookies.names.session` and `acceptOAuth2LoginRequest` in [Hydra](https://github.com/ory/hydra/tree/v26.2.0)).

Read the table row by row and the familiar SSO surprises explain themselves:

- **Logging out of Grafana** ends only the Grafana session. The next visit to Grafana redirects to Hydra, which sees a valid Kratos session, and logs the user straight back in. To the user, logout "did nothing".
- **Logging out of Kratos** ends the IdP session. Grafana's session is untouched until it expires, unless something tells Grafana.
- **Disabling a user in Kratos** stops their *next* login. Every application session they already hold lives on until it expires or is revoked. This is why offboarding needs more than an IdP switch; [[06 - Offboarding Done Completely]] covers the rest.
- **Losing GitHub access** does nothing to the Kratos session, which was created from GitHub's answer and is now independent of it.

The next section makes all four visible.

## Hands-on: SSO and its logout surprises in Go

This program runs a toy identity provider on `idp.localhost:9000` and two apps on `app1.localhost:9001` and `app2.localhost:9002`. It has the same shape as the federated SSO flow above: the app redirects to the IdP with a `state` value, the IdP checks the registered redirect address, logs the user in or reuses its session, returns a one-time code, and the app redeems the code over the back channel with its client secret. It is deliberately *not* OpenID Connect: nothing is signed, everything is in memory, and it runs over plain HTTP on localhost. Do not reuse it for anything real. Its purpose is to make the sessions visible.

```go
// A toy single sign-on: one identity provider and two apps in one binary.
// It shows the shape of web SSO. It is not OpenID Connect: nothing is signed,
// state lives in memory, and it runs over plain HTTP on localhost.
package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	idpBase    = "http://idp.localhost:9000" // front channel: the address the browser uses
	idpBackend = "http://127.0.0.1:9000"     // back channel: the address servers use to reach the IdP
)

type client struct{ secret, redirectURI string }

var clients = map[string]client{
	"app1": {"app1-secret", "http://app1.localhost:9001/callback"},
	"app2": {"app2-secret", "http://app2.localhost:9002/callback"},
}

var passwords = map[string]string{"asha": "correct horse battery staple"}

type entry struct {
	subject, clientID string
	expires           time.Time
}

type store struct {
	mu sync.Mutex
	m  map[string]entry
}

func newStore() *store { return &store{m: map[string]entry{}} }

func (s *store) put(e entry) string {
	b := make([]byte, 8)
	rand.Read(b)
	id := hex.EncodeToString(b)
	s.mu.Lock()
	s.m[id] = e
	s.mu.Unlock()
	return id
}

func (s *store) get(id string, consume bool) (entry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.m[id]
	if consume {
		delete(s.m, id)
	}
	if !ok || time.Now().After(e.expires) {
		return entry{}, false
	}
	return e, true
}

func (s *store) del(id string) {
	s.mu.Lock()
	delete(s.m, id)
	s.mu.Unlock()
}

func setCookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", MaxAge: maxAge, HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

func cookie(r *http.Request, name string) string {
	c, err := r.Cookie(name)
	if err != nil {
		return ""
	}
	return c.Value
}

func idp() http.Handler {
	sessions, codes := newStore(), newStore()
	mux := http.NewServeMux()

	mux.HandleFunc("GET /authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		cl, ok := clients[q.Get("client_id")]
		if !ok || q.Get("redirect_uri") != cl.redirectURI {
			http.Error(w, "unknown client or redirect_uri not registered", http.StatusBadRequest)
			return
		}
		s, ok := sessions.get(cookie(r, "idp_session"), false)
		if !ok {
			log.Printf("idp: no IdP session, asking for a password (client %s)", q.Get("client_id"))
			http.Redirect(w, r, "/login?return="+url.QueryEscape(r.URL.RequestURI()), http.StatusFound)
			return
		}
		code := codes.put(entry{s.subject, q.Get("client_id"), time.Now().Add(60 * time.Second)})
		log.Printf("idp: IdP session for %s exists, issuing a code to %s without a password", s.subject, q.Get("client_id"))
		http.Redirect(w, r, cl.redirectURI+"?code="+code+"&state="+url.QueryEscape(q.Get("state")), http.StatusFound)
	})

	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintln(w, "idp: login form (POST username and password)")
	})

	mux.HandleFunc("POST /login", func(w http.ResponseWriter, r *http.Request) {
		ret := r.FormValue("return")
		if !strings.HasPrefix(ret, "/authorize?") {
			http.Error(w, "bad return address", http.StatusBadRequest)
			return
		}
		want, ok := passwords[r.FormValue("username")]
		if !ok || subtle.ConstantTimeCompare([]byte(want), []byte(r.FormValue("password"))) != 1 {
			http.Error(w, "wrong username or password", http.StatusUnauthorized)
			return
		}
		id := sessions.put(entry{subject: r.FormValue("username"), expires: time.Now().Add(8 * time.Hour)})
		setCookie(w, "idp_session", id, 8*3600)
		log.Printf("idp: password accepted, IdP session started for %s", r.FormValue("username"))
		http.Redirect(w, r, ret, http.StatusFound)
	})

	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		cl, ok := clients[r.FormValue("client_id")]
		if !ok || subtle.ConstantTimeCompare([]byte(cl.secret), []byte(r.FormValue("client_secret"))) != 1 {
			http.Error(w, "client authentication failed", http.StatusUnauthorized)
			return
		}
		c, ok := codes.get(r.FormValue("code"), true)
		if !ok || c.clientID != r.FormValue("client_id") {
			http.Error(w, "invalid, expired or reused code", http.StatusBadRequest)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"sub": c.subject})
	})

	mux.HandleFunc("POST /logout", func(w http.ResponseWriter, r *http.Request) {
		sessions.del(cookie(r, "idp_session"))
		setCookie(w, "idp_session", "", -1)
		log.Printf("idp: IdP session ended")
		fmt.Fprintln(w, "idp: logged out of the IdP")
	})
	return mux
}

func app(name string) http.Handler {
	cl := clients[name]
	sessions, states := newStore(), newStore()
	mux := http.NewServeMux()

	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if s, ok := sessions.get(cookie(r, "app_session"), false); ok {
			fmt.Fprintf(w, "%s: hello %s\n", name, s.subject)
			return
		}
		state := states.put(entry{expires: time.Now().Add(5 * time.Minute)})
		setCookie(w, "app_state", state, 300)
		v := url.Values{"client_id": {name}, "redirect_uri": {cl.redirectURI}, "state": {state}}
		http.Redirect(w, r, idpBase+"/authorize?"+v.Encode(), http.StatusFound)
	})

	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		st := cookie(r, "app_state")
		if _, ok := states.get(st, true); !ok || st != r.URL.Query().Get("state") {
			http.Error(w, "state mismatch: this response is not for a request this browser made", http.StatusBadRequest)
			return
		}
		setCookie(w, "app_state", "", -1)
		resp, err := http.PostForm(idpBackend+"/token", url.Values{"code": {r.URL.Query().Get("code")}, "client_id": {name}, "client_secret": {cl.secret}})
		if err != nil || resp.StatusCode != http.StatusOK {
			http.Error(w, "code exchange failed", http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		var who struct{ Sub string }
		json.NewDecoder(resp.Body).Decode(&who)
		id := sessions.put(entry{subject: who.Sub, expires: time.Now().Add(12 * time.Hour)})
		setCookie(w, "app_session", id, 12*3600)
		log.Printf("%s: local session started for %s", name, who.Sub)
		http.Redirect(w, r, "/", http.StatusFound)
	})

	mux.HandleFunc("POST /logout", func(w http.ResponseWriter, r *http.Request) {
		sessions.del(cookie(r, "app_session"))
		setCookie(w, "app_session", "", -1)
		log.Printf("%s: local session ended", name)
		fmt.Fprintf(w, "%s: logged out of %s only\n", name, name)
	})
	return mux
}

func main() {
	log.SetFlags(0)
	go func() { log.Fatal(http.ListenAndServe("127.0.0.1:9001", app("app1"))) }()
	go func() { log.Fatal(http.ListenAndServe("127.0.0.1:9002", app("app2"))) }()
	log.Fatal(http.ListenAndServe("127.0.0.1:9000", idp()))
}
```

The "browser" is a bash script around `curl` with one cookie jar, so all three hosts share one browser's cookies exactly as Chrome would. It follows redirects one hop at a time and prints each hop.

```bash
#!/usr/bin/env bash
# A pretend browser: one cookie jar, follows redirects one hop at a time and prints each hop.
JAR=$(mktemp)
BODY=$(mktemp)
trap 'rm -f "$JAR" "$BODY"' EXIT

visit() {
  local method=$1 url=$2; shift 2
  while :; do
    local out code next
    out=$(curl -s -o "$BODY" -w '%{http_code} %{redirect_url}' -b "$JAR" -c "$JAR" -X "$method" "$@" "$url")
    code=${out%% *}; next=${out#* }
    printf '  %-4s %s -> %s\n' "$method" "$url" "$code"
    LAST_URL=$url
    if [ "$code" -lt 300 ] || [ "$code" -ge 400 ] || [ -z "$next" ]; then sed 's/^/       /' "$BODY"; break; fi
    method=GET; url=$next; set --
  done
}

step() { printf '\n# %s\n' "$*"; }

step "1. Visit app1 with no sessions anywhere"
visit GET http://app1.localhost:9001/
RET=$(python3 -c 'import sys,urllib.parse as u;print(u.parse_qs(u.urlsplit(sys.argv[1]).query)["return"][0])' "$LAST_URL")
step "2. Type the password at the IdP"
visit POST http://idp.localhost:9000/login --data-urlencode username=asha --data-urlencode 'password=correct horse battery staple' --data-urlencode "return=$RET"
step "3. Visit app2: the IdP session already exists"
visit GET http://app2.localhost:9002/
step "4. Log out of app1"
visit POST http://app1.localhost:9001/logout
step "5. Visit app1 again"
visit GET http://app1.localhost:9001/
step "6. Log out of the IdP"
visit POST http://idp.localhost:9000/logout
step "7. Visit app2 after the IdP logout"
visit GET http://app2.localhost:9002/
step "8. Log out of app1 and visit it again"
visit POST http://app1.localhost:9001/logout
visit GET http://app1.localhost:9001/
step "Cookies in the jar (one browser, three hosts)"
sed 's/^#HttpOnly_//' "$JAR" | awk '!/^#/ && NF>=7 {print "  " $1 "  " $6}'
```

Run it with:

```bash
mkdir sso && cd sso && go mod init sso   # then save main.go and browser.sh here
go build -o sso . && (./sso 2>server.log &) && sleep 0.5
./browser.sh
pkill -x sso; cat server.log
```

> [!example] Captured: Go 1.27.4, curl 8.14.1, 2026-11-28 (the `state` and `code` values are random and differ on every run)
> The browser's view:
> ```text
> # 1. Visit app1 with no sessions anywhere
>   GET  http://app1.localhost:9001/ -> 302
>   GET  http://idp.localhost:9000/authorize?client_id=app1&redirect_uri=http%3A%2F%2Fapp1.localhost%3A9001%2Fcallback&state=215e35fc4181a8dc -> 302
>   GET  http://idp.localhost:9000/login?return=%2Fauthorize%3Fclient_id%3Dapp1%26redirect_uri%3Dhttp%253A%252F%252Fapp1.localhost%253A9001%252Fcallback%26state%3D215e35fc4181a8dc -> 200
>        idp: login form (POST username and password)
>
> # 2. Type the password at the IdP
>   POST http://idp.localhost:9000/login -> 302
>   GET  http://idp.localhost:9000/authorize?client_id=app1&redirect_uri=http%3A%2F%2Fapp1.localhost%3A9001%2Fcallback&state=215e35fc4181a8dc -> 302
>   GET  http://app1.localhost:9001/callback?code=d34200681d44ec76&state=215e35fc4181a8dc -> 302
>   GET  http://app1.localhost:9001/ -> 200
>        app1: hello asha
>
> # 3. Visit app2: the IdP session already exists
>   GET  http://app2.localhost:9002/ -> 302
>   GET  http://idp.localhost:9000/authorize?client_id=app2&redirect_uri=http%3A%2F%2Fapp2.localhost%3A9002%2Fcallback&state=1ec26cf8aec4b1be -> 302
>   GET  http://app2.localhost:9002/callback?code=3e3754cabb504f96&state=1ec26cf8aec4b1be -> 302
>   GET  http://app2.localhost:9002/ -> 200
>        app2: hello asha
>
> # 4. Log out of app1
>   POST http://app1.localhost:9001/logout -> 200
>        app1: logged out of app1 only
>
> # 5. Visit app1 again
>   GET  http://app1.localhost:9001/ -> 302
>   GET  http://idp.localhost:9000/authorize?client_id=app1&redirect_uri=http%3A%2F%2Fapp1.localhost%3A9001%2Fcallback&state=05ae3d620c77dfe6 -> 302
>   GET  http://app1.localhost:9001/callback?code=e2475ca9a63f0b48&state=05ae3d620c77dfe6 -> 302
>   GET  http://app1.localhost:9001/ -> 200
>        app1: hello asha
>
> # 6. Log out of the IdP
>   POST http://idp.localhost:9000/logout -> 200
>        idp: logged out of the IdP
>
> # 7. Visit app2 after the IdP logout
>   GET  http://app2.localhost:9002/ -> 200
>        app2: hello asha
>
> # 8. Log out of app1 and visit it again
>   POST http://app1.localhost:9001/logout -> 200
>        app1: logged out of app1 only
>   GET  http://app1.localhost:9001/ -> 302
>   GET  http://idp.localhost:9000/authorize?client_id=app1&redirect_uri=http%3A%2F%2Fapp1.localhost%3A9001%2Fcallback&state=7a8a4866256098f9 -> 302
>   GET  http://idp.localhost:9000/login?return=%2Fauthorize%3Fclient_id%3Dapp1%26redirect_uri%3Dhttp%253A%252F%252Fapp1.localhost%253A9001%252Fcallback%26state%3D7a8a4866256098f9 -> 200
>        idp: login form (POST username and password)
>
> # Cookies in the jar (one browser, three hosts)
>   app1.localhost  app_state
>   app2.localhost  app_session
> ```
> The servers' log for the same run:
> ```text
> idp: no IdP session, asking for a password (client app1)
> idp: password accepted, IdP session started for asha
> idp: IdP session for asha exists, issuing a code to app1 without a password
> app1: local session started for asha
> idp: IdP session for asha exists, issuing a code to app2 without a password
> app2: local session started for asha
> app1: local session ended
> idp: IdP session for asha exists, issuing a code to app1 without a password
> app1: local session started for asha
> idp: IdP session ended
> app1: local session ended
> idp: no IdP session, asking for a password (client app1)
> ```

> [!tip] Why the back channel uses 127.0.0.1
> curl resolves any name ending in `.localhost` to the loopback address by itself, so the browser script can use `idp.localhost`. Go's resolver on this machine sent the name to the network's DNS server instead, and the first run failed with `lookup idp.localhost ... no such host` during the code exchange. The fix in `idpBackend` is also realistic: back-channel calls go server to server, and often use an internal address that the browser never sees.

Walk through what happened:

1. **Step 1:** app1 has no session, so it sends the browser to the IdP with a `state` value it also stored in a cookie. The IdP has no session either, so it asks for a password.
2. **Step 2:** the password starts the **IdP session** (server log line 2). The IdP returns to `/authorize`, which now issues a code. app1 checks that `state` in the URL matches its cookie, redeems the code over the back channel, and starts the **app1 session**.
3. **Step 3 is single sign-on.** app2 has never seen this browser, but the IdP has. The log says it plainly: "IdP session for asha exists, issuing a code to app2 without a password". No password was typed.
4. **Steps 4 and 5 are the first logout surprise.** Logging out of app1 ended only app1's session. The next visit bounced through the IdP and came straight back logged in, because the IdP session was still alive. From the user's point of view, logout did nothing.
5. **Steps 6 and 7 are the second logout surprise.** Logging out of the IdP ended the IdP session. app2 did not hear about it, and still says "hello asha" from its own session, which has eleven more hours to run.
6. **Step 8** shows the IdP logout did work: once app1's own session is gone too, the user gets the login form.
7. **The cookie jar** at the end holds three hosts' worth of state in one browser: app2 still has a live `app_session`, app1 has only a pending `app_state` from its unfinished login, and the IdP has nothing. Both apps use the same cookie name, `app_session`, without conflict, because a cookie without a `Domain` attribute belongs to exactly one host.

The security checks in the toy are the ones real protocols require, in miniature: the IdP rejects unregistered redirect addresses (otherwise an attacker could have codes sent to their own server); `state` ties the callback to a request this browser started (otherwise an attacker could log the victim in to the attacker's account); codes are single use, short-lived and bound to one client; and the code is useless without the client secret, which never passes through the browser. Real OIDC adds signed ID tokens, `nonce` and PKCE on top. [[05 - state, nonce and PKCE - Who Protects Against What]] explains each.

## Logout across SSO

There are four different things "log out" can mean, from narrowest to widest:

| Scope | What ends | How |
|---|---|---|
| **Local logout** | This app's session | The app deletes its session. Always possible. |
| **IdP logout** | The IdP session | The IdP deletes its session. Other apps keep theirs. |
| **RP-initiated logout** | This app's session and the IdP session | The app ends its session, then redirects the browser to the IdP's logout endpoint ([OpenID Connect RP-Initiated Logout 1.0](https://openid.net/specs/openid-connect-rpinitiated-1_0.html)) |
| **Single logout** | Every app session created from this IdP session | The IdP tells every app the user logged in to, through the browser ([Front-Channel Logout 1.0](https://openid.net/specs/openid-connect-frontchannel-1_0.html)) or server to server ([Back-Channel Logout 1.0](https://openid.net/specs/openid-connect-backchannel-1_0.html)); SAML has its own Single Logout profile |

The OpenID Foundation finalised RP-Initiated Logout, Front-Channel Logout and Session Management on 12 September 2022; Back-Channel Logout's current text incorporates errata from 15 December 2023. That they exist does not make single logout reliable:

- **Front-channel logout loads each app's logout page in a hidden iframe**, and browsers increasingly block cookies in third-party frames. The specification itself warns that "the frontchannel_logout_uri might not be able to access the RP's login state when rendered by the OP in an iframe", and recommends that deployments detect this and "if possible, notify the End-User that the requested RP logouts could not be performed" ([Front-Channel Logout §4.1](https://openid.net/specs/openid-connect-frontchannel-1_0.html#ThirdPartyContent)). Session Management's iframe-based checks have the same problem.
- **Back-channel logout** avoids the browser, but each app must find and kill the right session when a signed logout token arrives, which "can be more complicated than simply clearing cookies" ([Back-Channel Logout §1](https://openid.net/specs/openid-connect-backchannel-1_0.html)). Many off-the-shelf apps do not implement it.
- **Upstream providers rarely take part.** In the discovery documents captured in [[09 - Identity Providers and the Role Map]], none of Google, GitLab or GitHub Actions advertised an `end_session_endpoint`. Logging out of your homelab will not log you out of GitHub, and that is usually what users want: logging out of a dashboard should not end their GitHub session on another tab.

Hydra implements all three logout specifications. Its discovery document advertises `frontchannel_logout_supported` and `backchannel_logout_supported` as `true` and sets `end_session_endpoint` to the issuer URL plus `/oauth2/sessions/logout` (`oauth2/handler.go` at v26.2.0). For back-channel logout, Hydra sends each registered client a `logout_token` that is "a JWT signed with the same key that's used to sign OpenID Connect ID tokens" ([OpenID Connect logout](https://www.ory.com/docs/oauth2-oidc/logout)). [[06 - Logout and Why It Is Hard]], [[09 - Single Logout and Its Limits]] and [[08 - Logout in Hydra]] go further.

The practical design rule that follows: **do not promise single logout. Make application sessions short enough that the gap is tolerable, use back-channel logout for the apps that support it and matter most, and make "log out everywhere" an explicit action that revokes the IdP session and every session you can reach.**

## Freshness: when an app needs more than "someone logged in once"

SSO reuses an old authentication. Sometimes an app needs a recent one, for example before changing a password or approving a payment. NIST requires the IdP to tell the RP how old the authentication is: "The IdP SHALL communicate to the RP any information that the IdP has regarding the recency of the subscriber's latest authentication event at the IdP", and the RP "can request the IdP to prompt the subscriber for a fresh authentication event" ([SP 800-63C-4 §4.7](https://pages.nist.gov/800-63-4/sp800-63c.html#federation-session)).

OpenID Connect provides the parameters: the RP sends `max_age` (maximum seconds since the last real login) or `prompt=login` (always re-authenticate), and the ID token carries `auth_time`. The opposite request, `prompt=none`, asks the IdP to answer *without* showing any page, and to fail if it would need to, which is how an app silently checks "is this user still logged in at the IdP?". [[07 - Session Management and Logout in OIDC]] and [[05 - Step-Up Authentication Challenge]] cover them.

NIST also sets ceilings on how long a session may go without reauthentication: an overall timeout that "SHOULD be no more than 30 days at AAL1" and no more than 24 hours at AAL2 (with an inactivity timeout of no more than 1 hour), and at AAL3 an overall limit that "SHALL be no more than 12 hours" with inactivity of no more than 15 minutes ([SP 800-63B-4 §2.1.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal1reauth), [§2.2.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal2reauth), [§2.3.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal3reauth)). In an SSO system these limits apply to the IdP session, because that is what gets reused.

> [!info] Standard versus implementation: persistent session cookies
> NIST SP 800-63B-4 says session secrets used as bearer tokens "SHOULD NOT be persistent (i.e., retained across a restart of the associated application or a reboot of the host device)" ([§5, Session Management](https://pages.nist.gov/800-63-4/sp800-63b.html#sessmgmt)). Kratos v26.2.0 defaults `session.cookie.persistent` to `true`, which stores the session cookie with a `max-age` equal to `session.lifespan`, so it survives a browser restart. The schema adds that this setting "affects the Ory OAuth2 and OpenID Provider's remember feature as well". Neither choice is wrong for a homelab, but it should be a decision rather than a default; the capstone raises it as one.

## What SSO does to your security

SSO concentrates authentication in one place. That is its main benefit and its main risk.

| Gets better | Gets worse |
|---|---|
| One place to require strong MFA and passkeys, instead of hoping every app does | One account compromise opens every app at once |
| Users stop reusing passwords across apps, because there is only one | The IdP becomes a single point of failure: when it is down, nobody can log in anywhere |
| One place to log authentication events and detect attacks | The IdP and its session cookie become the most valuable phishing target |
| Disabling one account stops new logins everywhere | Existing app sessions survive the disable, so "offboarding" needs session revocation too |
| Apps never see passwords | Silent re-login can surprise users on shared computers who think they logged out |

The table leads to three rules that apply to every SSO design in this book:

1. **Protect the IdP like the crown jewels.** Phishing-resistant MFA at the IdP, short IdP sessions for admins, and its own threat model ([[09 - Threat Model - OIDC Federation]]).
2. **Plan for the IdP being down.** Decide in advance which tools must stay reachable (for example a break-glass admin path to the cluster) and how.
3. **Treat logout and offboarding as separate engineering problems**, not as side effects of SSO.

## How it looks in Ory

| What you want | Ory components | Key settings | Edition |
|---|---|---|---|
| Shared session across your own subdomains | Kratos | `session.cookie.domain` or `cookies.domain` set to the parent domain; apps or a proxy call `/sessions/whoami` | OSS |
| Federated SSO for apps that speak OIDC | Hydra as the OpenID Provider, Kratos as its login and consent provider | Hydra `urls.login` and `urls.consent` pointing at the Kratos-backed login app; `remember` and `remember_for` when accepting login | OSS |
| SSO for apps with no login of their own | Kratos plus Oathkeeper (or a gateway policy) | Oathkeeper `cookie_session` authenticator checking the Kratos session | OSS |
| Enterprise SSO for customers' IdPs | Polis, connected to Kratos through the `generic` OIDC provider | One Polis connection per customer | OSS (Kratos organizations are Network and OEL only) |
| Logout across apps | Kratos logout plus Hydra logout | Kratos browser logout flow (`/self-service/logout/browser` creates the logout URL); Hydra `end_session_endpoint` and clients' `frontchannel_logout_uri` or `backchannel_logout_uri` | OSS |

When Hydra receives a login request, it tells the login app whether it already remembers this user: the login request has a `skip` field and the `subject` of the remembered user, and if `skip` is true the login app must accept with that same subject ([`flow/consent_types.go`](https://github.com/ory/hydra/blob/v26.2.0/flow/consent_types.go)). In the Kratos-backed setup, the login app also checks for a Kratos session, so there are two places that can make a login silent. Both must end for logout to be complete, which is one of the subtleties [[09 - Hydra and Kratos Together]] works through.

## Your homelab today and after the capstone

Today there is no SSO: Grafana and Airflow each have their own login, and vmui and VictoriaLogs have none. After the capstone:

- **Grafana and Airflow** use federated SSO (type 2), as OIDC clients of Hydra, if each supports it. [[09 - Grafana and Airflow via OIDC]] checks.
- **vmui, VictoriaLogs and your own tools** use a shared Kratos session (type 1) checked by a proxy, which requires choosing a parent domain for the session cookie. That choice, and whether LAN-only and public hostnames should share a session at all, is a capstone design decision.
- **GitHub** sits upstream as the social IdP, so a GitHub session can make your Kratos login one click.
- **Enterprise SSO** (type 3) is the optional last capstone chapter. **Device SSO** (type 4) is out of scope.

## Debugging

Most SSO bugs are a session that exists where you did not expect it, or is missing where you did.

1. **List the sessions.** For the failing request, write down every session involved (upstream IdP, your IdP, any remembered login, the app) and check each one separately. In DevTools, look at the cookies for each host, not just the one in the address bar ([[01 - Browser DevTools for Identity]]).
2. **"I logged out but I am still logged in":** you ended one layer and another layer logged you back in silently. Check which session survived.
3. **"Logged in to app A but not app B":** usually a cookie scoping problem for shared sessions (wrong `Domain`, `Secure` cookies over HTTP, `SameSite` blocking a cross-site request), or two apps pointing at different IdP hostnames, which have separate cookies. [[02 - Logged In Here but Not There]] is the full checklist.
4. **Redirect loops** between an app and the IdP usually mean the app cannot store its session (cookie rejected) or the IdP's session cookie is not coming back (for example a `Secure` cookie on a plain-HTTP dev setup). Trace them hop by hop as the browser script above does, or with [[03 - Tracing OAuth and OIDC Redirect Chains]].
5. **Front-channel logout "does nothing" in some browsers:** third-party cookie blocking in the logout iframe. Prefer back-channel logout.

## When to use which kind

| Situation | Choose |
|---|---|
| A few of your own apps on subdomains of one domain | Shared session (type 1). Federation would add complexity without benefit. |
| Off-the-shelf tools, or apps on several domains | Federated SSO (type 2) |
| Tools without any login | Type 1 or 2 enforced by a proxy in front of them |
| Business customers ask to use their own IdP | Enterprise SSO (type 3); plan for per-tenant configuration from the start |
| Managed Windows or macOS fleet, intranet apps | Device SSO (type 4), usually through the enterprise IdP |
| A single app | No SSO needed. A good login with MFA is enough. |

## Key takeaways

- SSO means one authentication event reused by several independent apps without re-entering credentials. Same password everywhere and password managers are not SSO.
- "We need SSO" means one of four things: a shared session across your subdomains, federated SSO through a central IdP, enterprise SSO with customers' IdPs, or device SSO from the OS login. Identify which before designing anything.
- SSO always involves several sessions with independent lifetimes, connected only at login. Every logout and offboarding surprise follows from that.
- Logging out of one app does not log out of the IdP, and logging out of the IdP does not log out of the apps. Single logout exists in the specifications but is unreliable in practice, so keep app sessions short and use back-channel logout where it matters.
- SSO concentrates risk: the IdP needs the strongest authentication, high availability and its own threat model.
- In Ory: Kratos provides shared sessions; Hydra with Kratos provides federated SSO; Polis provides enterprise SSO; Kratos and Hydra each have a logout endpoint, and complete logout needs both.

## Common misconceptions

- **"SSO means one session."** It means several sessions, one per party, created from one login.
- **"Logging out of the IdP logs you out everywhere."** Only if every app is told and acts on it. By default, app sessions live on.
- **"SSO is less secure because one password opens everything."** It concentrates risk, but it also lets you put strong, phishing-resistant authentication in one place instead of weak passwords in twenty. Done well, it is a large net improvement.
- **"Disabling the user in the IdP is offboarding."** It stops new logins. Existing sessions, refresh tokens, API keys and local accounts survive.
- **"If all our apps check the same LDAP, we have SSO."** That is the same password typed into every app. Each app sees the password.
- **"Enterprise SSO is just adding a Login with Okta button."** It is a per-customer integration with its own metadata, keys, attribute mapping, user routing and lifecycle.

## Self-check questions

1. Give the four meanings of "we need SSO" and one technical requirement for each.
2. In the Go demo, why did step 5 not ask for a password, even though the user had just logged out of app1?
3. In the Go demo, after step 6, app2 still greeted Asha. Name two ways a real system could have ended app2's session.
4. Why is front-channel logout unreliable in modern browsers?
5. An app needs to be sure the user authenticated in the last five minutes before deleting a repository. What does it send to an OpenID Provider, and what does it check in the response?
6. What is the risk of setting the Kratos session cookie's domain to `sanskararora.in` rather than to a narrower subdomain?

> [!success]- Answers
> 1. Shared session: all apps under one registrable domain, reading one session store. Federated SSO: each app speaks OIDC or SAML (or sits behind a proxy that does). Enterprise SSO: per-customer IdP connections and routing users to the right one. Device SSO: apps and browsers that accept the OS-level mechanism, such as Kerberos through HTTP `Negotiate`.
> 2. Logging out of app1 ended only app1's session. The IdP session was still alive, so when app1 redirected to the IdP, the IdP issued a code without a prompt and app1 created a new session.
> 3. Back-channel logout (the IdP posts a signed logout message to app2, which kills the session); front-channel logout (the IdP loads app2's logout URL in the browser); or simply a short app2 session lifetime so the gap closes quickly. Any two.
> 4. It loads each app's logout page in an iframe on the IdP's page, which makes the app a third party in that context; browsers increasingly withhold third-party cookies, so the app cannot see which session to end.
> 5. It sends `max_age=300` (or `prompt=login`) in the authentication request, and checks that the ID token's `auth_time` is within the last 300 seconds.
> 6. The session cookie is then sent to every host under `sanskararora.in`, including any less-trusted or forgotten subdomain and any subdomain whose DNS record points at something you no longer control. Whoever controls that host receives a valid session.

## Exercises

1. Add a `POST /logout-everywhere` to the toy IdP that ends the IdP session and calls a new `POST /backchannel-logout` endpoint on both apps with the subject, and make the apps end every session for that subject. Rerun the script and confirm step 7 now shows a login form. Then list what a real implementation needs that yours lacks (hint: signatures, replay protection, session IDs).
2. Change the IdP session lifetime in the toy to 10 seconds and the app sessions to 1 hour. Predict what the user sees at each step, then run it.
3. For every app in your homelab, write down which of the four SSO types it can use and how long its own session lasts by default. Keep this list for [[01 - Capstone Requirements and Inventory]].

## What changed in your mental model?

Before: SSO is a feature you switch on, after which the user is "logged in everywhere", and logout logs them out everywhere. After: SSO is one of four distinct designs, each requiring different protocols. It always creates several sessions with independent lifetimes, connected only at login, which is why logout, offboarding and silent re-login behave as they do. Single logout is a best effort, not a guarantee.

## Can you explain this to a teammate?

Explain to a teammate, using the server log from the Go demo, why clicking "log out" in Grafana appears to do nothing after SSO is added, and what the team should change so that users can actually log out. Your explanation must mention the IdP session, the app session and at least one OIDC logout mechanism.

## Red-team this design

> A company puts all internal tools behind SSO. The IdP session lasts 30 days with a persistent cookie, so people rarely see a login page. Every app keeps its own session for 30 days too. The session cookie for the shared-session tools is set on the company's top-level domain. When someone leaves, IT disables their IdP account the same day. The IdP's admin console is behind the same SSO. There is no other way to log in to the IdP.

What can go wrong?

> [!success]- Discussion
> - **Leavers keep access for up to 30 days** in every app where they already have a session, because disabling the IdP account only stops new logins. Each app needs short sessions, back-channel logout, or explicit revocation at offboarding.
> - **Stolen laptops and shared computers stay logged in** for a month, because the persistent IdP cookie survives restarts. NIST says such session secrets should not be persistent, and AAL2 sessions should be reauthenticated at least every 24 hours.
> - **Top-level cookie domain:** any host under the company domain, including marketing microsites, test environments and abandoned subdomains, receives the session cookie. One subdomain takeover yields sessions for every internal tool.
> - **Lockout:** if the IdP or its MFA breaks, nobody can reach the IdP's admin console to fix it, because the console depends on the IdP. A break-glass path is needed.
> - **Blast radius:** a single phished IdP session opens every tool at once, so the IdP needs phishing-resistant MFA and shorter sessions for admins.

## Common interview and system-design question

*"Users complain that after we added SSO, logging out doesn't work. Explain why, and design a fix."* A strong answer explains the session layers (app, IdP, possibly upstream), shows that local logout leaves the IdP session to re-log the user in silently, and proposes: RP-initiated logout so that the app's logout button also ends the IdP session; back-channel logout so the IdP can end other apps' sessions; front-channel logout only where back-channel is unavailable, with its third-party cookie caveats; shorter app sessions; and a separate "log out everywhere" for security events. It should also say what cannot be fixed: the upstream social IdP's session, and apps that implement no logout protocol.

## What to build next

Do exercise 1, so your toy IdP has a back-channel logout of its own. Then keep the program: in [[Lab 05 - OIDC Login Against a Local IdP]] you will replace its made-up endpoints with real OpenID Connect against a local Hydra, and in [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] you will watch the same steps between Hydra, Kratos and a client, with the same two logout surprises waiting for you.

**Next:** [[11 - Trust Boundaries and Threat Modeling Basics]]
