#iam-ory #web-security #kratos

# CSRF

> [!abstract] What you will learn
> - What cross-site request forgery (CSRF) is, from first principles, and why it exists at all.
> - The attack variants that matter in identity systems: classic form posts, `GET` with side effects, JSON endpoints, login CSRF and logout CSRF.
> - Every defence (synchronizer tokens, signed double-submit cookies, `SameSite`, `Origin` checks, Fetch Metadata, Go's `http.CrossOriginProtection`) and what each one misses, tested one by one against a real browser.
> - Why `SameSite=Lax` alone leaves gaps, and why your own subdomains can attack you.
> - How OAuth's `state` parameter is CSRF protection for the redirect back to your app.
> - How Kratos and Hydra protect their forms, and what a custom UI must do to keep that protection working.

## The problem

The browser attaches cookies to requests automatically, based on where the request is going, not on which page caused it ([[03 - Cookies in Depth]]). The same-origin policy stops other sites from reading responses, but not from sending requests ([[02 - Origins, Sites and the Same-Origin Policy]]). Put those two facts together and you get CSRF: Mallory's page makes Asha's browser send a request to `app.example.com`, the browser attaches Asha's session cookie, and the server cannot tell that Asha never meant to send it.

OWASP's (Open Worldwide Application Security Project) definition: a CSRF attack "occurs when a malicious web site, email, blog, instant message, or program tricks an authenticated user's web browser into performing an unwanted action on a trusted site. … Since browser requests automatically include all cookies including session cookies, this attack works unless proper authorization is used" ([OWASP CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)). The attacker never sees a response and never learns the cookie. She only needs the action to happen: a transfer, an email-address change, a new OAuth consent, or a password reset sent to her address.

## The actors and what each trusts

| Actor | Does | Trusts |
|---|---|---|
| Asha's browser | Holds her session cookie; follows links, submits forms and runs scripts from any site she visits | Its own cookie rules |
| `app.example.com` | Authenticates requests by the session cookie | That a request carrying Asha's cookie expresses Asha's intent. **This is the faulty assumption** |
| Mallory's page on `evil.example` | Builds a form or link that targets `app.example.com` and gets Asha's browser to send it | Nothing; she relies on the browser |

Every defence replaces the faulty assumption with a check that the request really came from the app's own pages: a secret only those pages know (tokens), a browser-supplied statement of where the request came from (`Origin`, `Sec-Fetch-Site`), or a cookie the browser refuses to send cross-site (`SameSite`).

## Attack variants

**Classic form `POST`.** Mallory's page contains a hidden form with `action="https://app.example.com/transfer"` and a script that submits it. It is a simple request ([[05 - CORS]]): no preflight, cookies attached if `SameSite` allows.

**`GET` with side effects.** `<img src="https://app.example.com/transfer?to=mallory&amount=100">`, or a plain link. Anything that changes state on `GET` is exposed to every image tag, link preview and prefetcher on the web, and `SameSite=Lax` still sends cookies on top-level `GET` navigations.

**JSON endpoints.** Many developers assume a JSON API is safe because forms cannot send JSON. But a form with `enctype="text/plain"` can produce a body that a lenient JSON parser accepts: a field named `{"to":"mallory","amount":100,"x":"` with the value `"}` is sent as `{"to":"mallory","amount":100,"x":"="}`. Unless the server insists on `Content-Type: application/json` (which would force a preflight), the "JSON-only" endpoint is a form endpoint.

**Login CSRF.** Mallory logs Asha's browser into *Mallory's* account by posting Mallory's credentials to the login form. Asha then enters her card details or uploads documents into an account Mallory controls. OWASP notes developers "tend to ignore CSRF vulnerabilities on login forms" and recommends tokens in the login form too. The OAuth equivalent is injecting the attacker's authorization code into the victim's callback, which is what `state` prevents (below).

**Logout CSRF.** `GET /logout` triggered from any page. Low impact on its own, but it lets an attacker force a fresh login at a moment of their choosing, which can combine with login CSRF or phishing.

**Same-site attacks.** A page on `blog.example.com` posting to `app.example.com` is same-site. `SameSite` cookies, even `Strict`, are sent. Any subdomain that hosts user content, a vulnerable content management system (CMS), or a forgotten DNS record pointing at someone else's server is an attacker position.

## Defences

### Synchronizer token

The server puts an unpredictable token, tied to the user's session, into every form it renders, and rejects state-changing requests whose token is missing or wrong. Mallory's page cannot read the form, so it cannot include the token. OWASP lists the token's properties: "Unique per user session. Secret. Unpredictable (large random value generated by a secure method)." It is the recommended default for stateful applications, and it protects against same-site attackers too, because a sibling subdomain cannot read the token either.

### Signed double-submit cookie

For applications without server-side session state, the server sets the token in a cookie as well as the form, and checks that both match. Mallory cannot read the cookie, so she cannot copy it into the form. OWASP now marks the **naive** version, a random value in both places, as discouraged: it "is bypassable by an attacker who can write cookies on the target domain (e.g., via a vulnerable sibling subdomain, DNS takeover, or plaintext-HTTP cookie injection on a non-`__Host-` cookie)". You saw cookie tossing in [[03 - Cookies in Depth]]: a sibling can plant a cookie and a matching form value. The recommended version is the **signed double-submit cookie**: an HMAC (keyed hash-based message authentication code), with a server-side key, over a session-dependent value and a random value, so a planted cookie fails verification.

### `SameSite` cookies

A `SameSite=Lax` or `Strict` session cookie is not sent on cross-site `POST`s, so the forged request arrives anonymous. It is a strong layer and costs nothing, but OWASP lists its gaps: `Lax` "only blocks unsafe methods", so state-changing `GET`s remain exposed; it "is scoped to the registrable domain, not the origin", so every subdomain is inside the boundary; browsers that default to `Lax` "may also send these cookies on cross-site top-level `POST` requests for about two minutes after they are set"; and it does nothing against client-side CSRF (your own JavaScript tricked into sending a request). OWASP's conclusion: for most applications `SameSite` "should be treated as a defense-in-depth layer and combined with a CSRF token or a double-submit pattern rather than relied on alone".

### `Origin` and `Referer` checks

Browsers add an `Origin` header to cross-origin requests and to `POST`s, and page scripts cannot forge it. The server compares it with its own origin. OWASP's rules: compare the whole origin (so `example.org.attacker.com` does not pass), fall back to `Referer` when `Origin` is absent, know your own origin from configuration rather than trusting proxy headers, and remember that "Missing headers and `Origin: null` are not evidence of a same-origin request". `Origin` is absent from some requests, such as many same-origin `GET`s, so this check suits state-changing methods.

### Fetch Metadata (`Sec-Fetch-Site`)

Modern browsers send `Sec-Fetch-Site` on every request to a potentially trustworthy URL (HTTPS, or `localhost`), with the value `same-origin`, `same-site`, `cross-site` or `none` (a user-initiated navigation, such as a typed URL or a bookmark), as defined in the [Fetch Metadata Request Headers](https://w3c.github.io/webappsec-fetch-metadata/) specification. The value accounts for redirects too: the browser "will send cross-site if any URL in the list is cross-site to the request's current URL" ([§4.1](https://w3c.github.io/webappsec-fetch-metadata/#redirects)). A server can reject unsafe methods unless the value is `same-origin` (or `none`). OWASP calls it "a lightweight and reliable method to block obvious cross-site requests" and requires a fallback to `Origin` checks for browsers that do not send it.

### Go's `http.CrossOriginProtection`

Since Go 1.25 the standard library includes a ready-made version of the last two defences. Its documentation (Go 1.27.4, `go doc net/http.CrossOriginProtection`): it "implements protections against Cross-Site Request Forgery (CSRF) by rejecting non-safe cross-origin browser requests. Cross-origin requests are currently detected with the Sec-Fetch-Site header … or by comparing the hostname of the Origin header with the Host header. The GET, HEAD, and OPTIONS methods are safe methods and are always allowed. … Requests without Sec-Fetch-Site or Origin headers are currently assumed to be either same-origin or non-browser requests, and are allowed." `AddTrustedOrigin` lets specific other origins through.

### Not defences

- **CORS.** It controls reading responses, not sending requests ([[05 - CORS]]).
- **HTTPS, `HttpOnly`, secret URLs, multi-step forms.** None of these stops a browser from sending a request the attacker built.
- **Checking `Content-Type: application/json` on the server** helps, because a cross-origin JSON request needs a preflight, but only if the server rejects every other content type and never accepts form or `text/plain` bodies.

## Seeing it: one bank, six defences

The program below is a toy bank on `https://app.example.com` with `POST /transfer` (form), `GET /transfer` (a deliberate mistake) and `POST /api/transfer` (JSON). The same process serves attacker pages for `evil.example` (a different site) and `blog.example.com` (a sibling subdomain, so same-site). Each run starts the bank with one defence, logs Asha in with a fresh headless Chrome, and then sends her browser to one page:

- `self`: the bank's own transfer form, submitted normally (the legitimate case).
- `evil-form`: a cross-site auto-submitting form.
- `evil-json`: a cross-site `text/plain` form shaped as JSON, aimed at the JSON endpoint.
- `evil-get`: a cross-site navigation to `GET /transfer`.
- `blog-form`: the same auto-submitting form, from the sibling subdomain.

The bank logs each transfer request's `Sec-Fetch-Site`, `Sec-Fetch-Mode` and `Origin`, whether the session cookie arrived, and the outcome.

| Defence flag | What changes |
|---|---|
| `none` | Session cookie `SameSite=None`; no checks |
| `default` | Session cookie with no `SameSite` attribute; no checks |
| `lax` | Session cookie `SameSite=Lax`; no checks |
| `token` | `SameSite=None`; synchronizer token required |
| `fetchmeta` | `SameSite=None`; reject unless `Sec-Fetch-Site` is `same-origin` or `none` (fallback: `Origin` must equal the bank's origin) |
| `cop` | `SameSite=None`; Go's `http.CrossOriginProtection` |

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"flag"
	"fmt"
	"html"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
)

const bankOrigin = "https://app.example.com:9443"

var (
	defence  = flag.String("defence", "none", "none | default | lax | token | fetchmeta | cop")
	logger   = log.New(os.Stdout, "", 0)
	mu       sync.Mutex
	sessions = map[string]*session{}
	balance  = map[string]int{"asha": 1000, "mallory": 0}
	cop      = http.NewCrossOriginProtection()
)

type session struct{ user, csrf string }

func page(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "text/html")
	w.WriteHeader(status)
	fmt.Fprint(w, body)
}

func setSessionCookie(w http.ResponseWriter, id string) {
	c := &http.Cookie{Name: "__Host-session", Value: id, Path: "/", Secure: true, HttpOnly: true}
	switch *defence {
	case "default":
	case "lax":
		c.SameSite = http.SameSiteLaxMode
	default:
		c.SameSite = http.SameSiteNoneMode
	}
	http.SetCookie(w, c)
}

func currentSession(r *http.Request) *session {
	c, err := r.Cookie("__Host-session")
	if err != nil {
		return nil
	}
	mu.Lock()
	defer mu.Unlock()
	return sessions[c.Value]
}

func csrfCheck(r *http.Request, s *session, sentToken string) string {
	switch *defence {
	case "token":
		if subtle.ConstantTimeCompare([]byte(sentToken), []byte(s.csrf)) != 1 {
			return "csrf token missing or wrong"
		}
	case "fetchmeta":
		site := r.Header.Get("Sec-Fetch-Site")
		if site != "" && site != "same-origin" && site != "none" {
			return "Sec-Fetch-Site is " + site
		}
		if site == "" && r.Header.Get("Origin") != bankOrigin {
			return "Origin is not " + bankOrigin
		}
	case "cop":
		if err := cop.Check(r); err != nil {
			return err.Error()
		}
	}
	return ""
}

func transfer(w http.ResponseWriter, r *http.Request, to, amount, token string) {
	s := currentSession(r)
	cookie := "no"
	if s != nil {
		cookie = "yes"
	}
	logger.Printf("[bank] %-4s %-13s site=%-11q mode=%-10q origin=%-30q cookie=%s",
		r.Method, r.URL.Path, r.Header.Get("Sec-Fetch-Site"), r.Header.Get("Sec-Fetch-Mode"),
		r.Header.Get("Origin"), cookie)
	if s == nil {
		logger.Printf("[bank]      -> 401 not logged in")
		page(w, 401, `<p id="result">401 not logged in</p>`)
		return
	}
	if reason := csrfCheck(r, s, token); reason != "" {
		logger.Printf("[bank]      -> 403 %s", reason)
		page(w, 403, `<p id="result">403 `+html.EscapeString(reason)+`</p>`)
		return
	}
	n, _ := strconv.Atoi(amount)
	mu.Lock()
	balance[s.user] -= n
	balance[to] += n
	left := balance[s.user]
	mu.Unlock()
	logger.Printf("[bank]      -> 200 moved %d from %s to %s, %s now has %d", n, s.user, to, s.user, left)
	page(w, 200, fmt.Sprintf(`<p id="result">200 sent %d to %s</p>`, n, html.EscapeString(to)))
}

var next = map[string]string{
	"self":      `document.forms[0].submit()`,
	"evil-form": `location = "https://evil.example:9443/attack?kind=form"`,
	"blog-form": `location = "https://blog.example.com:9443/attack?kind=form"`,
	"evil-get":  `location = "https://evil.example:9443/attack?kind=get"`,
	"evil-json": `location = "https://evil.example:9443/attack?kind=json"`,
}

func bank() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		page(w, 200, `<form method="post" action="/login"><input name="user" value="asha">
<input name="then" value="`+html.EscapeString(r.URL.Query().Get("then"))+`"></form>
<script>document.forms[0].submit()</script>`)
	})
	mux.HandleFunc("POST /login", func(w http.ResponseWriter, r *http.Request) {
		id, csrf := rand.Text(), rand.Text()
		mu.Lock()
		sessions[id] = &session{user: r.FormValue("user"), csrf: csrf}
		mu.Unlock()
		setSessionCookie(w, id)
		http.Redirect(w, r, "/home?then="+r.FormValue("then"), http.StatusSeeOther)
	})
	mux.HandleFunc("GET /home", func(w http.ResponseWriter, r *http.Request) {
		s := currentSession(r)
		if s == nil {
			page(w, 401, "not logged in")
			return
		}
		page(w, 200, `<form method="post" action="/transfer">
<input name="to" value="ravi"><input name="amount" value="10">
<input type="hidden" name="csrf_token" value="`+s.csrf+`"></form>
<script>setTimeout(() => { `+next[r.URL.Query().Get("then")]+` }, 100)</script>`)
	})
	mux.HandleFunc("POST /transfer", func(w http.ResponseWriter, r *http.Request) {
		transfer(w, r, r.FormValue("to"), r.FormValue("amount"), r.FormValue("csrf_token"))
	})
	mux.HandleFunc("GET /transfer", func(w http.ResponseWriter, r *http.Request) {
		transfer(w, r, r.FormValue("to"), r.FormValue("amount"), r.FormValue("csrf_token"))
	})
	mux.HandleFunc("POST /api/transfer", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			To     string `json:"to"`
			Amount int    `json:"amount"`
			Token  string `json:"csrf_token"`
		}
		json.NewDecoder(r.Body).Decode(&req)
		transfer(w, r, req.To, strconv.Itoa(req.Amount), req.Token)
	})
	return mux
}

