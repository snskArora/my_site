#iam-ory #web-security #kratos

# HTTP for identity engineers

> [!abstract] What you will learn
> - Which parts of HTTP identity protocols actually depend on: methods, the headers that carry identity, and the status codes that change what a client does next.
> - The difference between 401 and 403, and why it matters to clients and to attackers.
> - How the browser acts as a messenger between parties that never talk directly, and what that implies for every login flow.
> - Exactly what a browser does with a 302, 303, 307 and 308 after a form post, shown with real Chrome, curl and Go runs, and why a login server must never answer with 307.
> - Where data in a URL leaks (`Referer`, logs, history), and what `Referrer-Policy` changes.
> - What TLS guarantees and what it does not, what a TLS-terminating proxy changes, and how HSTS closes the plain-HTTP gap.
> - How Kratos and Hydra use redirects, content negotiation and caching headers, and what to fix in the homelab's public HTTP setup.

## The problem

You already know HTTP well enough to build an API. Identity work needs a narrower but deeper knowledge of it, because identity protocols are built from HTTP features most APIs never touch: redirects that carry secrets between hosts, forms that post to other domains, cookies that the browser attaches on its own, and headers that leak the previous page's URL to the next one.

The defining feature of browser-based login is that the parties in it often cannot talk to each other directly. The identity provider on `auth.example.com` and the application on `app.example.com` are separate servers, maybe in separate companies. The only thing connecting them during login is the user's browser, which carries messages between them by following redirects and submitting forms. Every one of those hops is ordinary HTTP, and every security property of the flow depends on how the browser handles it.

This chapter covers the parts of HTTP that identity flows lean on, including two behaviours that have caused real vulnerabilities: what happens to a form's contents when the response is a redirect, and what the `Referer` header reveals.

## Requests, methods and safety

An HTTP request has a method, a target URI, header fields and optionally content (a body). The specification that defines all of this is [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110) (HTTP Semantics, 2022). Together with its companions RFC 9111 (caching) and RFC 9112 (HTTP/1.1 message syntax), it replaced the older RFC 7230 to 7235 series. Its definitions apply to HTTP/1.1, HTTP/2 and HTTP/3 alike.

Two methods matter most in browser identity flows:

