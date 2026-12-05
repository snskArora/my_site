#iam-ory #ops #kratos

# Tracing OAuth and OIDC redirect chains

> [!abstract] What you will learn
> - The anatomy of a real OAuth 2.0 and OpenID Connect (OIDC) login through Ory Hydra and Ory Kratos: ten browser hops across four parties, plus one back-channel request the browser never sees.
> - What to read at each hop: which parameters must appear, which must match an earlier hop, which cookies each party sets, and what each one proves.
> - How errors travel in a redirect chain: back to the client with `error=`, onto the authorization server's own error page when the redirect URI cannot be trusted, inside the login UI, or silently in the back channel.
> - A trace tool that turns a browser recording into an annotated chain with checks (state round trip, redirect URI, where the code appears, challenge and verifier sequence), run against four real Hydra and Kratos logins: a success, a redirect URI with a trailing slash, a denied consent and a state cookie that never comes back.
> - Two leaks the trace exposes on a correct login: the authorization code in the `Referer` header of the callback page's own requests, and the codes, challenges and verifiers that survive Chrome's sanitized HAR export.
> - A procedure for finding the broken hop quickly, and when to switch from the browser to server logs.

## The problem

A login that crosses an OAuth authorization server is a relay race. In this book's stack, Asha's browser goes from the application to Hydra, to the login UI, to Kratos, back to the UI, back to Kratos, back to Hydra, to the consent UI, back to Hydra and finally back to the application. Then the application talks to Hydra directly to swap the authorization code for tokens. Each leg can fail, and most failures surface somewhere else: an error page on a host the user never meant to visit, a `state mismatch` in the application, a login form that keeps reappearing, or a "signed in" page with no user on it.

Debugging that by reading application logs alone is guessing. You need the chain: every hop in order, with its parameters, its cookies and its status code. This chapter shows how to read that chain, using the DevTools skills from [[01 - Browser DevTools for Identity]] and the safe token handling from [[02 - Inspecting and Validating Tokens Safely]]. It assumes you know the authorization code flow with PKCE ([[03 - Authorization Code Flow with PKCE]]), Hydra's login and consent challenge flow ([[03 - The Login and Consent Challenge Flow]]) and how Hydra and Kratos are wired together ([[09 - Hydra and Kratos Together]]).

## The anatomy of the chain

```mermaid
sequenceDiagram
    participant B as Browser (Asha)
    participant A as app.example.com (OAuth client)
    participant H as Hydra (authorization server)
    participant U as Login and consent UI
    participant K as Kratos (identity)
    B->>A: 1. GET /login
    A-->>B: 303 to Hydra /oauth2/auth with client_id, redirect_uri, state, nonce, code_challenge
    B->>H: 2. GET /oauth2/auth (the authorization request)
    H-->>B: 302 to UI /login?login_challenge
    B->>U: 3. GET /login?login_challenge
    U-->>B: 303 to Kratos /self-service/login/browser?login_challenge
    B->>K: 4. create a login flow
    K-->>B: 303 to UI /login?flow
    B->>U: 5. GET /login?flow (the form)
    B->>K: 6. POST credentials
    K-->>B: 303 to Hydra /oauth2/auth?...&login_verifier
    B->>H: 7. GET /oauth2/auth with login_verifier
    H-->>B: 302 to UI /consent?consent_challenge
    B->>U: 8. GET /consent
    U-->>B: 302 to Hydra /oauth2/auth?...&consent_verifier
    B->>H: 9. GET /oauth2/auth with consent_verifier
    H-->>B: 303 to app /callback?code&state
    B->>A: 10. GET /callback?code&state
    Note over A,H: Back channel, invisible to the browser and to DevTools
    A->>H: POST /oauth2/token with code, code_verifier, client authentication
    H-->>A: access token, ID token
```

Four parties, ten front-channel hops, one back-channel request. Only the hops through the browser appear in DevTools. The token request at the end runs between the application's server and Hydra, so the only places to see it are the application's logs and Hydra's logs ([[06 - Reading Ory Logs and Errors]]).

### What to read at each hop

