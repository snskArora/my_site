#iam-ory #ops #kratos

# Browser DevTools for identity

> [!abstract] What you will learn
> - Why the browser is the only place where many login failures can be seen: it decides which cookies to store and send, which redirects to follow and which responses JavaScript may read, and the server never learns about those decisions.
> - A guided tour of the parts of Chrome DevTools that matter for identity: the Network panel (Preserve log, status values, Initiator, Headers, Payload and Cookies tabs), the Application panel (cookies and storage), the Console and the Issues panel, with the Firefox equivalents.
> - How to read a blocked `Set-Cookie`, a cookie that was not sent, a redirect chain and a CORS failure, using one real Kratos login recorded three times: broken by plain HTTP, broken by a CORS origin without its port, and working.
> - What a HAR (HTTP Archive) file is, what Chrome's "sanitized" export removes and, measured on a real capture, what it leaves behind: the password, the CSRF token and personal data.
> - A repeatable procedure for capturing and sharing a login trace without handing someone a working session.
> - Why the homelab's plain-HTTP answers would turn into a login loop the moment Kratos sets its first `Secure` cookie.

## The problem

Asha reports that login "goes round in circles". Ravi looks at the server logs and sees a request to the login endpoint that carries no cookie. The logs cannot say *why*. The server sent a `Set-Cookie` header; whether the browser stored it, and whether it attached it to the next request, was decided inside Asha's browser and never reported back.

Most identity bugs in web applications live in exactly that gap. The browser makes a chain of security decisions on every login:

- whether to **store** each cookie it is given (the `Secure`, `Domain`, `SameSite` and prefix rules from [[03 - Cookies in Depth]]),
- whether to **send** each stored cookie with each request,
- whether to **follow** a redirect, and with which method ([[01 - HTTP for Identity Engineers]]),
- whether to let JavaScript **read** a cross-origin response (cross-origin resource sharing, CORS, [[05 - CORS]]).

None of those decisions appears in a server log. A server that receives no cookie cannot tell "the browser rejected it" from "the user never logged in" from "the cookie is scoped to another host". Browser developer tools (DevTools) are the one place where the browser shows its reasoning. This chapter is a guided tour of the parts that matter, then a real Kratos login recorded three times to practise reading them, then the safe way to share what you captured.

## The mental model: decisions the server never sees

```mermaid
flowchart TD
    R["Response arrives with Set-Cookie"] --> S{"Store it?"}
    S -->|"rejected: not HTTPS, wrong domain, bad prefix, SameSite"| X1["Dropped silently<br/>DevTools: Cookies tab, blocked response cookie with reason"]
    S -->|"stored"| J["Cookie jar<br/>DevTools: Application > Cookies"]
    J --> N["Next request"]
    N --> A{"Attach it?"}
    A -->|"no: host, path, Secure, SameSite"| X2["Not sent<br/>DevTools: Cookies tab, filtered out request cookies"]
    A -->|"yes"| W["Request on the wire<br/>DevTools: Headers tab, Cookie header"]
    W --> L{"Response is a redirect?"}
    L -->|"yes"| F["Follow it automatically<br/>DevTools: one row per hop, Initiator Redirect, needs Preserve log"]
    L -->|"no, and the caller is script on another origin"| C{"CORS allows reading?"}
    C -->|"no"| X3["Script gets a network error, server already ran the request<br/>DevTools: status CORS error, message in Console"]
    C -->|"yes"| OK["Script reads the response"]
```

Every arrow that ends in a dropped cookie or an error is invisible to the server. Each has one specific place in DevTools where it shows up. Learn those places and most login loops take minutes instead of days.

| Browser decision | What the server sees | Where Chrome DevTools shows it |
|---|---|---|
| Rejected a `Set-Cookie` | Nothing: it sent the header and believes it worked | Network → request → **Cookies** tab → blocked response cookies, with the reason on hover; the "Blocked response cookies" filter; the **Issues** panel |
| Did not attach a stored cookie | A request without that cookie | Network → request → **Cookies** tab → "show filtered out request cookies" |
| Followed a redirect | A sequence of separate requests | Network, with **Preserve log** on: one row per hop, Initiator `Redirect`, `Location` in the response headers |
| Blocked JavaScript from reading a response | A normal request that it answered | Network status **CORS error**; the full explanation in the **Console** |
| What is stored right now | Nothing | **Application** → Cookies, Local storage, Session storage, IndexedDB |

## A guided tour of DevTools for identity work