| Method | Meaning ([RFC 9110 §9.3](https://www.rfc-editor.org/rfc/rfc9110#section-9.3)) | Safe? | Identity use |
|---|---|---|---|
| `GET` | Retrieve a representation of the target | Yes | Following redirects, loading login pages, authorization requests, the callback with `?code=` |
| `POST` | Process the enclosed content | No | Submitting credentials, token requests, logout, consent decisions |

A **safe** method is one whose "defined semantics are essentially read-only" ([RFC 9110 §9.2.1](https://www.rfc-editor.org/rfc/rfc9110#section-9.2.1)). That definition has a direct security consequence: browsers, link prefetchers, previews in chat apps and crawlers all feel free to issue `GET` requests on the user's behalf. A `GET /logout` or `GET /delete-account` endpoint will eventually be triggered by something other than the user. Anything that changes state, including logout, belongs behind `POST` with cross-site request forgery (CSRF) protection ([[06 - CSRF]]).

HTML forms can only send `GET` and `POST`. Any `PUT` or `DELETE` from a browser page comes from JavaScript, which falls under cross-origin resource sharing (CORS) rules ([[05 - CORS]]). That asymmetry is why CSRF attacks are almost always form posts.

### Request content types you will meet

| `Content-Type` | Where | Notes |
|---|---|---|
| `application/x-www-form-urlencoded` | HTML forms, OAuth token endpoint requests ([RFC 6749 §4.1.3](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.3)), the SAML (Security Assertion Markup Language) POST binding | `key=value&key2=value2`, percent-encoded. The OAuth token endpoint requires this format, not JSON. A cross-site HTML form can send it without a CORS preflight. |
| `application/json` | Kratos API flows, Hydra admin API, most REST APIs | A cross-origin `fetch` with this type needs a CORS preflight. |
| `multipart/form-data` | File uploads | Also sendable by a plain HTML form. |

## The headers that carry identity

Most of identity lives in a dozen header fields. Each is covered in depth later; this table is the map.

| Header | Direction | What it carries | Covered in |
|---|---|---|---|
| `Host` | request | Which site the client wants. Reverse proxies route on it, and apps use it to build absolute URLs, which is why a forged `Host` can poison password-reset links. | this chapter, [[08 - Open Redirects, Fixation, Hijacking and Replay]] |
| `Cookie` / `Set-Cookie` | request / response | Session identifiers and flow state, attached by the browser automatically | [[03 - Cookies in Depth]] |
| `Authorization` / `WWW-Authenticate` | request / response | Credentials (`Basic`, `Bearer`, or `DPoP` for proof-of-possession tokens) and the server's challenge | this chapter, [[14 - Access, ID and Refresh Tokens]] |
| `Location` | response | Where to go next on a redirect; the browser's messenger role depends on it | this chapter |
| `Origin` | request | The origin that initiated a request; set by the browser and not forgeable by page script | [[02 - Origins, Sites and the Same-Origin Policy]], [[06 - CSRF]] |
| `Referer` (sic) | request | The URL of the page that caused the request, subject to `Referrer-Policy` | this chapter |
| `Sec-Fetch-Site`, `Sec-Fetch-Mode`, `Sec-Fetch-Dest` | request | Fetch Metadata: whether a request is same-origin, same-site or cross-site, and what kind it is | [[06 - CSRF]] |
| `Cache-Control` | response | Whether a response containing tokens may be stored | this chapter |
| `Accept` | request | What format the client wants; Kratos uses it to choose between a redirect and JSON | this chapter |
| `Strict-Transport-Security` | response | "Only ever contact me over HTTPS" | this chapter |
| `X-Forwarded-For`, `X-Forwarded-Proto`, `Forwarded` | request | What a proxy saw: client IP, original scheme. Trust them only from your own proxy. | this chapter |

## Status codes that change behaviour

Clients treat status codes as instructions, so choosing the wrong one changes what the browser does next. These are the ones that matter in identity:

| Code | Meaning | Identity use |
|---|---|---|
| 200 OK | Success | A token response; a rendered login page |
| 204 No Content | Success, no body | Logout APIs, revocation |
| 301 / 308 | Moved permanently | HTTP to HTTPS redirects. Browsers cache them, so a wrong one is hard to undo. Never use them in login flows. |
| 302 Found | Temporarily elsewhere | Classic OAuth redirects (RFC 6749's examples use it) |
| 303 See Other | Go and `GET` this other resource | Redirect after a form `POST`; Kratos and Hydra use it |
| 307 Temporary Redirect | Same as 302, but keep the method and body | Dangerous after a credential post (below) |
| 400 Bad Request | Malformed request | OAuth error responses at the token endpoint (`invalid_grant`, `invalid_client`, …) |
| 401 Unauthorized | Not authenticated | Missing or invalid credentials; must include `WWW-Authenticate` |
| 403 Forbidden | Authenticated, but not allowed | Authorization denied; CSRF check failed |
| 404 Not Found | Not found, or hidden | Hiding the existence of a resource from someone not allowed to see it |
| 422 Unprocessable Content | Valid syntax, cannot be processed | Kratos: "the browser must go to this URL" for AJAX callers (below) |
| 429 Too Many Requests | Rate limited | Login throttling, token endpoint abuse |

### 401 versus 403

The names are historical accidents, and they mislead: "401 Unauthorized" is about authentication, not authorization. RFC 9110 defines them precisely.

- **401:** "the request has not been applied because it lacks valid authentication credentials for the target resource. The server generating a 401 response MUST send a WWW-Authenticate header field … containing at least one challenge" ([§15.5.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.2)). It means "I do not know who you are. Authenticate like this, then retry."
- **403:** "the server understood the request but refuses to fulfill it. … If authentication credentials were provided in the request, the server considers them insufficient to grant access. The client SHOULD NOT automatically repeat the request with the same credentials" ([§15.5.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.4)). It means "I know who you are, and the answer is no."

The difference matters to clients. A well-written API client that gets a 401 refreshes its token and retries once. If it gets a 401 for what is really a permission problem, it refreshes tokens in a loop. For bearer tokens, the challenge format is defined in [RFC 6750 §3](https://www.rfc-editor.org/rfc/rfc6750#section-3), for example `WWW-Authenticate: Bearer error="invalid_token"` for an expired token or `error="insufficient_scope"` for a missing scope (the latter returned with 403).

The difference also matters to attackers. RFC 9110 lets a server that wants to "hide" a forbidden resource answer 404 instead ([§15.5.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.4)). A 403 on `/orgs/acme/admin` and a 404 on `/orgs/nonexistent/admin` together tell an attacker that `acme` exists. Decide per resource whether its existence is itself sensitive.

## The browser as messenger

Here is the shape of every browser-based login protocol (OAuth, OpenID Connect, SAML, and Kratos's own flows), reduced to its HTTP:

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as app.example.com
    participant I as auth.example.com
    B->>A: GET /dashboard
    A-->>B: 302 Location: https://auth.example.com/authorize?client_id=app&state=xyz
    B->>I: GET /authorize?client_id=app&state=xyz
    I-->>B: 200 login form
    B->>I: POST /login (username, password)
    I-->>B: 303 Location: https://app.example.com/callback?code=abc&state=xyz
    B->>A: GET /callback?code=abc&state=xyz
    A->>I: POST /token (code, client credentials), server to server
    I-->>A: 200 tokens
    A-->>B: 303 Location: /dashboard, Set-Cookie: session=…
```

Steps 2, 3, 6 and 7 are the **front channel**: messages carried by the browser in URLs and forms. Steps 8 and 9 are the **back channel**: a direct server-to-server call the browser never sees. You met both in [[10 - SSO Concepts]]. The distinction drives a lot of protocol design:

- Anything in the front channel passes through the user's device, browser extensions, browser history, possibly proxies and server logs. It can be read, replayed or altered by whoever controls the browser. That is why the front channel carries only a short-lived, single-use `code`, and the tokens travel over the back channel.
- The receiving party cannot tell whether a front-channel message really came from the other party. The browser could have been sent there by an attacker's page. That is what `state` and `nonce` defend against ([[03 - Authorization Code Flow with PKCE]]).
- The `Location` header is the whole transport. If an attacker can choose its value, they choose where the next secret goes ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).

Two rules for `Location` come from [RFC 9110 §10.2.2](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.2). A relative value is resolved against the request's URI, so `Location: /dashboard` on a response from `auth.example.com` means `https://auth.example.com/dashboard`, not the app. And a `Location` without a fragment inherits the original request's fragment: "the redirection inherits the original reference's fragment, if any". Tokens that older flows put in the fragment (`#access_token=…`) can therefore travel through further redirects, which is one reason those flows are deprecated.

## What a redirect does to a form post

This is where HTTP history becomes a security problem. A user submits a login form (`POST` with the password in the body), and the server answers with a redirect to the application. Does the browser follow it with a `GET`, discarding the body, or does it repeat the `POST`, body included, to the new location?

RFC 9110 gives a different answer for each code:

- **302:** "For historical reasons, a user agent MAY change the request method from POST to GET for the subsequent request. If this behavior is undesired, the 307 (Temporary Redirect) status code can be used instead." ([§15.4.3](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.3)). 301 has the same note pointing at 308.
- **303:** the user agent "can perform a retrieval request targeting that URI (a GET or HEAD request if using HTTP)". It is "primarily used to allow the output of a POST action to redirect the user agent to a different resource" ([§15.4.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.4)).
- **307:** "the user agent MUST NOT change the request method if it performs an automatic redirection" ([§15.4.8](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.8)). 308 is the permanent equivalent.

Browsers implement the WHATWG Fetch standard, which turns the "MAY" into a precise rule. In its HTTP-redirect fetch algorithm, if the status "is 301 or 302 and request's method is `POST`", or the status "is 303 and request's method is not `GET` or `HEAD`", the browser must "set request's method to `GET` and request's body to null" ([Fetch standard, HTTP-redirect fetch](https://fetch.spec.whatwg.org/#http-redirect-fetch), read 2026-11-29). For 307 and 308 nothing is rewritten.

The OAuth Security Best Current Practice ([RFC 9700 §4.12](https://www.rfc-editor.org/rfc/rfc9700#section-4.12), January 2025) explains why this matters. At an authorization server, the user posts their credentials, and the server redirects to the client. "When the status code 307 is used for redirection instead, the user agent will send the user's credentials via HTTP POST to the client. This discloses the sensitive credentials to the client. If the client is malicious, it can use the credentials to impersonate the user at the authorization server." Its rule: authorization servers "MUST NOT use the HTTP 307 status code for redirection" of such requests, and "SHOULD use HTTP status code 303 (See Other)".

### Seeing it: Chrome, curl and Go after a login form

The program below runs three servers on loopback, deliberately on different origins:

- an "authorization server" on `127.0.0.1:9100`, whose `GET /login` page auto-submits a login form, and whose `POST /login` answers with whichever redirect code the query string asks for, pointing at the client;
- a "client app" on `localhost:9200`, whose `/callback` logs the method, body and `Referer` it received, and whose page embeds a tracking pixel;
- a "third-party tracker" on `127.0.0.1:9300`, which logs the `Referer` of every pixel request.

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

func authServer() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<form method="post" action="/login?%s">
<input name="username" value="asha"><input name="password" value="hunter2">
</form><script>document.forms[0].submit()</script>`, html.EscapeString(r.URL.RawQuery))
	})
	mux.HandleFunc("POST /login", func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		status := map[string]int{"302": 302, "303": 303, "307": 307, "308": 308}[r.URL.Query().Get("status")]
		target := "http://localhost:9200/callback?code=SplxlOBeZQQYbYS6WxSbIA"
		if p := r.URL.Query().Get("policy"); p != "" {
			target += "&policy=" + p
		}
		logger.Printf("[auth]    POST /login user=%s -> %d", r.PostForm.Get("username"), status)
		w.Header().Set("Location", target)
		w.WriteHeader(status)
	})
	return mux
}

func clientApp() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/callback" {
			http.NotFound(w, r)
			return
		}
		body, _ := io.ReadAll(r.Body)
		logger.Printf("[client]  %s /callback body=%q referer=%q", r.Method, body, r.Referer())
		if p := r.URL.Query().Get("policy"); p != "" {
			w.Header().Set("Referrer-Policy", p)
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<p id="seen">%s body=%q</p><img src="http://127.0.0.1:9300/pixel.gif">`,
			r.Method, html.EscapeString(string(body)))
	})
}

func tracker() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/pixel.gif" {
			logger.Printf("[tracker] GET /pixel.gif referer=%q", r.Referer())
		}
		w.Header().Set("Content-Type", "image/gif")
	})
}

func main() {
	servers := map[string]http.Handler{":9100": authServer(), ":9200": clientApp(), ":9300": tracker()}
	for addr, h := range servers {
		ln, err := net.Listen("tcp", "127.0.0.1"+addr)
		if err != nil {
			log.Fatal(err)
		}
		go func() { log.Fatal(http.Serve(ln, h)) }()
	}
	if len(os.Args) > 1 && os.Args[1] == "goclient" {
		for _, s := range []string{"302", "303", "307", "308"} {
			resp, err := http.Post("http://127.0.0.1:9100/login?status="+s,
				"application/x-www-form-urlencoded", strings.NewReader("username=asha&password=hunter2"))
			if err != nil {
				log.Fatal(err)
			}
			resp.Body.Close()
		}
		return
	}
	select {}
}
```

> [!warning] Toy code
> The `policy` parameter is copied into a redirect URL unchecked, and nothing here validates anything. It exists only to show browser behaviour. Never build a redirect from request input like this ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).

`run.sh` drives a real headless Google Chrome (with a throwaway profile), then curl, then Go's own HTTP client:

```bash
#!/usr/bin/env bash
set -u
PROFILE=$(mktemp -d)
chrome() {
  google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
    --virtual-time-budget=3000 --dump-dom "$1" 2>/dev/null | grep -o '<p id="seen">[^<]*</p>'
}
go build -o redirects . || exit 1
: > server.log
./redirects >> server.log 2>&1 &
SERVER=$!
sleep 1
for s in 302 303 307 308; do
  echo "== Chrome, status $s"; chrome "http://127.0.0.1:9100/login?status=$s"
done
echo "== Chrome, status 303, client sets Referrer-Policy: unsafe-url"
chrome "http://127.0.0.1:9100/login?status=303&policy=unsafe-url"
sleep 1
echo; echo "== Server log (Chrome)"; cat server.log; : > server.log
for s in 302 303 307 308; do
  curl -s -o /dev/null -L -d 'username=asha&password=hunter2' "http://127.0.0.1:9100/login?status=$s"
done
echo; echo "== Server log (curl -L -d ...)"; cat server.log
kill $SERVER; wait $SERVER 2>/dev/null
echo; echo "== Server log (Go net/http client)"
./redirects goclient
rm -rf "$PROFILE"
```

Output (Google Chrome 148.0.7778.178, curl 8.14.1, Go 1.27.4, on 2026-11-29):

```text
== Chrome, status 302
<p id="seen">GET body=""</p>
== Chrome, status 303
<p id="seen">GET body=""</p>
== Chrome, status 307
<p id="seen">POST body="username=asha&amp;password=hunter2"</p>
== Chrome, status 308
<p id="seen">POST body="username=asha&amp;password=hunter2"</p>
== Chrome, status 303, client sets Referrer-Policy: unsafe-url
<p id="seen">GET body=""</p>

== Server log (Chrome)
[auth]    POST /login user=asha -> 302
[client]  GET /callback body="" referer="http://127.0.0.1:9100/"
[tracker] GET /pixel.gif referer="http://localhost:9200/"
[auth]    POST /login user=asha -> 303
[client]  GET /callback body="" referer="http://127.0.0.1:9100/"
[tracker] GET /pixel.gif referer="http://localhost:9200/"
[auth]    POST /login user=asha -> 307
[client]  POST /callback body="username=asha&password=hunter2" referer="http://127.0.0.1:9100/"
[tracker] GET /pixel.gif referer="http://localhost:9200/"
[auth]    POST /login user=asha -> 308
[client]  POST /callback body="username=asha&password=hunter2" referer="http://127.0.0.1:9100/"
[tracker] GET /pixel.gif referer="http://localhost:9200/"
[auth]    POST /login user=asha -> 303
[client]  GET /callback body="" referer="http://127.0.0.1:9100/"
[tracker] GET /pixel.gif referer="http://localhost:9200/callback?code=SplxlOBeZQQYbYS6WxSbIA&policy=unsafe-url"

== Server log (curl -L -d ...)
[auth]    POST /login user=asha -> 302
[client]  GET /callback body="" referer=""
[auth]    POST /login user=asha -> 303
[client]  GET /callback body="" referer=""
[auth]    POST /login user=asha -> 307
[client]  POST /callback body="username=asha&password=hunter2" referer=""
[auth]    POST /login user=asha -> 308
[client]  POST /callback body="username=asha&password=hunter2" referer=""

== Server log (Go net/http client)
[auth]    POST /login user=asha -> 302
[client]  GET /callback body="" referer="http://127.0.0.1:9100/login?status=302"
[auth]    POST /login user=asha -> 303
[client]  GET /callback body="" referer="http://127.0.0.1:9100/login?status=303"
[auth]    POST /login user=asha -> 307
[client]  POST /callback body="username=asha&password=hunter2" referer="http://127.0.0.1:9100/login?status=307"
[auth]    POST /login user=asha -> 308
[client]  POST /callback body="username=asha&password=hunter2" referer="http://127.0.0.1:9100/login?status=308"
```

### Reading the output

**Method and body.** All three clients agree. After 302 and 303, the client app received a `GET` with an empty body. After 307 and 308, the client app on a different origin received `POST` with `username=asha&password=hunter2`. If the client app were malicious, or merely logged request bodies, it would now hold the user's password for the authorization server. That is RFC 9700 §4.12's attack, reproduced in three lines. The fix is entirely on the server side: answer a credential post with 303.

Why 303 rather than 302, given that browsers rewrite both? Because only 303 means "switch to GET" for every method, by definition. Fetch rewrites a 302 only after `POST`, and RFC 9110 merely permits it. RFC 9700 notes that "only the status code 303 unambiguously enforces rewriting the HTTP POST request to an HTTP GET request". You will still see 302 used throughout RFC 6749 and in code that redirects after a `GET`, where there is no body to leak.

**The `Referer` header.** Here the clients differ, and this is where URLs leak.

- Chrome sent the client app only the authorization server's origin (`http://127.0.0.1:9100/`), and sent the tracker only `http://localhost:9200/`. This is the browser default policy, `strict-origin-when-cross-origin`: cross-origin requests get only the origin, never the path or query.
- When the client app's callback page set `Referrer-Policy: unsafe-url`, the third-party tracker received the complete callback URL, authorization code included: `referer="http://localhost:9200/callback?code=SplxlOBeZQQYbYS6WxSbIA&…"`. Any third-party script, image, font or analytics tag on a callback page is one weak referrer policy away from receiving codes and `state` values. RFC 9700 §4.2 describes exactly this, and its first countermeasure is that the callback page and the authorization endpoint "SHOULD NOT include third-party resources or links to external sites". A `Referrer-Policy: no-referrer` on those pages suppresses the header entirely.
- Go's HTTP client sent the full original URL, query string included, as `Referer` on every redirect, even across origins. Go's documentation is candid: its "redirect behavior does not follow the WHATWG Fetch standard … by modern standards, Client has a rather permissive behavior", and it keeps sensitive headers such as `Authorization` on redirects to subdomains ([`net/http` Client.Do](https://pkg.go.dev/net/http#Client.Do)). For service-to-service calls that handle tokens, set `CheckRedirect` to refuse redirects you do not expect.
- curl sent no `Referer` at all unless asked (`--referer`, or `-e ';auto'`).

The lesson is broader than this demo: servers, proxies and other clients do not all behave like a modern browser. Test the client you actually ship.

## Query, fragment, body: where a secret should travel

Where a value sits in a request decides who else gets to see it.

| Location | Example | Sent to server? | Ends up in |
|---|---|---|---|
| Path or query | `/callback?code=abc` | Yes | Server and proxy access logs, browser history, bookmarks, `Referer` (subject to policy), monitoring tools, screenshots |
| Fragment | `/callback#access_token=abc` | No, browser only | History, page JavaScript (any script on the page, including third-party), inherited across redirects |
| Request body | `POST` form or JSON | Yes | Only where the application chooses to log it |
| Header | `Authorization: Bearer abc` | Yes | Only where something chooses to log it; not stored in history |

This is why the modern authorization code flow carries only a short-lived, single-use code bound by PKCE (Proof Key for Code Exchange) in the query string and keeps tokens in back-channel response bodies. It is also why bearer tokens must never be put in query strings, which [RFC 6750 §2.3](https://www.rfc-editor.org/rfc/rfc6750#section-2.3) allowed only as a last resort, and which RFC 9700 now forbids: "Clients MUST NOT pass access tokens in a URI query parameter" ([§4.3.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.3.2)).

A related trick lets the front channel avoid URLs altogether: the server returns an HTML page with a hidden form and a script that submits it immediately, exactly like this chapter's `GET /login` page. OpenID Connect's form post response mode and SAML's HTTP-POST binding both work this way, so the code or assertion travels in a `POST` body rather than a URL ([[05 - Bindings - Redirect, POST and Artifact]]).

## Caching: responses that must not be stored

A token in a cached response can be served to the wrong person by a shared cache, or recovered later from a browser's disk cache. OAuth is explicit: "The authorization server MUST include the HTTP 'Cache-Control' response header field … with a value of 'no-store' in any response containing tokens, credentials, or other sensitive information" ([RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1)). It also asks for `Pragma: no-cache` for old HTTP/1.0 caches.

`no-store` means a cache "MUST NOT store any part of either the immediate request or the response" ([RFC 9111 §5.2.2.5](https://www.rfc-editor.org/rfc/rfc9111#section-5.2.2.5)). Do not confuse it with `no-cache`, which allows storage but requires revalidation before reuse. Apply `no-store` to login pages, token responses, userinfo responses and anything personalised. Hydra does this on both its token and authorization responses (`Cache-Control: no-store` in `fosite/access_write.go` and `fosite/authorize_write.go` at v26.2.0).

## TLS in one page

Cryptographically, TLS (Transport Layer Security) was covered in [[08 - Cryptography Primer for IAM]]. What matters here is what it promises an identity system:

| TLS gives you | TLS does not give you |
|---|---|
| The client is talking to a server that holds a private key for a certificate valid for this hostname | Any assurance about who the user is. Ordinary TLS authenticates only the server. |
| Confidentiality and integrity of everything on that connection, including cookies, headers and bodies | Protection after TLS ends: at a terminating proxy, in logs, in the browser, at the application |
| With mutual TLS (mTLS), the client also proves a key | Protection from a server you were tricked into visiting legitimately, such as a phishing site with a valid certificate |

TLS 1.3 is defined in [RFC 9846](https://www.rfc-editor.org/rfc/rfc9846) (July 2026), which obsoletes the original TLS 1.3 specification, [RFC 8446](https://www.rfc-editor.org/rfc/rfc8446), and also RFC 5246 (TLS 1.2). Two practical points matter in identity work.

**TLS usually ends before your application.** In Kubernetes, TLS terminates at an ingress or gateway (Envoy Gateway in the homelab), sometimes after a content delivery network (CDN) such as Cloudflare. The application sees plain HTTP plus headers the proxy added, such as `X-Forwarded-For` (client IP) and `X-Forwarded-Proto` (original scheme). RFC 9700 warns that a proxy that passes through such headers from outside lets an attacker forge them: "A reverse proxy MUST therefore sanitize any inbound requests to ensure the authenticity and integrity of all header values relevant for the security of the application servers" ([§4.13](https://www.rfc-editor.org/rfc/rfc9700#section-4.13)). If your login rate limiter keys on `X-Forwarded-For` and the edge does not overwrite it, an attacker gets a fresh rate-limit bucket per request by sending a different value each time.

**The application has to know its public URL.** An app behind a proxy that builds redirect URLs from what it sees (`http://kratos:4433`) will send users to an internal, plain-HTTP address. Ory solves this with configuration rather than guesswork: Kratos's `serve.public.base_url` is "the URL where the endpoint is exposed at. This domain is used to generate redirects, form URLs, and more" (`embedx/config.schema.json`, v26.2.0). Set it to the public HTTPS URL.

## HSTS: closing the plain-HTTP gap

Suppose `auth.example.com` serves only HTTPS and redirects HTTP to HTTPS. A user types `auth.example.com` into the address bar. The browser tries `http://auth.example.com` first, and that one plain request, before the redirect, can be intercepted on a hostile network. An attacker in the middle answers it themselves and keeps the user on a plain-HTTP copy of the site (an "SSL stripping" attack). Any cookie without the `Secure` attribute is sent in clear on that request as well.

**HTTP Strict Transport Security** ([RFC 6797](https://www.rfc-editor.org/rfc/rfc6797), 2012) lets a site tell the browser to use HTTPS only, from then on:

```http
Strict-Transport-Security: max-age=31536000; includeSubDomains
```

- `max-age` is how many seconds the browser remembers the host as a "Known HSTS Host" ([§6.1.1](https://www.rfc-editor.org/rfc/rfc6797#section-6.1.1)). During that time it rewrites every `http://` URL for the host to `https://` before sending anything. `max-age=0` removes the policy.
- `includeSubDomains` extends the policy to every subdomain ([§6.1.2](https://www.rfc-editor.org/rfc/rfc6797#section-6.1.2)).
- A host "MUST NOT include the STS header field in HTTP responses conveyed over non-secure transport" ([§7.2](https://www.rfc-editor.org/rfc/rfc6797#section-7.2)), and browsers ignore it there, since an attacker could inject it.
- Certificate errors on a Known HSTS Host are fatal, with "no user recourse": no "proceed anyway" button ([§12.1](https://www.rfc-editor.org/rfc/rfc6797#section-12.1)). That protects users who click through warnings, and it also means a broken certificate makes the site unreachable.

HSTS has a gap the RFC names itself: the very first visit, before the browser has seen the header, is still vulnerable (the "Bootstrap MITM Vulnerability", [§14.6](https://www.rfc-editor.org/rfc/rfc6797#section-14.6)). Browsers close it with a **preload list**: domains compiled into the browser as HSTS hosts. Inclusion is requested at [hstspreload.org](https://hstspreload.org/), which at the time of writing requires a `preload` token, `includeSubDomains` and a long `max-age` in the header (verify against current documentation). Some top-level domains are preloaded in their entirety, so every name under them is HTTPS-only (also version-sensitive; check the list itself).

`includeSubDomains` and preloading are hard to undo. Every subdomain, including internal tools served over plain HTTP, becomes unreachable over HTTP for up to `max-age` seconds in every browser that saw the header. Inventory your subdomains first.

Real headers, captured with `curl -sI` on 2026-11-29:

| Host | `Strict-Transport-Security` |
|---|---|
| `https://github.com` | `max-age=31536000; includeSubdomains; preload` |
| `https://accounts.google.com` | `max-age=31536000; includeSubDomains` |
| `https://gitlab.com` | `max-age=31536000` |
| `https://sanskararora.in` | none |

`http://github.com` answers `301 Moved Permanently` with `Location: https://github.com/`, the RFC's recommended permanent redirect for the very first plain-HTTP request ([§7.2](https://www.rfc-editor.org/rfc/rfc6797#section-7.2)).

## How it looks in Ory

| Behaviour | Kratos (v26.2.0) | Hydra (v26.2.0) |
|---|---|---|
| Redirect after a browser form post | `303 See Other` (`x/redir/secure_redirect.go`, `selfservice/flow/login/handler.go`, `session/manager_http.go`) | Authorization response and errors back to the client: `303` (`fosite/authorize_write.go`, `fosite/authorize_error.go`) |
| Redirects for `GET` navigation | Some session endpoints use `302` (`session/handler.go`) | Redirects to your login, consent and logout UIs: `302` (`consent/strategy_default.go`) |
| Browser vs API callers | Content negotiation on `Accept`: `text/html` gets a 303 redirect, `application/json` gets the JSON body (`ContentNegotiationRedirection`) | Not applicable: browser endpoints redirect, admin and token endpoints return JSON |
| An AJAX call that needs a full page navigation | `422` with error id `browser_location_change_required` and a `redirect_browser_to` field (`selfservice/flow/error.go`); your single-page app must set `window.location` to it | Not applicable |
| Caching | n/a | `Cache-Control: no-store` on token and authorization responses |
| Public URL behind a proxy | `serve.public.base_url` | `urls.self.issuer` and `urls.self.public` (Hydra chapters) |
| `Secure` on cookies | Defaults to true unless Kratos runs with `--dev` (`SessionCookieSecure` in `driver/config/config.go`); see [[05 - Sessions, Cookies and Tokens in Kratos]] | Always true outside development mode; in development mode `serve.cookies.secure` decides, default false (`CookieSecure` in `driver/config/provider.go`) |

Two practical consequences:

- If a single-page app calls Kratos's browser endpoints with `fetch` and `Accept: application/json`, it receives JSON, never a redirect, and must act on a `422 redirect_browser_to` itself. Forgetting this is a common "the login button does nothing" bug.
- `--dev` (Kratos) and development mode (Hydra) relax the `Secure` cookie requirement, which is why local setups over `http://` work. Never run production that way.

## In the homelab

What curl showed on 2026-11-29, looking at the public names from outside:

- **`https://sanskararora.in` sends no `Strict-Transport-Security` header**, although a comment in `infrastructure/configs/envoy-gateway-setup.yaml` says "Browsers already force HTTPS here (HSTS includeSubDomains on sanskararora.in)". Either the HSTS setting at Cloudflare is off, or it never took effect. `https://www.sanskararora.in` redirects to the apex with 301 and also sends none.
- **`http://airflow.sanskararora.in` and `http://sanskararora.in` answer `200` over plain HTTP** rather than redirecting to HTTPS. Airflow's login page can therefore be loaded, and its form submitted, over plain HTTP, through the tunnel.
- The LAN listener already does the right thing for clients that ignore HSTS: the `lab-https-redirect` HTTPRoute sends `*.lab.sanskararora.in` from port 80 to HTTPS with 301.

Before Ory goes in front of anything, fix the public edge: enable Cloudflare's HTTPS redirect and HSTS for the zone (verify the setting names against current Cloudflare documentation), confirm the header with `curl -sI`, and only then consider `includeSubDomains` and preloading, after checking that nothing under `sanskararora.in` still needs plain HTTP. `http://metrics.sunny` lives under a different name, so it is unaffected; it was covered in [[11 - Trust Boundaries and Threat Modeling Basics]].

## Failure modes

| Symptom | Likely cause |
|---|---|
| A downstream app's logs contain user passwords | A 307 or 308 after a credential post |
| Login works with curl but loops in the browser, or the reverse | A redirect to plain HTTP that the browser upgrades or blocks; a `Secure` cookie on `http://`; a cached 301 |
| Redirects point at `http://kratos:4433/…` or another internal name | Public base URL not configured; app building URLs from the internal `Host` |
| An SPA's login button does nothing; the network tab shows a 422 | Kratos `browser_location_change_required`, not handled by the app |
| Logout happens on its own | A `GET /logout` triggered by prefetch, link preview or an image tag |
| An API client refreshes tokens in a loop | The server returns 401 for a permission failure that should be 403 |
| Authorization codes show up in analytics or a third-party log | `Referer` leakage from a callback page with third-party content and a weak referrer policy |
| A site is unreachable after a certificate problem, with no "proceed" option | HSTS working as designed |
| Rate limiting or IP allow-lists bypassed | `X-Forwarded-For` accepted from the client instead of being overwritten at the edge |

## Debugging

- **See every hop, not just the last.** `curl -sv --max-redirs 0 URL` shows one response with its `Location`. Follow manually, or use `curl -sIL URL` to print the headers of each hop. In browser DevTools, enable "Preserve log" on the Network tab before starting a login, or the redirect chain disappears on each navigation ([[01 - Browser DevTools for Identity]]).
- **Check the method of each hop.** The Network tab's Method column shows where a `POST` became a `GET`, or failed to.
- **Look at `Location` values literally.** Are they absolute or relative? Which host, which scheme? An unexpected `http://` or an internal hostname points to base-URL configuration.
- **Check `Referer` and `Referrer-Policy`** on the callback request and on everything the callback page loads.
- **Check caching** with `curl -sD - -o /dev/null` on token and login responses: look for `Cache-Control: no-store`.
- **For HSTS**, `chrome://net-internals/#hsts` lets you query, add and delete a host's HSTS state in Chrome-based browsers.

## When to use which redirect

| Situation | Use |
|---|---|
| After any `POST` (login, consent, logout, settings) | `303` |
| Redirecting a `GET` to another place, temporarily (login required, OAuth authorization request) | `302` or `303` |
| Moving an API endpoint where clients must repeat the same method and body | `307` (temporary) or `308` (permanent), never after a credential post |
| HTTP to HTTPS, or an old hostname to a new one | `301` (or `308` for non-browser APIs), plus HSTS |
| Telling a single-page app to navigate | A JSON response with the target URL (Kratos uses `422` and `redirect_browser_to`) |

## Key takeaways

- Browser-based identity protocols are HTTP redirects and form posts. The browser carries messages between parties that never talk directly (the front channel), and anything it carries can be seen, replayed or redirected.
- After a form post, 302 and 303 make the browser switch to `GET` and drop the body; 307 and 308 re-send the body, password included, to the new location. Login servers must answer credential posts with 303 (RFC 9700 §4.12).
- 401 means "authenticate and retry" and requires `WWW-Authenticate`; 403 means "authenticated, and refused". A 404 can hide whether a resource exists.
- URLs leak through logs, history and `Referer`. Keep secrets out of URLs, keep third-party content off callback and login pages, and set a strict `Referrer-Policy`.
- Token responses need `Cache-Control: no-store`.
- TLS authenticates the server, not the user, and usually ends at a proxy. Sanitise forwarded headers at the edge, and configure each application's public base URL.
- HSTS makes the browser refuse plain HTTP for a host; preloading covers the first visit. `includeSubDomains` affects every subdomain and is slow to undo.

## Common misconceptions

- **"302 means the browser does a GET."** It is permitted, not required, and browsers rewrite only `POST`. 303 is the code that means "switch to GET".
- **"401 means you are not allowed."** That is 403. 401 means the server does not know who you are.
- **"HTTPS hides URLs."** It hides them from the network, but not from logs, browser history, the `Referer` header or anyone on the device.
- **"The fragment never leaves the browser, so tokens there are safe."** Every script on the page can read it, history keeps it, and it is carried across redirects.
- **"HSTS is a server-side redirect."** It is a browser-side rule. The browser upgrades to HTTPS before sending anything; the server never sees the plain-HTTP request.
- **"Behind a proxy, the app can trust `X-Forwarded-For`."** Only if the edge proxy overwrites it. Otherwise the client wrote it.

## Self-check questions

1. A login form posts to `https://auth.example.com/login`, and the server answers `307 Location: https://app.example.com/callback?code=…`. What does `app.example.com` receive, and why is this a vulnerability?
2. Why does RFC 9700 recommend 303 rather than 302, given that browsers already turn a `POST` into a `GET` after a 302?
3. An API returns 401 when a user's token is valid but lacks the `reports:write` scope. What will a typical OAuth client library do, and what should the server return instead?
4. In the demo, what did the third-party tracker receive with the default referrer policy, and what did it receive after the callback page set `Referrer-Policy: unsafe-url`?
5. Kratos runs behind Envoy at `https://auth.example.com`, but its redirects send users to `http://kratos-public:4433/…`. What is wrong, and which setting fixes it?
6. Why does a browser ignore a `Strict-Transport-Security` header received over plain HTTP?

> [!success]- Answers
> 1. It receives a `POST` to `/callback` whose body is the original form: the username and password. The client app, which should never see the user's credentials for the authorization server, now has them and could log in as the user. The server should use 303.
> 2. Because 303's definition means "retrieve the other resource with GET" for every method, while for 302 the rewrite is only permitted by RFC 9110 ("MAY") and Fetch applies it only to `POST`. 303 is the only code that unambiguously enforces the rewrite.
> 3. The library treats 401 as "token invalid or expired": it refreshes the token and retries, then fails again, possibly in a loop or by logging the user out. The server should return 403, with `WWW-Authenticate: Bearer error="insufficient_scope"` for bearer tokens.
> 4. With the default (`strict-origin-when-cross-origin`) it received only the client app's origin, `http://localhost:9200/`. With `unsafe-url`, it received the full callback URL including `code=SplxlOBeZQQYbYS6WxSbIA`.
> 5. Kratos builds absolute URLs from its configured public base URL. Without it, Kratos uses an address that is only valid inside the cluster, over plain HTTP. Set `serve.public.base_url` to `https://auth.example.com/` (with any path prefix the proxy adds).
> 6. Because anyone on the network can inject or alter a plain-HTTP response. If browsers honoured HSTS headers there, an attacker could inject `max-age` values or deny service. RFC 6797 §7.2 forbids sending it over plain HTTP, and §8.1 processes it only from a secure transport with no errors.

## Exercises

1. Extend the demo's authorization server so its `POST /login` returns a 200 page with an auto-submitting form that posts `code` to the client (the form post technique). Confirm with Chrome that the code no longer appears in the tracker's `Referer`, even with `unsafe-url`, and explain why.
2. Write a Go HTTP client for service-to-service calls whose `CheckRedirect` refuses any redirect to a different host and strips `Authorization` on every redirect. Test it against the demo with a 307.
3. Use `curl -sIL` and browser DevTools on two login flows you use daily (for example GitHub and your Grafana). Record each hop's method, status code, `Location`, and any `Set-Cookie`, `Cache-Control` and `Referrer-Policy` headers. Which codes does each use after the password post?
4. Draft the change for the homelab: the Cloudflare settings for HTTPS redirect and HSTS, the `max-age` you would start with, and the list of `sanskararora.in` subdomains you would check before adding `includeSubDomains`.

## What changed in your mental model?

Before: redirects are a navigation detail, status codes are labels for logs, and HTTPS makes URLs private. After: a redirect is the transport of every browser login, and its status code decides whether the browser re-sends a password to another server. URLs are copied into logs, history and `Referer`, so the location of a secret in a request matters as much as encryption does. TLS ends at the edge and authenticates only the server, and HSTS is what stops the browser from ever speaking plain HTTP to you.

## Can you explain this to a teammate?

Using the demo output, explain to a teammate why your login server must use 303 after the password form, and why the OAuth callback page must not load a third-party analytics script. Your explanation should name RFC 9700 and use the words *front channel*, `Location` and `Referer`.

## Red-team this design

> An internal identity server runs behind an ingress that terminates TLS. After login it redirects with `307` to the application's callback. The callback page loads a third-party chat widget and an analytics tag, and sets no `Referrer-Policy`. Logout is `GET /logout`. The login rate limiter keys on `X-Forwarded-For`, which the ingress appends to rather than overwrites. The site sends `Strict-Transport-Security: max-age=31536000; includeSubDomains; preload` from a domain that also hosts an internal wiki served only over HTTP. Token responses set `Cache-Control: private`.

What can go wrong?

> [!success]- Discussion
> - **307 after login** sends the username and password to the application's callback, and to whoever controls or logs that endpoint. Use 303.
> - **Third-party content on the callback page:** the widget's scripts can read the full URL, including the code and `state`, from the page itself, whatever the referrer policy. A weaker policy, now or in the future, also leaks the URL through `Referer`. Remove third-party content from callback pages and set `Referrer-Policy: no-referrer`.
> - **`GET /logout`** can be triggered by any page through an image tag, or by a link previewer, logging users out at will. Use `POST` with CSRF protection.
> - **Rate limiter bypass:** an appended `X-Forwarded-For` keeps the attacker's chosen first value, so each guess can claim a new IP. The edge must overwrite the header, and the app must read the address the trusted proxy added.
> - **HSTS with `includeSubDomains` and preload** will make the plain-HTTP internal wiki unreachable in every browser that saw the header, for a year, and preloading is slow to reverse. Move the wiki to HTTPS first.
> - **`Cache-Control: private`** still allows the browser's own cache to store token responses on disk. RFC 6749 requires `no-store`.

## Common interview and system-design question

*"What happens, at the HTTP level, when a user clicks 'Log in with Google' on our site?"* A strong answer walks the front channel and back channel hop by hop: the 302 to the authorization endpoint with `client_id`, `redirect_uri`, `state`, `nonce` and a PKCE challenge; the identity provider's (IdP's) login page and credential post; the IdP's redirect (ideally 303) back to the registered `redirect_uri` with `code` and `state`; the client's back-channel `POST` to the token endpoint, form-encoded with `Cache-Control: no-store` on the response; and the app's own session cookie and final redirect. It names what each hop defends against, and where the code could leak (logs, `Referer`, history). Strong candidates also mention 303 versus 307 and the browser's default referrer policy.

## What to build next

Keep the redirect demo. Extend it yourself: set a cookie on each server and watch which ones survive each redirect between `127.0.0.1` and `localhost` ([[03 - Cookies in Depth]] explains the rules you will see). In [[Lab 04 - OAuth Code Flow with PKCE by Hand]] you will trace the same hops in DevTools with a real code from Hydra instead of the fake one.

**Next:** [[02 - Origins, Sites and the Same-Origin Policy]]