func attacker() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("kind") {
		case "form":
			page(w, 200, `<form method="post" action="`+bankOrigin+`/transfer">
<input name="to" value="mallory"><input name="amount" value="100"></form>
<script>document.forms[0].submit()</script>`)
		case "get":
			page(w, 200, `<script>location = "`+bankOrigin+`/transfer?to=mallory&amount=100"</script>`)
		case "json":
			page(w, 200, `<form method="post" enctype="text/plain" action="`+bankOrigin+`/api/transfer">
<input name='{"to":"mallory","amount":100,"x":"' value='"}'></form>
<script>document.forms[0].submit()</script>`)
		}
	})
}

func main() {
	flag.Parse()
	b, a := bank(), attacker()
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.Host)
		if host == "app.example.com" {
			b.ServeHTTP(w, r)
			return
		}
		if strings.HasSuffix(host, "evil.example") || host == "blog.example.com" {
			a.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	})
	logger.Printf("[bank] defence=%s", *defence)
	log.Fatal(http.ListenAndServeTLS("127.0.0.1:9443", "cert.pem", "key.pem", h))
}
```

> [!warning] Toy code
> The bank keeps balances in memory, logs anyone in who asks, and deliberately exposes `GET /transfer`. Only ever run attack demos like this against your own local servers.

`run.sh`, with the usual throwaway certificate (generated when missing or about to expire) pinned by public key:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
openssl x509 -in cert.pem -noout -checkend 600 >/dev/null 2>&1 || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj "/CN=csrf demo" \
  -addext "subjectAltName=DNS:app.example.com,DNS:blog.example.com,DNS:evil.example" -keyout key.pem -out cert.pem 2>/dev/null
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
go build -o bank . || exit 1

chrome() {
  local profile
  profile=$(mktemp -d -p .)
  timeout 8 google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$profile" \
    --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP blog.example.com 127.0.0.1, MAP evil.example 127.0.0.1" \
    --ignore-certificate-errors-spki-list="$SPKI" \
    "https://app.example.com:9443/login?then=$1" >/dev/null 2>&1
  rm -rf "$profile"
}

scenario() {
  local defence=$1; shift
  : > server.log
  ./bank -defence "$defence" >> server.log 2>&1 &
  local pid=$!
  sleep 0.5
  for then in "$@"; do
    echo "== defence=$defence, then=$then"
    chrome "$then"
    grep -v 'defence=' server.log; : > server.log
  done
  kill $pid; wait $pid 2>/dev/null
}

scenario none      self evil-form evil-json
scenario default   evil-form
scenario lax       self evil-form blog-form evil-get
scenario token     self evil-form blog-form
scenario fetchmeta self evil-form blog-form
scenario cop       self evil-form blog-form evil-json evil-get
```

