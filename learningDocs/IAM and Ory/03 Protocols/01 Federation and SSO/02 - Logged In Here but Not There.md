#iam-ory #protocols #kratos

# Logged in here but not there

> [!abstract] What you will learn
> - Why being logged in on `app.example.com` can log you in on `admin.example.com` with no protocol at all, but never on `partner.example.net`.
> - The difference between same-site authentication (one shared session cookie) and cross-site authentication (federation).
> - The difference between first-party login, where the user types credentials on your own site, and federated login, where another site vouches for them.
> - Why the only reliable way to move "who is logged in" from one site to another is a top-level navigation: a redirect, or an auto-submitted form.
> - Why background requests and iframes to an IdP stopped being a dependable SSO mechanism, shown in Chrome with third-party cookies allowed and blocked.
> - How Kratos (one site, one cookie) and Hydra (any site, through redirects) map onto the two cases.

## The problem

A team ships a new app on `partner.example.net` and is surprised that users who are logged in on `app.example.com` have to log in again. Another team moves its admin console from `example.com/admin` to `admin.example.com` and is surprised that nothing changes. A third team builds "silent SSO" with a hidden iframe to the IdP, and it works in development and fails for a growing share of users in production.

All three surprises have the same cause. A browser keeps state per site, and it sends a site's cookies only on requests to that site, under rules that are getting stricter. To be "logged in" somewhere, that somewhere must either receive a cookie it can check, or be told by someone it trusts. The first works only inside one site. The second needs the browser to travel.

## Same site, cross site: what the browser will carry

[[02 - Origins, Sites and the Same-Origin Policy]] defined the two boundaries. In short: an **origin** is scheme, host and port; a **site** is scheme plus registrable domain (the domain one level below a public suffix, so `example.com` for `app.example.com`). `app.example.com` and `admin.example.com` are different origins but the same site. `partner.example.net` is a different site.

The rules that matter for login:

| What the browser can do | Within one site | Across sites |
|---|---|---|
| Send a cookie set with `Domain=example.com` | Yes, to every host under `example.com` ([RFC 6265 §4.1.2.3](https://www.rfc-editor.org/rfc/rfc6265#section-4.1.2.3)) | Never: a host cannot set a cookie for another registrable domain, and the browser rejects `Domain` values that are public suffixes |
| Send `SameSite=Lax` or `Strict` cookies on subresource requests (fetch, images, iframes) | Yes | No |
| Send `SameSite=None` cookies on subresource requests | Yes | Only where third-party cookies are allowed, which depends on the browser and the user's settings ([[09 - Third-Party Cookies and Browser Privacy Changes]]) |
| Send cookies on a top-level navigation (link, redirect, `location = …`) | Yes | Yes for `Lax` and `None` on `GET`; `Strict` cookies are withheld on the first cross-site navigation |
| Let one page's script read another's response | Only same-origin, or with CORS | Only with CORS ([[05 - CORS]]) |

Two conclusions follow. Inside one site, one cookie can be a shared session for many apps, with no redirects. Across sites, there is no shared cookie, and the only universally dependable carrier is the top-level navigation: the browser itself travels to the IdP's site, where the IdP's cookie is first-party, and travels back with a value in the URL or the body.

## Two axes people mix up

"SSO", "login" and "federation" get used interchangeably. Two separate questions sort them out:

**Where does the user type the credential?**

- **First-party login:** on a site you run, into a form you serve. Your system verifies the credential. Kratos's login form on `auth.example.com` is first-party for every `example.com` app.
- **Federated login:** at somebody else's IdP. Your system never sees the credential; it receives an assertion (an ID token or a SAML assertion) and decides whether to trust it ([[03 - Trust, Metadata and Keys in Federation]]). "Sign in with GitHub" is federated.

**How does the next app learn who the user is?**

- **Same-site shared session:** the next app receives the same session cookie and checks it with the session service. No assertion, no redirect.
- **Cross-site federation:** the next app redirects the browser to an IdP, the IdP answers with an assertion, and the app starts its own session ([[01 - What SSO Really Means]]).

| | Same-site shared session | Cross-site federation |
|---|---|---|
| First-party login | Kratos with `session.cookie.domain: example.com`; apps call `/sessions/whoami` | Your own OP (Hydra with Kratos as its login UI) serving apps on other sites, or apps that only speak OIDC |
| Federated login | Kratos with a social or company IdP as a sign-in method, then a shared Kratos session | An app trusting an external IdP directly, or your IdP chaining to an upstream IdP |

The homelab capstone can use three cells of this table at once, if you choose those options ([[02 - Capstone Architecture Options and Trust Boundaries]], [[07 - Federating GitHub]], [[09 - Grafana and Airflow via OIDC]]): GitHub login federated into Kratos, Kratos as a shared session for apps that can check it, and Hydra federating Kratos's session to Grafana and Airflow.

## How identity crosses a site boundary

Every cross-site login protocol is a variation on one choreography: send the browser to the other site, let that site use its own first-party cookie, and send the browser back with a value the first site can verify.

| Carrier | Example | Who reads the value | Robust under third-party cookie blocking? |
|---|---|---|---|
| Redirect with a value in the query string | OAuth and OIDC authorization code (`?code=…&state=…`) | The RP's server, then a back-channel call to redeem it | Yes |
| Auto-submitted form `POST` | SAML HTTP-POST binding ([SAML Bindings §3.5](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf)); OIDC `response_mode=form_post` | The RP's server | Yes, but the RP's own session cookie must be `SameSite=None` if it is needed on that `POST` |
| Pop-up window and `postMessage` | Some JavaScript SDKs | The opener page's script | Mostly; pop-up blockers and storage partitioning can interfere |
| Hidden iframe or credentialed `fetch` to the IdP | "Silent" checks with `prompt=none`, OIDC Session Management's `check_session_iframe` | The IdP sees its cookie only if the browser sends third-party cookies | No |
| Browser-mediated API | Federated Credential Management (FedCM), a browser API for "sign in with" without third-party cookies | The browser, then the RP | Designed for it; support varies by browser ([[09 - Third-Party Cookies and Browser Privacy Changes]]) |

The OIDC Front-Channel Logout specification states the problem plainly for its own iframes: "some User Agents (browsers) are starting to block access to third-party content by default", which "can prevent the ability for notifications from the OP at the RP from being able to access the RP's User Agent state" ([Front-Channel Logout §4.1](https://openid.net/specs/openid-connect-frontchannel-1_0.html#ThirdPartyContent)). The same applies in the other direction, when an RP's page tries to reach the IdP's session in the background.

```mermaid
sequenceDiagram
    autonumber
    actor B as Asha's browser
    participant P as partner.example.net
    participant A as auth.example.com (IdP)
    B->>P: GET / (no partner cookie, and no example.com cookie can be sent here)
    P-->>B: page with a script
    B->>A: background fetch /whoami (cross-site, third-party context)
    Note over B,A: Cookie sent only if third-party cookies are allowed,<br/>and the response is unreadable without CORS anyway
    B->>A: top-level GET /authorize?redirect_uri=partner...&state=...
    Note over B,A: First-party context: the IdP's own cookies are sent
    A-->>B: 302 partner.example.net/callback?code=...&state=...
    B->>P: GET /callback?code&state (state cookie is Lax: sent on top-level GET)
    P->>A: redeem code (back channel)
    P-->>B: Set-Cookie partner_session (on partner.example.net)
```

## Seeing it: four sites, one browser

The program below plays four hosts in one process. `auth.example.com` has a first-party login that sets two cookies: `sso`, scoped to the whole registrable domain with `Domain=example.com` and `SameSite=Lax`, and `idp_session`, host-only with `SameSite=None`. `app.example.com` and `admin.example.com` read `sso`. `partner.example.net` is a different site: it first tries a credentialed background `fetch` to the IdP, then does what federation does, a top-level redirect to `/authorize`. Each host logs the cookies it received and the browser's `Sec-Fetch-Site` and `Sec-Fetch-Dest` headers ([[06 - CSRF]] explains Fetch Metadata).

The run uses a real Google Chrome in headless mode, twice: once with default settings and once with third-party cookies blocked (the profile preference `profile.cookie_controls_mode: 1`, the same switch as in [[09 - Third-Party Cookies and Browser Privacy Changes]]).

`main.go` (Go 1.27.4, standard library only):

```go
// Four sites in one process, to show which state the browser carries between them.
// auth.example.com: first-party login (parent-domain cookie) and a federated /authorize endpoint.
// app.example.com, admin.example.com: same site as auth, read the shared cookie.
// partner.example.net: a different site; it can only learn who you are through a top-level redirect.
package main

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
)

const port = "20140"

var (
	mu       sync.Mutex
	sessions = map[string]string{} // session id -> user, shared by the example.com apps
	codes    = map[string]string{} // one-time code -> user
	partner  = map[string]string{} // partner.example.net's own sessions
)

func rnd() string { b := make([]byte, 12); rand.Read(b); return base64.RawURLEncoding.EncodeToString(b) }

func lookup(m map[string]string, r *http.Request, name string) string {
	c, err := r.Cookie(name)
	if err != nil {
		return ""
	}
	mu.Lock()
	defer mu.Unlock()
	return m[c.Value]
}

func page(w http.ResponseWriter, body string) {
	w.Header().Set("Content-Type", "text/html")
	fmt.Fprint(w, "<!doctype html><meta charset=utf-8>"+body)
}

func logReq(host string, r *http.Request) {
	var names []string
	for _, c := range r.Cookies() {
		names = append(names, c.Name)
	}
	sort.Strings(names)
	fmt.Printf("[%s] %s %s cookies=%v Sec-Fetch-Site=%s Sec-Fetch-Dest=%s\n", host, r.Method, strings.SplitN(r.URL.RequestURI(), "?", 2)[0],
		names, r.Header.Get("Sec-Fetch-Site"), r.Header.Get("Sec-Fetch-Dest"))
}

func auth(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/login": // first-party login: one cookie for the whole registrable domain, plus the IdP's own host-only cookie
		id := rnd()
		mu.Lock()
		sessions[id] = "asha"
		mu.Unlock()
		http.SetCookie(w, &http.Cookie{Name: "sso", Value: id, Domain: "example.com", Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: 3600})
		http.SetCookie(w, &http.Cookie{Name: "idp_session", Value: id, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode, MaxAge: 3600})
		fmt.Println("  auth: password accepted; set sso (Domain=example.com, Lax) and idp_session (host-only, SameSite=None)")
		page(w, "logged in at auth.example.com")
	case "/whoami": // what a background request from another site would like to read
		u := lookup(sessions, r, "idp_session")
		fmt.Printf("  auth: whoami answers user=%q (no CORS headers, so other origins cannot read it)\n", u)
		fmt.Fprintf(w, "user=%s", u)
	case "/authorize": // federated login: the only way partner.example.net can learn who is here
		q := r.URL.Query()
		if q.Get("redirect_uri") != "https://partner.example.net:"+port+"/callback" {
			http.Error(w, "unregistered redirect_uri", 400)
			return
		}
		u := lookup(sessions, r, "idp_session")
		if u == "" {
			fmt.Println("  auth: no IdP session; a real IdP would show its login form here")
			page(w, "please log in at auth.example.com")
			return
		}
		code := rnd()
		mu.Lock()
		codes[code] = u
		mu.Unlock()
		fmt.Printf("  auth: IdP session for %s found; redirecting back with a one-time code\n", u)
		http.Redirect(w, r, q.Get("redirect_uri")+"?code="+code+"&state="+url.QueryEscape(q.Get("state")), http.StatusFound)
	}
}

func sameSiteApp(name string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if u := lookup(sessions, r, "sso"); u != "" {
			fmt.Printf("  %s: shared sso cookie arrived; hello %s, no redirect needed\n", name, u)
			page(w, name+": hello "+u)
			return
		}
		fmt.Printf("  %s: no sso cookie\n", name)
		page(w, name+": not logged in")
	}
}

func partnerSite(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/":
		if u := lookup(partner, r, "partner_session"); u != "" {
			fmt.Printf("  partner: own session; hello %s\n", u)
			page(w, "partner: hello "+u)
			return
		}
		fmt.Println("  partner: no session of its own, and no example.com cookie can reach it; trying a background request first")
		state := rnd()
		http.SetCookie(w, &http.Cookie{Name: "partner_state", Value: state, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: 300})
		auth := "https://auth.example.com:" + port
		page(w, `<script>
fetch("`+auth+`/whoami", {credentials: "include"})
  .then(r => r.text()).then(t => "read: " + t, e => "blocked: " + e.message)
  .then(result => fetch("/report?fetch=" + encodeURIComponent(result)))
  .then(() => { location = "`+auth+`/authorize?redirect_uri=" + encodeURIComponent("https://partner.example.net:`+port+`/callback") + "&state=`+state+`" });
</script>`)
	case "/report":
		fmt.Printf("  partner: page script says the credentialed fetch was %s\n", r.URL.Query().Get("fetch"))
	case "/callback":
		q := r.URL.Query()
		if c, err := r.Cookie("partner_state"); err != nil || c.Value != q.Get("state") {
			http.Error(w, "state mismatch", 400)
			return
		}
		mu.Lock() // a real client redeems the code over a back channel; here it is the same process
		u := codes[q.Get("code")]
		delete(codes, q.Get("code"))
		id := rnd()
		partner[id] = u
		mu.Unlock()
		http.SetCookie(w, &http.Cookie{Name: "partner_session", Value: id, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: 3600})
		fmt.Printf("  partner: code redeemed for %s; partner_session set on partner.example.net\n", u)
		http.Redirect(w, r, "/", http.StatusFound)
	}
}

func main() {
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.Host)
		if r.URL.Path == "/favicon.ico" {
			http.NotFound(w, r)
			return
		}
		logReq(host, r)
		switch host {
		case "auth.example.com":
			auth(w, r)
		case "app.example.com":
			sameSiteApp("app")(w, r)
		case "admin.example.com":
			sameSiteApp("admin")(w, r)
		case "partner.example.net":
			partnerSite(w, r)
		default:
			http.NotFound(w, r)
		}
	})
	log.Fatal(http.ListenAndServeTLS("127.0.0.1:"+port, "cert.pem", "key.pem", h))
}
```

> [!warning] Toy code
> The "IdP" logs in anyone who opens `/login`, keeps everything in memory, and redeems codes in-process instead of over an authenticated back channel. It exists to show what the browser carries.

`run.sh`:

```bash
#!/usr/bin/env bash
# What a browser carries between sites: a parent-domain cookie inside one site, a redirect across sites.
set -u
cd "$(dirname "$0")"
. ../01-00-fedkit/lib.sh
make_certs "DNS:auth.example.com,DNS:app.example.com,DNS:admin.example.com,DNS:partner.example.net"
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
go build -o bin/sites . || exit 1
: > server.log
start server.log ./bin/sites
wait_url https://127.0.0.1:20140/; logs 0.1 > /dev/null
echo "$(google-chrome --version), Go $(go env GOVERSION)"
chrome() {
  timeout 20 google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
    --host-resolver-rules="MAP *.example.com 127.0.0.1, MAP *.example.net 127.0.0.1" \
    --ignore-certificate-errors-spki-list="$SPKI" --virtual-time-budget=8000 --dump-dom "$1" 2>/dev/null \
    | sed -e 's/<script>.*//' -e 's/<[^>]*>//g' -e '/^\s*$/d' -e 's/^/  page: /' | head -2
}
for mode in default blocked; do
  PROFILE=$(mktemp -d -p "$PWD")
  if [ $mode = blocked ]; then mkdir -p "$PROFILE/Default"; echo '{"profile":{"cookie_controls_mode":1}}' > "$PROFILE/Default/Preferences"; fi
  echo; echo "################ Chrome with third-party cookies: $mode"
  step "1. Asha logs in at auth.example.com"; chrome https://auth.example.com:20140/login; logs
  step "2. She opens app.example.com"; chrome https://app.example.com:20140/; logs
  step "3. She opens admin.example.com"; chrome https://admin.example.com:20140/; logs
  step "4. She opens partner.example.net"; chrome https://partner.example.net:20140/; logs 1
  rm -rf "$PROFILE"
done
```

Output (Google Chrome 148.0.7778.178, Go 1.27.4, captured 2026-11-29; a second run produced identical lines):

```text
Google Chrome 148.0.7778.178 , Go go1.27.4

################ Chrome with third-party cookies: default

# 1. Asha logs in at auth.example.com
  page: logged in at auth.example.com
  | [auth.example.com] GET /login cookies=[] Sec-Fetch-Site=none Sec-Fetch-Dest=document
  |   auth: password accepted; set sso (Domain=example.com, Lax) and idp_session (host-only, SameSite=None)

# 2. She opens app.example.com
  page: app: hello asha
  | [app.example.com] GET / cookies=[sso] Sec-Fetch-Site=none Sec-Fetch-Dest=document
  |   app: shared sso cookie arrived; hello asha, no redirect needed

# 3. She opens admin.example.com
  page: admin: hello asha
  | [admin.example.com] GET / cookies=[sso] Sec-Fetch-Site=none Sec-Fetch-Dest=document
  |   admin: shared sso cookie arrived; hello asha, no redirect needed

# 4. She opens partner.example.net
  page: partner: hello asha
  | [partner.example.net] GET / cookies=[] Sec-Fetch-Site=none Sec-Fetch-Dest=document
  |   partner: no session of its own, and no example.com cookie can reach it; trying a background request first
  | [auth.example.com] GET /whoami cookies=[idp_session] Sec-Fetch-Site=cross-site Sec-Fetch-Dest=empty
  |   auth: whoami answers user="asha" (no CORS headers, so other origins cannot read it)
  | [partner.example.net] GET /report cookies=[partner_state] Sec-Fetch-Site=same-origin Sec-Fetch-Dest=empty
  |   partner: page script says the credentialed fetch was blocked: Failed to fetch
  | [auth.example.com] GET /authorize cookies=[idp_session sso] Sec-Fetch-Site=cross-site Sec-Fetch-Dest=document
  |   auth: IdP session for asha found; redirecting back with a one-time code
  | [partner.example.net] GET /callback cookies=[partner_state] Sec-Fetch-Site=cross-site Sec-Fetch-Dest=document
  |   partner: code redeemed for asha; partner_session set on partner.example.net
  | [partner.example.net] GET / cookies=[partner_session partner_state] Sec-Fetch-Site=cross-site Sec-Fetch-Dest=document
  |   partner: own session; hello asha

################ Chrome with third-party cookies: blocked

# 1. Asha logs in at auth.example.com
  page: logged in at auth.example.com
  | [auth.example.com] GET /login cookies=[] Sec-Fetch-Site=none Sec-Fetch-Dest=document
  |   auth: password accepted; set sso (Domain=example.com, Lax) and idp_session (host-only, SameSite=None)

# 2. She opens app.example.com
  page: app: hello asha
  | [app.example.com] GET / cookies=[sso] Sec-Fetch-Site=none Sec-Fetch-Dest=document
  |   app: shared sso cookie arrived; hello asha, no redirect needed

# 3. She opens admin.example.com
  page: admin: hello asha
  | [admin.example.com] GET / cookies=[sso] Sec-Fetch-Site=none Sec-Fetch-Dest=document
  |   admin: shared sso cookie arrived; hello asha, no redirect needed

# 4. She opens partner.example.net
  page: partner: hello asha
  | [partner.example.net] GET / cookies=[] Sec-Fetch-Site=none Sec-Fetch-Dest=document
  |   partner: no session of its own, and no example.com cookie can reach it; trying a background request first
  | [auth.example.com] GET /whoami cookies=[] Sec-Fetch-Site=cross-site Sec-Fetch-Dest=empty
  |   auth: whoami answers user="" (no CORS headers, so other origins cannot read it)
  | [partner.example.net] GET /report cookies=[partner_state] Sec-Fetch-Site=same-origin Sec-Fetch-Dest=empty
  |   partner: page script says the credentialed fetch was blocked: Failed to fetch
  | [auth.example.com] GET /authorize cookies=[idp_session sso] Sec-Fetch-Site=cross-site Sec-Fetch-Dest=document
  |   auth: IdP session for asha found; redirecting back with a one-time code
  | [partner.example.net] GET /callback cookies=[partner_state] Sec-Fetch-Site=cross-site Sec-Fetch-Dest=document
  |   partner: code redeemed for asha; partner_session set on partner.example.net
  | [partner.example.net] GET / cookies=[partner_session partner_state] Sec-Fetch-Site=cross-site Sec-Fetch-Dest=document
  |   partner: own session; hello asha
```

### Reading the output

**Steps 2 and 3: same site, no protocol.** `app.example.com` and `admin.example.com` both received the `sso` cookie and greeted Asha without any redirect. The browser sent it because the cookie's `Domain=example.com` covers both hosts and the navigation was same-site. This is a shared session, not federation: there is one session record and both apps read it.

**Step 4, first request: nothing crosses the site boundary by itself.** `partner.example.net` received `cookies=[]`. No setting on `auth.example.com` can make the browser send an `example.com` cookie to `example.net`.

**Step 4, background fetch, default mode.** The credentialed `fetch` from the partner's page reached the IdP with `idp_session` attached (`Sec-Fetch-Site=cross-site`, `Sec-Fetch-Dest=empty`): Chrome 148 with default settings sent the third-party `SameSite=None` cookie. The IdP answered `user="asha"`, but the page reported `Failed to fetch`, because the IdP sent no CORS headers, so the browser refused to let a script on another origin read the answer. Note that the `sso` cookie was not sent on this request: it is `Lax`, and `Lax` cookies never go on cross-site subresource requests.

**Step 4, background fetch, blocked mode.** The same request arrived with `cookies=[]` and the IdP answered `user=""`. Any design that depends on the IdP seeing its cookie in a background request breaks for users with this setting, whatever CORS allows.

**Step 4, redirect.** In both modes, the top-level navigation to `/authorize` arrived with both `idp_session` and `sso` (`Sec-Fetch-Dest=document`): on a top-level navigation the IdP is the first party, and `Lax` cookies are sent on top-level `GET`s. The IdP redirected back with a one-time code; the callback carried the partner's own `partner_state` cookie (also `Lax`, also a top-level `GET`), so the partner could check that the response belonged to a request this browser started. Then the partner set `partner_session` on its own host. Asha was logged in "there" by being sent to "here" and back.

## How it looks in Ory

**Kratos is a one-site session.** Kratos sets `ory_kratos_session`, and by default it is a host-only cookie on Kratos's host. To share it across subdomains, set `session.cookie.domain` (or `cookies.domain`) to the registrable domain, and put Kratos and its UI under that domain. Apps check the cookie with `GET /sessions/whoami`. Ory's documentation adds a hard limit: "Seting up Ory Kratos in a way where you get session cookies running on two separate top level domains … is supported only on Ory Network or Ory Kratos Enterprise through the Multibrand feature" ([Ory docs, Advanced base URL, CSRF and session cookie settings](https://www.ory.com/docs/kratos/guides/multi-domain-cookies), read 2026-11-29). In open source, a second site needs federation.

**Hydra is the cross-site route.** Hydra is an OpenID Provider. An app on any site redirects to Hydra, Hydra uses its own first-party cookie (and, through Kratos as the login UI, Kratos's session), and the app receives an authorization code in a redirect. This works the same with third-party cookies blocked, as the demo's redirect did.

**Kratos's own federation is redirect-based too.** When Kratos signs a user in with GitHub or a company IdP, it is the RP: it redirects the browser to the upstream IdP and receives the code at `/self-service/methods/oidc/callback/<provider>` ([[04 - JIT Provisioning, Account Linking and Domain Claiming]] runs it).

> [!info] Standard versus implementation
> FedCM support in Kratos is documented as an Ory Network feature (the `fedcm_config_url` provider setting says "This is only effective in the Ory Network" in `selfservice/strategy/oidc/provider_config.go`, v26.2.0). Open-source Kratos signs users in through redirects.

## In the homelab

The homelab's public and LAN tool names live under `sanskararora.in` (LAN names under `lab.sanskararora.in`), so they are one site. The exception is the internal `.sunny` names: vmui, for example, also answers on plain-HTTP `http://metrics.sunny` (`apps/homelab/monitoring/victoria-metrics.yaml` in the lab repository), a different site that no `sanskararora.in` cookie ever reaches. A Kratos session cookie with `Domain=sanskararora.in` would reach every `sanskararora.in` tool, including any you forget about; that is the trade-off [[03 - Cookies in Depth]] warns about, and the capstone weighs it in [[02 - Capstone Architecture Options and Trust Boundaries]]. Tools that cannot check a Kratos session themselves (Grafana, Airflow) speak OIDC, not Kratos, so even on the same site they need either federation through Hydra or a gateway in front that they trust; [[09 - Grafana and Airflow via OIDC]] lays out those options.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Logged in on `app.example.com` but not on `partner.example.net` | Different sites: no cookie can be shared. Use federation |
| Logged in on `app.example.com` but not on `admin.example.com` | Session cookie is host-only (no `Domain`), or the apps use different session stores |
| A session cookie appears on hosts nobody expected | `Domain=example.com` on the session cookie: every subdomain, including forgotten ones, receives it |
| "Silent login" works for some users only | A hidden iframe or background `fetch` to the IdP depends on third-party cookies |
| Login loop on a cross-site app | The RP's `state` or session cookie is `Strict`, so it is not sent on the cross-site navigation back from the IdP; or it is `Lax` and the IdP returns with a cross-site `POST` (form post) |
| Background `fetch` to the IdP fails with a CORS error but the IdP logs a valid session | The cookie went (third-party cookies allowed), but no CORS policy lets the script read the answer |

## Debugging

- **Check the site boundary first.** For each pair of hosts, ask whether they share a registrable domain ([[02 - Origins, Sites and the Same-Origin Policy]] has a tool). If not, no cookie design will help.
- **Read `Sec-Fetch-Site` and `Sec-Fetch-Dest` on the IdP.** `cross-site` with `document` is a top-level navigation and will carry the IdP's cookies. `cross-site` with `empty` or `iframe` is a third-party request and may not.
- **Test with third-party cookies blocked.** Every login and logout path should still work. Chrome's setting is in Privacy and security, Third-party cookies.
- **Look at the cookie's attributes in DevTools.** `Domain`, `SameSite` and `Secure` decide where it goes. A cookie shown with a warning icon was blocked, and the tooltip says why.

## When to use which

| Situation | Choice |
|---|---|
| All apps on one registrable domain, all able to check a session | First-party login with one shared session (Kratos), host-only where possible, parent-domain cookie only if needed |
| Apps on several sites | Federation through redirects (Hydra as OP) |
| Off-the-shelf apps that only speak OIDC or SAML, even on one site | Federation |
| Users who should not create local passwords | Federated login (social or company IdP) into your identity layer |
| "Silent" session checks across sites | Avoid. Use a top-level redirect with `prompt=none` when a check is really needed, or keep a local session and refresh it at the app |

## Key takeaways

- Browsers keep state per site. A cookie can be shared by every host of one registrable domain, never across registrable domains.
- Same-site apps can share one session with no protocol. Cross-site apps need federation.
- First-party versus federated login is about where the credential is typed; shared session versus federation is about how the next app learns who the user is. They are independent choices.
- The dependable cross-site carrier is the top-level navigation: a redirect with a code, or an auto-submitted form. The IdP is the first party on that request, so its cookies go.
- Background requests and iframes to the IdP depend on third-party cookies and break when they are blocked; CORS also hides the answer from scripts.
- In open-source Ory, Kratos covers one site, Hydra covers any site, and Kratos's social and company sign-in is itself redirect-based federation.

## Common misconceptions

- **"We can share the session cookie with our other domain if we set `Domain` correctly."** A host can only set cookies for its own registrable domain and its subdomains.
- **"Subdomains are separate, so a shared session is safe."** A `Domain=example.com` cookie goes to every subdomain, including the forgotten ones.
- **"SSO needs third-party cookies."** Redirect-based SSO does not. Silent iframe tricks do.
- **"CORS lets the partner site read the IdP session."** CORS can let a script read a response, but the browser still decides whether the IdP's cookie goes with the request at all.
- **"Federated login means the user has no account with us."** The RP still creates and keeps its own account and session ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]).

## Self-check questions

1. Why did `admin.example.com` greet Asha without a redirect, and which cookie attribute made it possible?
2. In default mode, the IdP received `idp_session` on the background fetch and answered "asha". Why did the partner still not know who she was?
3. Why did the background fetch carry `idp_session` but not `sso`?
4. Why did the redirect to `/authorize` carry both cookies in both modes?
5. A team wants `partner.example.net` to read the `example.com` session cookie "if we add it to the CORS allow list". What do you tell them?
6. Give two ways the identity can travel from the IdP back to an RP on another site, and say which needs the RP's own cookie to be `SameSite=None`.

> [!success]- Answers
> 1. The `sso` cookie had `Domain=example.com`, so the browser sends it to every host under `example.com`, including `admin.example.com`, and the admin app checked it against the shared session store.
> 2. The IdP sent no CORS headers, so the browser blocked the partner page's script from reading the response (`Failed to fetch`). The cookie went, the answer did not come back to the script.
> 3. `sso` is `SameSite=Lax`, and `Lax` cookies are never sent on cross-site subresource requests. `idp_session` is `SameSite=None`, which is sent on cross-site requests where third-party cookies are allowed.
> 4. It was a top-level navigation (`Sec-Fetch-Dest=document`). `Lax` and `None` cookies are sent on top-level `GET` navigations, and third-party cookie blocking does not apply because `auth.example.com` is the first party on that request.
> 5. CORS cannot make the browser send an `example.com` cookie to `example.net`; the cookie is never in the partner's requests. And reading the IdP's response from the partner's page would still need the IdP's cookie to go as a third-party cookie. Use federation: redirect to the IdP and redeem a code.
> 6. A redirect with a code in the query string (OAuth/OIDC authorization code), and an auto-submitted form `POST` (SAML HTTP-POST binding, OIDC `form_post`). The form `POST` arrives as a cross-site `POST`, so any RP cookie needed on that request must be `SameSite=None`.

## Exercises

1. Remove `Domain: "example.com"` from the `sso` cookie and rerun. Explain the new output for steps 2 and 3.
2. Make `partner_state` `SameSite=Strict` and rerun. What happens at the callback, and why?
3. Add `Access-Control-Allow-Origin: https://partner.example.net:20140` and `Access-Control-Allow-Credentials: true` to `/whoami` and rerun both modes. What does the partner's page report now in each mode, and why is this still not a design you should ship?
4. Draw the table "first-party or federated login" by "shared session or federation" for three systems you use at work.

## What changed in your mental model?

Before: being logged in is a property of the user, and a good enough cookie setup can make it visible everywhere. After: being logged in is a property of a site's state in one browser. Inside one site a shared cookie can carry it; across sites nothing carries it except the browser itself travelling to the IdP and back. Federation protocols are the rules for making that trip safe.

## Can you explain this to a teammate?

A product manager asks why users of `example.com` must "log in again" on the new `example.net` app. Explain in two minutes, using steps 3 and 4 of the demo, what the browser will and will not send, and why the redirect they see is the fix, not the bug. Use *site*, *registrable domain*, *top-level navigation* and *federation*.

## Red-team this design

> A company runs its apps on `example.com` and a recently acquired product on `example.net`. To avoid a second login, the IdP sets its session cookie with `Domain=example.com; SameSite=None`, and the `example.net` app loads a hidden iframe from the IdP that posts the user's email to the parent window with `postMessage("*")`. The `example.net` app trusts whatever email it receives and creates a session. A marketing blog runs on `blog.example.com`.

What can go wrong?

> [!success]- Discussion
> - **The iframe depends on third-party cookies.** Users who block third-party cookies in Chrome, and users of browsers that block or partition them by default ([[09 - Third-Party Cookies and Browser Privacy Changes]]), never get a session; the team will see "random" failures.
> - **`postMessage(…, "*")` leaks** the email to any page that frames the IdP, and the receiving app trusts a message without checking `event.origin`. Any site that can put the iframe on its page, or send the app a message, can impersonate any user.
> - **An email is not an assertion.** Nothing is signed, nothing binds it to a request the app made, nothing says when the user authenticated. Use OIDC with a code, `state` and `nonce`.
> - **`Domain=example.com`** sends the IdP session cookie to `blog.example.com` and every other subdomain. A compromised blog plugin can read requests carrying it.
> - **Fix:** a redirect-based OIDC login from the `example.net` app to the IdP, a host-only IdP cookie, and no cross-site iframes.

## Common interview and system-design question

*"We have apps on two domains. How do we give users one login?"* A strong answer first checks whether the domains share a registrable domain. If they do, it weighs a shared first-party session (simple, instant logout) against the blast radius of a parent-domain cookie. If they do not, it proposes federation through an OP with the authorization code flow, explains that the browser carries identity across sites only through top-level navigations, and rules out iframe and third-party cookie tricks. Strong candidates mention that each app still keeps its own session and that logout must be propagated ([[06 - Logout and Why It Is Hard]]).

## What to build next

Do the exercises, then read [[03 - Trust, Metadata and Keys in Federation]]: once identity crosses a site boundary as an assertion, the receiver has to decide whose assertions to believe.

**Next:** [[03 - Trust, Metadata and Keys in Federation]]