The descriptions follow Chrome DevTools as documented by Google ([Network features reference](https://developer.chrome.com/docs/devtools/network/reference), [View, add, edit and delete cookies](https://developer.chrome.com/docs/devtools/application/cookies), [Issues panel](https://developer.chrome.com/docs/devtools/issues), all read 2026-11-29). Firefox equivalents are at the end of the tour.

> [!question] Verify against current documentation
> DevTools changes every few weeks. Menu names and the placement of options below match the documentation read on 2026-11-29 and Chrome 148. If an option has moved, search for it in the DevTools Command Menu (Control+Shift+P on Windows and Linux, Command+Shift+P on Mac, per [Run commands with the Command Menu](https://developer.chrome.com/docs/devtools/command-menu)).

### Before you reproduce anything

1. **Open DevTools before you start the flow.** "So long as DevTools is open, it logs all requests in the Network panel" ([Network reference, Analyze requests](https://developer.chrome.com/docs/devtools/network/reference#analyze)). Requests from before you opened it are not recorded.
2. **Turn on Preserve log.** A login is a chain of top-level navigations across hosts. Without it, the Network panel is cleared on every navigation and you see only the last page. "To save requests across page loads, check the Preserve log checkbox on the Network panel" ([Network reference, Preserve log](https://developer.chrome.com/docs/devtools/network/reference#preserve-log)).
3. **Turn on Disable cache** when redirects or discovery documents seem stale. A cached `301` redirect or a cached JSON Web Key Set (JWKS) can make a fixed server look broken.
4. **Use a clean profile**, such as a guest window or a dedicated test profile, with a test account. Old cookies from yesterday's experiment are the most common reason two people see different behaviour. A clean profile also keeps your real sessions out of anything you later export.
5. **Filter by type.** `Doc` shows only navigations, which is the redirect chain. `Fetch/XHR` shows only script calls, which is where CORS problems live.

### The Network panel

**The requests table.** The Status column shows more than HTTP codes. Chrome documents `CORS error` "for requests failed due to Cross-Origin Resource Sharing", `(blocked:origin)` for misconfigured headers, and `(failed)` followed by the error message ([Network reference, View a log of requests](https://developer.chrome.com/docs/devtools/network/reference#requests)). A login that ends in a `CORS error` row did reach the server. The browser hid the answer from the script.

**Initiator.** Each row says what started it: `Parser` (the HTML parser), `Redirect` ("An HTTP redirect"), `Script` (with a link to the line of JavaScript), or `Other`, such as typing a URL or following a link. In a login chain, a run of rows with Initiator `Redirect` is one navigation bouncing between hosts.

**Headers tab.** It shows the request and response headers. Three groups matter for identity:

- `Location` on `302`, `303` and `307` responses, the next hop of the chain ([[03 - Tracing OAuth and OIDC Redirect Chains]]).
- `Set-Cookie` on responses, and the `Cookie` header on requests.
- `Origin`, `Referer` and the `Sec-Fetch-*` headers on requests ([[06 - CSRF]]), and the `Access-Control-Allow-*` headers on responses.

If you see "Provisional headers are shown", the request was served from cache, was invalid, or DevTools withheld details for security reasons; turn on Disable cache and reproduce.

**Payload tab.** It shows "query string parameters and form data". For a login form that includes the **password in clear text** and the CSRF token. Remember this before sharing a screenshot or an export.

**Cookies tab.** For a selected request it lists the cookies sent and the cookies the response tried to set. Two features make it the most useful tab in identity debugging:

- **Blocked response cookies.** "To find out the reason why a response cookie was blocked, select the request, open its Cookies tab, and hover over the info icon." The Filters bar has a "Blocked response cookies" option that shows only requests where that happened ([Network reference, Show only the requests with blocked response cookies](https://developer.chrome.com/docs/devtools/network/reference#show-blocked-cookies)).
- **Filtered-out request cookies.** A checkbox labelled "show filtered out request cookies" ("request cookies that were not actually sent", in the DevTools source `front_end/panels/network/RequestCookiesView.ts`, branch `chromium/7778`, which is Chrome 148) lists cookies in the jar that were not attached to this request, with the reason: wrong domain or path, `Secure` on a non-HTTPS request, `SameSite`.

The reasons DevTools shows come from Chrome's network stack. The same list is exposed through the Chrome DevTools Protocol (CDP), the interface DevTools itself uses to talk to the browser. For Chrome 148 the protocol defines 20 reasons for rejecting a `Set-Cookie` (`Network.SetCookieBlockedReason`: among them `SecureOnly`, `SameSiteLax`, `SameSiteNoneInsecure`, `InvalidDomain`, `InvalidPrefix`, `OverwriteSecure`, `ThirdPartyPhaseout`) and 18 reasons for not sending a stored cookie (`Network.CookieBlockedReason`: among them `SecureOnly`, `NotOnPath`, `DomainMismatch`, `SameSiteLax`, `SameSiteStrict`, `PortMismatch`, `SchemeMismatch`). Both lists were read from Chrome 148.0.7778.178's own protocol description (`/json/protocol`) on 2026-11-29.

**Copy as cURL** turns a request into a command you can replay from a terminal. It copies the `Cookie` and `Authorization` headers too. A copied cURL command is a working login.

### The Application panel

The Application panel shows what the browser has stored.

- **Cookies**, per origin, with every attribute: Name, Value, Domain, Path, Expires or Max-Age, Size, `HttpOnly`, `Secure`, `SameSite`, Partition Key and Priority ([Cookies, Fields](https://developer.chrome.com/docs/devtools/application/cookies#fields)). You can edit and delete cookies here, which is the fastest way to test "what happens if this cookie is gone". "Only show cookies with an issue" filters the list down to problem cookies.
- **Local storage, session storage and IndexedDB.** If you find access tokens or refresh tokens here, any cross-site scripting (XSS) bug can steal them ([[07 - XSS, Clickjacking and CSP]], [[10 - Tokens vs Sessions]]).

The Application panel shows `HttpOnly` cookies. JavaScript cannot read them through `document.cookie`, but you, at the keyboard, can. DevTools is a privileged view, not what an attacker's script sees. The demo below prints both.

### The Console and the Issues panel

When CORS blocks a response, the Network row says only `CORS error`. The Console prints the full reason, for example "No 'Access-Control-Allow-Origin' header is present on the requested resource". The Issues panel groups problems the browser detected, including "Cookie problems" and "CORS errors", and explains each one with the affected requests ([Issues panel](https://developer.chrome.com/docs/devtools/issues)). The warning icon next to a request with blocked cookies links straight to it.

### Firefox

Firefox's Network Monitor has the same building blocks under different names ([Network Monitor toolbar](https://firefox-source-docs.mozilla.org/devtools-user/network_monitor/toolbar/index.html), [request list](https://firefox-source-docs.mozilla.org/devtools-user/network_monitor/request_list/index.html), [request details](https://firefox-source-docs.mozilla.org/devtools-user/network_monitor/request_details/index.html), read 2026-11-29):

| Chrome | Firefox |
|---|---|
| Preserve log | **Persist Logs**: "By default, the Network Monitor is cleared each time you navigate to a new page or reload the current page. When you select Persist Logs, the log is not cleared on page load." |
| Cookies tab | **Cookies** tab: "full details of any cookies sent with the request or response" |
| `CORS error` status | A blocked icon, with messages such as "CORS Missing Allow Origin" |
| Export HAR (sanitized) | **Save All as HAR** and **Copy All as HAR**. The documentation describes no sanitized variant, so treat Firefox exports as containing everything. |
| Filter by cookie | Filters such as `set-cookie-domain:` and `set-cookie-name:` |

## Seeing it: one Kratos login, recorded three times

The demo runs a real Ory Kratos v26.2.0 login and records it the way the Network panel sees it. Kratos's public API runs at `auth.example.com:22501`. A small Go server at `app.example.com:22503` is both the protected application and the login user interface (UI) that renders Kratos's login form. Both hostnames are mapped to `127.0.0.1` inside Chrome only.

The recorder, `cdp_har.py`, starts headless Chrome 148 and listens to the same CDP events the Network panel is built from. It types Asha's password into the form, like a user would, and writes the session to a HAR file. A second script, `har_view.py`, prints the HAR file the way you read the Network panel: one line per request, then cookies sent, cookies set (marking the blocked ones with Chrome's reason), redirects, CORS headers, Console messages, and at the end the cookie jar as the Application panel shows it. `har_view.py` works the same on HAR files exported from Chrome or Firefox. Cookie values are never printed.

| What you look at in DevTools | CDP event `cdp_har.py` records it from |
|---|---|
| Rows, redirects, Initiator | `Network.requestWillBeSent` (a redirect hop arrives as `redirectResponse` on the next request) |
| Headers as sent, including `Cookie`; filtered-out request cookies | `Network.requestWillBeSentExtraInfo` (`headers`, `associatedCookies[].blockedReasons`) |
| Raw response headers, blocked response cookies | `Network.responseReceivedExtraInfo` (`headers`, `blockedCookies[].blockedReasons`) |
| `CORS error` status | `Network.loadingFailed` (`corsErrorStatus`) |
| Console | `Log.entryAdded`, `Runtime.consoleAPICalled` |
| Application → Cookies | `Storage.getCookies` at the end |

The three runs differ only in Kratos configuration:

1. **Plain HTTP, no `--dev` flag.** A setup people try when "just testing on the LAN".
2. **HTTPS, with Kratos's CORS allow list set to `https://app.example.com`**, without the port the page actually uses.
3. **HTTPS with the CORS origin corrected** to `https://app.example.com:22503`.

`kratos.yml`, shared by all runs. `cookies.domain: example.com` lets the CSRF and session cookies reach both `auth.` and `app.` ([[05 - Sessions, Cookies and Tokens in Kratos]]):

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 22501
  admin:
    host: 127.0.0.1
    port: 22502
identity:
  default_schema_id: default
  schemas:
    - id: default
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: http://app.example.com:22503/
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
cookies:
  domain: example.com
secrets:
  cookie: ["devtools-demo-cookie-secret-32ch"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log:
  level: warning
  format: json
```

`http.yml` (run 1):

```yaml
serve:
  public:
    base_url: http://auth.example.com:22501/
selfservice:
  allowed_return_urls: ["http://app.example.com:22503/"]
  flows:
    login: {ui_url: "http://app.example.com:22503/login"}
    error: {ui_url: "http://app.example.com:22503/error"}
```

`https.yml` (runs 2 and 3) and `cors-fix.yml` (run 3 only):

```yaml
serve:
  public:
    base_url: https://auth.example.com:22501/
    tls:
      cert: {path: cert.pem}
      key: {path: key.pem}
    cors:
      enabled: true
      allowed_origins: ["https://app.example.com"]
selfservice:
  default_browser_return_url: https://app.example.com:22503/
  allowed_return_urls: ["https://app.example.com:22503/"]
  flows:
    login: {ui_url: "https://app.example.com:22503/login"}
    error: {ui_url: "https://app.example.com:22503/error"}
```

```yaml
serve:
  public:
    cors:
      allowed_origins: ["https://app.example.com:22503"]
```

`main.go` (Go 1.27.4, standard library only) is the application and login UI. `/` asks Kratos `whoami` with the browser's cookies and either greets Asha or redirects to Kratos. The greeting page also calls `whoami` from JavaScript, cross-origin, which is what a single-page app does. `/login` fetches the login flow from Kratos and renders its form:

```go
package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"html"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
)

var (
	scheme     = os.Getenv("SCHEME")
	kratosPub  = scheme + "://auth.example.com:22501"
	appBase    = scheme + "://app.example.com:22503"
	backend    = scheme + "://127.0.0.1:22501"
	httpClient = http.DefaultClient
)

// kratos calls Kratos's public API from the server side, forwarding the browser's cookies.
func kratos(r *http.Request, path string) (int, map[string]any) {
	req, _ := http.NewRequest("GET", backend+path, nil)
	req.Host = "auth.example.com:22501"
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Cookie", r.Header.Get("Cookie"))
	resp, err := httpClient.Do(req)
	if err != nil {
		log.Print(err)
		return 502, nil
	}
	defer resp.Body.Close()
	out := map[string]any{}
	json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

const homeJS = `<pre id="cors">calling Kratos from JavaScript...</pre><script>
fetch("%s/sessions/whoami", {credentials: "include"})
  .then(r => r.json()).then(j => document.getElementById("cors").textContent = "fetch whoami from JS: active=" + j.active)
  .catch(e => document.getElementById("cors").textContent = "fetch whoami from JS failed: " + e);
</script>`

func main() {
	if scheme == "https" {
		pem, err := os.ReadFile("cert.pem")
		if err != nil {
			log.Fatal(err)
		}
		pool := x509.NewCertPool()
		pool.AppendCertsFromPEM(pem)
		httpClient = &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "auth.example.com"}}}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		st, s := kratos(r, "/sessions/whoami")
		if st != 200 {
			http.Redirect(w, r, kratosPub+"/self-service/login/browser?return_to="+url.QueryEscape(appBase+"/"), http.StatusSeeOther)
			return
		}
		email := s["identity"].(map[string]any)["traits"].(map[string]any)["email"]
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, "<h1>Hello %s</h1>"+homeJS, html.EscapeString(fmt.Sprint(email)), kratosPub)
	})
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		st, flow := kratos(r, "/self-service/login/flows?id="+url.QueryEscape(r.URL.Query().Get("flow")))
		w.Header().Set("Content-Type", "text/html")
		if st != 200 {
			e, _ := flow["error"].(map[string]any)
			d, _ := e["details"].(map[string]any)
			fmt.Fprintf(w, "<p>Kratos answered %d when fetching the login flow: %v: %v</p>", st, e["id"], html.EscapeString(fmt.Sprint(d["reject_reason"])))
			return
		}
		ui := flow["ui"].(map[string]any)
		var b strings.Builder
		if msgs, ok := ui["messages"].([]any); ok {
			for _, m := range msgs {
				fmt.Fprintf(&b, "<p>message: %s</p>", html.EscapeString(fmt.Sprint(m.(map[string]any)["text"])))
			}
		}
		fmt.Fprintf(&b, `<form method="%s" action="%s">`, ui["method"], html.EscapeString(ui["action"].(string)))
		for _, n := range ui["nodes"].([]any) {
			a := n.(map[string]any)["attributes"].(map[string]any)
			if a["node_type"] != "input" {
				continue
			}
			v, _ := a["value"].(string)
			fmt.Fprintf(&b, `<input type="%v" name="%v" value="%s">`, a["type"], a["name"], html.EscapeString(v))
		}
		b.WriteString(`</form>`)
		fmt.Fprint(w, b.String())
	})
	mux.HandleFunc("GET /error", func(w http.ResponseWriter, r *http.Request) {
		_, e := kratos(r, "/self-service/errors?id="+url.QueryEscape(r.URL.Query().Get("id")))
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, "<p>Kratos error: %s</p>", html.EscapeString(fmt.Sprint(e["error"])))
	})
	srv := &http.Server{Addr: "127.0.0.1:22503", Handler: mux}
	if scheme == "https" {
		log.Fatal(srv.ListenAndServeTLS("cert.pem", "key.pem"))
	}
	log.Fatal(srv.ListenAndServe())
}
```

> [!warning] Toy code
> The UI renders only input fields, has no styling and no error handling worth the name, and the demo's secrets are in the configuration file. It exists to produce real Kratos traffic. [[13 - Building a Frontend for Kratos]] builds a proper UI.

`run.sh` generates a self-signed certificate for both hostnames (Chrome trusts it through `--ignore-certificate-errors-spki-list`, pinned to its public key), then runs the three scenarios. Each one starts Kratos with the shared file plus the overlays, creates Asha through the admin API, records the login and prints it:

```bash
#!/usr/bin/env bash
# Three runs of the same Kratos login, recorded the way Chrome's DevTools sees them.
set -u
cd "$(dirname "$0")"
BIN=${ORY_BIN:-../../bin}
TOOLS=../00-tools
openssl x509 -in cert.pem -noout -checkend 600 >/dev/null 2>&1 || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj "/CN=devtools demo" \
  -addext "subjectAltName=DNS:auth.example.com,DNS:app.example.com" -keyout key.pem -out cert.pem 2>/dev/null
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
printf 'module devtoolsdemo\n\ngo 1.27\n' > go.mod
go build -o devtools-demo . || exit 1
WORK=$(mktemp -d -p "$PWD")
echo "kratos built from the v26.2.0 tag, $(google-chrome --version)"

scenario() { # $1 label, $2 scheme, $3... extra kratos config files
  local label=$1 scheme=$2; shift 2
  local cfg=(-c kratos.yml); for f in "$@"; do cfg+=(-c "$f"); done
  $BIN/kratos serve "${cfg[@]}" > "$WORK/kratos.log" 2>&1 &
  local kpid=$!
  SCHEME=$scheme ./devtools-demo > "$WORK/app.log" 2>&1 &
  local apid=$!
  for i in $(seq 1 100); do curl -sf http://127.0.0.1:22502/health/ready > /dev/null && break; sleep 0.2; done
  curl -s -o /dev/null -X POST http://127.0.0.1:22502/admin/identities -H 'Content-Type: application/json' -d '{
    "schema_id": "default", "traits": {"email": "asha@example.com"},
    "credentials": {"password": {"config": {"password": "correct horse battery staple 1"}}}}'
  echo; echo "== $label"
  python3 $TOOLS/cdp_har.py "$scheme://app.example.com:22503/" --har "$WORK/$label.har" \
    --map auth.example.com --map app.example.com --spki "$SPKI" \
    --fill identifier=asha@example.com --fill "password=correct horse battery staple 1" --max-submits 2 2>/dev/null
  python3 $TOOLS/har_view.py "$WORK/$label.har" --no-assets \
    --name auth.example.com:22501=auth --name app.example.com:22503=app
  cp "$WORK/$label.har" "$WORK/last.har"
  kill $kpid $apid; wait $kpid $apid 2>/dev/null
}

scenario 1-http-no-dev http http.yml
scenario 2-https-cors-origin-without-port https https.yml
scenario 3-https-cors-fixed https https.yml cors-fix.yml

echo; echo "== What a HAR file of run 3 carries after each kind of sanitizing"
python3 $TOOLS/har_sanitize.py "$WORK/3-https-cors-fixed.har" --report
rm -rf "$WORK" devtools-demo
```

The tools (`cdp_har.py`, `har_view.py`, `har_sanitize.py`, standard-library Python) are in `demos/07-ops/00-tools/`. `cdp_har.py` starts Chrome with `--remote-debugging-pipe`, so no debugging port is opened, and uses a throwaway profile that it deletes afterwards.

Output (Ory Kratos v26.2.0 built from the tag with SQLite support, Google Chrome 148.0.7778.178, Go 1.27.4, Python 3.13, captured 2026-11-29). Two consecutive runs produced byte-identical output. The random values (flow IDs, cookie and token values) are never printed, and the CSRF cookie's name is fixed because it is derived from Kratos's public URL:

```text
kratos built from the v26.2.0 tag, Google Chrome 148.0.7778.178 

== 1-http-no-dev
 1 GET     app/                                                           303 Document
     location: auth/self-service/login/browser?return_to
 2 GET     auth/self-service/login/browser?return_to                      303 Document
     set-cookie: csrf_token_b001...3157 (Domain=example.com; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax)   BLOCKED: SecureOnly
     location: app/login?flow
 3 GET     app/login?flow                                                 200 Document
cookie jar at the end (Application panel > Cookies):
  (empty)
storage for app: localStorage keys=[] sessionStorage keys=[] document.cookie=''
final page: app/login?flow
  | Kratos answered 403 when fetching the login flow: security_csrf_violation: The HTTP Cookie Header is empty or not set.

== 2-https-cors-origin-without-port
 1 GET     app/                                                           303 Document
     location: auth/self-service/login/browser?return_to
 2 GET     auth/self-service/login/browser?return_to                      303 Document
     set-cookie: csrf_token_50de...e078 (Domain=example.com; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax)
     location: app/login?flow
 3 GET     app/login?flow                                                 200 Document
     cookies sent: csrf_token_50de...e078
 4 POST    auth/self-service/login?flow                                   303 Document
     form fields: csrf_token, identifier, password, method
     cookies sent: csrf_token_50de...e078
     set-cookie: csrf_token_50de...e078 (Domain=example.com; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax)
     set-cookie: ory_kratos_session (Domain=example.com; Path=/; Max-Age=86399; Secure; HttpOnly; SameSite=Lax)
     location: app/
 5 GET     app/                                                           200 Document
     cookies sent: csrf_token_50de...e078, ory_kratos_session
 6 GET     auth/sessions/whoami                                           (failed) Fetch
     cookies sent: csrf_token_50de...e078, ory_kratos_session
     CORS error: MissingAllowOriginHeader
console:
  error (javascript): Access to fetch at 'https://auth.example.com:22501/sessions/whoami' from origin 'https://app.example.com:22503' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource. [https://app.example.com:22503/]
  error (network): Failed to load resource: net::ERR_FAILED [https://auth.example.com:22501/sessions/whoami]
cookie jar at the end (Application panel > Cookies):
  csrf_token_50de...e078   domain=.example.com   path=/ secure=True httpOnly=True sameSite=Lax persistent
  ory_kratos_session       domain=.example.com   path=/ secure=True httpOnly=True sameSite=Lax persistent
storage for app: localStorage keys=[] sessionStorage keys=[] document.cookie=''
final page: app/
  | Hello asha@example.com
  | fetch whoami from JS failed: TypeError: Failed to fetch

== 3-https-cors-fixed
 1 GET     app/                                                           303 Document
     location: auth/self-service/login/browser?return_to
 2 GET     auth/self-service/login/browser?return_to                      303 Document
     set-cookie: csrf_token_50de...e078 (Domain=example.com; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax)
     location: app/login?flow
 3 GET     app/login?flow                                                 200 Document
     cookies sent: csrf_token_50de...e078
 4 POST    auth/self-service/login?flow                                   303 Document
     form fields: csrf_token, identifier, password, method
     cookies sent: csrf_token_50de...e078
     set-cookie: csrf_token_50de...e078 (Domain=example.com; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax)
     set-cookie: ory_kratos_session (Domain=example.com; Path=/; Max-Age=86399; Secure; HttpOnly; SameSite=Lax)
     location: app/
     access-control-allow-credentials: true
     access-control-allow-origin: https://app.example.com:22503
 5 GET     app/                                                           200 Document
     cookies sent: csrf_token_50de...e078, ory_kratos_session
 6 GET     auth/sessions/whoami                                           200 Fetch
     cookies sent: csrf_token_50de...e078, ory_kratos_session
     access-control-allow-credentials: true
     access-control-allow-origin: https://app.example.com:22503
cookie jar at the end (Application panel > Cookies):
  csrf_token_50de...e078   domain=.example.com   path=/ secure=True httpOnly=True sameSite=Lax persistent
  ory_kratos_session       domain=.example.com   path=/ secure=True httpOnly=True sameSite=Lax persistent
storage for app: localStorage keys=[] sessionStorage keys=[] document.cookie=''
final page: app/
  | Hello asha@example.com
  | fetch whoami from JS: active=true

== What a HAR file of run 3 carries after each kind of sanitizing
original: 6 distinct secret values of kinds: cookie csrf..., cookie ory..., csrf_token, email address, password
after Chrome 'Export HAR (sanitized)': 6 places still hold a secret
  csrf_token: form body of POST auth/self-service/login; response body of GET app/login
  email address: form body of POST auth/self-service/login; response body of GET app/; response body of GET auth/sessions/whoami
  password: form body of POST auth/self-service/login
after har_sanitize.py --mode thorough: 0 places still hold a secret
```

### Reading the output

**Run 1: plain HTTP.** Kratos answered row 2 with a CSRF cookie carrying `Secure`. Kratos sets `Secure` unless it runs with `--dev` or `cookies.secure` is set: `CookieSecure` in `driver/config/config.go` returns `!p.IsInsecureDevMode(ctx)` when the key is absent. Chrome rejected the cookie with reason `SecureOnly`, because the response came over plain HTTP. That is the cookie specification's rule: "If the request-uri does not denote a 'secure' connection (as defined by the user agent), and the cookie's secure-only-flag is true, then abort these steps and ignore the cookie entirely" ([draft-ietf-httpbis-rfc6265bis-22 §5.7](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.7), step 13). The cookie jar at the end is empty. Row 3 went out with no `cookies sent` line at all. When the UI then fetched the flow, Kratos refused with `security_csrf_violation` and the reject reason "The HTTP Cookie Header is empty or not set." For browser flows Kratos checks the CSRF token even on `GET /self-service/login/flows` (`getLoginFlow` in `selfservice/flow/login/handler.go`). The server-side view of this is "no cookie"; only the browser knows it was offered one and threw it away. Kratos's own error hint says where to look: "To debug browser calls check your Browser's Network Tab to see what cookies are included or excluded" (`x/nosurfx/nosurf.go`, `ErrInvalidCSRFTokenServer`).

**Run 2: HTTPS, CORS origin without its port.** Both cookies were stored (no `BLOCKED` mark) and sent on later requests. Rows 1 to 5 are a textbook Kratos browser login: `303` to the flow, `303` to the UI with `?flow=`, form `POST` back to Kratos, `303` to `return_to` with the session cookie set. The page greeted Asha because its *server* asked Kratos. Then the page's JavaScript called `whoami` (row 6). The request went out **with both cookies**, and Kratos processed it. Chrome hid the answer because the response had no `Access-Control-Allow-Origin` header (`MissingAllowOriginHeader`). Kratos's CORS allow list said `https://app.example.com`, and the page's origin is `https://app.example.com:22503`. An origin is scheme, host *and* port ([[02 - Origins, Sites and the Same-Origin Policy]]), so the two do not match and Kratos left the header out. `har_view.py` prints `(failed)` for that row and DevTools shows `CORS error` in the Status column; only the Console has the explanation.

**Run 3: fixed.** The `whoami` fetch returned `200` with `access-control-allow-origin: https://app.example.com:22503` and `access-control-allow-credentials: true`. Kratos also added the CORS headers to the form `POST` in row 4, because browsers send an `Origin` header on form posts; for a navigation they make no difference.

**What all three runs show about storage.** `document.cookie` was empty and local and session storage held nothing, yet the Application panel view lists two cookies. Both are `HttpOnly`: you can see them in DevTools, page scripts cannot. Kratos keeps nothing in JavaScript-readable storage.

**The HAR report** at the end is the subject of the next section.

## HAR files: sharing a capture without sharing a login

HAR, the HTTP Archive format, is a JSON file describing every request and response a browser made: URL, method, headers, cookies, query parameters, form data, and response bodies. DevTools in Chrome and Firefox export and import it. The format was written up as a W3C draft that "was never published by the W3C Web Performance Working Group and has been abandoned" ([HAR draft, status](https://w3c.github.io/web-performance/specs/HAR/Overview.html), read 2026-11-29); tools follow it as a de-facto standard. Its privacy section already warned: "The HAR format may contain privacy & security sensitive data and the user agent should find some way to notify the user of this fact before it transfers the file to anyone else" (§5). Custom fields start with an underscore, which is how `cdp_har.py` stores the blocked-cookie reasons (`_blockedSetCookies`, `_notSentCookies`, `_corsError`).

A HAR file of a login is a credential dump. Support teams ask for them, and people attach them to tickets and chats.

**What Chrome's sanitized export removes.** Since Chrome 130, "HAR exports now exclude sensitive data by default" ([What's new in DevTools, Chrome 130](https://developer.chrome.com/blog/new-in-devtools-130)). The documentation says the sanitized log "excludes sensitive information such as Cookie, Set-Cookie, and Authorization headers" ([Network reference, Save all network requests to a HAR file](https://developer.chrome.com/docs/devtools/network/reference#save-as-har)). The DevTools source for Chrome 148 shows that this is the complete list: with `sanitize` set, it empties the request and response cookie lists and drops headers named `authorization`, `cookie` and `set-cookie`, nothing else (`front_end/models/har/Log.ts`, branch `chromium/7778`). Form data (`postData`) and response bodies (`Writer.ts` fills `response.content.text`) are still exported.

**What that leaves, measured.** `har_sanitize.py --report` collected every secret value from run 3's HAR, applied Chrome's exact sanitizing, and searched for survivors. Six places still held one: Asha's **password** in the form body of the login `POST`, the **CSRF token** in that body and in the login page's HTML, and her **email address** in the form body, the greeting page and the `whoami` response. In an OAuth or OpenID Connect flow the URLs also carry authorization codes and Hydra's login and consent challenges; [[03 - Tracing OAuth and OIDC Redirect Chains]] measures that case. Custom credential headers such as Kratos's `X-Session-Token` are not on Chrome's list either.

**The thorough mode** also redacts credential-carrying query, fragment and form parameters (`code`, `password`, `csrf_token`, the `*_challenge` and `*_verifier` parameters, tokens), other credential headers, every JSON Web Token (JWT)-shaped string and every email address, including inside bodies. It left nothing behind in this capture. It is a demo tool with a fixed list of names. Read the result before you share it.

> [!danger] Production-critical
> A HAR file, a "Copy as cURL" command or a screenshot of the Cookies tab from a real account is that account's login, for as long as the session lives. Capture with a test account in a clean profile. If you must capture a real user's session, log that session out (revoke it server-side) as soon as the capture is taken, so whatever leaks is dead.

**A procedure that works:**

1. Reproduce with a **test account** in a **fresh profile**, DevTools open, Preserve log on.
2. Export **sanitized**. Then remove what Chrome leaves (form bodies, codes and challenges in URLs, bodies with personal data) with a tool you have read, or by hand.
3. Search the result for anything that still looks like a secret: `grep -E 'eyJ|password|code=|_challenge=|_verifier='`.
4. Share through the ticket system with an expiry, not a chat channel.
5. **Revoke the session** used for the capture and delete local copies when the ticket closes.

## How it looks in Ory

**Kratos cookies**, as seen in DevTools ([[05 - Sessions, Cookies and Tokens in Kratos]], [[03 - Cookies in Depth]]):

| Cookie | Set when | Attributes in v26.2.0 |
|---|---|---|
| `csrf_token_<sha256 of the public base URL>` | A browser flow is created | `HttpOnly`, `Secure` unless dev mode or `cookies.secure`, `SameSite` from `cookies.same_site` (default `Lax`, forced to `Lax` when not `Secure`), `Max-Age` one year, `Domain` from `cookies.domain` (`NosurfBaseCookieHandler` in `x/nosurfx/nosurf.go`) |
| `ory_kratos_session` | Login or registration succeeds | `HttpOnly`, `Secure` unless dev mode or `session.cookie.secure`, `Max-Age` equal to the session's remaining lifetime (`session.lifespan`, 24 hours by default, for a new session, hence `86399` in the demo) when `session.cookie.persistent` is true, `Domain` from `session.cookie.domain`, falling back to `cookies.domain` (`IssueCookie` in `session/manager_http.go`, `CookieManager` in `driver/registry_default.go`, `SessionDomain` in `driver/config/config.go`) |

Because the CSRF cookie's name contains a hash of the public URL, changing `serve.public.base_url` (adding a port, switching to HTTPS) creates a *different* cookie name. Old cookies stay in browsers next to the new one. That is harmless, but it surprises people reading the Application panel. In the demo, the HTTP run's cookie is `csrf_token_b001...` and the HTTPS runs' cookie is `csrf_token_50de...`.

**Kratos CSRF errors** carry a `reject_reason` that tells you which DevTools tab to open (`x/nosurfx/nosurf.go`):

| `reject_reason` | Look in DevTools for |
|---|---|
| "The HTTP Cookie Header is empty or not set." | A blocked response cookie on the request that created the flow, or a filtered-out request cookie (wrong domain, `Secure` over HTTP) |
| "The HTTP Cookie Header was set but did not include the anti-CSRF cookie." | Other cookies arrive but not `csrf_token_…`: a `Domain` or `Path` mismatch, or a different public URL (so a different cookie name) |
| "The HTTP Cookie Header was set and a CSRF token was sent but they do not match. …" | Two flows in two tabs, a stale form, or a cookie from an older configuration overriding the new one |

For script calls (`Sec-Fetch-Mode: cors` or `same-origin`) Kratos returns a different hint: "please ensure that CORS is enabled and configured correctly, and that your AJAX code sends cookies and has credentials enabled."

**Kratos CORS** is off by default. When you enable it, `allowed_origins` defaults to `["*"]` and `allow_credentials` to `true` (`embedx/config.schema.json`), which browsers will not accept for credentialed requests ([[05 - CORS]], [[11 - Kratos Configuration Walkthrough]]). List exact origins, ports included. A request from an origin that is not on the list gets no `Access-Control-Allow-Origin` header, which shows up as `MissingAllowOriginHeader`, as in run 2.

**Hydra** uses its own cookies on its own host: `ory_hydra_session` and the per-client `ory_hydra_login_csrf_…` and `ory_hydra_consent_csrf_…` cookies, with a `_dev` suffix in dev mode. [[03 - Tracing OAuth and OIDC Redirect Chains]] follows them hop by hop.

## In the homelab

On 2026-11-29 the homelab's public sites still answer over plain HTTP without redirecting, and send no `Strict-Transport-Security` header over HTTPS (HSTS, the header that tells browsers to use HTTPS only for a host). Captured with read-only `curl` requests:

```text
== http://sanskararora.in/
HTTP/1.1 200 OK
== https://sanskararora.in/
HTTP/2 200
== http://airflow.sanskararora.in/
HTTP/1.1 200 OK
== https://airflow.sanskararora.in/
HTTP/2 200
```

Reading the output: none of the four responses carries `Location` or `Strict-Transport-Security`. Today that only costs privacy. Once Kratos protects these hosts, its cookies will carry `Secure` (as they must). Anyone who reaches a page through `http://`, from an old bookmark or by typing the bare name, will get exactly run 1: Chrome drops the CSRF cookie, and the flow fails with "The HTTP Cookie Header is empty or not set." Fix it before the capstone: an HTTP-to-HTTPS redirect at the gateway, then HSTS once every subdomain is HTTPS-only ([[08 - Open Redirects, Fixation, Hijacking and Replay]] showed the same gap from the open-redirect side).

## Failure modes

| Symptom | DevTools signal | Cause | Fix |
|---|---|---|---|
| Login loops back to the form, or "CSRF violation" | Blocked response cookie `SecureOnly` | `Secure` cookie over plain HTTP | Serve over HTTPS; redirect HTTP to HTTPS; never turn off `Secure` outside local development |
| Logged in at `auth.`, logged out at `app.` | Session cookie stored for `auth.example.com` only (host-only, no `Domain`) | `cookies.domain` / `session.cookie.domain` not set for a multi-subdomain setup | Set the domain to the shared parent, or serve the UI and Kratos on one host |
| Cookie set but never sent | Filtered-out request cookie `DomainMismatch`, `NotOnPath`, `SameSiteStrict` or `SameSiteLax` | Wrong domain or path; `SameSite` stricter than the flow needs: `Strict` drops the cookie on a top-level arrival from another site, and `Lax` drops it on a cross-site form `POST` such as an identity provider's `form_post` response | Fix the scope; `Lax` covers top-level `GET` returns, a cross-site `POST` back needs a cookie designed for it ([[03 - Cookies in Depth]]) |
| SPA says "not logged in", server pages say "logged in" | `CORS error` on the `whoami` fetch, Console "No 'Access-Control-Allow-Origin' header" | Origin missing from the allow list, often the port or scheme | Add the exact origin |
| Credentialed fetch fails with a `*` origin | Console mentions the wildcard; CDP reason `WildcardOriginNotAllowed` | CORS enabled with default `["*"]` | List origins explicitly |
| Behaviour differs between colleagues | Different cookies in Application → Cookies | Stale cookies from older configurations | Reproduce in a fresh profile; delete cookies for the site |
| Capture shows only the last page | Few rows, no redirects | Preserve log off, or DevTools opened mid-flow | Open DevTools first, Preserve log on, reproduce |

## Debugging

Work through these questions in order. Each points at one place in DevTools.

1. **Did the browser store the cookie?** Network → the request with `Set-Cookie` → Cookies tab. A blocked cookie shows its reason on hover. Then confirm in Application → Cookies.
2. **Did the browser send it?** Network → the next request → Cookies tab, including filtered-out cookies. Compare `Domain`, `Path`, `Secure` and `SameSite` with the request's URL and with how it was triggered (top-level navigation, form post, script).
3. **Where did each redirect go?** Network, Preserve log on, filter `Doc`. Read the `Location` of each `30x`. Is any hop on `http://`? Does any hop land on a host the cookie does not cover?
4. **Was a script blocked from reading?** Status `CORS error`, then the Console for the reason. Remember that the server *did* process the request.
5. **Is the problem the browser or the server?** "Copy as cURL" on the failing request and replay it. If curl succeeds with the same cookies, the server is fine and a browser rule is in the way. Treat the copied command as a password and delete it afterwards.
6. **Need a record?** Export a sanitized HAR, finish redacting, and read it with `har_view.py` or re-import it into DevTools. Then revoke the session.

## When to use which tool

| Situation | Tool |
|---|---|
| Reproducing a login problem in your own browser | DevTools: Network with Preserve log, Cookies tab, Application, Console |
| A user's problem you cannot reproduce | A sanitized and redacted HAR from a test account, or a screen share where you direct them to the Cookies tab |
| Checking whether the server behaves correctly | "Copy as cURL" and replay, or the demo's `curl` commands |
| Regression tests for cookie and CORS behaviour | A recorded browser run: CDP as in `cdp_har.py`, or a browser-automation framework, asserting on blocked-cookie reasons |
| Server-side errors, timing, which identity | Kratos and Hydra logs ([[06 - Reading Ory Logs and Errors]]) |
| The token content itself | Local token tools, never websites ([[02 - Inspecting and Validating Tokens Safely]]) |

## Key takeaways

- Storing, sending and following cookies and redirects, and allowing script reads, are browser decisions the server never sees. DevTools is where you read them.
- Open DevTools before the flow, turn on Preserve log, and use a clean profile with a test account.
- The Cookies tab shows blocked response cookies and filtered-out request cookies, with reasons such as `SecureOnly`, `DomainMismatch` and `SameSiteLax`. That one tab explains most login loops.
- A `CORS error` means the request reached the server and ran; only reading the answer was blocked. The Console gives the reason, and an origin includes its port.
- Kratos sets `Secure` cookies unless in dev mode, so any plain-HTTP hop breaks the flow with a CSRF error whose `reject_reason` tells you where to look.
- Chrome's sanitized HAR removes only the `Cookie`, `Set-Cookie` and `Authorization` headers. Passwords, CSRF tokens, codes and personal data stay in. Redact further, then revoke the captured session.

## Common misconceptions

- **"The server set the cookie, so the browser has it."** The browser may reject it silently. Run 1 shows a `Set-Cookie` and an empty jar.
- **"CORS errors mean the request was blocked."** The request was sent with cookies and processed. Only the response was hidden from the script, which is why CORS is not a CSRF defence on its own ([[06 - CSRF]]).
- **"`HttpOnly` cookies are invisible."** They are invisible to page JavaScript. DevTools, extensions with cookie permission and anyone with the HAR file can see them.
- **"A sanitized HAR is safe to share."** It still contains form bodies, URLs and response bodies: here the password, the CSRF token and the user's email.
- **"Allowed origin `https://app.example.com` covers the app on port 22503."** Origins compare scheme, host and port exactly.
- **"If it works in my browser, it works."** Your profile has cookies and cached redirects nobody else has. Reproduce in a fresh profile.

## Self-check questions

1. In run 1, the server logs show a request with no cookie. Which DevTools tab and which reason would have told you why, and what does the cookie specification say about it?
2. Why did the `whoami` fetch in run 2 fail even though the browser sent both cookies?
3. What exactly does Chrome's "Export HAR (sanitized)" remove, and name three kinds of secret it leaves in a login capture.
4. Why does the CSRF cookie in run 1 have a different name from the one in runs 2 and 3?
5. A colleague turns on Preserve log after clicking "Log in". What will be missing from their capture?
6. Kratos answers "The HTTP Cookie Header was set but did not include the anti-CSRF cookie." Name two configuration causes and where you would confirm each in DevTools.

> [!success]- Answers
> 1. The Cookies tab of the request that received the `Set-Cookie` (row 2), which marks the cookie as blocked with reason `SecureOnly`; also the "Blocked response cookies" filter and the Issues panel. The specification (draft-ietf-httpbis-rfc6265bis-22 §5.7, step 13) tells user agents to ignore a cookie with the `Secure` attribute received over a connection that is not secure.
> 2. Kratos's CORS allow list held `https://app.example.com` while the page's origin was `https://app.example.com:22503`. Kratos left out `Access-Control-Allow-Origin`, so Chrome refused to give the response to the script (`MissingAllowOriginHeader`). Sending and processing happened anyway.
> 3. It empties the cookie lists and removes the `Cookie`, `Set-Cookie` and `Authorization` headers, and nothing else (`Log.ts`). It leaves form bodies (passwords, CSRF tokens), URLs (authorization codes, login and consent challenges, any token in a query or fragment), response bodies (personal data, tokens returned to scripts) and other credential headers such as `X-Session-Token`.
> 4. Kratos names the CSRF cookie `csrf_token_` followed by the SHA-256 hash of its public base URL. Run 1 used `http://auth.example.com:22501/`, runs 2 and 3 used `https://auth.example.com:22501/`.
> 5. Every request before the last navigation: the redirect to Kratos, the flow creation with its `Set-Cookie`, and possibly the form post. Usually that is exactly the part with the bug. Requests made before DevTools was opened are not recorded at all.
> 6. A cookie domain or path that does not cover the host or path receiving the request, confirmed as a filtered-out request cookie (`DomainMismatch`, `NotOnPath`) on that request. Or a changed `serve.public.base_url`, so the expected cookie name differs from the stored one, visible in Application → Cookies as a `csrf_token_…` with a different hash. A cookie rejected when set (`SecureOnly`, `InvalidDomain`) while other cookies survive also produces it.

## Exercises

1. Run the demo, then add a fourth scenario with `cookies.domain` removed. Predict which row breaks and which reason `har_view.py` will print before you run it.
2. Add `session.cookie.same_site: Strict` and a page on `partner.example.net` that links to `https://app.example.com:22503/`. Record following the link. Which cookie is filtered out, and with which reason?
3. Open the demo in a normal (headed) Chrome with the same host mapping, and find each signal from the output in the real DevTools UI: the blocked cookie's tooltip, the Issues panel entry, the `CORS error` status and the Console message.
4. Export a sanitized HAR from exercise 3, run `har_sanitize.py --report` on it, and compare its findings with the demo's.
5. Extend `har_sanitize.py` with a rule for a header your own application uses for credentials, and add a check that fails (non-zero exit) if anything secret survives.

## What changed in your mental model?

Before: a login problem is a server problem, to be found in server logs. After: a login is a conversation in which the browser applies its own rules at every step: which cookies to keep, which to send, where to go next and what scripts may read. Many failures are the browser obeying those rules correctly. DevTools is where those rules become visible, and the Cookies tab with its blocked reasons is the first place to look. A capture of that conversation is itself a credential, so sharing it is a security decision.

## Can you explain this to a teammate?

A teammate says: "Kratos is broken, it says CSRF violation on every login on the test VM." Using run 1 of the demo, explain in two minutes what the browser did with the cookie, why Kratos cannot know, which DevTools tab proves it, and the two ways to fix it (HTTPS, or `--dev` only on a developer laptop).

## Red-team this design

> To speed up support, the login page gets a "Report a problem" button. It records the last 50 requests with a DevTools-protocol extension that all employees have installed, exports them as a HAR file using Chrome's sanitized format, and posts the file to the team's public support channel. The extension has the `cookies` and `debugger` permissions on all sites. Kratos's CORS is enabled with the default settings so the button can call Kratos from any internal tool.

What can go wrong?

> [!success]- Discussion
> - **Sanitized is not clean.** The capture includes the login form post with the password, CSRF tokens, OAuth codes and challenges in URLs, and personal data in bodies. Posting it to a channel publishes those to everyone in it.
> - **Codes and sessions may still be live.** An authorization code is single-use and short-lived, but a session token in a custom header, or a token returned to a script in a response body, works until it expires or is revoked.
> - **The extension is a skeleton key.** `debugger` plus `cookies` on all sites lets it read every session in every employee's browser. A compromised or malicious update of that extension owns everything. Prefer a server-side support flow that captures only what is needed.
> - **Default Kratos CORS** means `allowed_origins: ["*"]` with credentials, which browsers refuse for credentialed calls. The likely "fix" someone reaches for is reflecting any origin, which lets any website read Kratos responses with the user's cookies ([[05 - CORS]]).
> - **No revocation step.** Nothing ends the session that was captured.
> - **Better design:** a support flow that records only metadata (request IDs, status codes, cookie *names* and blocked reasons, as `har_view.py` prints), correlated with server logs by request ID; HAR files only from test accounts, redacted with a reviewed tool, shared in an access-controlled ticket with expiry; explicit CORS origins; and automatic revocation of the session used to reproduce.

## Common interview and system-design question

*"A user says login loops forever. Walk me through how you debug it."* A strong answer starts in the browser, not the server: open DevTools before reproducing, turn on Preserve log, use a clean profile, and filter to documents. Then it follows the cookie: was the `Set-Cookie` blocked (and why: `Secure` over HTTP, domain, prefix, `SameSite`), was it sent on the next request, which redirect hop changed host or scheme. It separates script failures (CORS: the request ran, the read was blocked) from navigation failures. It uses "Copy as cURL" to split browser problems from server problems, and ends with server logs correlated by time or request ID. Strong candidates mention HAR hygiene: sanitized exports keep form bodies and URLs, so captures come from test accounts and sessions are revoked afterwards.

## What to build next

Do exercise 3 in a headed browser: seeing the blocked-cookie tooltip and the Issues entry yourself makes the output above stick. Then read [[02 - Inspecting and Validating Tokens Safely]], which deals with the next thing you will find in a capture: a token, and the urge to paste it somewhere.

**Next:** [[02 - Inspecting and Validating Tokens Safely]]