Output (Google Chrome 148.0.7778.178, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output):

```text
== defence=none, then=self
[bank] POST /transfer     site="same-origin" mode="navigate" origin="https://app.example.com:9443" cookie=yes
[bank]      -> 200 moved 10 from asha to ravi, asha now has 990
== defence=none, then=evil-form
[bank] POST /transfer     site="cross-site" mode="navigate" origin="https://evil.example:9443"    cookie=yes
[bank]      -> 200 moved 100 from asha to mallory, asha now has 890
== defence=none, then=evil-json
[bank] POST /api/transfer site="cross-site" mode="navigate" origin="https://evil.example:9443"    cookie=yes
[bank]      -> 200 moved 100 from asha to mallory, asha now has 790
== defence=default, then=evil-form
[bank] POST /transfer     site="cross-site" mode="navigate" origin="https://evil.example:9443"    cookie=yes
[bank]      -> 200 moved 100 from asha to mallory, asha now has 900
== defence=lax, then=self
[bank] POST /transfer     site="same-origin" mode="navigate" origin="https://app.example.com:9443" cookie=yes
[bank]      -> 200 moved 10 from asha to ravi, asha now has 990
== defence=lax, then=evil-form
[bank] POST /transfer     site="cross-site" mode="navigate" origin="https://evil.example:9443"    cookie=no
[bank]      -> 401 not logged in
== defence=lax, then=blog-form
[bank] POST /transfer     site="same-site" mode="navigate" origin="https://blog.example.com:9443" cookie=yes
[bank]      -> 200 moved 100 from asha to mallory, asha now has 890
== defence=lax, then=evil-get
[bank] GET  /transfer     site="cross-site" mode="navigate" origin=""                             cookie=yes
[bank]      -> 200 moved 100 from asha to mallory, asha now has 790
== defence=token, then=self
[bank] POST /transfer     site="same-origin" mode="navigate" origin="https://app.example.com:9443" cookie=yes
[bank]      -> 200 moved 10 from asha to ravi, asha now has 990
== defence=token, then=evil-form
[bank] POST /transfer     site="cross-site" mode="navigate" origin="https://evil.example:9443"    cookie=yes
[bank]      -> 403 csrf token missing or wrong
== defence=token, then=blog-form
[bank] POST /transfer     site="same-site" mode="navigate" origin="https://blog.example.com:9443" cookie=yes
[bank]      -> 403 csrf token missing or wrong
== defence=fetchmeta, then=self
[bank] POST /transfer     site="same-origin" mode="navigate" origin="https://app.example.com:9443" cookie=yes
[bank]      -> 200 moved 10 from asha to ravi, asha now has 990
== defence=fetchmeta, then=evil-form
[bank] POST /transfer     site="cross-site" mode="navigate" origin="https://evil.example:9443"    cookie=yes
[bank]      -> 403 Sec-Fetch-Site is cross-site
== defence=fetchmeta, then=blog-form
[bank] POST /transfer     site="same-site" mode="navigate" origin="https://blog.example.com:9443" cookie=yes
[bank]      -> 403 Sec-Fetch-Site is same-site
== defence=cop, then=self
[bank] POST /transfer     site="same-origin" mode="navigate" origin="https://app.example.com:9443" cookie=yes
[bank]      -> 200 moved 10 from asha to ravi, asha now has 990
== defence=cop, then=evil-form
[bank] POST /transfer     site="cross-site" mode="navigate" origin="https://evil.example:9443"    cookie=yes
[bank]      -> 403 cross-origin request detected from Sec-Fetch-Site header
== defence=cop, then=blog-form
[bank] POST /transfer     site="same-site" mode="navigate" origin="https://blog.example.com:9443" cookie=yes
[bank]      -> 403 cross-origin request detected from Sec-Fetch-Site header
== defence=cop, then=evil-json
[bank] POST /api/transfer site="cross-site" mode="navigate" origin="https://evil.example:9443"    cookie=yes
[bank]      -> 403 cross-origin request detected from Sec-Fetch-Site header
== defence=cop, then=evil-get
[bank] GET  /transfer     site="cross-site" mode="navigate" origin=""                             cookie=yes
[bank]      -> 200 moved 100 from asha to mallory, asha now has 890
```

