#iam-ory #web-security #kratos

# Cookies in depth

> [!abstract] What you will learn
> - What a cookie is at the protocol level, which specification defines it today, and what the browser does when it stores and sends one.
> - Every attribute: `Domain`, `Path`, `Secure`, `HttpOnly`, `SameSite`, `Expires` and `Max-Age`, and `Partitioned`, with what each one protects and what it does not.
> - How `SameSite=Strict`, `Lax` and `None` behave on links, form posts, images and iframes, including the browser's default and its two-minute exception, shown in a real browser.
> - How a sibling subdomain can plant or overwrite your cookies ("cookie tossing"), and how the `__Host-` prefix stops it.
> - What the browser silently refuses to store, and the size and count limits that break logins in production.
> - Exactly which cookies Kratos and Hydra set, with which attributes, and how to configure them.

## The problem

A login is only as good as the cookie that remembers it. After the user proves who they are, the server hands the browser a session identifier in a cookie, and from then on the browser attaches that cookie to requests on its own. Who the browser attaches it to, over which connections, on which kinds of requests, and whether page scripts or other subdomains can read or replace it, is decided entirely by the cookie's attributes and the browser's rules.

Most of those rules default to the permissive choice, for compatibility with the web of the 1990s. A cookie set without care can travel over plain HTTP, be read by any injected script, ride along on another site's form post, reach every subdomain, or be quietly replaced by a page on a sibling subdomain. This chapter goes through every attribute, shows each behaviour in a real browser, and ends with the settings to use for a session cookie and exactly what Ory sets.

## What a cookie is

A server sets a cookie with a `Set-Cookie` response header. The browser stores it, and on later requests to matching URLs it sends the stored name-value pairs back in a single `Cookie` request header (an illustrative exchange, not captured):

```http
HTTP/1.1 303 See Other
Location: /dashboard
Set-Cookie: __Host-sid=V2hhdCBhIG5pY2UgZGF5; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400
```

```http
GET /dashboard HTTP/1.1
Host: app.example.com
Cookie: __Host-sid=V2hhdCBhIG5pY2UgZGF5
```

Two properties of this exchange drive everything that follows:

- **The browser decides, the server does not.** The `Cookie` header carries only names and values. The server never learns which domain, path or flags a cookie was stored with, or which site set it. If two cookies with the same name match, it receives both and usually cannot tell which is which.
- **Cookies are attached automatically.** The browser adds matching cookies to every request it sends, whichever page caused the request, subject only to the cookie's attributes. This is what makes cookies convenient for sessions, and it is the root of cross-site request forgery (CSRF, [[06 - CSRF]]).

### Which specification

