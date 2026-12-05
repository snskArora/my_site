#iam-ory #web-security #kratos

# CORS

> [!abstract] What you will learn
> - What cross-origin resource sharing (CORS) is: a way for a server to relax the same-origin policy's read restriction, and nothing more.
> - Which requests go straight through ("simple" requests) and which need the browser to ask permission first (preflights), and why that split exists.
> - How credentials (cookies) change the rules, and why `Access-Control-Allow-Origin: *` cannot be combined with them.
> - The dangerous configurations, shown in a real browser: reflecting any `Origin`, trusting `null`, and wildcards with credentials.
> - Why CORS does not stop CSRF, and why `Vary: Origin` matters for caches.
> - How Kratos and Hydra configure CORS, including one Hydra default that turns into "reflect any origin" when you switch CORS on.

## The problem

In [[02 - Origins, Sites and the Same-Origin Policy]] you saw that a page on `app.example.com` could not read the response from `api.example.com`, even though both are yours and on the same site. The browser sent the request, received the answer, and withheld it from the page. That is the same-origin policy doing its job, and for a single-page app that calls its own API on another subdomain it is in the way.

CORS is the opt-in that lets `api.example.com` say "pages from `https://app.example.com` may read my responses". It is defined in the [Fetch standard's CORS protocol](https://fetch.spec.whatwg.org/#http-cors-protocol), and it is configured entirely on the server, through response headers. Because it is a relaxation, every mistake in it makes things less safe than having no CORS at all. Identity endpoints are where those mistakes hurt most: a misconfigured CORS policy on an API that uses cookie sessions lets any website read the logged-in user's data.

## What CORS is and is not

| CORS does | CORS does not |
|---|---|
| Let a server allow specific other origins to **read** its responses from browser JavaScript | Stop any request from being **sent**. Simple requests reach your server, cookies and all, whatever your CORS policy says |
| Make the browser ask permission (a preflight) before sending requests that a 1990s HTML form could not have sent | Protect against non-browser clients. curl, scripts and servers ignore CORS entirely |
| Control whether cookies may be included in cross-origin `fetch` calls and whether the response may then be read | Authenticate anyone. The `Origin` header tells you where a browser request came from; it is not a credential |
| | Prevent cross-site request forgery (CSRF, [[06 - CSRF]]) |

The Fetch standard has a useful rule of thumb for public data: a resource that anyone can fetch with curl can safely send `Access-Control-Allow-Origin: *`. "Thus in other words, if a resource cannot be accessed from a random device connected to the web using curl and wget the aforementioned header is not to be included. If it can be accessed however, it is perfectly fine to do so" ([Fetch, Basic safe CORS protocol setup](https://fetch.spec.whatwg.org/#basic-safe-cors-protocol-setup), read 2026-11-29). The danger lies in responses that depend on who the user is: their cookies, or their network position.

## The actors and the messages

| Actor | Role |
|---|---|
| The page (`https://app.example.com`) | Calls `fetch("https://api.example.com/…")` |
| The browser | Adds `Origin`, decides whether a preflight is needed, sends the requests, and decides whether to hand the response to the page |
| The server (`api.example.com`) | Answers with `Access-Control-*` headers that state its policy |

### Simple requests

A request is "simple", and goes out without asking, when it is something an HTML form or an `<img>` tag could already send. In the Fetch standard's terms: the method is a **CORS-safelisted method** ("`GET`, `HEAD`, or `POST`"), and every header the page set is a **CORS-safelisted request-header**. For `Content-Type`, that means only `application/x-www-form-urlencoded`, `multipart/form-data` or `text/plain` ([Fetch, CORS-safelisted request-header](https://fetch.spec.whatwg.org/#cors-safelisted-request-header)). The browser sends it with an `Origin` header and then checks the response (illustrative messages; the demo below shows the real exchange in server logs):

```http
GET /me HTTP/1.1
Host: api.example.com
Origin: https://app.example.com
Cookie: sid=...
```

```http
HTTP/1.1 200 OK
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Credentials: true
Vary: Origin
Content-Type: application/json

{"user":"asha"}
```

If `Access-Control-Allow-Origin` matches the page's origin (or is `*`, when no credentials are involved), the page gets the response. Otherwise it gets `TypeError: Failed to fetch`, while the server has already done whatever the request asked.

### Preflighted requests

Anything else, such as `PUT`, `DELETE`, `Content-Type: application/json` or a custom header like `Authorization`, could not be sent cross-origin before CORS existed. Servers written before CORS may assume such requests only come from their own pages. So the browser first sends a **CORS-preflight request**, an `OPTIONS` request without credentials, asking permission (illustrative messages):

```http
OPTIONS /notes HTTP/1.1
Host: api.example.com
Origin: https://app.example.com
Access-Control-Request-Method: PUT
Access-Control-Request-Headers: content-type
```

```http
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Credentials: true
Access-Control-Allow-Methods: GET, PUT
Access-Control-Allow-Headers: Content-Type
Access-Control-Max-Age: 600
```

Only if the preflight succeeds does the browser send the real `PUT`. `Access-Control-Max-Age` lets it cache the permission; the Fetch standard's default is 5 seconds. The preflight response must have an "ok status" (any 2xx), for example 200 or 204 ([Fetch, CORS-preflight fetch](https://fetch.spec.whatwg.org/#cors-preflight-fetch)).

```mermaid
sequenceDiagram
    participant P as Page on app.example.com
    participant B as Browser
    participant A as api.example.com
    P->>B: fetch PUT /notes, JSON, credentials include
    B->>A: OPTIONS /notes, Origin, Access-Control-Request-Method PUT (no cookies)
    A-->>B: 204, Allow-Origin app.example.com, Allow-Methods PUT, Allow-Credentials true
    B->>A: PUT /notes, Origin, Cookie, JSON body
    A-->>B: 200, Allow-Origin app.example.com, Allow-Credentials true
    B-->>P: response readable
```

### Credentials

By default a cross-origin `fetch` does not send cookies. A page opts in with `credentials: "include"`. The server must then opt in too, and the Fetch standard is strict about how:

- `Access-Control-Allow-Credentials: true` must be present, exactly that value ("`true` is (byte) case-sensitive").
- `Access-Control-Allow-Origin` must be the exact origin. "If credentials mode is 'include', then `Access-Control-Allow-Origin` cannot be `*`" ([Fetch, CORS protocol and credentials](https://fetch.spec.whatwg.org/#cors-protocol-and-credentials)).
- Even then, whether the cookie is sent at all is up to the cookie's `SameSite` attribute ([[03 - Cookies in Depth]]). A `SameSite=Lax` cookie is not sent on a cross-site `fetch`, whatever the CORS headers say.

The standard is blunt about why this is dangerous territory: "Generally speaking, both sharing responses and allowing requests with credentials is rather unsafe, and extreme care has to be taken to avoid the confused deputy problem." The **confused deputy** here is the user's browser: it holds Asha's cookie, and a CORS policy that trusts the wrong origin lets that origin's script use the browser to read Asha's data.

### Caches and `Vary: Origin`

If the server's answer depends on the `Origin` header, which it does whenever it allow-lists several origins, caches must know that. The standard: "If CORS protocol requirements are more complicated than setting `Access-Control-Allow-Origin` to `*` or a static origin, `Vary` is to be used" ([Fetch, CORS protocol and HTTP caches](https://fetch.spec.whatwg.org/#cors-protocol-and-http-caches)). Without `Vary: Origin`, a shared cache or the browser's own cache can serve a response that carries one origin's `Access-Control-Allow-Origin` header to a different origin, or serve a cached non-CORS response without the header at all, breaking legitimate calls.

## Seeing it: six policies, two pages

The program below runs one HTTPS server that plays three hosts. `api.example.com` has a cookie session (`sid`, `SameSite=None; Secure; HttpOnly`) and the same `/me` endpoint under six CORS policies:

| Path prefix | Policy |
|---|---|
| `/none/` | No CORS headers |
| `/star/` | `Access-Control-Allow-Origin: *` |
| `/star-creds/` | `*` plus `Access-Control-Allow-Credentials: true` |
| `/allow/` | Exact allow-list of `https://app.example.com:9402`, with credentials, `Vary: Origin` and preflight support |
| `/reflect/` | Echo back whatever `Origin` arrives, with credentials |
| `/null/` | Allow `Origin: null`, with credentials |

`app.example.com` serves Asha's real app, which logs in to the API and calls it. `evil.example` serves Mallory's page, which Asha then visits in the same browser. The session cookie is deliberately `SameSite=None`, the worst case, so that cookies are attached to cross-site requests and only CORS decides what the page can read.

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
)

var logger = log.New(os.Stdout, "", 0)

const appPage = `<!doctype html><pre id="out"></pre><script>
const out = (s) => document.getElementById("out").textContent += s + "\n";
const api = "https://api.example.com:9402";
const read = (path, opts = {}) => fetch(api + path, {credentials: "include", ...opts})
  .then(r => r.text()).then(t => "read " + t, e => e.name + ": " + e.message);
(async () => {
  await fetch(api + "/login", {method: "POST", credentials: "include"}).catch(() => {});
  out("APP  GET  /allow/me        " + await read("/allow/me"));
  out("APP  PUT  /allow/notes     " + await read("/allow/notes",
      {method: "PUT", headers: {"Content-Type": "application/json"}, body: '{"note":"hi"}'}));
  out("APP  PUT  /none/notes      " + await read("/none/notes",
      {method: "PUT", headers: {"Content-Type": "application/json"}, body: '{"note":"hi"}'}));
})();
</script>`

const evilPage = `<!doctype html><pre id="out"></pre><script>
const out = (s) => document.getElementById("out").textContent += s + "\n";
const api = "https://api.example.com:9402";
const read = (path, creds) => fetch(api + path, {credentials: creds})
  .then(r => r.text()).then(t => "read " + t, e => e.name + ": " + e.message);
(async () => {
  const f = document.createElement("iframe");
  f.sandbox = "allow-scripts";
  f.srcdoc = "<script>fetch('" + api + "/null/me',{credentials:'include'}).then(r=>r.text())" +
    ".then(t=>'read '+t,e=>e.name+': '+e.message).then(d=>parent.postMessage(d,'*'))<\/script>";
  const msg = new Promise(res => addEventListener("message", e => res(e.data)));
  document.body.append(f);
  out("EVIL GET  /null/me       include " + await msg + "   (sandboxed iframe, Origin: null)");
  out("EVIL GET  /none/me       include " + await read("/none/me", "include"));
  out("EVIL GET  /allow/me      include " + await read("/allow/me", "include"));
  out("EVIL GET  /star/me       omit    " + await read("/star/me", "omit"));
  out("EVIL GET  /star-creds/me include " + await read("/star-creds/me", "include"));
  out("EVIL GET  /reflect/me    include " + await read("/reflect/me", "include"));
})();
</script>`

func cors(w http.ResponseWriter, r *http.Request, policy string) {
	origin := r.Header.Get("Origin")
	h := w.Header()
	switch policy {
	case "star":
		h.Set("Access-Control-Allow-Origin", "*")
	case "star-creds":
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Access-Control-Allow-Credentials", "true")
	case "allow":
		h.Add("Vary", "Origin")
		if origin == "https://app.example.com:9402" {
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Access-Control-Allow-Credentials", "true")
			h.Set("Access-Control-Allow-Methods", "GET, PUT")
			h.Set("Access-Control-Allow-Headers", "Content-Type")
			h.Set("Access-Control-Max-Age", "600")
		}
	case "reflect", "null":
		if origin != "" && (policy == "reflect" || origin == "null") {
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Access-Control-Allow-Credentials", "true")
		}
	}
}

func handler(w http.ResponseWriter, r *http.Request) {
	host, _, _ := strings.Cut(r.Host, ":")
	if r.URL.Path == "/favicon.ico" {
		http.NotFound(w, r)
		return
	}
	body, _ := io.ReadAll(r.Body)
	switch host {
	case "app.example.com":
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, appPage)
		return
	case "evil.example":
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, evilPage)
		return
	}
	policy, rest, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
	if policy == "login" {
		http.SetCookie(w, &http.Cookie{Name: "sid", Value: "asha-session", Path: "/", Secure: true,
			HttpOnly: true, SameSite: http.SameSiteNoneMode, MaxAge: 3600})
		cors(w, r, "allow")
		return
	}
	cors(w, r, policy)
	_, cookieErr := r.Cookie("sid")
	line := fmt.Sprintf("[api] %-7s /%s/%s Origin=%s cookie=%v", r.Method, policy, rest, r.Header.Get("Origin"), cookieErr == nil)
	if v := r.Header.Get("Access-Control-Request-Method"); v != "" {
		line += " ACR-Method=" + v + " ACR-Headers=" + r.Header.Get("Access-Control-Request-Headers")
	}
	if len(body) > 0 {
		line += fmt.Sprintf(" body=%s", body)
	}
	line += " -> ACAO=" + w.Header().Get("Access-Control-Allow-Origin")
	if w.Header().Get("Access-Control-Allow-Credentials") != "" {
		line += " ACAC=true"
	}
	logger.Println(line)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if cookieErr == nil {
		io.WriteString(w, `{"user":"asha","email":"asha@example.com"}`)
	} else {
		io.WriteString(w, `{"user":null}`)
	}
}

func main() {
	ln, err := net.Listen("tcp", "127.0.0.1:9402")
	if err != nil {
		log.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(handler), ErrorLog: log.New(io.Discard, "", 0)}
	log.Fatal(srv.ServeTLS(ln, "cert.pem", "key.pem"))
}
```

> [!warning] Toy code
> The `/reflect/` and `/null/` policies are the vulnerabilities being demonstrated. The login endpoint issues a session to anyone.

`run.sh` uses the same throwaway-certificate approach as [[02 - Origins, Sites and the Same-Origin Policy]], with one Chrome profile for both visits so that Asha's cookie persists:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
openssl x509 -in cert.pem -noout -checkend 600 >/dev/null 2>&1 || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj "/CN=cors demo" \
  -addext "subjectAltName=DNS:app.example.com,DNS:api.example.com,DNS:evil.example" -keyout key.pem -out cert.pem 2>/dev/null
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
PROFILE=$(mktemp -d -p "$PWD")
chrome() {
  google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
    --host-resolver-rules="MAP *.example.com 127.0.0.1, MAP evil.example 127.0.0.1" \
    --ignore-certificate-errors-spki-list="$SPKI" \
    --virtual-time-budget=8000 --dump-dom "$1" 2>/dev/null \
    | sed -n '/<pre id="out">/,/<\/pre>/p' | sed 's/<[^>]*>//g; s/&amp;/\&/g; s/&quot;/"/g; /^$/d'
}
go build -o corsdemo . || exit 1
: > server.log
./corsdemo >> server.log 2>&1 &
SERVER=$!
sleep 1
echo "== Asha's browser on https://app.example.com (logs in to the API, then calls it)"
chrome "https://app.example.com:9402/"
echo; echo "== Server log"; cat server.log; : > server.log
echo; echo "== Same browser, Asha visits https://evil.example"
chrome "https://evil.example:9402/"
sleep 2; echo; echo "== Server log"; cat server.log
kill $SERVER; wait $SERVER 2>/dev/null
rm -rf "$PROFILE"
```

Output (Google Chrome 148.0.7778.178, Go 1.27.4, captured 2026-11-29; three consecutive runs produced identical output):

```text
== Asha's browser on https://app.example.com (logs in to the API, then calls it)
APP  GET  /allow/me        read {"user":"asha","email":"asha@example.com"}
APP  PUT  /allow/notes     read {"user":"asha","email":"asha@example.com"}
APP  PUT  /none/notes      TypeError: Failed to fetch

== Server log
[api] GET     /allow/me Origin=https://app.example.com:9402 cookie=true -> ACAO=https://app.example.com:9402 ACAC=true
[api] OPTIONS /allow/notes Origin=https://app.example.com:9402 cookie=false ACR-Method=PUT ACR-Headers=content-type -> ACAO=https://app.example.com:9402 ACAC=true
[api] PUT     /allow/notes Origin=https://app.example.com:9402 cookie=true body={"note":"hi"} -> ACAO=https://app.example.com:9402 ACAC=true
[api] OPTIONS /none/notes Origin=https://app.example.com:9402 cookie=false ACR-Method=PUT ACR-Headers=content-type -> ACAO=

== Same browser, Asha visits https://evil.example
EVIL GET  /null/me       include read {"user":"asha","email":"asha@example.com"}   (sandboxed iframe, Origin: null)
EVIL GET  /none/me       include TypeError: Failed to fetch
EVIL GET  /allow/me      include TypeError: Failed to fetch
EVIL GET  /star/me       omit    read {"user":null}
EVIL GET  /star-creds/me include TypeError: Failed to fetch
EVIL GET  /reflect/me    include read {"user":"asha","email":"asha@example.com"}

== Server log
[api] GET     /null/me Origin=null cookie=true -> ACAO=null ACAC=true
[api] GET     /none/me Origin=https://evil.example:9402 cookie=true -> ACAO=
[api] GET     /allow/me Origin=https://evil.example:9402 cookie=true -> ACAO=
[api] GET     /star/me Origin=https://evil.example:9402 cookie=false -> ACAO=*
[api] GET     /star-creds/me Origin=https://evil.example:9402 cookie=true -> ACAO=* ACAC=true
[api] GET     /reflect/me Origin=https://evil.example:9402 cookie=true -> ACAO=https://evil.example:9402 ACAC=true
```

### Reading the output

**The legitimate app (first block).**

- `GET /allow/me` with credentials: a simple request, sent with the cookie, answered with Asha's exact origin and `Access-Control-Allow-Credentials: true`, so the page read it.
- `PUT /allow/notes` with a JSON body: the server log shows the **preflight** first, `OPTIONS` with `ACR-Method=PUT ACR-Headers=content-type` and **no cookie** (`cookie=false`), as the standard requires. Only after the preflight succeeded did the `PUT` arrive, with the cookie and the body.
- `PUT /none/notes`: the preflight got no CORS headers, so the browser never sent the `PUT`. The server saw only the `OPTIONS`. This is the one case where CORS stops a request from reaching your handler, and only because the request was not "simple".

**Mallory's page (second block).** Every request reached the API, and every credentialed one carried Asha's cookie (`cookie=true`). What differed was only what the page could read.

| Policy | What Mallory's page got | Why |
|---|---|---|
| `/none/` | `TypeError` | No `Access-Control-Allow-Origin` |
| `/allow/` | `TypeError` | Her origin is not on the list. The server still processed the request with Asha's cookie |
| `/star/`, no credentials | `{"user":null}` | Readable, but anonymous: with `credentials: "omit"` no cookie was sent, so `*` exposed only what curl could see anyway |
| `/star-creds/` | `TypeError` | The browser refuses `*` with credentials. Chrome's console says: "The value of the 'Access-Control-Allow-Origin' header in the response must not be the wildcard '*' when the request's credentials mode is 'include'" |
| `/reflect/` | `{"user":"asha","email":"asha@example.com"}` | **Full read of Asha's data.** The server echoed `Origin: https://evil.example:9402` back with `Allow-Credentials: true` |
| `/null/`, from a sandboxed iframe | `{"user":"asha","email":"asha@example.com"}` | **Full read.** Mallory's page created an iframe with `sandbox="allow-scripts"`, whose opaque origin sends `Origin: null`. Any website can do this, so allow-listing `null` is the same as allow-listing everyone |

The reflect pattern usually starts as a well-meant shortcut: "we have many front-ends, so echo the `Origin` back instead of maintaining a list". With credentials enabled, it gives every website on the internet read access to your users' data through their own browsers.

## Dangerous configurations

| Configuration | Effect | Fix |
|---|---|---|
| Reflect `Origin` with `Allow-Credentials: true` | Every site reads logged-in users' data | Exact allow-list, compared as full origins |
| Allow `null` | Every site, via a sandboxed iframe | Never allow `null` |
| Suffix or substring matching (`endsWith("example.com")`, regexes like `^https://.*example.com`) | `https://evilexample.com`, `https://example.com.evil.example` and similar get in | Parse the origin and compare scheme, host and port exactly, or match a list of exact strings |
| Allowing every subdomain (`https://*.example.com`) with credentials | Any subdomain compromise (a forgotten marketing page, user content, a takeover of a dangling DNS record) reads user data | List the subdomains that need access |
| Allowing `http://` origins on an HTTPS API | A network attacker who injects script into the plain-HTTP origin reads the API | HTTPS origins only |
| `*` on responses that depend on the client's network position (an intranet API) | A public website, loaded on an employee's laptop, reads internal data without any cookie | No CORS on internal resources unless deliberately designed |
| Missing `Vary: Origin` with a dynamic allow-list | Cached responses carry the wrong `Access-Control-Allow-Origin` | Always `Vary: Origin` when the header depends on the request |
| Treating CORS as access control ("only our front-end can call this") | Non-browser clients ignore CORS, and simple requests execute anyway | Authenticate and authorise every request on the server |

## CORS does not stop CSRF

This bears repeating because it is the most common misunderstanding. In the demo, Mallory's credentialed requests to `/none/me` and `/allow/me` arrived at the server with Asha's cookie, and the server ran its handler. Had those been `POST /transfer` with a form-encoded body (a simple request), the transfer would have happened. CORS only withheld the response from Mallory's page, and she did not need it.

CSRF is stopped by things the server checks on the request itself: `SameSite` cookies, CSRF tokens, `Origin` and `Sec-Fetch-Site` checks. [[06 - CSRF]] covers them. A strict CORS policy helps in exactly one way: requests that need a preflight (JSON bodies, custom headers, `PUT` and `DELETE`) are not sent at all to origins the policy rejects. An API that accepts only `application/json` and rejects form-encoded and `text/plain` bodies therefore gets some CSRF protection from the preflight. That is a side effect, and the next chapter shows why you should not rely on it alone.

## What each party trusts

| Party | Trusts | Should not trust |
|---|---|---|
| The browser | The server's `Access-Control-*` headers, as the server's own policy for its responses | Anything a page claims about its origin; the browser sets `Origin` itself |
| The API server | That a browser's `Origin` header is genuine, so an allow-list check is meaningful for browser traffic | `Origin` from non-browser clients; that CORS stops requests from executing; that `same-site` origins are its own front-ends |
| The user | That sites they visit cannot read their data from other sites | Nothing here is in their control; the API's CORS policy decides |

## How it looks in Ory

### Kratos (v26.2.0)

Kratos's public API serves self-service flows and `/sessions/whoami`, both of which use the session cookie. Single-page apps on another origin that call Kratos with `fetch` need CORS. Options under `serve.public.cors`, with the defaults documented in `embedx/config.schema.json` (the fallback lists in `driver/config/config.go` differ slightly; set the values you need explicitly):

| Key | Default |
|---|---|
| `enabled` | `false` |
| `allowed_origins` | `["*"]`. "An origin may contain a wildcard (*) to replace 0 or more characters (i.e.: http://*.domain.com). Only one wildcard can be used per origin." |
| `allowed_methods` | `POST, GET, PUT, PATCH, DELETE` |
| `allowed_headers` | `Authorization, Content-Type, Max-Age, X-Session-Token, X-XSRF-TOKEN, X-CSRF-TOKEN` |
| `exposed_headers` | `Content-Type` |
| `allow_credentials` | `true` |
| `max_age` | `0` (preflight on every request) |
| `debug` | `false` |

Kratos passes these options to the `rs/cors` library, v1.11.1 (`cmd/daemon/serve.go`, `go.mod`). With `allowed_origins` left at `*` and credentials on, `rs/cors` sends `Access-Control-Allow-Origin: *` together with `Access-Control-Allow-Credentials: true` (its `cors.go` sets the literal `*` whenever "allow all" is configured). That is the `/star-creds/` row in the demo: browsers refuse it, so credentialed calls fail closed rather than leaking. When you enable CORS on Kratos, set `allowed_origins` to the exact origins of your front-ends. The wildcard form is a plain string pattern, so `https://*example.com` would also match `https://evilexample.com`. If you use a wildcard at all, include the dot: `https://*.example.com`.

> [!tip] Often you do not need CORS for Kratos at all
> If the UI and Kratos's public API are served from the same origin, for example through one reverse proxy at `auth.example.com`, there is nothing to relax. That layout also lets the session cookie stay host-only ([[03 - Cookies in Depth]]).

### Hydra (v26.2.0)

Hydra's public endpoints (token, userinfo, revocation, discovery and the JSON Web Key Set, JWKS) are called with `fetch` by browser-based OAuth clients. `serve.public.cors` and `serve.admin.cors` take the same keys as Kratos. The built-in defaults in `driver/config/serve.go` are: `AllowedOrigins: []` (empty), credentials `true`, and a broad method list.

Hydra adds per-client CORS on the public port: each OAuth client can list `allowed_cors_origins`, and when CORS is enabled the middleware in `x/oauth2cors/cors.go` allows a request's origin if it matches the global list or, for requests that identify a client (a `client_id` form field, HTTP Basic client authentication, or a bearer token it can introspect), that client's list. Read that middleware closely and one detail matters: `alwaysAllow := len(opts.AllowedOrigins) == 0`. If you enable `serve.public.cors` without setting `allowed_origins`, every origin is allowed. Because Hydra installs an origin-check function, `rs/cors` answers with the request's own origin rather than `*`, plus `Access-Control-Allow-Credentials: true`. That is the reflect pattern from the demo. The run below confirms it against Hydra built from the v26.2.0 source.

`hydra.yml` (in-memory database, CORS switched on, nothing else):

```yaml
dsn: memory
serve:
  public:
    port: 9403
    host: 127.0.0.1
    cors:
      enabled: true
  admin:
    port: 9404
    host: 127.0.0.1
urls:
  self:
    issuer: http://127.0.0.1:9403/
secrets:
  system:
    - this-is-a-demo-secret-of-32-chars
```

`run.sh` starts Hydra and probes three public endpoints with a hostile `Origin`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
$HYDRA serve all --dev -c "${1:-hydra.yml}" > hydra.log 2>&1 &
PID=$!
for i in $(seq 1 30); do curl -sf http://127.0.0.1:9403/health/ready >/dev/null && break; sleep 0.5; done
for path in /.well-known/openid-configuration /userinfo; do
  echo "== GET $path with Origin: https://evil.example"
  curl -s -o /dev/null -D - -H 'Origin: https://evil.example' "http://127.0.0.1:9403$path" \
    | grep -i -E '^(HTTP|access-control-allow-(origin|credentials)|vary)' | tr -d '\r'
done
echo "== OPTIONS /oauth2/token preflight with Origin: https://evil.example"
curl -s -o /dev/null -D - -X OPTIONS -H 'Origin: https://evil.example' \
  -H 'Access-Control-Request-Method: POST' "http://127.0.0.1:9403/oauth2/token" \
  | grep -i -E '^(HTTP|access-control-allow-(origin|credentials|methods))' | tr -d '\r'
kill $PID; wait $PID 2>/dev/null
```

Output with `hydra.yml` (Hydra v26.2.0 built from the tag with `go build -tags sqlite`, captured 2026-11-29):

```text
== GET /.well-known/openid-configuration with Origin: https://evil.example
HTTP/1.1 200 OK
Access-Control-Allow-Credentials: true
Access-Control-Allow-Origin: https://evil.example
Vary: Origin
Vary: Origin
== GET /userinfo with Origin: https://evil.example
HTTP/1.1 401 Unauthorized
Access-Control-Allow-Credentials: true
Access-Control-Allow-Origin: https://evil.example
Vary: Origin
Vary: Origin
== OPTIONS /oauth2/token preflight with Origin: https://evil.example
HTTP/1.1 204 No Content
Access-Control-Allow-Credentials: true
Access-Control-Allow-Methods: POST
Access-Control-Allow-Origin: *
```

The same probes after adding `allowed_origins: [https://app.example.com]` under `serve.public.cors` (`./run.sh hydra-fixed.yml`):

```text
== GET /.well-known/openid-configuration with Origin: https://evil.example
HTTP/1.1 200 OK
Vary: Origin
Vary: Origin
== GET /userinfo with Origin: https://evil.example
HTTP/1.1 401 Unauthorized
Vary: Origin
Vary: Origin
== OPTIONS /oauth2/token preflight with Origin: https://evil.example
HTTP/1.1 204 No Content
```

With the default, both `GET`s echo `https://evil.example` with credentials allowed, and the token endpoint's preflight answers `*` with credentials. With an explicit list, the hostile origin gets no CORS headers at all, so the browser blocks the read and fails the preflight.

How much this matters depends on the endpoint. Hydra's public API endpoints authenticate with client credentials or bearer tokens, not cookies, so a reflected origin does not by itself hand Mallory a user's data: she still needs a token. But it removes a layer you probably believed was there, and it becomes serious the moment anything cookie-authenticated is served behind the same CORS policy. When you enable CORS on Hydra, always set `serve.public.cors.allowed_origins` explicitly, and use per-client `allowed_cors_origins` for single-page clients.

## In the homelab

The homelab tools (Grafana, Airflow, vmui) are traditional server-rendered apps or single-page apps calling their own origin, so none needs cross-origin access today. In the capstone, CORS becomes relevant in two places: if a single-page UI for Kratos is served from a different host than Kratos's public API, and if a browser-based OAuth client calls Hydra's token endpoint. Both can be avoided by putting the Kratos UI and API behind one host and by having server-side clients talk to Hydra; [[02 - Capstone Architecture Options and Trust Boundaries]] lays out the hostname options. If you do enable CORS on either, list exact origins under `sanskararora.in`; never use a `*.sanskararora.in` wildcard, which would include the public main site and every future subdomain.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `TypeError: Failed to fetch` and a CORS message in the console, but the server log shows the request | Missing or non-matching `Access-Control-Allow-Origin`. The request was processed; only the read was blocked |
| Only an `OPTIONS` request in the server log, then nothing | Preflight failed: no CORS headers on `OPTIONS`, a non-2xx status, or the method or header not allowed. Often an auth middleware rejects `OPTIONS` with 401 because preflights carry no credentials |
| Works without cookies, fails with `credentials: "include"` | `*` used with credentials, or `Access-Control-Allow-Credentials` missing or not exactly `true` |
| Cookies not sent on a credentialed cross-site `fetch` even though CORS is correct | The cookie is `SameSite=Lax` or `Strict`, or the browser blocks third-party cookies ([[09 - Third-Party Cookies and Browser Privacy Changes]]) |
| Works for one front-end, intermittently fails for another | Missing `Vary: Origin`, so a cached response with the other origin's header is reused |
| A security scan reports "CORS misconfiguration" | Reflected origin, `null` allowed, or a suffix match |
| Response readable but a header missing in JavaScript | Not listed in `Access-Control-Expose-Headers` |

## Debugging

- **Read the console message in full.** Chrome names the exact failed check, as in the `/star-creds/` case above.
- **Check the server log, not just the browser.** A CORS error on a simple request means the handler ran. On a preflighted request, look for the `OPTIONS` and its response.
- **Reproduce with curl:** `curl -s -D - -o /dev/null -H 'Origin: https://evil.example' https://api.example.com/me` shows exactly what the server sends for a hostile origin. For a preflight, add `-X OPTIONS -H 'Access-Control-Request-Method: PUT'`. A response that echoes `evil.example` with `Access-Control-Allow-Credentials: true` is the reflect bug.
- **Test `null` explicitly:** `-H 'Origin: null'`.
- **Check `Vary`** on every response whose CORS headers depend on the request.
- **For Kratos, set `serve.public.cors.debug: true`** temporarily; `rs/cors` then logs each decision.

## When to use CORS

| Situation | Use |
|---|---|
| Public, non-personalised data (an OpenID Connect (OIDC) discovery document, a public JWKS) | `Access-Control-Allow-Origin: *`, no credentials |
| A single-page app calling your own API on another subdomain with cookies | Exact allow-list of the app's origin(s), credentials, `Vary: Origin`, and still CSRF defences |
| A single-page app calling an API with bearer tokens | Exact allow-list, no credentials needed (tokens go in `Authorization`, which needs a preflight anyway) |
| UI and API that could share an origin | Serve them from one origin through a reverse proxy, and skip CORS entirely |
| Internal APIs | No CORS, unless a specific internal front-end needs it, and then an exact allow-list |
| "Only our front-end may call this API" | Not CORS. Authentication and authorisation on the server |

## Key takeaways

- CORS lets a server relax the same-origin policy's read restriction for specific origins. It never stops simple requests from being sent and processed, and non-browser clients ignore it.
- Simple requests (`GET`, `HEAD`, `POST` with form or `text/plain` bodies and safelisted headers) go straight through. Everything else is preceded by an `OPTIONS` preflight without credentials, and only sent if the preflight allows it.
- With credentials, `Access-Control-Allow-Origin` must be one exact origin and `Access-Control-Allow-Credentials: true` must be present. `*` with credentials is refused by browsers.
- Reflecting the `Origin` with credentials, or allowing `null`, lets any website read your users' data through their browsers. The demo did both in a real Chrome.
- Use `Vary: Origin` whenever the CORS headers depend on the request.
- CORS is not CSRF protection and not access control.
- Kratos CORS is off by default and fails closed if enabled with defaults. Hydra with CORS enabled and no `allowed_origins` reflects every origin with credentials: always set the list.

## Common misconceptions

- **"CORS protects my API from other websites."** It protects the response from being read by other websites' scripts. The request itself executes.
- **"CORS errors mean the request was blocked."** For simple requests, the server has already processed it.
- **"`Access-Control-Allow-Origin: *` is the most permissive setting."** With credentials it is refused. Reflecting the `Origin` with credentials is far worse.
- **"If CORS is configured, I do not need CSRF protection."** CSRF needs no response.
- **"CORS stops curl."** CORS is enforced by browsers only.
- **"Allowing `null` is harmless, it is just for local files."** Any site can produce `Origin: null` with a sandboxed iframe.

## Self-check questions

1. Which of these needs a preflight: a `POST` with `Content-Type: application/x-www-form-urlencoded`; a `POST` with `Content-Type: application/json`; a `GET` with an `Authorization` header; a `DELETE`?
2. In the demo, why did Mallory's request to `/allow/me` carry Asha's cookie, and why is that a problem even though the page could not read the response?
3. Why can `Access-Control-Allow-Origin: *` not be used with credentials, and what do browsers do if a server sends both?
4. A developer writes `if origin.endsWith(".example.com") { allow }`. Give two origins an attacker could use to defeat it, or explain what else it lets in.
5. What does `Vary: Origin` prevent, and when is it required?
6. You enable `serve.public.cors.enabled: true` on Hydra and nothing else. What does Hydra send for a request with `Origin: https://evil.example`, and what should you change?

> [!success]- Answers
> 1. The form-encoded `POST` is simple and needs no preflight. The JSON `POST`, the `GET` with `Authorization` (not a safelisted header) and the `DELETE` (not a safelisted method) all need preflights.
> 2. A `GET` with no custom headers is a simple request, so the browser sent it immediately, and the cookie was attached because it was `SameSite=None`. The server ran its handler with Asha's session. For a state-changing simple request, that is CSRF: the damage is done without the response.
> 3. Because `*` means "anyone", and sharing responses that depend on the user's credentials with anyone would expose every user's data to every site. The Fetch standard forbids the combination, and browsers refuse to expose the response, as the `/star-creds/` case showed.
> 4. `endsWith(".example.com")` is better than `endsWith("example.com")` (which allows `https://evilexample.com`), but it still allows every subdomain, including any compromised, user-controlled or taken-over one, and it ignores the scheme, so `http://anything.example.com` passes. An exact list of origins is safer.
> 5. It tells caches that the response varies by the request's `Origin`, so a response carrying one origin's `Access-Control-Allow-Origin` (or none, from a non-CORS request) is not reused for another origin. It is required whenever the CORS headers are computed from the request rather than static.
> 6. It answers with `Access-Control-Allow-Origin: https://evil.example` and `Access-Control-Allow-Credentials: true`, because an empty `allowed_origins` makes the per-client middleware allow every origin. Set `serve.public.cors.allowed_origins` to your exact front-end origins, and use per-client `allowed_cors_origins` for browser clients.

## Exercises

1. Add a `/suffix/` policy to the demo that allows any origin ending in `example.com`, register `evilexample.com` in the Chrome host rules and the certificate, and show it reading Asha's data. Then fix it with an exact list.
2. Change the API's cookie to `SameSite=Lax` and rerun Mallory's page. Which rows change, and why? What does this tell you about relying on `SameSite` versus CORS?
3. Add an auth middleware that returns 401 for requests without a cookie, placed before the CORS handling. Show that the legitimate app's `PUT` now fails, explain why using the server log, and fix the order.
4. Start Hydra locally with `serve.public.cors.enabled: true` and an explicit `allowed_origins: [https://app.example.com]`, and repeat the curl checks from this chapter. Then create a client with `allowed_cors_origins` and check the token endpoint with and without that origin.

## What changed in your mental model?

Before: CORS is a security feature that stops other websites from calling my API, and the CORS error in the console means the call was blocked. After: CORS is a server-controlled relaxation of the browser's read restriction. Simple requests are always sent and executed. Preflights only gate the requests that an HTML form could not have sent. Every permissive setting is a hole, and with credentials the worst holes (reflecting the origin, allowing `null`) hand any website the logged-in user's data. CORS neither prevents CSRF nor controls access.

## Can you explain this to a teammate?

A teammate's API reflects the request's `Origin` header "so that all our preview deployments work", with credentials enabled. Using the `/reflect/` and `/null/` lines from the demo, explain in two minutes what any website can now do to a logged-in user, and propose a configuration that still supports preview deployments safely.

## Red-team this design

> A company's API at `api.example.com` uses a session cookie with `SameSite=None; Secure; HttpOnly`. Its CORS middleware allows any origin that matches the regular expression `https://.*\.example\.com` and also `null` "for the Electron desktop app", always with credentials. The API's `OPTIONS` handler sits behind the authentication middleware. State-changing endpoints accept both JSON and form-encoded bodies. Responses are cached by a content delivery network (CDN) keyed on URL only.

What can go wrong?

> [!success]- Discussion
> - **`null` allowed with credentials:** any website, through a sandboxed iframe, reads logged-in users' data. The desktop app should use its own auth (tokens), not a browser origin exception.
> - **Unanchored, unescaped regex:** `https://.*\.example\.com` without `^…$` anchors matches `https://evil.example.com.attacker.example` in many regex engines' search mode, and it allows every subdomain, including user content and taken-over hostnames.
> - **`SameSite=None`:** cookies ride on every cross-site request, so the CORS policy is the only thing standing between attackers and user data, and it is broken.
> - **CSRF:** form-encoded bodies are simple requests, executed regardless of CORS. State-changing endpoints need CSRF tokens or origin checks, and should reject form encodings they do not need.
> - **`OPTIONS` behind authentication:** preflights carry no cookies, so every preflighted request (JSON, `PUT`, `DELETE`) fails for legitimate front-ends. Teams "fix" this by loosening the policy further.
> - **CDN keyed on URL only, without `Vary: Origin`:** responses with one origin's CORS headers, or with personalised data, can be served to others. Personalised responses must not be cached by a shared cache at all.

## Common interview and system-design question

*"Explain CORS. Our single-page app (SPA) on `app.example.com` calls `api.example.com` with cookies. How do you configure it securely?"* A strong answer explains that CORS relaxes the same-origin read restriction and is enforced by browsers only; describes simple requests versus preflights; and gives the configuration: an exact allow-list containing `https://app.example.com`, `Access-Control-Allow-Credentials: true`, explicit methods and headers, `Vary: Origin`, `OPTIONS` handled before authentication, and a sensible `Max-Age`. It adds that the session cookie should be `SameSite=Lax` (same-site requests still carry it), that CSRF defences are still needed, and that serving the SPA and API from one origin through a proxy avoids CORS altogether. Strong candidates name the reflect and `null` pitfalls unprompted.

## What to build next

Keep the demo's server. As an exercise, add a `POST /transfer` endpoint to it and show Mallory's page performing a transfer through every CORS policy, including `/none/`. [[06 - CSRF]] runs that attack against a cookie-authenticated bank demo of its own and then stops it with real CSRF defences.

**Next:** [[06 - CSRF]]