### Reading the output

**No defence (`none`).** Every attack moved money. The cross-site form and the `text/plain` "JSON" form both arrived with `site="cross-site"`, `origin="https://evil.example:9443"` and `cookie=yes`. The server had every piece of information it needed to refuse, and did not look.

**No `SameSite` attribute (`default`).** The cross-site form still succeeded, with the cookie attached. This is Chrome's Lax-allowing-unsafe window from [[03 - Cookies in Depth]]: a cookie without an explicit `SameSite` is sent on top-level cross-site `POST`s for two minutes after it is set, and the attack ran seconds after login. Two minutes later the same attack would fail. Never rely on the default.

**`SameSite=Lax` (`lax`).**
- The cross-site form arrived with `cookie=no` and was rejected as not logged in. `Lax` did its job.
- The same form from `blog.example.com` succeeded: `site="same-site"`, `cookie=yes`. A sibling subdomain is inside the `SameSite` boundary.
- The cross-site `GET /transfer` succeeded: a top-level `GET` navigation carries `Lax` cookies by design. Note `origin=""`: browsers do not send `Origin` on such navigations, so an `Origin` check would not have caught it either. The only fix is to never change state on `GET`.

**Synchronizer token (`token`).** Both the cross-site and the same-site form were rejected (`csrf token missing or wrong`), and the bank's own form worked. The cookie was attached every time (`SameSite=None`), and it did not matter: the attacker could not read the token from either site.