Cookies were standardised in [RFC 6265](https://www.rfc-editor.org/rfc/rfc6265) (2011). Browsers have since added `SameSite`, name prefixes, stricter `Secure` handling and default `SameSite` behaviour, all specified in its revision, **draft-ietf-httpbis-rfc6265bis**. At the time of writing the current version is [draft-ietf-httpbis-rfc6265bis-22](https://datatracker.ietf.org/doc/draft-ietf-httpbis-rfc6265bis/) (December 2025), which the IETF (Internet Engineering Task Force) has approved and which is waiting in the RFC Editor's queue for publication (status checked on the IETF Datatracker, 2026-11-29). It is still formally a draft, but it describes what current browsers do much better than RFC 6265, so this chapter cites it as "6265bis". Section numbers refer to draft 22.

> [!question] Verify against current documentation
> When 6265bis is published as an RFC, its section numbers may change. Browser behaviour quoted here was observed in Google Chrome 148. Firefox and Safari differ in places, especially for default `SameSite` behaviour and third-party cookies.

## The attributes

### `Domain`: which hosts receive the cookie

If `Domain` is omitted, the cookie is **host-only**: "If the server omits the Domain attribute, the user agent will return the cookie only to the origin server" ([6265bis §4.1.2.3](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.3)). A cookie set by `app.example.com` without `Domain` goes back to `app.example.com` and nowhere else.

If `Domain=example.com` is set, the cookie goes to `example.com` and every subdomain at any depth: `app.example.com`, `auth.example.com`, `www.corp.example.com`. Setting `Domain` never narrows a cookie. It always widens it compared with host-only. A host can set `Domain` only to itself or a parent domain, never to a sibling (`app.example.com` cannot set `Domain=auth.example.com`) and never to a public suffix such as `com` or `co.in` (browsers reject those using the Public Suffix List from [[02 - Origins, Sites and the Same-Origin Policy]]).

> [!tip] Omit `Domain` unless you need it
> Host-only is the narrowest scope a cookie can have. Add `Domain` only when several subdomains must share the cookie, as in a shared session across `app.example.com` and `auth.example.com`, and remember that it then reaches every subdomain, including ones you have forgotten.

### `Path`: a convenience, not a boundary

`Path=/admin` makes the browser send the cookie only to `/admin` and paths below it (`/admin/users`), but not to `/administrator`. If `Path` is omitted, the default is the "directory" of the URL that set the cookie, which surprises people: a cookie set by a response to `/auth/login` without `Path` is scoped to `/auth`.

6265bis is explicit that `Path` is not a security mechanism: it "cannot be relied upon for security" ([§4.1.2.4](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.4)). Any page on the host can set a cookie for any path, and pages on the same origin can script each other ([§8.6](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-8.6)): "servers SHOULD NOT both run mutually distrusting services on different paths of the same host and use cookies to store security-sensitive information". Set `Path=/` on session cookies.

### `Secure`: HTTPS only

A `Secure` cookie is sent "only if the request is transmitted over a secure channel" ([§4.1.2.5](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.5)). 6265bis also closes two old holes in the storage algorithm ([§5.7](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.7)):

- A cookie with `Secure` set from a non-secure connection is ignored (step 13). Plain-HTTP pages cannot create `Secure` cookies.
- A non-secure connection cannot overwrite an existing `Secure` cookie with the same name and an overlapping domain and path (step 16), which blocks a network attacker from replacing your session cookie through a plain-HTTP request.

"Secure" is defined by the browser. In practice that means `https`, and also `localhost`: the draft notes that "most user agents consider … 'localhost' to be trusted host". That is why local development over `http://localhost` can use `Secure` cookies.

A non-`Secure` cookie, by contrast, is sent over both HTTP and HTTPS. Without `Secure`, a single plain-HTTP request (typed URL, old link, stripped redirect: see HSTS in [[01 - HTTP for Identity Engineers]]) exposes the session.

### `HttpOnly`: hidden from scripts, not from requests

`HttpOnly` makes the browser "omit the cookie when providing access to cookies via non-HTTP APIs" ([§4.1.2.6](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.6)): `document.cookie` and the Cookie Store API cannot read or set it.

It prevents one specific thing: an injected script (cross-site scripting, XSS) **stealing** the session ID to use elsewhere. It does not stop that script from **using** the session. Requests the script makes from the victim's page still carry the cookie automatically. [[07 - XSS, Clickjacking and CSP]] demonstrates this. `HttpOnly` is worth setting on every session cookie, but it is damage limitation, not XSS protection.

### `Expires` and `Max-Age`: session or persistent

- `Max-Age=N` is a lifetime in seconds from now. `Max-Age=0` (or negative) deletes the cookie.
- `Expires=<date>` is an absolute date, interpreted by the client's clock.
- With both, "the Max-Age attribute has precedence and controls the expiration date" ([§4.1.2.2](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.2)).
- With neither, the cookie is a **session cookie**, kept until "the current session is over (as defined by the user agent)". Browsers with "continue where you left off" may restore session cookies after a restart, so do not rely on a session cookie disappearing when the window closes.

A **persistent cookie** (one with `Max-Age` or `Expires`) survives browser restarts. NIST's (the US National Institute of Standards and Technology) session guidance says session secrets SHOULD NOT be persistent ([[10 - SSO Concepts]] and [[04 - Sessions in Depth]] cover the trade-off), and Kratos makes its session cookie persistent by default (below).

The cookie's expiry is not the session's expiry. A server must enforce its own idle and absolute timeouts, because a client can keep sending a cookie as long as it likes ([[04 - Sessions in Depth]]).

### `SameSite`: cross-site requests

`SameSite` controls whether the cookie is attached to **cross-site** requests, using the site definition from [[02 - Origins, Sites and the Same-Origin Policy]] (scheme plus registrable domain). It has three values:

| Value | Sent on same-site requests | Sent on cross-site requests |
|---|---|---|
| `Strict` | Yes | Never, not even when the user follows a link from another site |
| `Lax` | Yes | Only on top-level navigations with a safe method (a `GET` link or redirect that changes the address bar); not on cross-site `POST`, images, iframes or `fetch` |
| `None` | Yes | Always (requires `Secure`) |

The rule for `Lax` comes from the retrieval algorithm ([§5.8.3](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.8.3)): on a cross-site request, a non-`None` cookie is excluded unless the request is an HTTP request, the cookie is `Lax` or `Default`, the method is safe, and the request navigates a top-level browsing context. A `SameSite=None` cookie without `Secure` is ignored entirely ([§5.7](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.7), step 19).

**Default behaviour.** If a cookie has no `SameSite` attribute, 6265bis gives it the same-site flag `"Default"`, and the retrieval rule above treats `Default` like `Lax`. That is "Lax by default". The draft also allows a compatibility mode, **Lax-allowing-unsafe**: for cookies without an explicit `SameSite`, browsers MAY also send them on top-level cross-site requests with unsafe methods such as `POST`, but "SHOULD restrict the enforcement to cookies which were created recently. Deployment experience has shown a cookie age of 2 minutes or less to be a reasonable limit" ([§5.6.7.2](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.6.7.2)). Chromium's source uses exactly two minutes (`kLaxAllowUnsafeMaxAge = base::Minutes(2)` in `net/cookies/cookie_constants.cc`, read 2026-11-29). The demo below shows it happening.

**What `Lax` does not do.** The draft itself warns that `Lax` "does not offer a robust defense against CSRF as a general category of attack" ([§5.6.7.1](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.6.7.1)): an attacker can still trigger top-level `GET` navigations, and any state change behind a `GET` is exposed. And because `SameSite` is about sites, **every subdomain of your registrable domain is same-site**: a page on `blog.example.com` posting to `app.example.com` gets even `Strict` cookies attached.

> [!info] Standard versus implementation
> Firefox and Safari have handled the missing-`SameSite` default differently from Chrome over the years. Never rely on the default: set `SameSite` explicitly on every cookie you create.

### `Partitioned`: one cookie jar per top-level site

`Partitioned` (from the proposal known as CHIPS, Cookies Having Independent Partitioned State) asks the browser to store a cookie set in a third-party context, for example in an `auth.example.com` iframe embedded on `partner.example.net`, in a separate jar keyed by the top-level site. The same iframe embedded on a different site gets a different jar. It requires `Secure`. It matters for embedded widgets and for browsers that block ordinary third-party cookies, and it is covered with the rest of the third-party cookie story in [[09 - Third-Party Cookies and Browser Privacy Changes]].

### Name prefixes: `__Secure-` and `__Host-`

Because the `Cookie` header carries no attributes, a server can never tell how a cookie was set. Name prefixes fix this in a backwards-compatible way: the browser refuses to store a cookie whose name starts with a prefix unless its attributes meet the prefix's rules ([§4.1.3](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.3), enforced in [§5.7](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.7) steps 20 and 21):

- **`__Secure-`**: the cookie must have `Secure` (so it was set over HTTPS).
- **`__Host-`**: the cookie must have `Secure`, must have `Path=/`, and must **not** have `Domain`. The draft explains: "This combination yields a cookie that hews as closely as a cookie can to treating the origin as a security boundary." It adds: "Ports are the only piece of the origin model that __Host- cookies continue to ignore."

A server that reads a cookie named `__Host-sid` therefore knows it was set over HTTPS by this exact host, for the whole host. No sibling subdomain and no plain-HTTP page could have set it. The storage algorithm matches the prefix case-insensitively, so `__host-sid` gets the same treatment, as the demo shows.

## Seeing every rule in a real browser

The program below serves many hostnames over HTTPS from one Go process, and plain HTTP from a second port. Headless Chrome is pointed at it with the book's real hostnames mapped to `127.0.0.1`. Each scene starts with a fresh browser profile, sets cookies, then makes requests from various pages and logs exactly which cookies arrive.

- **Scene 1:** host-only, domain and path-scoped cookies, and plain HTTP.
- **Scene 2:** `Strict`, `Lax`, `None` and no attribute, on cross-site links, form posts, images and iframes; a same-site post from a sibling; a post from the plain-HTTP version of a sibling; and the same cross-site post again after 125 seconds.
- **Scene 3:** a page on `blog.example.com` (Mallory's) tries to plant and overwrite cookies used by `app.example.com`.
- **Scene 4:** fifteen cookies, most of them breaking a rule, plus a browser restart, plus cookies set over plain HTTP and on `localhost`.
- **Scene 5:** one host sets 200 cookies.

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
)

var logger = log.New(os.Stdout, "", 0)

const persist = "; Max-Age=3600"

var scenes = map[string]map[string][]string{
	"scope": {
		"app.example.com": {
			"sid=host-only; Path=/; Secure; HttpOnly; SameSite=Lax" + persist,
			"shared=domain-wide; Domain=example.com; Path=/; Secure; HttpOnly; SameSite=Lax" + persist,
			"admin=path-scoped; Path=/admin; Secure; HttpOnly; SameSite=Lax" + persist,
		},
	},
	"samesite": {
		"app.example.com": {
			"strict=1; SameSite=Strict; Path=/; Secure; HttpOnly" + persist,
			"lax=1; SameSite=Lax; Path=/; Secure; HttpOnly" + persist,
			"none=1; SameSite=None; Path=/; Secure; HttpOnly" + persist,
			"unset=1; Path=/; Secure; HttpOnly" + persist,
		},
	},
	"toss": {
		"app.example.com": {
			"sid=asha-real; Path=/; Secure; HttpOnly; SameSite=Lax" + persist,
			"shared=asha-real; Domain=example.com; Path=/; Secure; HttpOnly; SameSite=Lax" + persist,
			"__Host-sid=asha-real; Path=/; Secure; HttpOnly; SameSite=Lax" + persist,
		},
		"blog.example.com": {
			"sid=mallory; Domain=example.com; Path=/account; Secure; SameSite=Lax" + persist,
			"shared=mallory; Domain=example.com; Path=/; Secure; SameSite=Lax" + persist,
			"__Host-sid=mallory; Domain=example.com; Path=/; Secure; SameSite=Lax" + persist,
			"__Host-sid=mallory; Path=/; Secure; SameSite=Lax" + persist,
		},
	},
	"rules": {
		"app.example.com": {
			"__Host-a=1; Secure; Path=/; Domain=app.example.com" + persist,
			"__Host-b=1; Secure" + persist,
			"__Host-c=1; Secure; Path=/" + persist,
			"__Secure-d=1; Path=/" + persist,
			"__Secure-e=1; Secure; Path=/" + persist,
			"__host-f=1; Path=/" + persist,
			"none_without_secure=1; SameSite=None; Path=/" + persist,
			"sibling_domain=1; Domain=auth.example.com; Secure; Path=/" + persist,
			"public_suffix=1; Domain=com; Secure; Path=/" + persist,
			"maxage_wins=1; Secure; Path=/; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
			"maxage_zero=1; Secure; Path=/; Max-Age=0; Expires=Fri, 01 Jan 2100 00:00:00 GMT",
			"session_cookie=1; Secure; Path=/",
			"secure_pref=from-https; Secure; Path=/" + persist,
			"big4096=" + strings.Repeat("x", 4096-len("big4096")) + "; Secure; Path=/" + persist,
			"big4097=" + strings.Repeat("x", 4097-len("big4097")) + "; Secure; Path=/" + persist,
		},
	},
	"insecure": {
		"app.example.com": {
			"plain=1; Path=/" + persist,
			"secure_flag=1; Secure; Path=/" + persist,
			"secure_pref=from-http; Path=/" + persist,
		},
		"localhost": {"plain=1; Path=/" + persist, "secure_flag=1; Secure; Path=/" + persist},
	},
}

func hostname(r *http.Request) string {
	h, _, err := net.SplitHostPort(r.Host)
	if err != nil {
		return r.Host
	}
	return h
}

func scheme(r *http.Request) string {
	if r.TLS != nil {
		return "https"
	}
	return "http"
}

func shorten(header string) string {
	parts := strings.Split(header, "; ")
	for i, p := range parts {
		if name, value, ok := strings.Cut(p, "="); ok && len(value) > 20 {
			parts[i] = fmt.Sprintf("%s=<%d bytes>", name, len(value))
		}
	}
	return strings.Join(parts, "; ")
}

func handler(w http.ResponseWriter, r *http.Request) {
	host := hostname(r)
	switch {
	case r.URL.Path == "/set":
		lines := scenes[r.URL.Query().Get("scene")][host]
		for _, c := range lines {
			w.Header().Add("Set-Cookie", c)
		}
		logger.Printf("  %s://%s %s %s -> sent %d Set-Cookie fields", scheme(r), host, r.Method, r.URL.Path, len(lines))
		next := "/echo?case=same-browser-run"
		if r.URL.Query().Get("scene") == "count" {
			next += "&count"
		}
		w.Header().Set("Location", next)
		w.WriteHeader(http.StatusSeeOther)
	case r.URL.Path == "/attack":
		q := r.URL.Query()
		target := html.EscapeString(q.Get("target"))
		logger.Printf("  %s://%s serves a page that makes a %s request", scheme(r), host, q.Get("kind"))
		w.Header().Set("Content-Type", "text/html")
		switch q.Get("kind") {
		case "link":
			fmt.Fprintf(w, `<a id="l" href="%s">win a prize</a><script>document.getElementById("l").click()</script>`, target)
		case "post":
			fmt.Fprintf(w, `<form method="post" action="%s"><input name="amount" value="1000"></form><script>document.forms[0].submit()</script>`, target)
		case "img":
			fmt.Fprintf(w, `<img src="%s">`, target)
		case "iframe":
			fmt.Fprintf(w, `<iframe src="%s"></iframe>`, target)
		}
	case r.URL.Path == "/favicon.ico":
		http.NotFound(w, r)
	default:
		label := r.URL.Query().Get("case")
		cookie := shorten(r.Header.Get("Cookie"))
		if cookie == "" {
			cookie = "(none)"
		}
		if r.URL.Query().Has("count") {
			cookie = fmt.Sprintf("%d cookies", len(r.Cookies()))
		}
		logger.Printf("  %s://%s %s %s case=%s\n      Cookie: %s", scheme(r), host, r.Method, r.URL.Path, label, cookie)
		if r.URL.Query().Has("read") {
			for _, name := range []string{"sid", "shared", "__Host-sid"} {
				if c, err := r.Cookie(name); err == nil {
					logger.Printf("      r.Cookie(%q) = %q", name, c.Value)
				}
			}
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<p id="done">ok</p>`)
	}
}

func main() {
	var many []string
	for i := range 200 {
		many = append(many, fmt.Sprintf("c%03d=1; Secure; Path=/%s", i, persist))
	}
	scenes["count"] = map[string][]string{"partner.example.net": many}
	tlsLn, err := net.Listen("tcp", "127.0.0.1:9420")
	if err != nil {
		log.Fatal(err)
	}
	plainLn, err := net.Listen("tcp", "127.0.0.1:9421")
	if err != nil {
		log.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(handler), ErrorLog: log.New(io.Discard, "", 0)}
	go func() { log.Fatal(srv.ServeTLS(tlsLn, "chain.crt", "server.key")) }()
	log.Fatal(srv.Serve(plainLn))
}
```

> [!warning] Toy code
> The `/attack` endpoint renders attacker pages for whatever target it is given, and nothing is validated. It exists only to drive the browser in this demo.

`Secure` and `SameSite=None` need real HTTPS, so `certs.sh` creates a throwaway certificate authority (CA) and a certificate for `example.com`, `*.example.com`, `evil.example` and `*.example.net`, valid for seven days. Chrome is told to accept certificates issued by exactly this CA's public key (`--ignore-certificate-errors-spki-list` with the key's SHA-256 hash), so certificate checking stays on for everything else:

```bash
#!/usr/bin/env bash
set -eu
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 \
  -subj "/CN=Book Demo Local CA" -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -subj "/CN=example.com" -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:example.com,DNS:*.example.com,DNS:evil.example,DNS:*.example.net\n' > san.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 7 \
  -extfile san.ext -out server.crt 2>/dev/null
openssl x509 -in ca.crt -pubkey -noout | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary | base64 > spki.txt
openssl x509 -in server.crt -noout -subject -issuer -ext subjectAltName
echo "CA SPKI pin: $(cat spki.txt)"
```

`run.sh` drives the scenes, running `certs.sh` first if no certificate exists. Each `visit` launches a new headless Chrome process on the scene's profile, so a later `visit` behaves like a browser restart. `--disable-features=HttpsUpgrades` stops Chrome from silently upgrading the plain-HTTP navigations to HTTPS, so that scenes 1 and 4 can test plain HTTP:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
[ -f server.crt ] || bash certs.sh >/dev/null
cat server.crt ca.crt > chain.crt
SPKI=$(cat spki.txt)
RULES="MAP *.example.com:443 127.0.0.1:9420, MAP example.com:443 127.0.0.1:9420, MAP evil.example:443 127.0.0.1:9420"
RULES+=", MAP *.example.net:443 127.0.0.1:9420, MAP *.example.com:80 127.0.0.1:9421"
APP=https://app.example.com
visit() {
  google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
    --host-resolver-rules="$RULES" --ignore-certificate-errors-spki-list="$SPKI" \
    --disable-features=HttpsUpgrades --virtual-time-budget=3000 --dump-dom "$1" >/dev/null 2>&1
}
enc() { printf '%s' "$1" | jq -sRr @uri; }
attack() { echo "$1/attack?kind=$2&target=$(enc "$3")"; }
step() { echo "-- $1" >> server.log; }
scene() { rm -rf "$PROFILE"; PROFILE=$(mktemp -d -p "$PWD"); printf '\n=== Scene %s\n' "$1" >> server.log; }

go build -o cookiedemo . || exit 1
: > server.log
./cookiedemo >> server.log 2>&1 &
SERVER=$!
sleep 1
PROFILE=$(mktemp -d -p "$PWD")

scene "1: Domain, Path and Secure"
step "Asha logs in at app.example.com";            visit "$APP/set?scene=scope"
step "Asha opens app.example.com/admin/users";     visit "$APP/admin/users?case=1b"
step "Asha opens app.example.com/administrator";   visit "$APP/administrator?case=1c"
step "Asha opens sibling auth.example.com";        visit "https://auth.example.com/echo?case=1d"
step "Asha opens the parent example.com";          visit "https://example.com/echo?case=1e"
step "Asha opens app.example.com over plain HTTP"; visit "http://app.example.com/echo?case=1f"

scene "2: SameSite"
step "Asha logs in at app.example.com"; visit "$APP/set?scene=samesite"
step "evil.example: link clicked";      visit "$(attack https://evil.example link "$APP/echo?case=2a-cross-site-link")"
step "evil.example: form submitted";    visit "$(attack https://evil.example post "$APP/echo?case=2b-cross-site-post")"
step "evil.example: image";             visit "$(attack https://evil.example img "$APP/echo?case=2c-cross-site-img")"
step "evil.example: iframe";            visit "$(attack https://evil.example iframe "$APP/echo?case=2d-cross-site-iframe")"
step "blog.example.com: form submitted";        visit "$(attack https://blog.example.com post "$APP/echo?case=2e-same-site-post")"
step "http://blog.example.com: form submitted"; visit "$(attack http://blog.example.com post "$APP/echo?case=2f-schemeful-post")"
step "waiting 125 seconds"; sleep 125
step "evil.example: form submitted again"; visit "$(attack https://evil.example post "$APP/echo?case=2g-cross-site-post-later")"

scene "3: Cookie tossing from a sibling subdomain"
step "Asha logs in at app.example.com";                      visit "$APP/set?scene=toss"
step "Asha visits blog.example.com, which Mallory controls"; visit "https://blog.example.com/set?scene=toss"
step "Asha opens app.example.com/account";                   visit "$APP/account?case=3c&read"
step "Asha opens app.example.com/";                          visit "$APP/?case=3d&read"

scene "4: What the browser refuses to store"
step "app.example.com sends 15 cookies";          visit "$APP/set?scene=rules"
step "Chrome restarted";                          visit "$APP/echo?case=4b-after-restart"
step "http://app.example.com sends 3 cookies";    visit "http://app.example.com/set?scene=insecure"
step "Asha opens https://app.example.com again";  visit "$APP/echo?case=4d-https-again"
step "http://localhost sends 2 cookies";          visit "http://localhost:9421/set?scene=insecure"

scene "5: Count limit"
step "partner.example.net sends 200 cookies"; visit "https://partner.example.net/set?scene=count"
step "Chrome restarted";                       visit "https://partner.example.net/echo?case=5b&count"

kill $SERVER; wait $SERVER 2>/dev/null
rm -rf "$PROFILE"
cat server.log
```

Output of `bash run.sh`, after `bash certs.sh` (Google Chrome 148.0.7778.178, Go 1.27.4, captured 2026-11-29):

```text
=== Scene 1: Domain, Path and Secure
-- Asha logs in at app.example.com
  https://app.example.com GET /set -> sent 3 Set-Cookie fields
  https://app.example.com GET /echo case=same-browser-run
      Cookie: sid=host-only; shared=domain-wide
-- Asha opens app.example.com/admin/users
  https://app.example.com GET /admin/users case=1b
      Cookie: admin=path-scoped; sid=host-only; shared=domain-wide
-- Asha opens app.example.com/administrator
  https://app.example.com GET /administrator case=1c
      Cookie: sid=host-only; shared=domain-wide
-- Asha opens sibling auth.example.com
  https://auth.example.com GET /echo case=1d
      Cookie: shared=domain-wide
-- Asha opens the parent example.com
  https://example.com GET /echo case=1e
      Cookie: shared=domain-wide
-- Asha opens app.example.com over plain HTTP
  http://app.example.com GET /echo case=1f
      Cookie: (none)

=== Scene 2: SameSite
-- Asha logs in at app.example.com
  https://app.example.com GET /set -> sent 4 Set-Cookie fields
  https://app.example.com GET /echo case=same-browser-run
      Cookie: strict=1; lax=1; none=1; unset=1
-- evil.example: link clicked
  https://evil.example serves a page that makes a link request
  https://app.example.com GET /echo case=2a-cross-site-link
      Cookie: lax=1; none=1; unset=1
-- evil.example: form submitted
  https://evil.example serves a page that makes a post request
  https://app.example.com POST /echo case=2b-cross-site-post
      Cookie: none=1; unset=1
-- evil.example: image
  https://evil.example serves a page that makes a img request
  https://app.example.com GET /echo case=2c-cross-site-img
      Cookie: none=1
-- evil.example: iframe
  https://evil.example serves a page that makes a iframe request
  https://app.example.com GET /echo case=2d-cross-site-iframe
      Cookie: none=1
-- blog.example.com: form submitted
  https://blog.example.com serves a page that makes a post request
  https://app.example.com POST /echo case=2e-same-site-post
      Cookie: strict=1; lax=1; none=1; unset=1
-- http://blog.example.com: form submitted
  http://blog.example.com serves a page that makes a post request
  https://app.example.com POST /echo case=2f-schemeful-post
      Cookie: none=1; unset=1
-- waiting 125 seconds
-- evil.example: form submitted again
  https://evil.example serves a page that makes a post request
  https://app.example.com POST /echo case=2g-cross-site-post-later
      Cookie: none=1

=== Scene 3: Cookie tossing from a sibling subdomain
-- Asha logs in at app.example.com
  https://app.example.com GET /set -> sent 3 Set-Cookie fields
  https://app.example.com GET /echo case=same-browser-run
      Cookie: sid=asha-real; shared=asha-real; __Host-sid=asha-real
-- Asha visits blog.example.com, which Mallory controls
  https://blog.example.com GET /set -> sent 4 Set-Cookie fields
  https://blog.example.com GET /echo case=same-browser-run
      Cookie: shared=mallory; __Host-sid=mallory
-- Asha opens app.example.com/account
  https://app.example.com GET /account case=3c
      Cookie: sid=mallory; sid=asha-real; __Host-sid=asha-real; shared=mallory
      r.Cookie("sid") = "mallory"
      r.Cookie("shared") = "mallory"
      r.Cookie("__Host-sid") = "asha-real"
-- Asha opens app.example.com/
  https://app.example.com GET / case=3d
      Cookie: sid=asha-real; __Host-sid=asha-real; shared=mallory
      r.Cookie("sid") = "asha-real"
      r.Cookie("shared") = "mallory"
      r.Cookie("__Host-sid") = "asha-real"

=== Scene 4: What the browser refuses to store
-- app.example.com sends 15 cookies
  https://app.example.com GET /set -> sent 15 Set-Cookie fields
  https://app.example.com GET /echo case=same-browser-run
      Cookie: __Host-c=1; __Secure-e=1; maxage_wins=1; session_cookie=1; secure_pref=from-https; big4096=<4089 bytes>
-- Chrome restarted
  https://app.example.com GET /echo case=4b-after-restart
      Cookie: __Host-c=1; __Secure-e=1; maxage_wins=1; secure_pref=from-https; big4096=<4089 bytes>
-- http://app.example.com sends 3 cookies
  http://app.example.com GET /set -> sent 3 Set-Cookie fields
  http://app.example.com GET /echo case=same-browser-run
      Cookie: plain=1
-- Asha opens https://app.example.com again
  https://app.example.com GET /echo case=4d-https-again
      Cookie: __Host-c=1; __Secure-e=1; maxage_wins=1; secure_pref=from-https; big4096=<4089 bytes>; plain=1
-- http://localhost sends 2 cookies
  http://localhost GET /set -> sent 2 Set-Cookie fields
  http://localhost GET /echo case=same-browser-run
      Cookie: plain=1; secure_flag=1

=== Scene 5: Count limit
-- partner.example.net sends 200 cookies
  https://partner.example.net GET /set -> sent 200 Set-Cookie fields
  https://partner.example.net GET /echo case=same-browser-run
      Cookie: 169 cookies
-- Chrome restarted
  https://partner.example.net GET /echo case=5b
      Cookie: 169 cookies
```

### Reading the output

**Scene 1: scope.**

- On `/admin/users` the path-scoped cookie appears; on `/administrator` it does not, because path matching works on whole segments. Remember, though, that `Path` is not a boundary: any page on `app.example.com` could have set or read it.
- `auth.example.com` and the parent `example.com` received only `shared`, the `Domain=example.com` cookie. The host-only `sid` stayed on `app.example.com`. Exactly one attribute decides whether your session reaches your sibling subdomains.
- Over plain `http://app.example.com`, no cookie at all was sent, because every one was `Secure`.

**Scene 2: `SameSite`.**

- **Cross-site link (2a):** `Strict` was withheld; `Lax`, `None` and the cookie without an attribute were sent. A top-level `GET` navigation is `Lax`'s one exception. A `Strict` session cookie means a user who clicks a link to your app from their email arrives "logged out" on the first page.
- **Cross-site form `POST` (2b):** `Lax` was withheld. `None` was sent, and so was `unset`, the cookie with no `SameSite` attribute. That is Chrome's Lax-allowing-unsafe mode: the cookie was less than two minutes old.
- **Cross-site image and iframe (2c, 2d):** only `None` was sent. Lax-allowing-unsafe applies only to top-level navigations.
- **Same-site `POST` from `blog.example.com` (2e):** all four cookies, including `Strict`. Your siblings are inside the `SameSite` boundary. If Mallory controls any page under `example.com`, `SameSite` gives no protection against her.
- **`POST` from `http://blog.example.com` (2f):** treated as cross-site because the schemes differ (schemeful same-site), so `Strict` and `Lax` were withheld. `unset` was still inside its two-minute window.
- **The same cross-site `POST` 125 seconds later (2g):** only `None`. The default cookie now behaves as plain `Lax`. A CSRF test run within two minutes of logging in can pass or fail depending on timing.

**Scene 3: cookie tossing.** Mallory's page on `blog.example.com` sent four cookies, all scoped to the parent domain or her own host:

- `sid=mallory; Domain=example.com; Path=/account`: a different cookie from Asha's host-only `sid` (different domain and path), so both now exist. On `/account` the browser sent `sid=mallory; sid=asha-real`, putting the longer path first, and Go's `r.Cookie("sid")` returned the first one: **mallory**. On `/` only Asha's matched. Mallory can choose, per path, which session your app sees: a login CSRF or session-fixation primitive ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).
- `shared=mallory; Domain=example.com; Path=/`: same name, domain and path as Asha's `shared`, so it **replaced** it, even though Asha's copy was `HttpOnly`. `HttpOnly` stops scripts, not other servers' `Set-Cookie` headers.
- `__Host-sid=mallory; Domain=example.com`: rejected, because a `__Host-` cookie may not have `Domain`.
- `__Host-sid=mallory` without `Domain`: accepted, but host-only for `blog.example.com`, so it never reached `app.example.com`, where `__Host-sid` stayed `asha-real` in every request.

Only the `__Host-` cookie kept its integrity. This is the strongest argument for naming session cookies with the `__Host-` prefix whenever they do not need to be shared across subdomains.

**Scene 4: what the browser refused.** Of the fifteen cookies, Chrome stored six:

| Cookie | Stored? | Rule |
|---|---|---|
| `__Host-a` (has `Domain`) | No | `__Host-` forbids `Domain` |
| `__Host-b` (no `Path`) | No | `__Host-` requires `Path=/` |
| `__Host-c` | Yes | Meets all `__Host-` rules |
| `__Secure-d` (no `Secure`) | No | `__Secure-` requires `Secure` |
| `__Secure-e` | Yes | |
| `__host-f` (lower case, no `Secure`) | No | Prefixes are matched case-insensitively when storing |
| `none_without_secure` | No | `SameSite=None` requires `Secure` |
| `sibling_domain` (`Domain=auth.example.com` from `app.`) | No | A host cannot set a cookie for a sibling |
| `public_suffix` (`Domain=com`) | No | Public suffixes are refused |
| `maxage_wins` (future `Max-Age`, past `Expires`) | Yes | `Max-Age` takes precedence |
| `maxage_zero` (`Max-Age=0`, future `Expires`) | No | `Max-Age=0` means delete |
| `session_cookie` | Yes, until restart | No expiry: gone after the browser restarted (4b) |
| `secure_pref` | Yes | |
| `big4096` (name + value = 4096 bytes) | Yes | |
| `big4097` (4097 bytes) | No | Name plus value over 4096 octets is ignored ([§5.6](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.6)); Chrome's `kMaxCookieNamePlusValueSize = 4096` |

None of these rejections produce an error the server can see. The `Set-Cookie` header simply has no effect, and the only trace is a warning in DevTools (the Network tab's Cookies panel, or the Issues panel).

Over plain `http://app.example.com`, `plain` was stored, `secure_flag` was refused (HTTP cannot set `Secure`), and `secure_pref=from-http` was refused because a `Secure` cookie of that name already existed (6265bis step 16). The plain cookie was then sent on the next HTTPS request too (4d): non-`Secure` cookies are shared across schemes, which is how a network attacker can plant a cookie for your HTTPS site through one plain-HTTP request. On `http://localhost`, a `Secure` cookie was accepted, because the browser treats `localhost` as secure.

**Scene 5: count limit.** The host set 200 cookies; 169 survived. Chrome's cookie store allows 180 cookies per domain (`kDomainMaxCookies = 180`) and, when that is exceeded, evicts a batch (`kDomainPurgeCookies = 30`), preferring the least recently accessed cookies, with extra rules for cookie priority and `Secure` cookies (`net/cookies/cookie_monster.cc` in the Chromium source, read 2026-11-29). 6265bis only asks for "at least 50 cookies per domain" ([§6.1](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-6.1)). In production this appears as a user who is randomly logged out because some analytics script kept adding cookies under your domain until the browser evicted your session cookie. A related failure: the `Cookie` header grows until a proxy or server rejects the request (often a 400 or 431 error).

## The session cookie, attribute by attribute

| Attribute | Use | Why |
|---|---|---|
| Name | `__Host-` prefix if the cookie does not need to be shared across subdomains | Integrity: only this host, over HTTPS, can have set it |
| `Domain` | Omit (host-only). Set it only for a deliberate shared session, and then to the narrowest parent possible | Every subdomain of a `Domain` value receives the session |
| `Path` | `/` | Required by `__Host-`; `Path` is not a boundary anyway |
| `Secure` | Always | No plain-HTTP exposure; plain HTTP cannot overwrite it |
| `HttpOnly` | Always | Injected scripts cannot exfiltrate it (they can still use it) |
| `SameSite` | `Lax` for most apps; `Strict` for admin or high-value apps that can tolerate arriving logged out from external links; `None` only when the cookie must work in cross-site iframes or cross-site `POST`s, with a CSRF token | Defence in depth against CSRF; never the only defence |
| `Max-Age` | Omit for a browser-session cookie, or set it no longer than the server-side session; the server enforces the real timeouts | Persistent cookies survive restarts and shared computers |
| Value | An opaque, random, high-entropy identifier, or an encrypted and authenticated blob | Nothing guessable, nothing readable ([[04 - Sessions in Depth]]) |

## How it looks in Ory

### Kratos (v26.2.0)

Kratos sets two kinds of cookie in browser flows: the **session cookie** after login, and an **anti-CSRF cookie** for its self-service forms. Configuration keys and defaults from `embedx/config.schema.json` and `driver/config/config.go`:

| Key | Default | Effect |
|---|---|---|
| `session.cookie.name` | `ory_kratos_session` | Session cookie name. No `__Host-` prefix by default. A `__Host-` name only works while no cookie domain is configured, because the browser rejects `__Host-` cookies that carry `Domain`; test it before relying on it |
| `cookies.domain` | unset (host-only) | `Domain` for both the session and CSRF cookies. The schema says "Use with care!" |
| `session.cookie.domain` | unset (falls back to `cookies.domain`) | `Domain` for the session cookie only |
| `cookies.path`, `session.cookie.path` | `/` | `Path` |
| `cookies.same_site`, `session.cookie.same_site` | `Lax` | `SameSite` (`Strict`, `Lax` or `None`) |
| `cookies.secure`, `session.cookie.secure` | unset, meaning "not dev mode" | `Secure`: on unless Kratos runs with `--dev` (`SessionCookieSecure`, `CookieSecure`) |
| `session.cookie.persistent` | `true` | Adds `Max-Age` equal to the remaining session lifetime (24 hours by default), so the cookie survives browser restarts. The schema notes that this also affects Hydra's "remember" feature when Kratos is Hydra's login provider |
| HttpOnly | always | Hard-coded: `cs.Options.HttpOnly = true` in `driver/registry_default.go` |

The session cookie's value is not the bare session token. Kratos stores the token in a `gorilla/sessions` cookie that is authenticated and encrypted with keys derived from `secrets.cookie` (falling back to `secrets.default`): each secret is the authentication key, and its SHA-256 hash is the encryption key (`CookieManager` in `driver/registry_default.go`). Ory's documentation warns that changing these secrets without rotation "will cause users to be signed out" ([Ory docs, Cookie settings](https://www.ory.com/docs/kratos/guides/configuring-cookies), read 2026-11-29). List the new secret first and keep the old one after it during rotation.

The anti-CSRF cookie is named `csrf_token_` followed by the SHA-256 of Kratos's public base URL, and is `HttpOnly` (`CSRFCookieName` in `x/nosurfx/nosurf.go`). Its partner value is the `csrf_token` hidden field in every self-service form. [[06 - CSRF]] explains the pattern, and [[05 - Sessions, Cookies and Tokens in Kratos]] covers the session configuration in full.

> [!warning] Trap: the cookie must reach Kratos
> If Kratos is on `auth.example.com` and the session cookie is host-only, `app.example.com` never receives it, so the app cannot pass it to `/sessions/whoami`. Either put the app and Kratos behind one host (a reverse proxy or Oathkeeper in front of both), or set `session.cookie.domain: example.com` and accept that every subdomain of `example.com` receives the session. The homelab capstone has to make this choice ([[02 - Capstone Architecture Options and Trust Boundaries]]).

### Hydra (v26.2.0)

Hydra keeps its own browser cookies, separate from Kratos's: a session cookie that remembers a completed login, and short-lived CSRF cookies for the login, consent and device flows. From `spec/config.json` and `driver/config/provider.go`:

| Key | Default | Effect |
|---|---|---|
| `serve.cookies.names.session` | `ory_hydra_session` | Remembers that the user authenticated (with "remember me") |
| `serve.cookies.names.login_csrf`, `consent_csrf`, `device_csrf` | `ory_hydra_login_csrf`, `ory_hydra_consent_csrf`, `ory_hydra_device_csrf` | Per-flow CSRF cookies; login and consent names get a per-client suffix (`consent/strategy_default.go`) |
| Name suffix in dev mode | `_dev` | In development mode every cookie name gets `_dev` appended (`cookieSuffix`), so a cookie called `ory_hydra_session_dev` tells you Hydra is running in dev mode |
| `serve.cookies.same_site_mode` | `None` | `SameSite`. The code downgrades `None` to `Lax` when the issuer URL is not `https` (`CookieSameSiteMode`) |
| `serve.cookies.secure` | `false`, only consulted in dev mode | "HTTP Cookies always have the secure flag in production mode" |
| `serve.cookies.domain` | unset | `Domain` for Hydra's cookies |

Hydra defaults to `SameSite=None` because OAuth flows legitimately arrive at Hydra from other sites. Every client on `partner.example.net` that starts a login sends the browser to Hydra cross-site. Under `Lax`, a cross-site top-level `GET` would still carry Hydra's cookies, but cross-site `POST`s and iframe-based silent checks (`prompt=none`) would not.

## In the homelab

Every app in the homelab currently sets its own cookies, with its own attributes, on its own host. Before the capstone, it is worth knowing what each one sets. Grafana, Airflow and the main site are all under `sanskararora.in`, so they are same-site with each other and with a future `auth.sanskararora.in`, which means:

- A Kratos session cookie with `session.cookie.domain: sanskararora.in` would reach every one of them, including the public main site and `airflow.sanskararora.in` through the tunnel. A narrower parent such as `lab.sanskararora.in` keeps it off the public names.
- Any app under `sanskararora.in` that sets cookies with `Domain=sanskararora.in` can toss cookies onto all the others, and `SameSite` does not separate them.
- `metrics.sunny` is outside the site entirely and will never see a `sanskararora.in` cookie.

Exercise 3 asks you to audit each app's cookies before the capstone.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Login succeeds but the next request is anonymous | Cookie rejected silently: `Secure` over HTTP, `SameSite=None` without `Secure`, a `__Host-` cookie with `Domain`, `Domain` set to a sibling or to a public suffix, or over 4096 bytes. Check the DevTools Issues panel |
| Logged in on `app.example.com` but not on `auth.example.com` | Host-only cookie (no `Domain`) doing exactly what it should |
| Users arrive logged out when following a link from email or another site, then are logged in after a refresh | `SameSite=Strict` session cookie |
| Users randomly logged out on a busy domain | Too many cookies for the domain (Chrome keeps 180), or a cookie overwritten by a same-named cookie from a sibling subdomain |
| Requests fail with 400 or 431 for some users only | `Cookie` header too large for the proxy or server |
| CSRF tests pass or fail depending on timing | Lax-allowing-unsafe: cookies without an explicit `SameSite` are sent on cross-site `POST`s for two minutes after creation |
| Logout "doesn't work": the old session comes back | A second cookie with the same name but a different `Domain` or `Path` is still there; deleting a cookie requires the same `Domain` and `Path` it was set with |
| Session survives closing the browser | Persistent cookie (Kratos default), or the browser restored a session cookie |

## Debugging

- **DevTools, Application tab, Cookies:** lists every stored cookie with its domain, path, expiry, size and flags, per host. Check the `Domain` column carefully: a leading dot, or a parent domain, means a domain cookie.
- **DevTools, Network tab:** select a request and open its Cookies panel. It shows the cookies that were sent and the ones received in `Set-Cookie`, with the reason for each blocked or filtered cookie (for example, that a `SameSite=None` cookie was blocked because it lacked `Secure`). Turn on "Preserve log" for redirect chains.
- **curl:** `curl -s -D - -o /dev/null URL | grep -i set-cookie` shows exactly what the server sends, before any browser filtering. Comparing that with what DevTools shows as stored is the fastest way to spot a silently rejected cookie.
- **Duplicates:** if the server receives two cookies with the same name, look for a `Domain` or `Path` variant set by another host or an older deployment. Log the full raw `Cookie` header when debugging, not just the parsed value.
- **Timing:** when a `SameSite` test is flaky, check how old the cookie was. Under two minutes, cookies without an explicit `SameSite` behave differently in Chrome.

## When to use which settings

| Situation | Settings |
|---|---|
| Session cookie for one app on one host | `__Host-` name, `Secure`, `HttpOnly`, `Path=/`, `SameSite=Lax`, no `Domain`, no `Max-Age` (or a short one) |
| Session shared by `app.` and `auth.` subdomains | No `__Host-` (impossible with `Domain`); `__Secure-` name; `Domain` set to the narrowest common parent; `Secure`, `HttpOnly`, `SameSite=Lax`; audit every host under that domain |
| Admin console | As the first row, with `SameSite=Strict` and a short lifetime |
| Cookie that must work in a cross-site iframe or a cross-site `POST` (an IdP's session, an embedded widget) | `SameSite=None; Secure`, plus CSRF tokens on every state-changing endpoint; consider `Partitioned` ([[09 - Third-Party Cookies and Browser Privacy Changes]]) |
| A value that JavaScript must read (a non-secret UI preference, a CSRF token for a double-submit pattern) | Without `HttpOnly`, but never a session identifier |

## Key takeaways

- The browser decides which cookies to attach, and attaches them automatically. The server sees only names and values, never the attributes or who set them.
- `Domain` only ever widens a cookie: omit it for host-only scope. `Path` is not a security boundary.
- `Secure` keeps the cookie off plain HTTP and stops plain HTTP from overwriting it. `HttpOnly` stops scripts from reading it, not from using it.
- `SameSite=Lax` blocks cross-site `POST`s, images and iframes but allows top-level `GET` navigations. `Strict` blocks all cross-site requests. `None` allows everything and needs `Secure`. Every subdomain of your registrable domain is same-site, so `SameSite` does not protect you from your siblings.
- Without a `SameSite` attribute, Chrome treats a cookie as `Lax`, except that for two minutes after creation it is also sent on top-level cross-site `POST`s. Always set `SameSite` explicitly.
- A sibling subdomain can plant and overwrite cookies for the parent domain, even `HttpOnly` ones. The `__Host-` prefix guarantees a cookie was set by this host over HTTPS with `Path=/` and no `Domain`.
- Rejected cookies fail silently. Size (4096 bytes for name plus value) and count (Chrome: 180 per domain) limits cause intermittent logouts.
- Kratos's session cookie is `ory_kratos_session`, `HttpOnly`, `Secure` outside dev mode, `SameSite=Lax`, host-only and persistent by default. Hydra's cookies default to `SameSite=None` and gain a `_dev` suffix in development mode.

## Common misconceptions

- **"Setting `Domain=app.example.com` restricts the cookie to that host."** It makes it a domain cookie for `app.example.com` and all its subdomains. Omitting `Domain` is the restrictive option.
- **"`HttpOnly` protects against XSS."** It stops theft of the cookie value. The injected script still acts as the user through requests that carry the cookie.
- **"`SameSite=Strict` stops all CSRF."** It stops cross-site requests. Requests from any same-site page, including a compromised or user-controlled subdomain, carry it.
- **"Cookies are isolated per subdomain."** Only host-only cookies are, and only for reading. Any subdomain can set cookies for the parent domain that the others will receive.
- **"`Path` keeps two apps on one host apart."** Any page on the host can set and read cookies for any path.
- **"If the browser rejects my cookie, I will see an error."** The server never knows. Only DevTools shows it.

## Self-check questions

1. A server on `app.example.com` sends `Set-Cookie: sid=abc; Domain=app.example.com; Secure; HttpOnly`. Which hosts receive it, and what would be stricter?
2. In scene 2, why did the cookie without a `SameSite` attribute appear on the first cross-site `POST` but not on the one 125 seconds later?
3. In scene 3, how did Mallory make `app.example.com` read `sid=mallory` on `/account` while Asha's `sid` was still stored? What prevented the same trick against `__Host-sid`?
4. Why does Hydra default to `SameSite=None`, while Kratos defaults to `Lax`?
5. A Kratos-based app works on `https://auth.example.com` but `app.example.com` never sees the session. Give two ways to fix it, and the security cost of each.
6. List the attributes you would set on an admin console's session cookie, with one reason for each.

> [!success]- Answers
> 1. `app.example.com` and every subdomain of it (for example `x.app.example.com`), because setting `Domain` makes it a domain cookie. Stricter: omit `Domain` (host-only), and name it `__Host-sid` with `Path=/` so the browser enforces that.
> 2. Chrome treats cookies without `SameSite` as `Lax`, but under the Lax-allowing-unsafe compatibility mode it also sends them on top-level cross-site requests with unsafe methods if the cookie is at most two minutes old. The first `POST` was within that window and the later one was not.
> 3. She set a different cookie with the same name, `Domain=example.com` and the more specific `Path=/account`. Both matched `/account`, the browser sent hers first (longer path first), and the app took the first value. `__Host-sid` cannot be set with a `Domain` attribute, so her parent-domain version was rejected, and her host-only version stayed on `blog.example.com`.
> 4. Hydra is an OAuth authorization server whose clients can be on other sites. Flows reach Hydra through cross-site navigations, and cross-site `POST`s and iframe-based silent authentication need its cookies too, which `Lax` would withhold. Kratos's cookies serve its own self-service UI and same-site apps, where `Lax` suffices.
> 5. (a) Put the app and Kratos behind one host, so the host-only cookie reaches both; this costs proxy configuration, and the app and Kratos then share an origin, so a bug in one can affect the other. (b) Set `session.cookie.domain: example.com`; the session then reaches every subdomain, so any compromised or forgotten subdomain receives valid sessions and can toss cookies.
> 6. `__Host-` name (only this host over HTTPS could set it); `Secure` (never over plain HTTP); `HttpOnly` (scripts cannot steal it); `Path=/` (required by `__Host-`); no `Domain` (host-only); `SameSite=Strict` (no cross-site requests carry it; arriving logged out from links is acceptable for admins); no `Max-Age` or a short one, with short server-side timeouts.

## Exercises

1. Add a scene to the demo that deletes a cookie: set `shared` with `Domain=example.com`, then try to delete it with `Max-Age=0` but without `Domain`. Show that it survives, then delete it correctly. Explain why logout code must repeat the original `Domain` and `Path`.
2. Add a scene where `app.example.com` uses `__Host-sid` as its session and `blog.example.com` tries every trick from scene 3 plus `Path=/account`. Show that `app.example.com` always reads Asha's value.
3. Audit the homelab: for Grafana, Airflow, GoatCounter and the main site, record every cookie with all of its attributes (DevTools, Application tab). Mark which ones have a `Domain` attribute and which lack `Secure`, `HttpOnly` or `SameSite`. Keep the table for [[01 - Capstone Requirements and Inventory]].
4. Start Kratos locally with `--dev` and without it, log in through the reference UI, and record the exact `Set-Cookie` headers each time with curl. Explain each difference using the Kratos table above.

## What changed in your mental model?

Before: a session cookie is a value the server sets, the browser sends it back, and `HttpOnly` plus HTTPS makes it safe. After: the browser decides where each cookie goes, from attributes the server never sees again. `Domain` widens and never narrows, `Path` protects nothing, `Secure` and `HttpOnly` each close one specific hole, and `SameSite` draws its line at the site, so every subdomain is inside it. Sibling subdomains can plant and overwrite cookies, and only the `__Host-` prefix gives a cookie integrity. Rejections are silent, and limits are real.

## Can you explain this to a teammate?

A teammate proposes setting the session cookie with `Domain=example.com` "so it works everywhere", and says `SameSite=Strict` will handle CSRF. Using scenes 2 and 3 of the demo, explain what `Domain=example.com` exposes, what `SameSite=Strict` does and does not cover, and what you would set instead.

## Red-team this design

> A SaaS company sets its session cookie as `session=<user id>.<timestamp>; Domain=example.com; Path=/; HttpOnly; SameSite=None; Max-Age=2592000`. The app is served at `app.example.com`, the marketing site (a hosted CMS) at `www.example.com`, customer status pages at `<customer>.status.example.com`, and a legacy support tool at `http://support.example.com`. Logout clears the cookie with `Set-Cookie: session=; Max-Age=0`.

What can go wrong?

> [!success]- Discussion
> - **Guessable value:** a user ID and timestamp is not a secret. Anyone can forge another user's session. Use a random identifier or an authenticated, encrypted value ([[04 - Sessions in Depth]]).
> - **No `Secure`:** the cookie is sent to `http://support.example.com` and over any plain-HTTP request, in clear. `SameSite=None` without `Secure` is also rejected by modern browsers, so in Chrome the cookie would not even be stored. In older browsers it would be stored and sent everywhere.
> - **`Domain=example.com`:** the hosted CMS, every customer status page and the legacy tool all receive the session. Customer-controlled status pages can also toss cookies onto `example.com`, fixing sessions or confusing the app. User content belongs on a separate registrable domain.
> - **`SameSite=None`:** every cross-site form post and image request carries the session. Without CSRF tokens, every state-changing endpoint is exposed.
> - **30-day persistent cookie:** shared and stolen computers stay logged in for a month. The server must enforce shorter timeouts.
> - **Broken logout:** `Set-Cookie: session=; Max-Age=0` without `Domain=example.com` targets a host-only cookie that does not exist, so the real cookie survives. Logout must repeat the same `Domain` and `Path`, and must also invalidate the session server-side.

## Common interview and system-design question

*"What attributes would you set on a session cookie, and why?"* A strong answer covers each attribute with its threat: a random, opaque value (forgery); `Secure` (network exposure, and plain HTTP overwriting it); `HttpOnly` (theft by XSS, while noting XSS can still use the session); `SameSite=Lax` or `Strict` (CSRF defence in depth, with its limits for same-site siblings and top-level `GET`s); no `Domain` (host-only) and the `__Host-` prefix (cookie tossing from sibling subdomains); `Path=/`; and a short lifetime or none, with server-side idle and absolute timeouts. Strong candidates explain why these settings are not enough on their own: CSRF tokens and a strict Content Security Policy (CSP) are still needed, and the server must be able to revoke the session.

## What to build next

Do [[Lab 01 - Sessions and Cookies from Scratch]] after the next chapter, where you build the server side that these cookies point at. Keep the demo: [[06 - CSRF]] turns the cross-site form post of scene 2 into a real attack on a cookie-authenticated endpoint, with its own demo, and then defends it.

**Next:** [[04 - Sessions in Depth]]