| Parameter or cookie | Appears at | What it is for | What to check |
|---|---|---|---|
| `client_id`, `redirect_uri`, `response_type=code`, `scope` | Hop 2 (and again at 7 and 9, because Hydra re-enters its own endpoint) | The authorization request ([RFC 6749 §4.1.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.1)) | `redirect_uri` must match a registered value exactly: "authorization servers MUST utilize exact string matching except for port numbers in localhost redirection URIs of native apps" ([RFC 9700 §2.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1)) |
| `state` | Hop 2 out, hop 10 back | Binds the response to this browser: "The client MUST implement CSRF protection for its redirection URI" ([RFC 6749 §10.12](https://www.rfc-editor.org/rfc/rfc6749#section-10.12)) | Same value out and back, and the client still has its copy (usually in a cookie) at hop 10 |
| `nonce` | Hop 2, then inside the ID token | Binds the ID token to this login ([[05 - state, nonce and PKCE - Who Protects Against What]]) | The ID token's `nonce` equals the one the client stored |
| `code_challenge`, `code_challenge_method=S256` | Hop 2 | PKCE: only the holder of the verifier can redeem the code | The verifier is sent in the back channel and is 43 to 128 characters ([RFC 7636 §4.1](https://www.rfc-editor.org/rfc/rfc7636#section-4.1)) |
| `login_challenge` | Hops 3 and 4 | Hydra asks the login UI to authenticate someone | Must reach Kratos (hop 4) unchanged; expires after `ttl.login_consent_request` |
| `flow` | Hops 5 and 6 | Kratos's login flow ID ([[03 - Self-Service Flows Explained]]) | Kratos CSRF cookie present on hop 6 |
| `login_verifier` | Hop 7 | Proof that the UI (here Kratos) accepted the login | Present; if Hydra sends the browser back to the login UI instead, the login was not accepted or the verifier was rejected |
| `consent_challenge`, `consent_verifier` | Hops 8 and 9 | The same handshake for consent | As above |
| `code` | Hop 10 only | The authorization code ([RFC 6749 §4.1.2](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2)) | Appears in exactly one URL; never in a page that loads third-party content |
| `error`, `error_description` | The last hop when something failed | Error response ([RFC 6749 §4.1.2.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1)) | Which host shows it tells you which kind of failure it is (next section) |
| `iss` | Hop 10, if the server supports RFC 9207 | Tells the client which authorization server answered, a mix-up defence ([RFC 9700 §4.4.2.1](https://www.rfc-editor.org/rfc/rfc9700#section-4.4.2.1)) | Hydra v26.2.0 does not send it |
| Cookies | Every hop | Each party keeps its own state: the client's transaction cookie, Hydra's per-client CSRF cookies and session, Kratos's CSRF cookie and session | Set on one hop, sent on the hop that needs it ([[01 - Browser DevTools for Identity]]) |

### How errors travel

Where an error ends up is itself a clue:

1. **Back to the client, with `error=`.** When the client and its redirect URI are valid, the authorization server returns errors to the client: `access_denied` means "The resource owner or authorization server denied the request" ([RFC 6749 §4.1.2.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1)). `state` comes back with it, so the client can still check it.
2. **On the authorization server's own error page.** If the redirect URI or the client ID is wrong, there is nowhere safe to send the user: "the authorization server SHOULD inform the resource owner of the error and MUST NOT automatically redirect the user-agent to the invalid redirection URI" (same section). The chain ends on Hydra.
3. **Inside the login or consent UI.** Kratos flow errors (CSRF, expired flow, wrong password) stay between the UI and Kratos. Hydra never hears about them; the chain stalls at hops 3 to 6.
4. **In the back channel.** Token endpoint errors (`invalid_grant`, `invalid_client`) go to the client's server, not the browser. The browser sees whatever page the client renders afterwards, often a cheerful `200`.

## Tools for tracing

| Tool | Gives you | Limits |
|---|---|---|
| DevTools Network panel, Preserve log on, filter `Doc` | Every front-channel hop with headers, cookies and blocked-cookie reasons | Manual; the back channel is invisible |
| A HAR file plus a script (`cdp_har.py` and `trace_oauth.py` here) | A repeatable, annotated chain you can diff between a working and a broken login | Captures secrets; see "What the HAR still carries" below |
| `curl` stepping hop by hop (`-w '%{http_code} %{redirect_url}'`), as in [[02 - Inspecting and Validating Tokens Safely]] | Precise control over each request, including the back channel | No browser cookie rules, no JavaScript, no `SameSite`: a chain that works in curl can still fail in a browser |
| Server logs of the client, Hydra and Kratos | The back channel and the server-side reasons for each decision | Correlating them needs timestamps or request IDs |

## Seeing it: four logins through Hydra and Kratos

The demo runs Hydra v26.2.0 at `auth.example.com:22530`, Kratos v26.2.0 at `auth.example.com:22532`, a login and consent UI at `auth.example.com:22534` and an OAuth client at `app.example.com:22535`. Hydra and Kratos run with `--dev`, over plain HTTP, so the example stays small; the chain is the same over HTTPS. Headless Chrome 148, driven by `cdp_har.py` from [[01 - Browser DevTools for Identity]], records each login into a HAR file, and `trace_oauth.py` prints the chain.

The client chooses one of four variants from `/login?variant=`:

1. `ok`: a normal login in a fresh browser.
2. `bad-redirect-uri`: the client sends `redirect_uri=http://app.example.com:22535/callback/`, with a trailing slash; the registered value has none.
3. `deny`: the client is registered with metadata that makes the consent UI reject the request, as if Asha pressed "Deny".
4. `state-cookie-path`: the client stores its state in a cookie with `Path=/login`, which the browser will not send to `/callback`.

`hydra.yml`:

```yaml
dsn: memory
serve:
  public: {host: 127.0.0.1, port: 22530}
  admin: {host: 127.0.0.1, port: 22531}
urls:
  self: {issuer: http://auth.example.com:22530}
  login: http://auth.example.com:22534/login
  consent: http://auth.example.com:22534/consent
log:
  level: warn
  format: json
secrets:
  system: ["redirect-chain-demo-system-secret"]
```

`kratos.yml` (`oauth2_provider.url` points Kratos at Hydra's admin API, so a Kratos login flow started with a `login_challenge` accepts the Hydra login request itself and redirects back to Hydra):

```yaml
dsn: memory
serve:
  public:
    base_url: http://auth.example.com:22532/
    host: 127.0.0.1
    port: 22532
  admin:
    host: 127.0.0.1
    port: 22533
identity:
  default_schema_id: default
  schemas:
    - id: default
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: http://auth.example.com:22534/
  allowed_return_urls: ["http://auth.example.com:22534/"]
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
  flows:
    login:
      ui_url: http://auth.example.com:22534/login
oauth2_provider:
  url: http://127.0.0.1:22531
secrets:
  cookie: ["redirect-chain-demo-cookie-secret"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log:
  level: warning
  format: json
```

`main.go` (Go 1.27.4, standard library only) holds both the UI and the client. The UI hands `login_challenge` to Kratos and renders Kratos's form; its consent handler accepts or rejects through Hydra's admin API. The client keeps `state`, `nonce` and the PKCE verifier in an `HttpOnly` cookie named `oauth_tx`, checks `state` on the callback, and exchanges the code in the back channel:

```go
package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
)

const (
	hydraPublic   = "http://auth.example.com:22530"
	hydraBackend  = "http://127.0.0.1:22530"
	hydraAdmin    = "http://127.0.0.1:22531/admin"
	kratosPublic  = "http://auth.example.com:22532"
	kratosBackend = "http://127.0.0.1:22532"
	kratosAdmin   = "http://127.0.0.1:22533/admin"
	appBase       = "http://app.example.com:22535"
)

var logger = log.New(os.Stdout, "", 0)

func call(method, u string, body any, user, pass string) (int, map[string]any) {
	var rd io.Reader
	ct := "application/json"
	switch b := body.(type) {
	case url.Values:
		rd, ct = strings.NewReader(b.Encode()), "application/x-www-form-urlencoded"
	case nil:
	default:
		j, _ := json.Marshal(b)
		rd = bytes.NewReader(j)
	}
	req, _ := http.NewRequest(method, u, rd)
	req.Header.Set("Content-Type", ct)
	req.Header.Set("Accept", "application/json")
	if user != "" {
		req.SetBasicAuth(url.QueryEscape(user), url.QueryEscape(pass))
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	out := map[string]any{}
	json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func random() string {
	b := make([]byte, 32)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func fp(s string) string {
	h := sha256.Sum256([]byte(s))
	return fmt.Sprintf("sha256:%x", h[:6])
}

// The login and consent UI on auth.example.com:22534. Login is Kratos's job; consent is decided here.
func ui() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		if ch := r.URL.Query().Get("login_challenge"); ch != "" {
			http.Redirect(w, r, kratosPublic+"/self-service/login/browser?login_challenge="+url.QueryEscape(ch), http.StatusSeeOther)
			return
		}
		req, _ := http.NewRequest("GET", kratosBackend+"/self-service/login/flows?id="+url.QueryEscape(r.URL.Query().Get("flow")), nil)
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Cookie", r.Header.Get("Cookie"))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		defer resp.Body.Close()
		flow := map[string]any{}
		json.NewDecoder(resp.Body).Decode(&flow)
		uiNode, ok := flow["ui"].(map[string]any)
		if !ok {
			http.Error(w, fmt.Sprint("flow error ", resp.StatusCode), 500)
			return
		}
		var b strings.Builder
		fmt.Fprintf(&b, `<form method="%s" action="%s">`, uiNode["method"], html.EscapeString(uiNode["action"].(string)))
		for _, n := range uiNode["nodes"].([]any) {
			a := n.(map[string]any)["attributes"].(map[string]any)
			if a["node_type"] != "input" {
				continue
			}
			v, _ := a["value"].(string)
			fmt.Fprintf(&b, `<input type="%v" name="%v" value="%s">`, a["type"], a["name"], html.EscapeString(v))
		}
		b.WriteString(`</form>`)
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, b.String())
	})
	mux.HandleFunc("GET /consent", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("consent_challenge")
		_, req := call("GET", hydraAdmin+"/oauth2/auth/requests/consent?consent_challenge="+url.QueryEscape(ch), nil, "", "")
		client := req["client"].(map[string]any)
		meta, _ := client["metadata"].(map[string]any)
		if meta["deny"] == true {
			_, res := call("PUT", hydraAdmin+"/oauth2/auth/requests/consent/reject?consent_challenge="+url.QueryEscape(ch),
				map[string]any{"error": "access_denied", "error_description": "Asha pressed Deny"}, "", "")
			http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
			return
		}
		_, ident := call("GET", kratosAdmin+"/identities/"+req["subject"].(string), nil, "", "")
		email := ident["traits"].(map[string]any)["email"]
		_, res := call("PUT", hydraAdmin+"/oauth2/auth/requests/consent/accept?consent_challenge="+url.QueryEscape(ch), map[string]any{
			"grant_scope": req["requested_scope"], "session": map[string]any{"id_token": map[string]any{"email": email}},
		}, "", "")
		http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
	})
	return mux
}

type client struct{ id, secret string }

var clients = map[string]client{}

// The OAuth client: app.example.com:22535, a confidential client using the authorization code flow with PKCE.
func app() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		variant := r.URL.Query().Get("variant")
		c := clients["ok"]
		if variant == "deny" {
			c = clients["deny"]
		}
		redirectURI := appBase + "/callback"
		if variant == "bad-redirect-uri" {
			redirectURI = appBase + "/callback/"
		}
		state, nonce, verifier := random(), random(), random()
		cookiePath := "/"
		if variant == "state-cookie-path" {
			cookiePath = "/login"
		}
		http.SetCookie(w, &http.Cookie{Name: "oauth_tx", Value: strings.Join([]string{variant, state, nonce, verifier}, "."),
			Path: cookiePath, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: 600})
		sum := sha256.Sum256([]byte(verifier))
		q := url.Values{"response_type": {"code"}, "client_id": {c.id}, "redirect_uri": {redirectURI},
			"scope": {"openid"}, "state": {state}, "nonce": {nonce},
			"code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}, "code_challenge_method": {"S256"}}
		http.Redirect(w, r, hydraPublic+"/oauth2/auth?"+q.Encode(), http.StatusSeeOther)
	})
	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		q := r.URL.Query()
		ck, err := r.Cookie("oauth_tx")
		if err != nil {
			logger.Printf("[app] /callback: no oauth_tx cookie, cannot check state -> login refused")
			fmt.Fprintln(w, "login failed: no transaction cookie, state cannot be checked")
			return
		}
		tx := strings.SplitN(ck.Value, ".", 4)
		variant, state, nonce, verifier := tx[0], tx[1], tx[2], tx[3]
		http.SetCookie(w, &http.Cookie{Name: "oauth_tx", Path: "/", MaxAge: -1})
		if q.Get("state") != state {
			logger.Printf("[app] /callback: state mismatch -> login refused")
			fmt.Fprintln(w, "login failed: state mismatch")
			return
		}
		if e := q.Get("error"); e != "" {
			logger.Printf("[app] /callback: state ok, error=%s error_description=%q", e, q.Get("error_description"))
			fmt.Fprintf(w, "login failed: %s: %s\n", e, q.Get("error_description"))
			return
		}
		c := clients["ok"]
		if variant == "deny" {
			c = clients["deny"]
		}
		st, t := call("POST", hydraBackend+"/oauth2/token", url.Values{"grant_type": {"authorization_code"},
			"code": {q.Get("code")}, "redirect_uri": {appBase + "/callback"}, "code_verifier": {verifier}}, c.id, c.secret)
		idt, _ := t["id_token"].(string)
		parts := strings.Split(idt, ".")
		claims := map[string]any{}
		if len(parts) == 3 {
			raw, _ := base64.RawURLEncoding.DecodeString(parts[1])
			json.Unmarshal(raw, &claims)
		}
		if st != 200 {
			logger.Printf("[app] back channel: POST %s/oauth2/token code=%s -> %d %v: %v", hydraPublic, fp(q.Get("code")), st, t["error"], t["error_description"])
			fmt.Fprintln(w, "login failed: token request refused")
			return
		}
		logger.Printf("[app] back channel: POST %s/oauth2/token code=%s -> %d; id_token iss=%v aud=%v nonce matches=%v; access_token %s",
			hydraPublic, fp(q.Get("code")), st, claims["iss"], claims["aud"], claims["nonce"] == nonce, fp(fmt.Sprint(t["access_token"])))
		fmt.Fprintf(w, "signed in as %v\n", claims["email"])
	})
	return mux
}

func serve(addr string, h http.Handler) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatal(err)
	}
	go http.Serve(ln, h)
}

func newClient(name string, meta map[string]any) client {
	_, c := call("POST", hydraAdmin+"/clients", map[string]any{
		"client_name": name, "grant_types": []string{"authorization_code"}, "response_types": []string{"code"},
		"scope": "openid", "redirect_uris": []string{appBase + "/callback"}, "metadata": meta,
		"skip_consent": false,
	}, "", "")
	return client{c["client_id"].(string), c["client_secret"].(string)}
}

func main() {
	st, _ := call("POST", kratosAdmin+"/identities", map[string]any{
		"schema_id": "default", "traits": map[string]any{"email": "asha@example.com"},
		"credentials": map[string]any{"password": map[string]any{"config": map[string]any{"password": "correct horse battery staple 1"}}},
	}, "", "")
	clients["ok"] = newClient("app", map[string]any{})
	clients["deny"] = newClient("app-deny", map[string]any{"deny": true})
	logger.Printf("[setup] Kratos identity for Asha: HTTP %d; Hydra clients app and app-deny registered with redirect_uri %s/callback", st, appBase)
	serve("127.0.0.1:22534", ui())
	serve("127.0.0.1:22535", app())
	select {}
}
```

> [!warning] Toy code
> The client keeps its PKCE verifier in a cookie and decodes the ID token without verifying it, which is acceptable only because it talks to a local Hydra over a loopback connection. A real client keeps the transaction server-side, or at least encrypted, and validates the ID token as in [[02 - ID Tokens and Their Validation]]. The UI has no real consent screen.

`trace_oauth.py` (Python 3.13, standard library only) reads the HAR file, keeps only top-level navigations (resource type `Document`), labels each host with its role, prints each hop's protocol parameters (secret values as six-character fingerprints such as `#ea8840`) and the cookies set or refused, and finishes with checks on the chain as a whole. Cookie names that contain a hash are normalised so runs can be compared. The checks section:

```python
    print("checks:")
    sent = [v for _, v in seen.get("state", [])]
    if len(sent) >= 2:
        print(f"  state: sent {fp(sent[0])}, returned {fp(sent[-1])}: {'match' if sent[0] == sent[-1] else 'MISMATCH'}")
    elif sent:
        print("  state: sent but never returned to the client")
    ru = [v for _, v in seen.get("redirect_uri", [])]
    last = hops[-1]["request"]["url"] if hops else ""
    if ru:
        back = last.split("?")[0] == ru[0]
        print(f"  redirect_uri: requested {ru[0]}; chain {'ended there' if back else 'did NOT return to it'}")
    codes = seen.get("code", [])
    print(f"  authorization code: in {len(codes)} URL(s)" + (f" (hop {', '.join(str(h) for h, _ in codes)})" if codes else ""))
    errs = seen.get("error", [])
    if errs:
        print(f"  error returned: {errs[-1][1]} at hop {errs[-1][0]}")
    for name in ("login_challenge", "login_verifier", "consent_challenge", "consent_verifier"):
        if name in seen:
            print(f"  {name}: hop {', '.join(str(h) for h, _ in seen[name])}")
    for e in log["entries"]:
        for h in e["request"]["headers"]:
            if h["name"].lower() == "referer" and any(f"code={v}" in h["value"] for _, v in codes):
                role, u = where(e["request"]["url"])
                print(f"  code leaked in Referer: {e['request']['method']} {role} {u.path} ({e.get('_resourceType')})")
    print(f"  iss on the callback (RFC 9207): {'present' if 'iss' in seen else 'absent'}")
    print(f"  tokens in URLs: {tokens_in_urls if tokens_in_urls else 'none'}")
    print(f"  plain-HTTP hops: {http_hops} of {len(hops)}")
```

`run.sh` starts everything, runs the four variants in four fresh browser profiles, prints each trace with the client's own log (the back channel), and ends with the HAR report from [[01 - Browser DevTools for Identity]] for the first login:

```bash
#!/usr/bin/env bash
# One OAuth 2.0 / OIDC login through Hydra, Kratos and a login UI, recorded in Chrome and traced hop by hop, four ways.
set -u
cd "$(dirname "$0")"
BIN=${ORY_BIN:-../../bin}
TOOLS=../00-tools
printf 'module redirectchains\n\ngo 1.27\n' > go.mod
go build -o chain-demo . || exit 1
WORK=$(mktemp -d -p .)
$BIN/hydra serve all --dev --sqa-opt-out -c hydra.yml > "$WORK/hydra.log" 2>&1 &
HPID=$!
$BIN/kratos serve --dev -c kratos.yml > "$WORK/kratos.log" 2>&1 &
KPID=$!
for i in $(seq 1 100); do curl -sf http://127.0.0.1:22531/health/ready > /dev/null && curl -sf http://127.0.0.1:22533/health/ready > /dev/null && break; sleep 0.2; done
./chain-demo >> "$WORK/app.log" 2>&1 &
APID=$!
trap 'kill $HPID $KPID $APID 2>/dev/null; wait $HPID $KPID $APID 2>/dev/null; rm -rf "$WORK" chain-demo' EXIT
sleep 1; sed "s/^/  /" "$WORK/app.log"; : > "$WORK/app.log"
echo "hydra $($BIN/hydra version | awk '/^Version/{print $2}'), kratos built from the v26.2.0 tag, $(google-chrome --version)"
CLIENTS=$(curl -s http://127.0.0.1:22531/admin/clients | python3 -c 'import sys,json; print(" ".join("--client %s=%s" % (c["client_id"], c["client_name"]) for c in json.load(sys.stdin)))')
ROLES="--role app.example.com:22535=app --role auth.example.com:22530=hydra --role auth.example.com:22532=kratos --role auth.example.com:22534=ui"

run() { # $1 variant, $2 description
  echo; echo "== $1: $2"
  python3 $TOOLS/cdp_har.py "http://app.example.com:22535/login?variant=$1" --har "$WORK/$1.har" \
    --map app.example.com --map auth.example.com \
    --fill identifier=asha@example.com --fill "password=correct horse battery staple 1" 2>/dev/null
  python3 trace_oauth.py "$WORK/$1.har" $ROLES $CLIENTS
  echo "app log (back channel, invisible to the browser):"
  sed 's/^/  /' "$WORK/app.log"; : > "$WORK/app.log"
}

run ok "a fresh browser signs in"
run bad-redirect-uri "the app sends redirect_uri .../callback/ (trailing slash), registered is .../callback"
run deny "the consent UI rejects the request"
run state-cookie-path "the app scoped its state cookie to Path=/login"

echo; echo "== What a HAR file of the first login carries after Chrome's sanitizing"
python3 $TOOLS/har_sanitize.py "$WORK/ok.har" --report
```

Output (Ory Hydra v26.2.0 and Ory Kratos v26.2.0 built from the tag with SQLite support, Google Chrome 148.0.7778.178, Go 1.27.4, Python 3.13, captured 2026-11-29). Two consecutive runs produced the same output apart from random values: the fingerprints, the client ID inside `aud`, and the per-client digits in Hydra's cookie names, which the trace normalises. The `deny` and `state-cookie-path` traces are shown from hop 9; their hops 1 to 8 have the same shape as the first login's, and the full output is in `demos/07-ops/03-redirect-chains/output.txt`.

```text
  [setup] Kratos identity for Asha: HTTP 201; Hydra clients app and app-deny registered with redirect_uri http://app.example.com:22535/callback
hydra v26.2.0, kratos built from the v26.2.0 tag, Google Chrome 148.0.7778.178 

== ok: a fresh browser signs in
 1 app    GET  /login                             303
          variant=ok
          sets cookie oauth_tx
          -> hydra /oauth2/auth
 2 hydra  GET  /oauth2/auth                       302
          client_id=app code_challenge=#ed145f code_challenge_method=S256 nonce=#7f07b8 redirect_uri=http://app.example.com:22535/callback response_type=code scope=openid state=#ea8840
          sets cookie ory_hydra_login_csrf_dev_<murmur3 of client_id>
          -> ui /login
 3 ui     GET  /login                             303
          login_challenge=#f71102
          -> kratos /self-service/login/browser
 4 kratos GET  /self-service/login/browser        303
          login_challenge=#f71102
          sets cookie csrf_token_<sha256 of Kratos base URL>
          -> ui /login
 5 ui     GET  /login                             200
          flow=#e865e1
 6 kratos POST /self-service/login                303
          flow=#e865e1
          sets cookie csrf_token_<sha256 of Kratos base URL>
          sets cookie ory_kratos_session
          -> hydra /oauth2/auth
 7 hydra  GET  /oauth2/auth                       302
          client_id=app code_challenge=#ed145f code_challenge_method=S256 login_verifier=#1152ec nonce=#7f07b8 redirect_uri=http://app.example.com:22535/callback response_type=code scope=openid state=#ea8840
          sets cookie ory_hydra_session_dev
          sets cookie ory_hydra_consent_csrf_dev_<murmur3 of client_id>
          -> ui /consent
 8 ui     GET  /consent                           302
          consent_challenge=#3648e6
          -> hydra /oauth2/auth
 9 hydra  GET  /oauth2/auth                       303
          client_id=app code_challenge=#ed145f code_challenge_method=S256 consent_verifier=#eea21f nonce=#7f07b8 redirect_uri=http://app.example.com:22535/callback response_type=code scope=openid state=#ea8840
          -> app /callback
10 app    GET  /callback                          200
          code=#c74def scope=openid state=#ea8840
          sets cookie oauth_tx
checks:
  state: sent #ea8840, returned #ea8840: match
  redirect_uri: requested http://app.example.com:22535/callback; chain ended there
  authorization code: in 1 URL(s) (hop 10)
  login_challenge: hop 3, 4
  login_verifier: hop 7
  consent_challenge: hop 8
  consent_verifier: hop 9
  code leaked in Referer: GET app /favicon.ico (Other)
  iss on the callback (RFC 9207): absent
  tokens in URLs: none
  plain-HTTP hops: 10 of 10
final page: app /callback
  | signed in as asha@example.com
app log (back channel, invisible to the browser):
  [app] back channel: POST http://auth.example.com:22530/oauth2/token code=sha256:c74def2a1498 -> 200; id_token iss=http://auth.example.com:22530 aud=[38615b99-0890-47ab-87a2-573d5b29a72b] nonce matches=true; access_token sha256:0ab4e56f0830

== bad-redirect-uri: the app sends redirect_uri .../callback/ (trailing slash), registered is .../callback
 1 app    GET  /login                             303
          variant=bad-redirect-uri
          sets cookie oauth_tx
          -> hydra /oauth2/auth
 2 hydra  GET  /oauth2/auth                       302
          client_id=app code_challenge=#d4644d code_challenge_method=S256 nonce=#e24a43 redirect_uri=http://app.example.com:22535/callback/ response_type=code scope=openid state=#92fce8
          -> hydra /oauth2/fallbacks/error
 3 hydra  GET  /oauth2/fallbacks/error            500
          error=invalid_request error_description=The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
checks:
  state: sent but never returned to the client
  redirect_uri: requested http://app.example.com:22535/callback/; chain did NOT return to it
  authorization code: in 0 URL(s)
  error returned: invalid_request at hop 3
  iss on the callback (RFC 9207): absent
  tokens in URLs: none
  plain-HTTP hops: 3 of 3
final page: hydra /oauth2/fallbacks/error
  | The OAuth2 request resulted in an error.
  | Error: invalid_request
  | Description: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  | Hint:
  | Debug:
  | You are seeing this page because configuration key urls.error is not set.
  | If you are an administrator, please read the guide to understand what you need to do. If you are a user, please contact the administrator.
app log (back channel, invisible to the browser):

== deny: the consent UI rejects the request
   [hops 1 to 8 omitted: same shape as the first login]
 9 hydra  GET  /oauth2/auth                       303
          client_id=app-deny code_challenge=#c90a05 code_challenge_method=S256 consent_verifier=#48c1fb nonce=#ffc2ba redirect_uri=http://app.example.com:22535/callback response_type=code scope=openid state=#d73a3f
          -> app /callback
10 app    GET  /callback                          200
          error=access_denied error_description=Asha pressed Deny state=#d73a3f
          sets cookie oauth_tx
checks:
  state: sent #d73a3f, returned #d73a3f: match
  redirect_uri: requested http://app.example.com:22535/callback; chain ended there
  authorization code: in 0 URL(s)
  error returned: access_denied at hop 10
  login_challenge: hop 3, 4
  login_verifier: hop 7
  consent_challenge: hop 8
  consent_verifier: hop 9
  iss on the callback (RFC 9207): absent
  tokens in URLs: none
  plain-HTTP hops: 10 of 10
final page: app /callback
  | login failed: access_denied: Asha pressed Deny
app log (back channel, invisible to the browser):
  [app] /callback: state ok, error=access_denied error_description="Asha pressed Deny"

== state-cookie-path: the app scoped its state cookie to Path=/login
   [hops 1 to 8 omitted: same shape as the first login]
 9 hydra  GET  /oauth2/auth                       303
          client_id=app code_challenge=#bd89be code_challenge_method=S256 consent_verifier=#029a3f nonce=#d64cf9 redirect_uri=http://app.example.com:22535/callback response_type=code scope=openid state=#758006
          -> app /callback
10 app    GET  /callback                          200
          code=#c30099 scope=openid state=#758006
          cookie NOT sent oauth_tx: NotOnPath
checks:
  state: sent #758006, returned #758006: match
  redirect_uri: requested http://app.example.com:22535/callback; chain ended there
  authorization code: in 1 URL(s) (hop 10)
  login_challenge: hop 3, 4
  login_verifier: hop 7
  consent_challenge: hop 8
  consent_verifier: hop 9
  code leaked in Referer: GET app /favicon.ico (Other)
  iss on the callback (RFC 9207): absent
  tokens in URLs: none
  plain-HTTP hops: 10 of 10
final page: app /callback
  | login failed: no transaction cookie, state cannot be checked
app log (back channel, invisible to the browser):
  [app] /callback: no oauth_tx cookie, cannot check state -> login refused

== What a HAR file of the first login carries after Chrome's sanitizing
original: 15 distinct secret values of kinds: code, consent_challenge, consent_verifier, cookie csrf..., cookie oauth..., cookie ory..., csrf_token, email address, login_challenge, login_verifier, password
after Chrome 'Export HAR (sanitized)': 23 places still hold a secret
  code: URL of GET app/callback; URL of GET auth/oauth2/auth; headers of GET app/favicon.ico; headers of GET auth/oauth2/auth
  consent_challenge: URL of GET auth/consent; URL of GET auth/oauth2/auth; headers of GET auth/oauth2/auth
  consent_verifier: URL of GET auth/consent; URL of GET auth/oauth2/auth; headers of GET auth/consent
  csrf_token: form body of POST auth/self-service/login; response body of GET auth/login
  email address: form body of POST auth/self-service/login; response body of GET app/callback
  login_challenge: URL of GET auth/login; URL of GET auth/oauth2/auth; URL of GET auth/self-service/login/browser; headers of GET auth/login; +1 more
  login_verifier: URL of GET auth/oauth2/auth; URL of POST auth/self-service/login; headers of POST auth/self-service/login
  password: form body of POST auth/self-service/login
after har_sanitize.py --mode thorough: 0 places still hold a secret
```

### Reading the output

**Login 1 (`ok`), hop by hop.**

- **Hop 1 → 2.** The client set `oauth_tx` and sent the browser to Hydra with the full authorization request: `client_id=app`, the exact `redirect_uri`, `response_type=code`, `scope=openid`, `state`, `nonce` and an `S256` PKCE challenge.
- **Hop 2 → 3 → 4.** Hydra found no session for Asha, set its per-client login CSRF cookie and sent her to the login UI with a `login_challenge`. The UI passed the same challenge (`#f71102` at hops 3 and 4) to Kratos, which created a login flow, set its CSRF cookie and sent her back to the UI with `?flow=`.
- **Hops 5 and 6.** The form, then the `POST` of the password to Kratos. Kratos set `ory_kratos_session`, accepted the Hydra login request through Hydra's admin API, and sent the browser to Hydra with a `login_verifier`.
- **Hop 7.** Hydra checked the verifier against its login CSRF cookie, set its own session cookie `ory_hydra_session_dev` and a consent CSRF cookie, and asked for consent.
- **Hops 8 and 9.** The consent UI accepted through the admin API; Hydra checked the `consent_verifier` and sent the browser to the registered redirect URI with a `code` and the original `state`, using `303`.
- **Hop 10.** The client found `oauth_tx`, matched `state`, and redeemed the code in the back channel (`200`, ID token from `http://auth.example.com:22530` with a matching `nonce`). The browser saw none of that; it saw only "signed in as asha@example.com".
- **The checks** confirm the properties you would otherwise verify by eye: state round trip, the chain ending at the requested redirect URI, the code in exactly one URL, the challenge and verifier sequence, no tokens in URLs. `iss` is absent from the callback: Hydra v26.2.0 does not implement RFC 9207, so a client that talks to several authorization servers needs distinct redirect URIs per server as its mix-up defence ([RFC 9700 §4.4.2.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.4.2.2)).

**Login 1 also leaked its code into a `Referer`.** After the callback page loaded, Chrome requested `/favicon.ico` from the same origin and sent the full callback URL, code included, as `Referer`. Chrome's default referrer policy, `strict-origin-when-cross-origin`, sends the full URL to the same origin and only the origin to other sites ([[01 - HTTP for Identity Engineers]]). Here the code reached only the client's own server, where it now sits in the access log. Any third-party script, image or link on that page would get at least the origin, and with a looser policy the full URL. RFC 9700 describes exactly this: "The contents of the authorization request URI or the authorization response URI can unintentionally be disclosed to attackers through the Referer HTTP header" ([§4.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.2)). Its countermeasures (§4.2.4) are that the callback page "SHOULD NOT include third-party resources or links to external sites", a `Referrer-Policy: no-referrer` header, and codes bound to a confidential client or PKCE and invalidated after first use, so a leaked code is useless. In practice the client should also redirect away from `/callback` as soon as it has redeemed the code.

**Login 2 (`bad-redirect-uri`) stopped at hop 2.** Hydra compared `.../callback/` with the registered `.../callback`, found no exact match, and did *not* redirect to the client. It sent the browser to its own fallback error page with `error=invalid_request` and the description "The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls." That is RFC 6749 §4.1.2.1 working as intended. `state` never came back, so the client cannot even tell that a login was attempted. The page also says "You are seeing this page because configuration key urls.error is not set": in production you configure `urls.error` to your own page. The status is `500`, which is Hydra's fallback page, not a server crash. A chain that ends on the authorization server's error page almost always means a client registration problem: redirect URI, client ID or, for some errors, response type or scope.

**Login 3 (`deny`) went all the way back.** The chain is the same shape as login 1 up to hop 9. Then the client received `error=access_denied` with the description set by the consent UI and the original `state`. The client checked `state` first, then reported the error. No code was issued. This is the well-behaved error path: the client can show a meaningful message and start again.

**Login 4 (`state-cookie-path`) succeeded everywhere except at the client.** Every hop matches login 1, a code came back, and the trace's own state check says `match`, because both values are in the URLs. But at hop 10 Chrome did not send `oauth_tx`: `cookie NOT sent oauth_tx: NotOnPath`. The cookie was scoped to `Path=/login`, and `/callback` is not under it. The client had no stored state to compare and correctly refused the login. Only the browser knew why. In a support ticket this shows up as "login fails right at the end", and the client's log line "no oauth_tx cookie" is the only server-side hint. The same symptom appears when the transaction cookie is `SameSite=Strict` and the authorization server is a different site, when it is `Secure` on an HTTP callback, or when the client's domain changes between the start and the callback (`www.` versus the bare domain).

**What the HAR still carries.** Chrome's sanitized export keeps everything in URLs and bodies ([[01 - Browser DevTools for Identity]]). For this login that is the authorization `code` (in the callback URL, in Hydra's `Location` header and in the favicon request's `Referer`), every `login_challenge`, `login_verifier`, `consent_challenge` and `consent_verifier`, Kratos's CSRF token, Asha's password in the form body and her email in the callback page. Codes are single-use and short-lived, and the challenges expire, but a HAR captured during an incident is shared *during* their lifetime. Redact before sharing, as the thorough mode did here.

**A back-channel failure from writing this demo.** The first version of the client generated a 32-character PKCE verifier. Every login then ended with a normal-looking `200` page that said "signed in as <nil>": the front channel was perfect, and the token request failed out of sight. The client's log, once it printed Hydra's answer, read: `-> 400 invalid_grant: The provided authorization grant ... The PKCE code verifier must be at least 43 characters.` RFC 7636 requires "a minimum length of 43 characters and a maximum length of 128 characters" (§4.1). Nothing in the browser trace could have shown that. When the front-channel chain is clean and the login still fails, go to the back channel.

## How it looks in Ory

**Hydra's part of the chain** (v26.2.0):

- **Redirects.** Hydra sends the browser to the login and consent UIs with `302` and returns the final authorization response to the client with `303` ([[01 - HTTP for Identity Engineers]]). Hops 2, 7 and 9 are all `GET /oauth2/auth`: Hydra re-enters its own authorization endpoint with the original query plus a verifier, which is why the same `state` and `redirect_uri` appear three times.
- **Challenges expire.** `login_challenge` and `consent_challenge` are valid for `ttl.login_consent_request`, 30 minutes by default (`ConsentRequestMaxAge` in `driver/config/provider.go`). A login page left open over lunch fails when submitted.
- **CSRF cookies are per client.** The login and consent CSRF cookies are named `ory_hydra_login_csrf` and `ory_hydra_consent_csrf` (plus `_dev` in dev mode) followed by `_` and the decimal murmur3 hash of the client ID (`CookieSuffix` in `client/client.go`, used in `consent/strategy_default.go`). Two logins for different clients in the same browser do not overwrite each other's CSRF state, and seeing several such cookies in the Application panel is normal.
- **The error page.** Errors that cannot go back to the client go to `urls.error`, which defaults to Hydra's own `/oauth2/fallbacks/error` (`ErrorURL` in `driver/config/provider.go`), as in login 2.
- **Redirect URI matching** is exact, with the RFC 8252 loopback exception for the port of `127.0.0.1` and `[::1]` redirect URIs ([[08 - Open Redirects, Fixation, Hijacking and Replay]], [[07 - OAuth for Native Apps and CLIs]]).
- **What Hydra does not do.** No `iss` on the authorization response (RFC 9207). PKCE is not enforced unless you configure it, and only `S256` is accepted even though discovery lists `plain`; see [[03 - Authorization Code Flow with PKCE]] for that and for what happens after a failed token request.

**Kratos's part.** Kratos only sees hops 4 and 6. With `oauth2_provider.url` set, a login flow created with `login_challenge` remembers it (`oauth2_login_challenge` in the flow) and, after a successful login, accepts the Hydra login request and redirects to Hydra's `redirect_to` instead of `return_to`. If Kratos is not configured with Hydra's admin URL, the chain stops at hop 6 with Asha logged into Kratos but Hydra still waiting. All Kratos browser redirects are `303`.

**Logout chains** have the same structure in reverse (RP-initiated logout, `logout_challenge`, `logout_verifier`, then `post_logout_redirect_uri`), traced in [[08 - Logout in Hydra]].

## Failure modes

| Symptom | Where the chain stops | Likely cause | Fix |
|---|---|---|---|
| Error page on the authorization server, `invalid_request`, "redirect_uri ... does not match" | Hop 2 | Redirect URI differs from the registration: trailing slash, `http`/`https`, port, host, path case | Register the exact URI the client sends, or fix the client |
| `error=invalid_client` or "client not found" on the authorization server | Hop 2 | Wrong `client_id`, client deleted, wrong environment | Compare with `hydra list oauth2-clients` / the admin API |
| Back at the client with `error=access_denied` | Last hop | User denied, or the consent app rejected (policy, missing scope) | Expected path; show a message and offer to retry |
| Client says `state mismatch` or "no transaction cookie" | Hop 10 | Transaction cookie not sent (`NotOnPath`, `SameSite`, `Secure` over HTTP, different host), two logins in two tabs overwrote each other, or the browser was restarted | Scope the cookie to the callback path and host; key it by `state` so parallel logins coexist |
| Login form reappears after submitting | Hops 5 and 6 repeat | Kratos CSRF cookie blocked or not sent, or the flow expired | [[01 - Browser DevTools for Identity]] |
| After login, Hydra sends the browser back to the login UI | Hop 7 returns to hop 3 | Login request not accepted (UI bug), or the challenge expired or was already used | Check the UI's accept call and Hydra's logs |
| Front channel perfect, login still fails | Back channel | `invalid_grant` (code reused, verifier wrong or too short, `redirect_uri` at the token endpoint differs from hop 2), `invalid_client` (secret, auth method) | Client and Hydra logs; never visible in DevTools |
| Code appears in a third party's logs | After hop 10 | Callback page loads third-party content or links out; loose `Referrer-Policy` | No third-party content on the callback, `Referrer-Policy: no-referrer`, redirect away after redemption |
| Tokens in a URL | Any hop | Implicit or hybrid response types | Use `response_type=code` only ([[11 - Legacy Grants - Implicit and Password]]) |

## Debugging

1. **Capture the chain.** DevTools with Preserve log and the `Doc` filter, or a HAR file from a test account. Note the time, to correlate with server logs.
2. **Find the last hop that went where it should.** Read the chain against the anatomy table: does each `Location` go to the expected party with the expected parameter (`login_challenge`, `flow`, `login_verifier`, `consent_challenge`, `consent_verifier`, `code`)?
3. **Classify by where it stopped.** Authorization server error page: client registration. Login UI or Kratos: flow, CSRF or cookie problems. Back at the client with `error=`: a decision someone made. Back at the client with a code but a failure: the client's state handling or the back channel.
4. **Check the matching pairs:** `redirect_uri` against the registration and the callback URL; `state` out and back; challenge and verifier sequence; `nonce` inside the ID token.
5. **Check the cookies on the failing hop:** blocked when set, or not sent, and why.
6. **Go to the back channel** when the front channel is clean: the client's log of the token response, then Hydra's logs for the same time window.
7. **Compare with a known-good trace.** Diff a working login's trace against the failing one; the first differing hop is usually the answer.

## When to use which approach

| Situation | Approach |
|---|---|
| A login fails in your own browser | DevTools, Preserve log, `Doc` filter; read hop by hop |
| A login fails for a user | Ask for the time and the final URL's host and path (not the full URL); reproduce with a test account; check server logs |
| Regression tests for a login integration | A recorded browser run with assertions on the chain, like `trace_oauth.py`'s checks |
| Isolating the authorization server's behaviour | `curl` hop by hop with the admin API accepting login and consent |
| Front channel clean, still failing | Client and Hydra logs for the token request |
| Sharing a trace | Redacted HAR or the trace output, which shows fingerprints instead of values |

## Key takeaways

- An OAuth and OIDC login through Hydra and Kratos is ten browser hops across four parties plus a back-channel token request the browser never sees.
- Each hop has a job and a parameter that proves it: `state`, `login_challenge`, `flow`, `login_verifier`, `consent_challenge`, `consent_verifier`, `code`. A chain is debugged by finding the first hop that did not do its job.
- Where an error lands tells you its kind: the authorization server's error page means the client or redirect URI cannot be trusted; `error=` at the client means a decision; a failure after a successful callback means the client's state handling or the back channel.
- Redirect URIs match exactly, so one trailing slash stops the chain at hop 2.
- A state check can fail even when `state` round-trips perfectly, because the browser did not send the client's transaction cookie. DevTools shows why.
- Callback URLs carry codes. They leak into `Referer` headers and survive Chrome's sanitized HAR export, so keep callback pages free of third-party content and redact traces before sharing.

## Common misconceptions

- **"If the redirect URI is wrong, the user is sent back to the app with an error."** The authorization server must not redirect to an untrusted URI. The user ends up on its error page and the client never hears about it.
- **"`state` matching in the URL means the state check passed."** The client must compare with *its stored* copy; if the cookie holding it is not sent, there is nothing to compare.
- **"DevTools shows the whole login."** It shows the front channel. The code exchange happens server to server.
- **"A 200 at the end means the login worked."** The demo's broken PKCE verifier produced a 200 page with no user.
- **"The code in the URL is harmless because it is single-use."** It is usable once, by whoever redeems it first, until it expires. PKCE and client authentication are what make a leaked code useless.
- **"Hydra's 500 error page means Hydra crashed."** It is the fallback page for errors that cannot be returned to the client.

## Self-check questions

1. Why does `state` appear at hops 2, 7 and 9 in the trace, and where must the client compare it?
2. In login 2, why did Hydra not send Asha back to the application with an error?
3. In login 4, the trace's own check says `state ... match`, yet the client refused the login. Explain.
4. Which hop sets `ory_kratos_session`, which sets `ory_hydra_session_dev`, and why are they on different hops?
5. Name two ways the authorization code from login 1 could reach a third party, and the countermeasures RFC 9700 gives.
6. A login shows a clean front channel and ends on the client's error page "token request refused". Where do you look next, and name three possible causes.

> [!success]- Answers
> 1. Hydra re-enters its own authorization endpoint at hops 7 and 9, carrying the original authorization request plus the login or consent verifier, so the original `state` is repeated. The client compares the `state` it receives at the callback (hop 10) with the value it stored when it started the login.
> 2. The redirect URI did not match the registration exactly. RFC 6749 §4.1.2.1 says the server "MUST NOT automatically redirect the user-agent to the invalid redirection URI", because it cannot know whether that URI belongs to the client. Hydra showed its fallback error page instead.
> 3. The trace compares the `state` in the hop-2 URL with the one in the hop-10 URL. The client compares the hop-10 value with its stored copy in `oauth_tx`, and the browser did not send that cookie to `/callback` (`NotOnPath`, because it was scoped to `Path=/login`).
> 4. Kratos sets `ory_kratos_session` at hop 6, when the password `POST` succeeds. Hydra sets `ory_hydra_session_dev` at hop 7, when it processes the `login_verifier`. They are two different systems with two sessions: Kratos's identity session and Hydra's authorization-server session ([[09 - Hydra and Kratos Together]]).
> 5. Through the `Referer` header of requests made by the callback page (third-party images or scripts, links the user clicks; the demo showed the same-origin favicon request carrying it), and through shared HAR files or logs. RFC 9700 §4.2.4: no third-party resources or external links on the callback page, a `Referrer-Policy` such as `no-referrer`, codes bound to a confidential client or PKCE, and codes invalidated after first use.
> 6. The client's server log of the token response, then Hydra's log at the same time. Causes: the code was already used or expired, the PKCE verifier does not match or is shorter than 43 characters, the `redirect_uri` sent to the token endpoint differs from the authorization request, or client authentication failed (wrong secret or authentication method).

## Exercises

1. Run the demo. Then add a fifth variant in which the client sends `scope=openid admin`, a scope the client is not registered for. Predict where the chain stops and which error appears before running it.
2. Set `urls.error` in `hydra.yml` to a page on the client and rerun the `bad-redirect-uri` variant. What does the client receive, and why is that page still not the client's callback?
3. Add `Referrer-Policy: no-referrer` to the callback response and confirm that the `code leaked in Referer` line disappears. Then add an `<img>` from another origin to the callback page with the header removed and look at what that request carries.
4. Run two logins in parallel in the same browser profile (two tabs). With the demo's single `oauth_tx` cookie, what happens to the first login? Change the client to key the transaction cookie by `state` and retry.
5. Write a check for `trace_oauth.py` that flags any hop on plain HTTP whose response sets a cookie, and one that flags a `redirect_uri` that is not HTTPS (except loopback).

## What changed in your mental model?

Before: an OAuth login is "redirect to the IdP, come back with a code". After: it is a relay of ten hops across four parties, each passing a specific token of progress to the next, plus a hidden back-channel leg. Debugging it means finding the first hop that dropped the baton. Where the chain ends classifies the problem: on the authorization server, in the login UI, back at the client with an error, or after the callback in the back channel. The browser's cookie decisions can break a login even when every server did its job. The URLs that make the relay work carry credentials of their own, so traces need the same care as tokens.

## Can you explain this to a teammate?

A teammate says: "Login works for me but users get 'state mismatch' at the very end." Using login 4 of the demo, explain in two minutes why the state can match in the URL and still fail at the client, how to prove it in DevTools, and two other cookie settings that cause the same symptom.

## Red-team this design

> A single-page app at `app.example.com` registers `https://app.example.com/*` as its redirect URI pattern, with the authorization server configured for prefix matching "to support deep links". It uses `response_type=code` without PKCE, keeps `state` in `localStorage`, and renders the callback page with the marketing team's analytics script and a "share on social media" bar. During incidents, support asks users to export a sanitized HAR file and attach it to a public issue tracker.

What can go wrong?

> [!success]- Discussion
> - **Prefix-matched redirect URIs** violate RFC 9700 §2.1. Any open redirect or user-controlled page under `app.example.com` can receive codes ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).
> - **No PKCE** in a browser app: an intercepted code can be redeemed by whoever gets it first. Public clients need PKCE; with Hydra, enforce it.
> - **`state` in `localStorage`** is readable by any script on the origin, including the analytics script, and does not bind the response to a server-side session. Cross-site scripting can forge the check.
> - **Third-party scripts and share links on the callback page** receive the callback URL, code included, through `Referer` and through their own script access to `location` (RFC 9700 §4.2).
> - **Sanitized HARs on a public tracker** publish codes, challenges, verifiers, CSRF tokens, passwords from form bodies and personal data.
> - **Better design:** exact redirect URIs; a backend-for-frontend that runs the code flow as a confidential client with PKCE ([[10 - Tokens vs Sessions]]); transaction state server-side, keyed by `state`; a minimal callback page with `Referrer-Policy: no-referrer` that redirects immediately; traces from test accounts, redacted, in access-controlled tickets.

## Common interview and system-design question

*"Users report that OAuth login sometimes fails at the last step. How do you debug it?"* A strong answer captures the chain (DevTools with Preserve log, or a HAR from a test account) and walks it hop by hop: authorization request parameters, the IdP's login and consent hops, and the callback with `code` and `state`. It classifies the failure by where the chain stops (IdP error page means redirect URI or client registration; `error=` at the client means a decision; failure after a good callback means client state handling or the back channel). It checks the cookie that holds the client's state (path, `SameSite`, `Secure`, host), `state` against the stored copy, and the token request in server logs (`invalid_grant`: reused code, PKCE verifier, `redirect_uri` mismatch). Strong candidates mention exact redirect URI matching, RFC 9207 `iss` for mix-up defence, and that callback URLs leak via `Referer` and HAR files.

## What to build next

Do exercise 4: parallel logins in two tabs are a common real-world failure, and fixing the client to key its transaction state by `state` is a small change with a big effect. Then read [[04 - Reading SAML Messages]], which applies the same hop-by-hop discipline to SAML, where the interesting part travels in a form post instead of a URL.

**Next:** [[04 - Reading SAML Messages]]