**Fetch Metadata (`fetchmeta`).** The cross-site form was rejected (`Sec-Fetch-Site is cross-site`), and so was the sibling (`Sec-Fetch-Site is same-site`), because this policy accepts only `same-origin` (and `none`). A policy that also accepted `same-site` would have let the blog through.

**Go's `CrossOriginProtection` (`cop`).** The cross-site form, the sibling's form and the `text/plain` JSON form were all rejected ("cross-origin request detected from Sec-Fetch-Site header"). The cross-site `GET /transfer` still succeeded, exactly as documented: "The GET, HEAD, and OPTIONS methods are safe methods and are always allowed." Every header-based defence assumes that safe methods are actually safe.

| Defence | Cross-site form | Sibling form | `text/plain` JSON | Cross-site `GET` with side effect |
|---|---|---|---|---|
| None | Succeeded | (not run) | Succeeded | (not run) |
| No `SameSite` attribute | Succeeded (within 2 minutes of login) | | | |
| `SameSite=Lax` | **Blocked** | Succeeded | | Succeeded |
| Synchronizer token | **Blocked** | **Blocked** | | |
| `Sec-Fetch-Site: same-origin` only | **Blocked** | **Blocked** | | |
| `http.CrossOriginProtection` | **Blocked** | **Blocked** | **Blocked** | Succeeded |

## Choosing defences

1. **Never change state on `GET`, `HEAD` or `OPTIONS`.** Every defence above assumes it, and the last column shows what happens when that assumption breaks.
2. **Set `SameSite=Lax` (or `Strict`) explicitly** on session cookies. It stops most cross-site attacks for free.
3. **Add one request-level defence** on every state-changing endpoint: synchronizer tokens for server-rendered apps (your framework's built-in implementation if it has one, as OWASP advises), or a Fetch Metadata check with an `Origin` fallback (in Go, `http.CrossOriginProtection`), or both.
4. **Protect the login form and OAuth callbacks** too (login CSRF, below).
5. **Keep user content off your registrable domain**, so that no "same-site" page is attacker-controlled.
6. **Remember cross-site scripting (XSS) defeats all of it.** OWASP: "Cross-Site Scripting (XSS) can defeat all CSRF mitigation techniques!" Script running on your origin can read tokens and sends `same-origin` requests ([[07 - XSS, Clickjacking and CSP]]).

## OAuth's `state` is CSRF protection

In the authorization code flow, the browser comes back to the client's redirect URI with `?code=…&state=…` ([[03 - Authorization Code Flow with PKCE]]). Without a check, Mallory can start a flow with her own account, stop before the redirect, and send Asha a link to `https://app.example.com/callback?code=<Mallory's code>`. Asha's browser completes the login and she is now signed in to the app as Mallory: login CSRF through OAuth. The client prevents it by generating an unguessable `state`, binding it to the user's browser (a cookie or server-side session) before redirecting, and rejecting callbacks whose `state` does not match. PKCE (Proof Key for Code Exchange) helps here too. RFC 9700 notes that "the same protection is provided by PKCE or the OpenID Connect nonce value", that PKCE "provides robust protection against CSRF attacks even in the presence of an attacker that can read the authorization response", and that clients "MUST ensure that the authorization server supports PKCE before using PKCE for CSRF protection" ([RFC 9700 §4.7.1](https://www.rfc-editor.org/rfc/rfc9700#section-4.7.1)).

## How it looks in Ory

### Kratos (v26.2.0)

Kratos protects its browser self-service flows (login, registration, settings, recovery, verification) with the synchronizer-token pattern, using Ory's fork of the `nosurf` library (`github.com/ory/nosurf` v1.2.7):

- When Kratos creates a browser flow, it sets an `HttpOnly` anti-CSRF cookie named `csrf_token_<SHA-256 of the public base URL>` (`CSRFCookieName` in `x/nosurfx/nosurf.go`) with a one-year `Max-Age` (`nosurf.MaxAge`), and puts the matching token in the flow's UI as a hidden `csrf_token` field.
- On submission, browser flows must carry that `csrf_token` (form field or `X-CSRF-Token` header) together with the cookie, or Kratos rejects them (`EnsureCSRF` in `selfservice/flow/request.go`). The error tells you which part was missing: no cookies at all, the CSRF cookie missing, the token not sent, or a mismatch (`CSRFErrorReason`).
- **API flows** (for native apps) skip the token check, but are refused if the request carries an `Origin` header or any cookie other than Cloudflare's (`ErrOriginHeaderNeedsBrowserFlow`, `ErrCookieHeaderNeedsBrowserFlow` in the same function). Browsers always send `Origin` on cross-origin `POST`s, and the session cookie would be present, so a browser cannot be tricked into using the token-less API flow.
- The anti-CSRF cookie follows `cookies.same_site` (default `Lax`), but is forced to `Lax` when cookies are not `Secure` (dev mode), and follows `cookies.domain` (`NosurfBaseCookieHandler`).

What this means for your own login UI:

> [!danger] A custom UI must forward cookies both ways
> Kratos's server-rendered UIs fetch the flow from Kratos on the server side. The UI server must forward the browser's `Cookie` header to Kratos when fetching the flow, and forward Kratos's `Set-Cookie` back to the browser, and it must render the hidden `csrf_token` field from the flow. If any of these is missing, every submission fails with a CSRF error, and the tempting "fix" (switching the UI to API flows) removes the protection. The reference UI does this for you ([[Lab 07 - Kratos End to End]]).

> [!warning] Trap: CSRF failures can write session cookies to Kratos's logs
> Kratos's `nosurf` failure handler logs a warning that includes the request's cookies through a plain log field (`WithField("received_cookies", r.Cookies())` in `CSRFFailureHandler`, `x/nosurfx/nosurf.go`). Kratos's logger redacts `Cookie` headers only when they are logged as headers or through its "sensitive field" helper, so this field is not redacted. The test below, against Kratos built from the v26.2.0 tag, confirms it with default log settings: an unsafe request without a CSRF token to a path that `nosurf` guards writes the full cookie value to the warning log. A browser login flow submitted with a wrong token was rejected (403 `security_csrf_violation`) without logging the cookie. Anyone who can read Kratos's logs can therefore collect replayable session cookies whenever a logged-in browser sends such a request (a broken custom UI, a scanner, or a sibling subdomain posting to Kratos). Treat Kratos logs as sensitive, ship them to a store with restricted access, and filter the `received_cookies` field in your log pipeline.

`kratos.yml` (in-memory database, dev mode, JSON logs at warning level):

```yaml
dsn: memory
serve:
  public:
    base_url: http://127.0.0.1:9410/
    host: 127.0.0.1
    port: 9410
  admin:
    host: 127.0.0.1
    port: 9411
identity:
  default_schema_id: default
  schemas:
    - id: default
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: http://127.0.0.1:9412/
  flows:
    login:
      ui_url: http://127.0.0.1:9412/login
  methods:
    password:
      enabled: true
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log:
  level: warning
  format: json
```

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
$KRATOS serve --dev -c kratos.yml > kratos.log 2>&1 &
PID=$!
for i in $(seq 1 40); do curl -sf http://127.0.0.1:9410/health/ready >/dev/null && break; sleep 0.5; done
JAR=$(mktemp -p .)
echo "== 1. Browser login flow, submitted with a wrong csrf_token"
FLOW=$(curl -s -c "$JAR" -H 'Accept: application/json' http://127.0.0.1:9410/self-service/login/browser | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
curl -s -b "$JAR" -b 'ory_kratos_session=PRETEND-SESSION-COOKIE-VALUE' -H 'Accept: application/json' \
  -d "method=password&identifier=asha@example.com&password=x&csrf_token=wrong" \
  "http://127.0.0.1:9410/self-service/login?flow=$FLOW" | python3 -c 'import sys,json; e=json.load(sys.stdin)["error"]; print(e["code"], e["id"], "-", e["reason"][:90])'
echo "== 2. POST to a path guarded by nosurf, with cookies but no token"
curl -s -o /dev/null -w '%{http_code}\n' -b 'ory_kratos_session=PRETEND-SESSION-COOKIE-VALUE' -X POST http://127.0.0.1:9410/does-not-exist
sleep 0.5
echo "== kratos.log lines mentioning the pretend cookie value"
grep -c 'PRETEND-SESSION-COOKIE-VALUE' kratos.log
grep 'PRETEND-SESSION-COOKIE-VALUE' kratos.log | python3 -c '
import sys,json
for line in sys.stdin:
    d=json.loads(line)
    print({k:d.get(k) for k in ("level","msg","received_cookies") if k in d})'
kill $PID; wait $PID 2>/dev/null; rm -f "$JAR"
```

Output (Kratos built from the v26.2.0 tag with `go build -tags sqlite`, captured 2026-11-29):

```text
== 1. Browser login flow, submitted with a wrong csrf_token
403 security_csrf_violation - Please retry the flow and optionally clear your cookies. The request was rejected to prote
== 2. POST to a path guarded by nosurf, with cookies but no token
403
== kratos.log lines mentioning the pretend cookie value
1
{'level': 'warning', 'msg': 'A request failed due to a missing or invalid csrf_token value', 'received_cookies': [{'Name': 'ory_kratos_session', 'Value': 'PRETEND-SESSION-COOKIE-VALUE', 'Quoted': False, 'Path': '', 'Domain': '', 'Expires': '0001-01-01T00:00:00Z', 'RawExpires': '', 'MaxAge': 0, 'Secure': False, 'HttpOnly': False, 'SameSite': 0, 'Partitioned': False, 'Raw': '', 'Unparsed': None}]}
```

### Hydra (v26.2.0)

Hydra's login, consent and device flows each set a short-lived CSRF cookie (`ory_hydra_login_csrf_<client suffix>`, `ory_hydra_consent_csrf_<client suffix>`, `ory_hydra_device_csrf`; [[03 - Cookies in Depth]]) and check it when the browser returns from your login or consent UI with the challenge. This binds the flow to the browser that started it, which prevents an attacker from completing someone else's login or consent flow. Your login and consent UI is your application, so its own forms need their own CSRF protection: a forged "accept consent" `POST` to your consent UI would grant Mallory's client access to Asha's data ([[Lab 09 - Kratos as Hydra's Login and Consent Provider]]).

## In the homelab

Grafana, Airflow and the other tools each implement their own CSRF protection today. Two homelab facts from earlier chapters matter here. First, every name under `sanskararora.in` is one site, so the public main site is "same-site" with every LAN tool: `SameSite` and a `same-site`-tolerant Fetch Metadata policy will not separate them, and only tokens or `same-origin`-only checks will. Second, once the capstone puts Kratos in front of everything, Kratos's self-service forms become the most valuable forms in the homelab (password changes, adding a second factor, recovery), and their CSRF protection depends on the UI forwarding cookies correctly, so test it.

## Failure modes

| Symptom | Likely cause |
|---|---|
| An action happens when a user visits another site | No request-level defence and `SameSite=None` or no attribute; or a state-changing `GET` |
| Attacks succeed only right after login | Chrome's two-minute Lax-allowing-unsafe window for cookies without an explicit `SameSite` |
| Attacks succeed from a subdomain but not from other sites | Relying on `SameSite` or on a Fetch Metadata policy that accepts `same-site` |
| Legitimate submissions fail with CSRF errors behind a proxy | The app computes its own origin from the internal `Host`; configure the public origin |
| Kratos self-service forms always fail with a CSRF error | The UI does not forward the `Cookie` or `Set-Cookie` headers, renders no `csrf_token` field, or mixes hostnames (`localhost` versus `127.0.0.1`) so the CSRF cookie is never sent |
| A "JSON-only" endpoint is exploited | The server parses bodies without enforcing `Content-Type: application/json` |
| Users can be logged into the attacker's account | No CSRF protection on the login form, or no `state` check on the OAuth callback |

## Debugging

- **Log what the browser told you.** For every state-changing request, log `Origin`, `Sec-Fetch-Site`, `Sec-Fetch-Mode` and whether the session cookie arrived, as the demo does. Most CSRF bugs are visible in those four fields.
- **Reproduce from a different site**, not with curl. curl sends no cookies, no `Origin` and no Fetch Metadata unless you add them, so it tests nothing about the browser. A ten-line HTML page on another hostname (or Chrome's `--host-resolver-rules`) is the right tool.
- **Test from a sibling subdomain** as well as a different site.
- **Test 2 minutes after login**, not immediately, to avoid false negatives and positives from the Lax-allowing-unsafe window.
- **For Kratos CSRF errors**, read the error id and reason in the response: they say whether the cookie or the token was missing. Then check in DevTools that the `csrf_token_…` cookie was set on the right host and sent with the submission.

## When to use which defence

| Application | Defences |
|---|---|
| Server-rendered app with server-side sessions | Framework synchronizer tokens, `SameSite=Lax`, no state changes on `GET` |
| Go service with cookie authentication | `http.CrossOriginProtection` (plus `AddTrustedOrigin` for any other front-end), `SameSite=Lax`, no state changes on `GET`; tokens as well if you must support browsers without Fetch Metadata |
| Stateless app with cookie authentication | Signed double-submit cookie bound to the session, `SameSite=Lax` |
| API authenticated with `Authorization: Bearer` only | Not exposed to CSRF, because the browser does not attach bearer tokens automatically. Keep it that way: never accept the same token from a cookie |
| OAuth client | `state` bound to the browser, plus PKCE |
| Login forms | Tokens (a pre-session), or `Origin` and Fetch Metadata checks |

## Key takeaways

- CSRF works because browsers attach cookies to requests whatever page caused them, and the same-origin policy does not stop sending. The attacker needs the action, not the response.
- Variants: cross-site form posts, side-effect `GET`s, `text/plain` forms against lenient JSON endpoints, login CSRF, logout CSRF, and attacks from your own subdomains.
- Synchronizer tokens and signed double-submit cookies stop cross-site and same-site attackers. Naive double-submit is defeated by cookie tossing.
- `SameSite=Lax` stops cross-site `POST`s but not sibling subdomains, not side-effect `GET`s, and not cookies without an explicit attribute in their first two minutes.
- `Origin` and `Sec-Fetch-Site` checks, packaged in Go as `http.CrossOriginProtection`, block cross-origin unsafe requests cheaply. Accept only `same-origin` if siblings are untrusted.
- Never change state on safe methods, and remember that XSS defeats every CSRF defence.
- OAuth's `state` (and PKCE) prevents login CSRF through the callback.
- Kratos uses synchronizer tokens for browser flows and refuses API flows that look like browsers. A custom UI must forward cookies and render the `csrf_token` field.

## Common misconceptions

- **"CORS prevents CSRF."** CORS governs reading. CSRF needs no reading.
- **"`SameSite=Lax` is the default now, so CSRF is solved."** Not for siblings, not for side-effect `GET`s, not in every browser, and not for the first two minutes of a cookie without the attribute.
- **"Our API only accepts JSON, so forms cannot attack it."** Only if the server rejects every other `Content-Type`.
- **"The login form does not need CSRF protection; the user isn't logged in yet."** Login CSRF logs the user in as the attacker.
- **"A random value in a cookie and a form field is a CSRF token."** Without signing and session binding, a sibling subdomain can plant both.
- **"Checking the `Referer` contains our domain is enough."** `https://app.example.com.evil.example/` contains it too. Compare full origins.

## Self-check questions

1. Why does the attacker in a CSRF attack not need to read any response?
2. In the demo, the cross-site form was blocked under `lax` but the same form from `blog.example.com` succeeded. Why, and which two defences in the demo stopped both?
3. Why did `http.CrossOriginProtection` let the cross-site `GET /transfer` through, and what is the correct fix?
4. Explain how a `text/plain` form can attack a JSON endpoint, and what the server must do to prevent it.
5. What is login CSRF, and how does OAuth's `state` parameter prevent its OAuth variant?
6. A Kratos custom UI shows "the request was rejected to protect you from Cross-Site-Request-Forgery" on every submission. Name three things to check.

> [!success]- Answers
> 1. Because the harm is the side effect of the request: the transfer or setting change happens on the server when the request arrives with the victim's cookie. The response is irrelevant to the attacker.
> 2. `blog.example.com` is the same site as `app.example.com`, so `SameSite=Lax` cookies are sent with its requests. The synchronizer token (the sibling cannot read the token) and the Fetch Metadata policy that accepts only `same-origin` stopped both (Go's `CrossOriginProtection` did too).
> 3. It treats `GET`, `HEAD` and `OPTIONS` as safe and always allows them, as documented. The fix is not to perform state changes on `GET`: make the transfer `POST`-only.
> 4. A form with `enctype="text/plain"` sends `name=value` unencoded, so a field name like `{"to":"mallory","amount":100,"x":"` and value `"}` produce a body that parses as JSON. It is a simple request, so no preflight occurs. The server must require `Content-Type: application/json` (which forces a preflight that CORS will refuse) and reject other types, and should still have a request-level CSRF defence.
> 5. Login CSRF logs the victim in to the attacker's account, so the victim's subsequent actions and data go into an account the attacker controls. In OAuth, the attacker sends the victim to the callback with the attacker's authorization code. The client's `state`, generated and bound to the victim's browser before the redirect, will not match, so the callback is rejected.
> 6. That the UI forwards the browser's `Cookie` header to Kratos when fetching the flow and returns Kratos's `Set-Cookie` to the browser; that the rendered form includes the hidden `csrf_token` value from the flow; and that the browser uses one consistent hostname for both the UI and Kratos (so the `csrf_token_…` cookie is set and sent). Also check that the cookie is not rejected for being `Secure` over plain HTTP.

## Exercises

1. Add a signed double-submit defence to the demo (an HMAC over the session ID and a random value, in a `__Host-` cookie and a form field). Then add a `toss` attacker page on `blog.example.com` that plants a cookie and a matching form value. Show that a naive double-submit falls to it and the signed version does not.
2. Make `GET /transfer` return 405 and rerun the `lax` and `cop` scenarios. Confirm that every attack is now blocked by at least one layer.
3. Add `AddTrustedOrigin("https://blog.example.com:9443")` to the `cop` defence, rerun `blog-form`, and explain when trusting another origin like this is appropriate.
4. In [[Lab 07 - Kratos End to End]], open the login flow in DevTools, find the `csrf_token_…` cookie and the hidden `csrf_token` field, then remove the field with DevTools before submitting. Record the exact error Kratos returns.

## What changed in your mental model?

Before: CSRF is an old problem that `SameSite` cookies and CORS have solved. After: CSRF is a direct consequence of two browser rules that have not changed, namely automatic cookies and unrestricted sending. `SameSite` narrows it but leaves sibling subdomains, side-effect `GET`s and default-attribute cookies exposed. The robust defences prove the request came from your own page, with a secret only your pages have, or with the browser's own statement of where the request came from. Login forms and OAuth callbacks need the same care.

## Can you explain this to a teammate?

A teammate says "we set `SameSite=Lax` on the session cookie, so we can drop the CSRF tokens". Using the `lax` block of the demo output, explain in two minutes which two attacks still worked and why, and what you would keep or add.

## Red-team this design

> An internal admin console at `admin.example.com` uses a session cookie with `SameSite=Lax`, scoped with `Domain=example.com` so it also works on `reports.example.com`. It has no CSRF tokens because "SameSite handles it". Deleting a user is `GET /users/delete?id=…` so it can be a link in emails. The API accepts JSON but parses any request body as JSON regardless of `Content-Type`. Marketing runs a WordPress site at `www.example.com`. The login form has no CSRF protection. The console's SSO callback does not check `state`.

What can go wrong?

> [!success]- Discussion
> - **`GET /users/delete`:** any page can trigger it with a link or a top-level navigation, and `Lax` sends the cookie on those. Emails can link to a confirmation page, which then `POST`s with a token.
> - **Same-site WordPress:** a compromised plugin or stored XSS on `www.example.com` can post forms to the console with the session cookie attached, and with `Domain=example.com` it can also read or toss the cookie. Use host-only cookies, tokens, and a `same-origin`-only Fetch Metadata check.
> - **Lenient JSON parsing:** cross-site `text/plain` forms reach the JSON API without a preflight. Enforce `Content-Type: application/json`.
> - **No login CSRF protection:** an attacker can log an admin into an attacker-controlled account, capturing whatever the admin then does or enters.
> - **No `state` check on the SSO callback:** an attacker can inject their own authorization code and log the admin in as the attacker, through OAuth.
> - **No request-level defence at all:** any future change to cookie attributes, or a browser without `SameSite` enforcement, makes every endpoint exposed. Add tokens or `http.CrossOriginProtection`.

## Common interview and system-design question

*"How would you protect a web application against CSRF?"* A strong answer explains the root cause (automatic cookies plus unrestricted sending), then layers: no state changes on safe methods; `SameSite=Lax` or `Strict` set explicitly on session cookies; a request-level defence on every unsafe request (framework synchronizer tokens, or Fetch Metadata with an `Origin` fallback); protection on the login form and OAuth `state` and PKCE on callbacks; and keeping untrusted content off the registrable domain. Strong candidates explain why CORS is irrelevant, why `SameSite` alone is insufficient (siblings, `GET`s, defaults), why naive double-submit is weak, and that bearer-token APIs are not exposed as long as tokens never come from cookies.

## What to build next

Do [[Lab 02 - Break and Fix CSRF]], the hands-on companion to this chapter: it climbs a ladder of defences against its own account-settings app, adds cookie tossing and login CSRF, and then attacks Kratos's login flow. Then read [[07 - XSS, Clickjacking and CSP]]: the one attack class that walks through every defence in this chapter.

**Next:** [[07 - XSS, Clickjacking and CSP]]
