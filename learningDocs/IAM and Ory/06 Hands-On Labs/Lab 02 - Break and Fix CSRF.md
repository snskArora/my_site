#iam-ory #labs #kratos

# Lab 02 - Break and fix CSRF

> [!abstract] What you will learn
> - How to run cross-site request forgery (CSRF) attacks with a real browser against an account-settings page: a cross-site form, a side-effect `GET`, a `text/plain` form against a JSON endpoint, a form from a sibling subdomain, cookie tossing, and login CSRF.
> - How each defence closes some holes and leaves others open, by climbing a ladder of six defence levels and rerunning every attack at each level.
> - Why a naive double-submit cookie falls to cookie tossing from a sibling subdomain while a signed one in a `__Host-` cookie does not.
> - Why login forms need CSRF protection, and which defence in the ladder is the first to stop login CSRF.
> - How Ory Kratos protects its browser login flow, what a custom login UI must do to keep that protection working, and what the error looks like when it does not.
> - How to read `Sec-Fetch-Site`, `Origin` and cookie lists in a server log to diagnose CSRF in minutes.

## Objective

Attack your own app until every attack fails, one defence at a time, and understand exactly which defence stopped which attack. Part A uses a Go app whose state-changing action is the one attackers want most in an identity system: changing the account's recovery email, which is one password-reset email away from account takeover. Part B does the same against Ory Kratos's browser login flow through a small custom login UI that you will break on purpose.

This lab is the hands-on companion to [[06 - CSRF]]. The chapter explains each defence and runs a bank demo; here you climb a cumulative ladder, add cookie tossing and login CSRF, and attack Kratos.

> [!danger] Only against your own servers
> Everything here runs on `127.0.0.1`. The attack pages are served by your own processes under example hostnames that Chrome maps to your machine. Never point these techniques at a system you do not own.

> [!warning] Toy code
> The app logs anyone in from a hard-coded table, keeps state in memory, and level 0 is deliberately vulnerable. The login UI in part B fills in and submits credentials automatically so the browser script can drive it.

## Prerequisites

- [[Lab 00 - Environment Setup]]: Go 1.27, curl, openssl, jq, Python 3 and Google Chrome; for part B, the Kratos v26.2.0 binary from `demos/build-ory.sh`. No containers, no Kubernetes.
- [[Lab 01 - Sessions and Cookies from Scratch]] (cookie attributes and sessions in practice) and [[06 - CSRF]] (the defences). [[03 - Cookies in Depth]] explains cookie tossing.
- Ports 23630 (part A) and 23641 to 23644 (part B) free on `127.0.0.1`.

All files are in `demos/06-labs/lab-02-csrf/`, with `app/` for part A and `kratos/` for part B.

## Architecture

```mermaid
flowchart LR
    subgraph Chrome["Asha's browser (headless Chrome, fresh profile per attack)"]
        Tab["One tab: log in, then visit the attack page"]
    end
    subgraph Proc["One Go process on 127.0.0.1:23630 (TLS)"]
        App["app.example.com: /login, /, POST /email, GET /email, POST /api/email"]
        Evil["evil.example: attack pages (different site)"]
        Blog["blog.example.com: attack pages (same site, different origin)"]
    end
    Tab -->|"cookies chosen by the browser"| App
    Tab --> Evil
    Tab --> Blog
    Evil -.->|"form posts, navigations"| App
    Blog -.->|"form posts, cookie tossing"| App
```

The three hostnames point at one process, which routes by `Host`. To the browser they are three origins: `evil.example` is a different *site* from `app.example.com`, while `blog.example.com` is the *same site* (same registrable domain, `example.com`) but a different *origin* ([[02 - Origins, Sites and the Same-Origin Policy]]). That difference decides which cookies travel and which `Sec-Fetch-Site` value the browser sends.

Each attack run is one Chrome instance with an empty profile:

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant A as app.example.com
    participant E as evil.example or blog.example.com
    B->>A: GET /login?then=evil-form (auto-submitting form)
    B->>A: POST /login user=asha
    A-->>B: 303 / and Set-Cookie: __Host-session
    B->>A: GET /?then=evil-form
    A-->>B: 200 settings page (plus a CSRF cookie at levels 3 to 5)
    Note over B: after 100 ms the page navigates to the attack page
    B->>E: GET /attack?kind=form
    E-->>B: 200 page with an auto-submitting form aimed at app.example.com
    B->>A: POST /email new=mallory@evil.example (cookies as the browser decides)
    A-->>B: 200, 401, 403, 405 or 415 depending on the defence level
```

## The attacks

| Name | Where Mallory's page lives | What it does |
|---|---|---|
| `self` | (the app's own page) | The legitimate case: Asha's own settings form submits. It must work at every level |
| `evil-form` | `evil.example` | Auto-submitting `POST /email` form |
| `evil-get` | `evil.example` | Top-level navigation to `GET /email?new=…` |
| `evil-json` | `evil.example` | `enctype="text/plain"` form whose body parses as JSON, aimed at `POST /api/email` |
| `blog-form` | `blog.example.com` | The same auto-submitting form, from a sibling subdomain |
| `blog-toss` | `blog.example.com` | Sets `csrf=TOSSED; Domain=example.com; Path=/email` (and tries a `__Host-csrf` with `Domain`), then posts the form with `csrf_token=TOSSED` |
| `evil-login` | `evil.example` | Posts *Mallory's* username and password to `/login` in Asha's browser (login CSRF). No session needed |

## The defence ladder

| Level | Change | What it should stop |
|---|---|---|
| 0 | None. Session cookie `SameSite=None`, `GET /email` changes state, `/api/email` parses any body as JSON | Nothing |
| 1 | Session cookie `SameSite=Lax` | Cross-site `POST`s (the cookie is not sent) |
| 2 | `GET /email` returns 405; `/api/email` requires `Content-Type: application/json` (otherwise 415) | Side-effect `GET`s, `text/plain` "JSON" |
| 3 | Naive double-submit: a random value in a readable `csrf` cookie and in the form; they must match | Forms from pages that cannot read the cookie |
| 4 | Signed double-submit instead: `__Host-csrf` holds `nonce.HMAC(key, session ID + nonce)`, the form echoes it, the server checks both equality and the signature | Also cookie tossing |
| 5 | Level 4 plus Go's `http.CrossOriginProtection` around every handler | Any cross-origin unsafe request, including login |

Levels are cumulative except that level 4 replaces level 3's naive cookie.

## Part A step 1: read the app

`app/go.mod`:

```text
module lab02

go 1.27
```

`app/main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"html"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
)

const appOrigin = "https://app.example.com:23630"

var (
	level   = flag.Int("level", 0, "0 none | 1 +SameSite=Lax | 2 +safe GET, strict JSON | 3 +naive double-submit | 4 signed double-submit | 5 +CrossOriginProtection")
	logger  = log.New(os.Stdout, "[app] ", 0)
	csrfKey = func() []byte { k := make([]byte, 32); rand.Read(k); return k }()

	mu       sync.Mutex
	sessions = map[string]string{} // session ID -> user
	emails   = map[string]string{"asha": "asha@example.com", "mallory": "mallory@evil.example"}
	pass     = map[string]string{"asha": "asha-demo-password-123", "mallory": "mallory-demo-password-123"}
)

func page(w http.ResponseWriter, status int, title, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	fmt.Fprintf(w, "<!doctype html><title>%s</title>\n%s\n", html.EscapeString(title), body)
}

func sessionUser(r *http.Request) (string, string) {
	c, err := r.Cookie("__Host-session")
	if err != nil {
		return "", ""
	}
	mu.Lock()
	defer mu.Unlock()
	return c.Value, sessions[c.Value]
}

func setSession(w http.ResponseWriter, id string) {
	c := &http.Cookie{Name: "__Host-session", Value: id, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode}
	if *level >= 1 {
		c.SameSite = http.SameSiteLaxMode
	}
	http.SetCookie(w, c)
}

func sign(sid, nonce string) string {
	m := hmac.New(sha256.New, csrfKey)
	m.Write([]byte(sid + "!" + nonce))
	return nonce + "." + base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

// issueCSRF sets the CSRF cookie for levels 3 and 4 and returns the value the page must echo in the form.
func issueCSRF(w http.ResponseWriter, sid string) string {
	switch *level {
	case 3:
		v := rand.Text()
		http.SetCookie(w, &http.Cookie{Name: "csrf", Value: v, Path: "/", Secure: true, SameSite: http.SameSiteLaxMode})
		return v
	case 4, 5:
		v := sign(sid, rand.Text())
		http.SetCookie(w, &http.Cookie{Name: "__Host-csrf", Value: v, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
		return v
	}
	return ""
}

func checkCSRF(r *http.Request, sid, sent string) string {
	switch *level {
	case 3:
		c, err := r.Cookie("csrf")
		if err != nil || subtle.ConstantTimeCompare([]byte(c.Value), []byte(sent)) != 1 {
			return "double-submit mismatch"
		}
	case 4, 5:
		c, err := r.Cookie("__Host-csrf")
		if err != nil || subtle.ConstantTimeCompare([]byte(c.Value), []byte(sent)) != 1 {
			return "signed double-submit: cookie and field differ"
		}
		nonce, _, _ := strings.Cut(sent, ".")
		if !hmac.Equal([]byte(sign(sid, nonce)), []byte(sent)) {
			return "signed double-submit: bad signature"
		}
	}
	return ""
}

func logReq(r *http.Request, outcome string) {
	_, user := sessionUser(r)
	var csrf []string
	for _, c := range r.Cookies() {
		if strings.HasSuffix(c.Name, "csrf") {
			v := c.Value
			if len(v) > 6 {
				v = v[:6] + "…"
			}
			csrf = append(csrf, c.Name+"="+v)
		}
	}
	who := user
	if who == "" {
		who = "-"
	}
	logger.Printf("%-4s %-10s site=%-11s origin=%-30s session=%-5s csrf-cookies=%v -> %s",
		r.Method, r.URL.Path, r.Header.Get("Sec-Fetch-Site"), r.Header.Get("Origin"), who, csrf, outcome)
}

func changeEmail(w http.ResponseWriter, r *http.Request, newEmail, token string) {
	sid, user := sessionUser(r)
	if user == "" {
		logReq(r, "401 not logged in")
		page(w, 401, "401", "not logged in")
		return
	}
	if why := checkCSRF(r, sid, token); why != "" {
		logReq(r, "403 "+why)
		page(w, 403, "403", html.EscapeString(why))
		return
	}
	mu.Lock()
	emails[user] = newEmail
	mu.Unlock()
	logReq(r, fmt.Sprintf("200 recovery email of %s is now %s", user, newEmail))
	page(w, 200, "Saved", "saved")
}

var next = map[string]string{
	"self":      `document.forms[0].submit()`,
	"evil-form": `location = "https://evil.example:23630/attack?kind=form"`,
	"evil-get":  `location = "https://evil.example:23630/attack?kind=get"`,
	"evil-json": `location = "https://evil.example:23630/attack?kind=json"`,
	"blog-form": `location = "https://blog.example.com:23630/attack?kind=form"`,
	"blog-toss": `location = "https://blog.example.com:23630/attack?kind=toss"`,
}

func app() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		page(w, 200, "Log in", `<form method="post" action="/login"><input name="user" value="asha">
<input name="password" value="asha-demo-password-123"><input name="then" value="`+html.EscapeString(r.URL.Query().Get("then"))+`"></form>
<script>document.forms[0].submit()</script>`)
	})
	mux.HandleFunc("POST /login", func(w http.ResponseWriter, r *http.Request) {
		user := r.FormValue("user")
		if p, ok := pass[user]; !ok || subtle.ConstantTimeCompare([]byte(p), []byte(r.FormValue("password"))) != 1 {
			page(w, 401, "Log in", "invalid username or password")
			return
		}
		id := rand.Text()
		mu.Lock()
		sessions[id] = user
		mu.Unlock()
		setSession(w, id)
		if r.FormValue("then") == "" {
			logReq(r, "303 logged in as "+user)
		}
		http.Redirect(w, r, "/?then="+r.FormValue("then"), http.StatusSeeOther)
	})
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		sid, user := sessionUser(r)
		if user == "" {
			page(w, 401, "Not logged in", "not logged in")
			return
		}
		mu.Lock()
		email := emails[user]
		mu.Unlock()
		if r.URL.Query().Get("then") == "" {
			logReq(r, "200 home page of "+user)
		}
		token := issueCSRF(w, sid)
		page(w, 200, "Hello, "+user, `<p id="email">`+html.EscapeString(email)+`</p>
<form method="post" action="/email"><input name="new" value="asha.new@example.com">
<input type="hidden" name="csrf_token" value="`+token+`"></form>
<script>setTimeout(() => { `+next[r.URL.Query().Get("then")]+` }, 100)</script>`)
	})
	mux.HandleFunc("POST /email", func(w http.ResponseWriter, r *http.Request) {
		changeEmail(w, r, r.FormValue("new"), r.FormValue("csrf_token"))
	})
	mux.HandleFunc("GET /email", func(w http.ResponseWriter, r *http.Request) {
		if *level >= 2 {
			logReq(r, "405 method not allowed")
			w.Header().Set("Allow", "POST")
			page(w, 405, "405", "method not allowed")
			return
		}
		changeEmail(w, r, r.FormValue("new"), r.FormValue("csrf_token"))
	})
	mux.HandleFunc("POST /api/email", func(w http.ResponseWriter, r *http.Request) {
		if *level >= 2 && r.Header.Get("Content-Type") != "application/json" {
			logReq(r, "415 Content-Type "+r.Header.Get("Content-Type"))
			page(w, 415, "415", "application/json required")
			return
		}
		var req struct {
			New   string `json:"new"`
			Token string `json:"csrf_token"`
		}
		json.NewDecoder(r.Body).Decode(&req)
		changeEmail(w, r, req.New, req.Token)
	})
	if *level < 5 {
		return mux
	}
	cop := http.NewCrossOriginProtection()
	cop.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		logReq(r, "403 CrossOriginProtection")
		page(w, 403, "403", "cross-origin request rejected")
	}))
	return cop.Handler(mux)
}

func attacker() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("kind") {
		case "form":
			page(w, 200, "Win a prize", `<form method="post" action="`+appOrigin+`/email">
<input name="new" value="mallory@evil.example"></form><script>document.forms[0].submit()</script>`)
		case "get":
			page(w, 200, "Win a prize", `<script>location = "`+appOrigin+`/email?new=mallory@evil.example"</script>`)
		case "json":
			page(w, 200, "Win a prize", `<form method="post" enctype="text/plain" action="`+appOrigin+`/api/email">
<input name='{"new":"mallory@evil.example","x":"' value='"}'></form><script>document.forms[0].submit()</script>`)
		case "toss":
			w.Header().Add("Set-Cookie", "csrf=TOSSED; Domain=example.com; Path=/email; Secure; SameSite=None")
			w.Header().Add("Set-Cookie", "__Host-csrf=TOSSED; Domain=example.com; Path=/; Secure; SameSite=None")
			page(w, 200, "Win a prize", `<form method="post" action="`+appOrigin+`/email">
<input name="new" value="mallory@evil.example"><input name="csrf_token" value="TOSSED"></form>
<script>document.forms[0].submit()</script>`)
		case "login":
			page(w, 200, "Win a prize", `<form method="post" action="`+appOrigin+`/login">
<input name="user" value="mallory"><input name="password" value="mallory-demo-password-123"></form>
<script>document.forms[0].submit()</script>`)
		}
	})
}

func main() {
	flag.Parse()
	a, evil := app(), attacker()
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.Host)
		switch host {
		case "app.example.com":
			a.ServeHTTP(w, r)
		case "evil.example", "blog.example.com":
			evil.ServeHTTP(w, r)
		default:
			http.NotFound(w, r)
		}
	})
	logger.Printf("level %d", *level)
	log.Fatal(http.ListenAndServeTLS("127.0.0.1:23630", "cert.pem", "key.pem", h))
}
```

Before running anything, predict the outcome of every attack at every level and write your predictions in a 7-by-6 grid. Then compare with the captured summary below. The interesting cells are the ones you got wrong.

Things to notice in the code:

- **`setSession`** switches the session cookie from `SameSite=None` to `Lax` at level 1. Everything else about the cookie (`__Host-`, `Secure`, `HttpOnly`) is the same at every level.
- **`issueCSRF` and `checkCSRF`**: level 3 uses a plain random value in a cookie called `csrf`, readable by JavaScript and not prefixed. Level 4 signs the value with a server-side key over the session ID (`sign`), puts it in a `__Host-csrf` cookie, and verifies the signature as well as the equality. That is the "signed double-submit cookie" OWASP recommends over the naive one ([[06 - CSRF]]).
- **`GET /email`** changes state at levels 0 and 1: a deliberate bug.
- **`POST /api/email`** decodes the body as JSON whatever the `Content-Type` until level 2.
- **`/login`** has no CSRF protection of its own; only level 5's `CrossOriginProtection` covers it.
- **`logReq`** logs exactly what you need to diagnose CSRF: method, path, `Sec-Fetch-Site`, `Origin`, which user's session arrived, and which CSRF cookies arrived.

## Part A step 2: run every attack at every level

`app/run.sh` builds the app, creates a throwaway certificate for the three hostnames, and for each level runs each attack in a fresh headless Chrome (stopped after 8 seconds), then prints the app's log for that attack and finally a summary matrix:

```bash
#!/usr/bin/env bash
# Lab 02 part A: runs every attack against every defence level with a fresh headless Chrome each time,
# prints the app's log for each attack, then a summary matrix.
set -u
cd "$(dirname "$0")"
LEVELS=${LEVELS:-0 1 2 3 4 5}
SCENARIOS=${SCENARIOS:-self evil-form evil-get evil-json blog-form blog-toss evil-login}

openssl x509 -in cert.pem -noout -checkend 600 >/dev/null 2>&1 || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=app.example.com \
  -addext "subjectAltName=DNS:app.example.com,DNS:blog.example.com,DNS:evil.example" -keyout key.pem -out cert.pem 2>/dev/null
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
go build -o csrfapp . || exit 1
rm -rf tmp.*
PID=
trap 'kill $PID 2>/dev/null; rm -rf tmp.* csrfapp' EXIT

chrome() { # url: a fresh profile; Chrome is stopped after 8 seconds, enough for the redirects and form posts
  local profile
  profile=$(mktemp -d -p "$PWD" tmp.chrome.XXXX)
  timeout 8 google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$profile" \
    --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP blog.example.com 127.0.0.1, MAP evil.example 127.0.0.1" \
    --ignore-certificate-errors-spki-list="$SPKI" "$1" >/dev/null 2>&1
  rm -rf "$profile"
}

declare -A RESULT
NAMES=([0]="no defence, SameSite=None" [1]="+ SameSite=Lax" [2]="+ no state change on GET, JSON only as application/json"
  [3]="+ naive double-submit cookie" [4]="signed double-submit in a __Host- cookie instead" [5]="+ http.CrossOriginProtection")
for L in $LEVELS; do
  : > server.log
  ./csrfapp -level "$L" >> server.log 2>&1 & PID=$!
  sleep 0.5
  echo "=== level $L: ${NAMES[$L]}"
  : > server.log
  for S in $SCENARIOS; do
    if [ "$S" = evil-login ]; then chrome "https://evil.example:23630/attack?kind=login"
    else chrome "https://app.example.com:23630/login?then=$S"; fi
    printf -- '-- %s\n' "$S"
    grep -v 'level ' server.log | sed 's/^\[app\] /   /'
    line=$(grep -E ' /(email|api/email|login) ' server.log | head -1)
    case "$line" in
      *"-> 200 "*|*"logged in as mallory"*) RESULT[$L,$S]="worked" ;;
      "") RESULT[$L,$S]="no request" ;;
      *) RESULT[$L,$S]="blocked" ;;
    esac
    : > server.log
  done
  kill $PID; wait $PID 2>/dev/null; PID=
done

echo
echo "=== summary (rows: attack, columns: level)"
printf '%-11s' ""; for L in $LEVELS; do printf '| %-8s' "$L"; done; echo
for S in $SCENARIOS; do
  printf '%-11s' "$S"
  for L in $LEVELS; do printf '| %-8s' "${RESULT[$L,$S]}"; done
  echo
done
```

```bash
cd demos/06-labs/lab-02-csrf/app
./run.sh
```

Output (Go 1.27.4, Google Chrome 148.0.7778.178, captured 2026-11-29):

```text
=== level 0: no defence, SameSite=None
-- self
   POST /email     site=same-origin origin=https://app.example.com:23630  session=asha  csrf-cookies=[] -> 200 recovery email of asha is now asha.new@example.com
-- evil-form
   POST /email     site=cross-site  origin=https://evil.example:23630     session=asha  csrf-cookies=[] -> 200 recovery email of asha is now mallory@evil.example
-- evil-get
   GET  /email     site=cross-site  origin=                               session=asha  csrf-cookies=[] -> 200 recovery email of asha is now mallory@evil.example
-- evil-json
   POST /api/email site=cross-site  origin=https://evil.example:23630     session=asha  csrf-cookies=[] -> 200 recovery email of asha is now mallory@evil.example
-- blog-form
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[] -> 200 recovery email of asha is now mallory@evil.example
-- blog-toss
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[csrf=TOSSED] -> 200 recovery email of asha is now mallory@evil.example
-- evil-login
   POST /login     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 303 logged in as mallory
   GET  /          site=cross-site  origin=                               session=mallory csrf-cookies=[] -> 200 home page of mallory
=== level 1: + SameSite=Lax
-- self
   POST /email     site=same-origin origin=https://app.example.com:23630  session=asha  csrf-cookies=[] -> 200 recovery email of asha is now asha.new@example.com
-- evil-form
   POST /email     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 401 not logged in
-- evil-get
   GET  /email     site=cross-site  origin=                               session=asha  csrf-cookies=[] -> 200 recovery email of asha is now mallory@evil.example
-- evil-json
   POST /api/email site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 401 not logged in
-- blog-form
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[] -> 200 recovery email of asha is now mallory@evil.example
-- blog-toss
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[csrf=TOSSED] -> 200 recovery email of asha is now mallory@evil.example
-- evil-login
   POST /login     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 303 logged in as mallory
   GET  /          site=cross-site  origin=                               session=mallory csrf-cookies=[] -> 200 home page of mallory
=== level 2: + no state change on GET, JSON only as application/json
-- self
   POST /email     site=same-origin origin=https://app.example.com:23630  session=asha  csrf-cookies=[] -> 200 recovery email of asha is now asha.new@example.com
-- evil-form
   POST /email     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 401 not logged in
-- evil-get
   GET  /email     site=cross-site  origin=                               session=asha  csrf-cookies=[] -> 405 method not allowed
-- evil-json
   POST /api/email site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 415 Content-Type text/plain
-- blog-form
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[] -> 200 recovery email of asha is now mallory@evil.example
-- blog-toss
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[csrf=TOSSED] -> 200 recovery email of asha is now mallory@evil.example
-- evil-login
   POST /login     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 303 logged in as mallory
   GET  /          site=cross-site  origin=                               session=mallory csrf-cookies=[] -> 200 home page of mallory
=== level 3: + naive double-submit cookie
-- self
   POST /email     site=same-origin origin=https://app.example.com:23630  session=asha  csrf-cookies=[csrf=J4CRLW…] -> 200 recovery email of asha is now asha.new@example.com
-- evil-form
   POST /email     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 401 not logged in
-- evil-get
   GET  /email     site=cross-site  origin=                               session=asha  csrf-cookies=[csrf=5UQB5S…] -> 405 method not allowed
-- evil-json
   POST /api/email site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 415 Content-Type text/plain
-- blog-form
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[csrf=KAQBH3…] -> 403 double-submit mismatch
-- blog-toss
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[csrf=TOSSED csrf=RHHSIN…] -> 200 recovery email of asha is now mallory@evil.example
-- evil-login
   POST /login     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 303 logged in as mallory
   GET  /          site=cross-site  origin=                               session=mallory csrf-cookies=[] -> 200 home page of mallory
=== level 4: signed double-submit in a __Host- cookie instead
-- self
   POST /email     site=same-origin origin=https://app.example.com:23630  session=asha  csrf-cookies=[__Host-csrf=UJODGM…] -> 200 recovery email of asha is now asha.new@example.com
-- evil-form
   POST /email     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 401 not logged in
-- evil-get
   GET  /email     site=cross-site  origin=                               session=asha  csrf-cookies=[__Host-csrf=FVAYHM…] -> 405 method not allowed
-- evil-json
   POST /api/email site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 415 Content-Type text/plain
-- blog-form
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[__Host-csrf=OVMQOL…] -> 403 signed double-submit: cookie and field differ
-- blog-toss
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[csrf=TOSSED __Host-csrf=HQ55CE…] -> 403 signed double-submit: cookie and field differ
-- evil-login
   POST /login     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 303 logged in as mallory
   GET  /          site=cross-site  origin=                               session=mallory csrf-cookies=[] -> 200 home page of mallory
=== level 5: + http.CrossOriginProtection
-- self
   POST /email     site=same-origin origin=https://app.example.com:23630  session=asha  csrf-cookies=[__Host-csrf=QCLE2X…] -> 200 recovery email of asha is now asha.new@example.com
-- evil-form
   POST /email     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 403 CrossOriginProtection
-- evil-get
   GET  /email     site=cross-site  origin=                               session=asha  csrf-cookies=[__Host-csrf=CWZC4Z…] -> 405 method not allowed
-- evil-json
   POST /api/email site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 403 CrossOriginProtection
-- blog-form
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[__Host-csrf=WERSSW…] -> 403 CrossOriginProtection
-- blog-toss
   POST /email     site=same-site   origin=https://blog.example.com:23630 session=asha  csrf-cookies=[csrf=TOSSED __Host-csrf=REMQET…] -> 403 CrossOriginProtection
-- evil-login
   POST /login     site=cross-site  origin=https://evil.example:23630     session=-     csrf-cookies=[] -> 403 CrossOriginProtection

=== summary (rows: attack, columns: level)
           | 0       | 1       | 2       | 3       | 4       | 5       
self       | worked  | worked  | worked  | worked  | worked  | worked  
evil-form  | worked  | blocked | blocked | blocked | blocked | blocked 
evil-get   | worked  | worked  | blocked | blocked | blocked | blocked 
evil-json  | worked  | blocked | blocked | blocked | blocked | blocked 
blog-form  | worked  | worked  | worked  | blocked | blocked | blocked 
blog-toss  | worked  | worked  | worked  | worked  | blocked | blocked 
evil-login | worked  | worked  | worked  | worked  | worked  | blocked 
```

A second run made the same decision for every request that arrived; only the random CSRF values (shortened to six characters) differed. In that run three Chrome instances (`self` and `blog-form` at level 1, `evil-json` at level 2) were stopped by the 8-second timeout before they sent their request, because other jobs were loading the machine, and the summary showed `no request` for those cells. If you see `no request`, raise the timeout in `chrome()` (see "Common errors and fixes").

## Reading the output

Read the summary first, then the log lines that explain each cell.

**Level 0, no defence.** Every attack worked. Each forged request arrived with Asha's session (`session=asha`) and with everything the server needed to refuse it: `site=cross-site` or `site=same-site`, and an `Origin` that is not the app's. The server simply did not look. `evil-login` shows the other direction of CSRF: Mallory's page logged Asha's browser into *Mallory's* account (`303 logged in as mallory`, then `200 home page of mallory`). Anything Asha now types into "her" account settings goes to Mallory.

**Level 1, `SameSite=Lax`.**
- `evil-form` and `evil-json` arrived without the session (`session=-`, 401). `Lax` withholds the cookie on cross-site `POST`s, whatever their encoding.
- `evil-get` still worked, with `session=asha`: a top-level cross-site `GET` navigation carries `Lax` cookies by design, and `origin=` is empty, so even an `Origin` check would have nothing to compare.
- `blog-form` and `blog-toss` worked: `blog.example.com` is the same site, and `Lax` (or `Strict`) cookies go with same-site requests.
- `evil-login` worked: login CSRF needs no victim session at all, so no cookie attribute can stop it.

**Level 2, safe `GET` and strict JSON.** `evil-get` now gets 405 (it still carried `session=asha`, which no longer matters), and `evil-json` gets 415 for `Content-Type text/plain`. A genuine cross-origin JSON request would need a CORS preflight that the app does not grant ([[05 - CORS]]). The sibling attacks and login CSRF are untouched.

**Level 3, naive double-submit.**
- `blog-form` was refused (`403 double-submit mismatch`). The sibling's page cannot read the app's host-only `csrf` cookie, so it cannot put the right value in the form.
- `blog-toss` worked. The log shows why: `csrf-cookies=[csrf=TOSSED csrf=RHHSIN…]`. The sibling's response had set its own `csrf` cookie with `Domain=example.com` and `Path=/email`. The browser sent both cookies, the tossed one first because its path is longer, Go's `r.Cookie("csrf")` returned the first, and the form carried `csrf_token=TOSSED`. Equal values, accepted. This is the weakness OWASP describes for the naive pattern: it "is bypassable by an attacker who can write cookies on the target domain" ([[06 - CSRF]]).

**Level 4, signed double-submit in `__Host-csrf`.** `blog-toss` was refused (`cookie and field differ`). Its second `Set-Cookie`, `__Host-csrf=TOSSED; Domain=example.com`, never reached the jar: the log lists only the real `__Host-csrf=HQ55CE…` next to Mallory's harmless `csrf=TOSSED`, because a browser rejects a `__Host-` cookie that has a `Domain` attribute. Even if Mallory could plant a matching pair, the server also checks the HMAC over Asha's session ID, which needs the server's key. Login CSRF still worked: the login form has no session to bind a token to.

**Level 5, `http.CrossOriginProtection`.** Every forged unsafe request was refused before reaching a handler, including the sibling's (`site=same-site`) and the login (`site=cross-site`). `CrossOriginProtection` treats anything other than `same-origin` or `none` in `Sec-Fetch-Site` as cross-origin, so siblings are covered too. `evil-get` still reaches the app and gets level 2's 405: `CrossOriginProtection` always allows `GET`, `HEAD` and `OPTIONS`, as its documentation says ([[06 - CSRF]]), so the level 2 fix is what protects that path. And `self` worked at every level: none of the defences broke the legitimate form.

| Attack | First level that blocked it | What blocked it |
|---|---|---|
| `evil-form` | 1 | `SameSite=Lax` (no cookie on a cross-site `POST`) |
| `evil-get` | 2 | No state change on `GET` (405) |
| `evil-json` | 1 | `SameSite=Lax`; at level 2 also the strict `Content-Type` (415) |
| `blog-form` | 3 | A token the sibling cannot read |
| `blog-toss` | 4 | `__Host-` prefix plus a signature bound to the session |
| `evil-login` | 5 | Origin check (`Sec-Fetch-Site`) on `POST /login` |

> [!tip] Read the log, not the summary
> The four fields `site`, `origin`, `session` and `csrf-cookies` explained every cell. When you debug CSRF in a real app, log the same four for every state-changing request.

## Part B: Kratos's browser login flow

Kratos protects its browser self-service flows with the synchronizer-token pattern: when a browser flow starts, Kratos sets an anti-CSRF cookie named `csrf_token_<SHA-256 of the public base URL>` and puts the matching token into the flow as a hidden `csrf_token` field; a submission must carry both (`EnsureCSRF` in `selfservice/flow/request.go`, cookie name from `CSRFCookieName` in `x/nosurfx/nosurf.go`, v26.2.0; [[06 - CSRF]]). Even fetching a browser flow's JSON requires the cookie: `getLoginFlow` in `selfservice/flow/login/handler.go` rejects the request with `CSRFErrorReason` unless the token from the cookie matches the flow's. Your login UI sits in the middle of all of this, so it can break it.

### The setup

Kratos runs with an in-memory database in dev mode, public API on `http://auth.example.com:23641` (bound to `127.0.0.1`), admin API on `127.0.0.1:23643`. The login UI, a 139-line Go server on `http://auth.example.com:23642`, renders Kratos's login flow as an HTML form. The UI and Kratos share a hostname (on different ports) because cookies are scoped by host, not by port: the browser sends Kratos's `csrf_token_…` cookie to the UI too, and the UI must pass it on when it fetches the flow.

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant K as Kratos (auth.example.com:23641)
    participant U as Login UI (auth.example.com:23642)
    B->>K: GET /self-service/login/browser
    K-->>B: 303 to UI /login?flow=ID and Set-Cookie: csrf_token_3c03...
    B->>U: GET /login?flow=ID with Cookie: csrf_token_3c03...
    U->>K: GET /self-service/login/flows?id=ID with the browser's Cookie header
    K-->>U: 200 flow JSON with ui.action and a hidden csrf_token node
    U-->>B: 200 form: action=K/self-service/login?flow=ID, csrf_token, identifier, password
    B->>K: POST /self-service/login?flow=ID with the csrf cookie and csrf_token
    K-->>B: 303 to /welcome and Set-Cookie: ory_kratos_session
```

`kratos/kratos.yml`:

```yaml
dsn: memory
serve:
  public:
    base_url: http://auth.example.com:23641/
    host: 127.0.0.1
    port: 23641
  admin:
    host: 127.0.0.1
    port: 23643
identity:
  default_schema_id: default
  schemas:
    - id: default
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: http://auth.example.com:23642/welcome
  allowed_return_urls:
    - http://auth.example.com:23642/
  flows:
    login:
      ui_url: http://auth.example.com:23642/login
    error:
      ui_url: http://auth.example.com:23642/error
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
secrets:
  cookie: ["lab02-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log:
  level: warning
  format: json
```

`kratos/identity.schema.json`:

```json
{
  "$id": "https://example.com/identity.schema.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "properties": {
    "traits": {
      "type": "object",
      "properties": {
        "email": {
          "type": "string",
          "format": "email",
          "ory.sh/kratos": {"credentials": {"password": {"identifier": true}}}
        }
      },
      "required": ["email"]
    }
  }
}
```

`kratos/ui/main.go` (Go 1.27.4, standard library only; `-mode` breaks it on purpose):

```go
// A minimal server-rendered login UI for Kratos browser flows, with switches that break it on purpose.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
)

var (
	kratos   = flag.String("kratos", "http://127.0.0.1:23641", "Kratos public API, reached server-side")
	mode     = flag.String("mode", "good", "good | no-cookie-forward | no-token")
	autofill = flag.String("autofill", "", "identifier:password to fill in and submit automatically (lab only)")
	logger   = log.New(os.Stdout, "[ui] ", 0)
)

// kratosGet calls the Kratos public API from the server, forwarding the browser's cookies unless told not to.
func kratosGet(r *http.Request, path string, forward bool) (int, map[string]any) {
	req, _ := http.NewRequest("GET", *kratos+path, nil)
	req.Header.Set("Accept", "application/json")
	if forward {
		req.Header.Set("Cookie", r.Header.Get("Cookie"))
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, map[string]any{"error": map[string]any{"reason": err.Error()}}
	}
	defer resp.Body.Close()
	var out map[string]any
	b, _ := io.ReadAll(resp.Body)
	json.Unmarshal(b, &out)
	return resp.StatusCode, out
}

func str(m map[string]any, path ...string) string {
	var cur any = m
	for _, p := range path {
		mm, ok := cur.(map[string]any)
		if !ok {
			return ""
		}
		cur = mm[p]
	}
	s, _ := cur.(string)
	return s
}

func page(w http.ResponseWriter, title, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	fmt.Fprintf(w, "<!doctype html><title>%s</title>\n%s\n", html.EscapeString(title), body)
}

func cookieNames(r *http.Request) string {
	var n []string
	for _, c := range r.Cookies() {
		name := c.Name
		if strings.HasPrefix(name, "csrf_token_") {
			name = "csrf_token_" + name[11:19] + "…"
		}
		n = append(n, name)
	}
	return "[" + strings.Join(n, " ") + "]"
}

func main() {
	flag.Parse()
	user, password, _ := strings.Cut(*autofill, ":")
	mux := http.NewServeMux()

	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		id := r.URL.Query().Get("flow")
		forward := *mode != "no-cookie-forward"
		status, flow := kratosGet(r, "/self-service/login/flows?id="+id, forward)
		if status != 200 {
			logger.Printf("GET /login: browser sent %s, fetched flow with cookie forwarding=%v -> Kratos %d %s: %s",
				cookieNames(r), forward, status, str(flow, "error", "id"), str(flow, "error", "details", "reject_reason"))
			page(w, "Error", "could not load the login flow")
			return
		}
		var inputs []string
		nodes, _ := flow["ui"].(map[string]any)["nodes"].([]any)
		for _, n := range nodes {
			a, _ := n.(map[string]any)["attributes"].(map[string]any)
			name, _ := a["name"].(string)
			typ, _ := a["type"].(string)
			val, _ := a["value"].(string)
			if name == "" || typ == "submit" && name != "method" {
				continue
			}
			if name == "csrf_token" && *mode == "no-token" {
				continue
			}
			switch name {
			case "identifier":
				val = user
			case "password":
				val = password
			case "method":
				typ = "hidden"
			}
			inputs = append(inputs, fmt.Sprintf(`<input type="%s" name="%s" value="%s">`, html.EscapeString(typ), html.EscapeString(name), html.EscapeString(val)))
		}
		action := str(flow, "ui", "action")
		logger.Printf("GET /login: browser sent %s, fetched flow with cookie forwarding=%v -> Kratos 200, rendering %d inputs (csrf_token included: %v)",
			cookieNames(r), forward, len(inputs), *mode != "no-token")
		auto := ""
		if *autofill != "" {
			auto = `<script>document.forms[0].submit()</script>`
		}
		page(w, "Log in", fmt.Sprintf(`<form method="post" action="%s">%s</form>%s`, html.EscapeString(action), strings.Join(inputs, "\n"), auto))
	})

	mux.HandleFunc("GET /welcome", func(w http.ResponseWriter, r *http.Request) {
		status, s := kratosGet(r, "/sessions/whoami", true)
		email := str(s, "identity", "traits", "email")
		logger.Printf("GET /welcome: browser sent %s -> whoami %d, logged in as %q", cookieNames(r), status, email)
		page(w, "Welcome", "Hello, "+html.EscapeString(email))
	})

	mux.HandleFunc("GET /error", func(w http.ResponseWriter, r *http.Request) {
		_, e := kratosGet(r, "/self-service/errors?id="+r.URL.Query().Get("id"), false)
		why := str(e, "error", "details", "reject_reason")
		if why == "" {
			why = str(e, "error", "details", "hint")
		}
		logger.Printf("GET /error: Kratos error %s %s: %s", str(e, "error", "status"), str(e, "error", "id"), why)
		page(w, "Error", html.EscapeString(str(e, "error", "reason")))
	})

	logger.Printf("mode=%s", *mode)
	log.Fatal(http.ListenAndServe("127.0.0.1:23642", mux))
}
```

`kratos/run.sh` starts Kratos, creates Asha and Mallory through the admin API, and runs four scenarios with a fresh Chrome profile each:

```bash
#!/usr/bin/env bash
# Lab 02 part B: Kratos v26.2.0 browser login flows driven by headless Chrome through a tiny custom UI,
# first working, then with the UI broken two ways, then a login CSRF attempt from evil.example.
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../../bin}/kratos
PUB=http://127.0.0.1:23641
ADMIN=http://127.0.0.1:23643
(cd ui && go build -o ../loginui .) || exit 1
rm -rf tmp.*
KPID= UPID= WPID=
trap 'kill $KPID $UPID $WPID 2>/dev/null; rm -rf tmp.* loginui' EXIT

$KRATOS serve --dev -c kratos.yml > kratos.log 2>&1 & KPID=$!
for _ in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
echo "kratos: $($KRATOS version 2>&1 | grep -i '^version' | tr -s '\t ' ' ') (built from the v26.2.0 tag), public $PUB, admin $ADMIN"
for who in asha mallory; do
  curl -s -o /dev/null -w "created identity $who@example.com: HTTP %{http_code}\n" -H 'Content-Type: application/json' -d \
    "{\"schema_id\":\"default\",\"traits\":{\"email\":\"$who@example.com\"},\"credentials\":{\"password\":{\"config\":{\"password\":\"$who-lab02-password-123\"}}}}" \
    $ADMIN/admin/identities
done

chrome() { # url
  local profile
  profile=$(mktemp -d -p "$PWD" tmp.chrome.XXXX)
  timeout 8 google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$profile" \
    --host-resolver-rules="MAP auth.example.com 127.0.0.1, MAP evil.example 127.0.0.1" "$1" >/dev/null 2>&1
  rm -rf "$profile"
}
ui() { # mode
  if [ -n "$UPID" ]; then kill "$UPID" 2>/dev/null; wait "$UPID" 2>/dev/null; fi
  : > ui.log
  ./loginui -mode "$1" -autofill 'asha@example.com:asha-lab02-password-123' >> ui.log 2>&1 & UPID=$!
  sleep 0.5
}
show() { sed 's/^\[ui\] /   /' ui.log | grep -v 'mode='; }

echo
echo "== B1. Working UI: forwards cookies both ways and renders the hidden csrf_token"
ui good; chrome "http://auth.example.com:23641/self-service/login/browser"; show
echo
echo "== B2. Broken UI: does not forward the browser's cookies when it fetches the flow"
ui no-cookie-forward; chrome "http://auth.example.com:23641/self-service/login/browser"; show
echo
echo "== B3. Broken UI: forwards cookies but leaves out the csrf_token field"
ui no-token; chrome "http://auth.example.com:23641/self-service/login/browser"; show

echo
echo "== B4. Login CSRF: Mallory starts her own flow, then makes Asha's browser submit it from evil.example"
ui good
FLOW=$(curl -s -c tmp.mallory -H 'Accept: application/json' $PUB/self-service/login/browser)
ACTION=$(echo "$FLOW" | jq -r .ui.action)
TOKEN=$(echo "$FLOW" | jq -r '.ui.nodes[] | select(.attributes.name=="csrf_token") | .attributes.value')
echo "   Mallory's flow: action=${ACTION%%\?*}?flow=…, csrf_token=${TOKEN:0:12}… (bound to the csrf cookie in Mallory's own jar)"
mkdir -p tmp.www
cat > tmp.www/prize.html <<EOF
<!doctype html><title>Win a prize</title>
<form method="post" action="$ACTION">
<input name="identifier" value="mallory@example.com"><input name="password" value="mallory-lab02-password-123">
<input name="method" value="password"><input name="csrf_token" value="$TOKEN"></form>
<script>document.forms[0].submit()</script>
EOF
python3 -m http.server -b 127.0.0.1 -d tmp.www 23644 >/dev/null 2>&1 & WPID=$!
sleep 0.5
chrome "http://evil.example:23644/prize.html"; show
echo "   sessions for mallory@example.com created by this attempt: $(curl -s "$ADMIN/admin/identities?credentials_identifier=mallory@example.com" | jq -r '.[0].id' | xargs -I{} curl -s "$ADMIN/admin/identities/{}/sessions" | jq length)"
echo
echo "== Kratos log"
echo "   warning lines mentioning csrf: $(grep '"level":"warning"' kratos.log | grep -ci csrf)"
echo "   lines with a received_cookies field (the nosurf failure handler that logs cookie values): $(grep -c received_cookies kratos.log)"
```

```bash
cd demos/06-labs/lab-02-csrf/kratos
./run.sh            # ORY_BIN=/path/to/bin ./run.sh if your binaries are not in demos/bin
```

Output (Kratos built from the v26.2.0 tag with `go build -tags sqlite`, Google Chrome 148.0.7778.178, captured 2026-11-29):

```text
kratos: Version: master (built from the v26.2.0 tag), public http://127.0.0.1:23641, admin http://127.0.0.1:23643
created identity asha@example.com: HTTP 201
created identity mallory@example.com: HTTP 201

== B1. Working UI: forwards cookies both ways and renders the hidden csrf_token
   GET /login: browser sent [csrf_token_3c034ca8…], fetched flow with cookie forwarding=true -> Kratos 200, rendering 4 inputs (csrf_token included: true)
   GET /welcome: browser sent [csrf_token_3c034ca8… ory_kratos_session] -> whoami 200, logged in as "asha@example.com"

== B2. Broken UI: does not forward the browser's cookies when it fetches the flow
   GET /login: browser sent [csrf_token_3c034ca8…], fetched flow with cookie forwarding=false -> Kratos 403 security_csrf_violation: The HTTP Cookie Header is empty or not set.

== B3. Broken UI: forwards cookies but leaves out the csrf_token field
   GET /login: browser sent [csrf_token_3c034ca8…], fetched flow with cookie forwarding=true -> Kratos 200, rendering 3 inputs (csrf_token included: false)
   GET /error: Kratos error Forbidden security_csrf_violation: The anti-CSRF cookie was found but the CSRF token was not included in the HTTP request body (csrf_token) nor in the HTTP Header (X-CSRF-Token).

== B4. Login CSRF: Mallory starts her own flow, then makes Asha's browser submit it from evil.example
   Mallory's flow: action=http://auth.example.com:23641/self-service/login?flow=…, csrf_token=oKawFBhwlMea… (bound to the csrf cookie in Mallory's own jar)
   GET /error: Kratos error Forbidden security_csrf_violation: The HTTP Cookie Header is empty or not set.
   sessions for mallory@example.com created by this attempt: 0

== Kratos log
   warning lines mentioning csrf: 0
   lines with a received_cookies field (the nosurf failure handler that logs cookie values): 0
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

A second run was identical except for Mallory's `csrf_token`, which is random. The cookie name suffix `3c034ca8…` is stable because it is derived from the public base URL.

### Reading the output

- **B1, the working UI.** The browser arrived at the UI carrying Kratos's anti-CSRF cookie (`csrf_token_3c034ca8…`), the UI forwarded it, Kratos returned the flow, and the UI rendered four inputs: `csrf_token`, `identifier`, `password` and `method`. After the submission the browser held `ory_kratos_session` as well, and `whoami` identified Asha. Note that `version` printed `master`: [[Lab 00 - Environment Setup]] explains why a source build of Kratos does that.
- **B2, cookies not forwarded.** The browser did send the cookie to the UI, but the UI's server-side request to Kratos did not include it, so Kratos refused even to hand out the flow: `403 security_csrf_violation`, reason "The HTTP Cookie Header is empty or not set." The user sees a broken login page. The tempting "fix" is to switch the UI to Kratos's API flows, which skip the CSRF check and are meant for native apps; that removes the protection instead of repairing the plumbing.
- **B3, token field left out.** The flow loaded, but the form had three inputs. Kratos rejected the submission and redirected the browser to the error UI, which fetched the error: `security_csrf_violation`, "The anti-CSRF cookie was found but the CSRF token was not included in the HTTP request body (csrf_token) nor in the HTTP Header (X-CSRF-Token)." Kratos tells you precisely which half is missing (`CSRFErrorReason`), so read the error before changing configuration.
- **B4, login CSRF.** Mallory created her own browser flow with curl and copied its action URL and `csrf_token` into an auto-submitting form on `evil.example`, together with her own credentials. Asha's browser submitted it. Kratos rejected it ("The HTTP Cookie Header is empty or not set") and no session was created for Mallory's identity. The token is bound to the anti-CSRF cookie in Mallory's jar, and Asha's browser does not have that cookie. Even if Asha had her own `csrf_token_…` cookie from an earlier visit, Kratos's anti-CSRF cookie is `SameSite=Lax` by default (and forced to `Lax` whenever the cookie is not `Secure`, as in dev mode; `NosurfBaseCookieHandler` in `x/nosurfx/nosurf.go`), so it would not be sent on Mallory's cross-site `POST` either, and her token would not match it anyway.
- **The log.** None of these failures produced a warning line or a `received_cookies` field in Kratos's log. That matches [[06 - CSRF]]: the self-service flows report CSRF errors through their own error handling, while the `nosurf` failure handler that logs raw cookie values fires for other unsafe requests to paths `nosurf` guards.

## Expected browser behaviour

Run part A by hand to watch an attack in DevTools (after `./run.sh` has created `cert.pem`):

```bash
cd demos/06-labs/lab-02-csrf/app
go build -o csrfapp . && ./csrfapp -level 1 &
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
google-chrome --user-data-dir="$(mktemp -d)" --ignore-certificate-errors-spki-list="$SPKI" \
  --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP blog.example.com 127.0.0.1, MAP evil.example 127.0.0.1" \
  "https://app.example.com:23630/login?then=blog-form"
```

Open DevTools before the page loads (or reload with DevTools open) and tick "Preserve log" in the Network tab, because the chain navigates through three pages. You should see:

- `POST /login` (303), `GET /?then=blog-form` (200), the attack page on `blog.example.com`, and the forged `POST /email`.
- On the forged `POST /email`, the request headers `Origin: https://blog.example.com:23630` and `Sec-Fetch-Site: same-site`, and in the Cookies sub-tab `__Host-session` attached even though it is `SameSite=Lax`: a sibling subdomain is the same site.
- At level 1 the response is 200 and the page says "saved". Restart the app with `-level 5` and repeat: the same request now gets 403, and the request headers look identical. The defence is on the server; the browser only supplies the evidence.
- For part B, open `http://auth.example.com:23641/self-service/login/browser` in a throwaway profile while `loginui -mode good` (without `-autofill`) runs, and inspect the form with the Elements panel: the hidden `csrf_token` input and, in the Application tab, the `csrf_token_3c034ca8…` cookie on `auth.example.com`. Delete the hidden input with DevTools and submit, as [[06 - CSRF]] exercise 4 suggests; you get the B3 error.

## How to verify success

- [ ] Your part A summary matrix matches the captured one, and you can explain every cell without notes.
- [ ] `self` works at every level: no defence broke the legitimate form.
- [ ] You can name the single change that first blocks each attack: `evil-form` (level 1), `evil-get` (level 2), `evil-json` (level 1, and level 2 even without `Lax`), `blog-form` (level 3), `blog-toss` (level 4), `evil-login` (level 5).
- [ ] Part B B1 ends with `logged in as "asha@example.com"`, and B2 to B4 end with `security_csrf_violation` and zero sessions for Mallory.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Every attack shows no log lines, or only some do | Chrome was stopped before the chain finished (slow machine) | Raise `timeout 8` in `chrome()` |
| `self` fails with `double-submit mismatch` or `cookie and field differ` | The form was rendered before the CSRF cookie was set, or two tabs overwrote each other's cookie | Render the token and set the cookie in the same response; with several tabs, keep one token per session instead of per page load |
| A legitimate `POST` from your own front end on another port gets 403 at level 5 | `CrossOriginProtection` compares origins, and a different port is a different origin | `AddTrustedOrigin("https://app.example.com:5173")` for that one origin |
| Kratos: `security_csrf_violation` with "The HTTP Cookie Header is empty or not set" when the UI loads | The UI does not forward the browser's `Cookie` header to Kratos | Forward it on every server-side call for browser flows (B2) |
| Kratos: "…the CSRF token was not included in the HTTP request body…" | The rendered form lacks the hidden `csrf_token` node | Render every node of the flow, including hidden ones (B3) |
| Kratos: "The HTTP Cookie Header was set but did not include the anti-CSRF cookie" | The browser reached Kratos and the UI under different hostnames (`localhost` versus `127.0.0.1`), or the cookie was `Secure` over plain HTTP | Use one hostname for both; in production, HTTPS and a shared `cookies.domain` |
| Kratos: "…a CSRF token was sent but they do not match…" | A stale flow from another browser or an old cookie | Start a new flow; clear the site's cookies |
| `Chrome: NET::ERR_CERT_AUTHORITY_INVALID` in part A | `cert.pem` was regenerated after `SPKI` was computed | Recompute `SPKI` |

## Cleanup

Both `run.sh` scripts stop their processes and remove their temporary files and Chrome profiles on exit. To remove the generated certificate and logs as well:

```bash
cd demos/06-labs/lab-02-csrf
rm -f app/cert.pem app/key.pem app/server.log kratos/kratos.log kratos/ui.log
```

## Extension exercises

1. **Login CSRF without `CrossOriginProtection`.** Protect `/login` with a pre-session: on `GET /login`, set a `__Host-pre` cookie with a random value and render it as a hidden field; on `POST /login`, require both to match. Rerun `evil-login` at level 4 and confirm it is blocked.
2. **Trusting a sibling.** At level 5, add `AddTrustedOrigin("https://blog.example.com:23630")` and rerun `blog-form` and `blog-toss`. Which other defence still stops them, and when is trusting a sibling acceptable?
3. **The two-minute window.** Add a level that sets the session cookie with no `SameSite` attribute at all, run `evil-form` immediately after login and again after 130 seconds, and explain the difference with Chrome's Lax-allowing-unsafe behaviour from [[03 - Cookies in Depth]].
4. **JSON done right.** Change `evil-json` into a `fetch()` with `Content-Type: application/json` and `credentials: "include"`. Show that the browser sends a CORS preflight that the app does not answer, so the real request never leaves the browser ([[05 - CORS]]).
5. **Kratos settings flow.** Repeat B1 to B3 for the settings flow (`/self-service/settings/browser`), which needs a logged-in session. Then change Asha's password from Mallory's page and confirm Kratos rejects it.

## Key takeaways

- CSRF needs no reading: the browser attaches cookies to requests that other sites cause, and the server must tell those apart from requests its own pages send.
- `SameSite=Lax` stopped every cross-site `POST` but not the side-effect `GET`, not the sibling subdomain, and not login CSRF.
- Making safe methods safe and insisting on `application/json` closed the `GET` and `text/plain` holes that cookie attributes cannot.
- A naive double-submit cookie stopped the sibling's plain form but fell to cookie tossing. Signing the value over the session and using a `__Host-` cookie fixed it.
- Only a request-level origin check (`http.CrossOriginProtection`, built on `Sec-Fetch-Site` and `Origin`) stopped login CSRF, because the login form has no session to tie a token to. A pre-session token is the alternative.
- Kratos's browser flows bind every submission to an anti-CSRF cookie; a custom UI must forward cookies both ways and render the hidden `csrf_token`, and Kratos's error message says exactly which part is missing.

## Common misconceptions

- **"`SameSite=Lax` is enough."** The level 1 column shows four attacks still working: `evil-get`, `blog-form`, `blog-toss` and `evil-login`.
- **"A random value in a cookie and a hidden field is a CSRF token."** At level 3 it stopped `blog-form` and fell to `blog-toss`.
- **"Login does not need CSRF protection."** `evil-login` logged Asha's browser into Mallory's account at every level below 5.
- **"Kratos handles CSRF, so my UI cannot break it."** B2 and B3 broke it from the UI side; the protection holds, but logins fail, and the shortcut people take to "fix" that removes the protection.
- **"The browser blocked the attack."** At level 5 the browser sent exactly the same request as at level 1. The server read `Sec-Fetch-Site` and refused it.
- **"Our JSON API cannot be reached by forms."** `evil-json` changed the email at level 0.

## Self-check questions

1. Why did `evil-form` fail with 401 at level 1, but `blog-form` succeed at levels 1 and 2?
2. Which two changes at level 2 closed which two holes, and why can no cookie attribute close them?
3. Explain step by step how `blog-toss` beat the naive double-submit cookie at level 3, including why the tossed cookie was the one the server read.
4. Why did level 4 stop `blog-toss` even though Mallory again sent matching values in a cookie and a field?
5. Why does a CSRF token tied to the session not protect the login form, and what did protect it?
6. In part B, B4, give two independent reasons why Asha's browser could not complete Mallory's Kratos login flow.

> [!success]- Answers
> 1. At level 1 the session cookie is `SameSite=Lax`, so the cross-site `POST` from `evil.example` arrived without it (`session=-`, 401). `blog.example.com` is the same site as `app.example.com`, so `Lax` cookies are sent with its `POST`s, and nothing else checked the request until level 3.
> 2. `GET /email` returning 405 closed the side-effect `GET` (top-level `GET` navigations carry `Lax` cookies by design), and requiring `Content-Type: application/json` closed the `text/plain` form (a real JSON request from another origin needs a CORS preflight). Cookie attributes only decide whether the cookie is sent; they cannot make a `GET` safe or a parser strict.
> 3. Mallory's page on the sibling set `csrf=TOSSED` with `Domain=example.com` and `Path=/email`, which a sibling is allowed to do because the cookie has no `__Host-` prefix. On the forged `POST /email` the browser sent both `csrf` cookies, the tossed one first because its path is longer (`csrf-cookies=[csrf=TOSSED csrf=…]`). Go's `r.Cookie("csrf")` returns the first, and the form said `csrf_token=TOSSED`, so they matched.
> 4. Two reasons. The real cookie is `__Host-csrf`, and the browser refuses any `__Host-` cookie set with a `Domain` attribute, so Mallory could not plant one (the log shows only her `csrf=TOSSED`, which the server ignores). And even with matching values, `TOSSED` carries no valid HMAC over Asha's session ID, which only the server's key can produce.
> 5. Before login there is no session to bind a token to, and the attacker logs in as herself, so any token she obtains is valid for her own login. Level 5's `CrossOriginProtection` refused the cross-site `POST /login` based on `Sec-Fetch-Site: cross-site`. A pre-session token in a `__Host-` cookie is the token-based alternative.
> 6. The `csrf_token` Mallory copied is bound to the anti-CSRF cookie in her own jar, which Asha's browser does not have, so the cookie and token cannot match. And Kratos's anti-CSRF cookie is `SameSite=Lax`, so even Asha's own anti-CSRF cookie would not travel with a cross-site `POST` from `evil.example`.

## Exercises

1. Add a seventh attack, `evil-img`: an `<img src="https://app.example.com:23630/email?new=…">` on `evil.example`. Predict its result at levels 0 to 2 before running it, then explain any difference from `evil-get`.
2. Change level 4 so that the CSRF value is tied to the session but not signed (just `session ID` in the cookie and field). Show why that is worse than signing, then put the signature back.
3. Write a small `curl` script that reproduces each attack's request headers exactly as Chrome sent them (from the log) and show that the server's decisions do not change. Then explain why curl alone is still the wrong tool to test CSRF defences ([[06 - CSRF]], Debugging).
4. Change the part B UI so that the form's `action` points at `http://127.0.0.1:23641/…` instead of the `ui.action` URL Kratos returned, run B1 again, and explain from the error Kratos returns why cookies scoped to `auth.example.com` did not travel to `127.0.0.1`.

## What changed in your mental model?

Before: CSRF protection is a checkbox, a token or a cookie flag. After: it is a set of independent layers that each close specific holes, and you can see which by attacking from three places (a different site, a sibling, the login page) with a real browser. Cookie attributes control when the browser sends credentials; method and content-type rules control what a forged request can be; tokens and origin checks prove where the request came from. Login needs its own protection, and an identity provider's CSRF protection is only as good as the UI that carries its cookie and token.

## Can you explain this to a teammate?

Using the summary matrix, explain in two minutes why the team's plan, "we will set `SameSite=Lax` and add a CSRF cookie that the front end copies into a header", leaves two attacks open, and which two changes from the ladder you would add.

## Red-team this design

> A self-service account portal at `account.example.com` uses Kratos for login, with a custom Next.js UI on `account.example.com:443` that calls Kratos's *API* flows from the browser "because browser flows kept failing with CSRF errors". Its own settings pages change email and phone number through `POST /api/profile`, protected by a `csrf` cookie (random, `Domain=example.com` so the mobile web app on `m.example.com` can share it) that JavaScript copies into an `X-CSRF-Token` header. The session cookie is `SameSite=Lax`. Marketing hosts a WordPress blog at `blog.example.com`. A "quick change" link in emails, `GET /api/profile/email?new=…&confirm=1`, changes the email directly.

What can go wrong?

> [!success]- Discussion
> - **API flows from the browser:** Kratos's browser flows exist precisely to bind submissions to an anti-CSRF cookie. API flows skip that check; Kratos refuses them when a browser `Origin` header or cookies are present (`ErrOriginHeaderNeedsBrowserFlow`, `ErrCookieHeaderNeedsBrowserFlow`), so the team probably stripped headers in a proxy to make it work, which removes the protection entirely. Fix the cookie forwarding (B2, B3) and go back to browser flows.
> - **`Domain=example.com` CSRF cookie:** any subdomain, including a compromised WordPress, can toss a `csrf` cookie and send a matching header from a same-site page. Use a signed value bound to the session in a `__Host-` cookie; give `m.example.com` its own.
> - **`SameSite=Lax` as the main defence:** `blog.example.com` is same-site, so forged requests from it carry the session.
> - **State-changing `GET` link:** any page can trigger it with a navigation, and `Lax` sends the cookie. Make the email link open a confirmation page that `POST`s with a token.
> - **No origin check:** add `Sec-Fetch-Site`/`Origin` checks (`same-origin` only) on every unsafe request, including the login UI's own endpoints.
> - **Email change without re-authentication:** whatever the CSRF defences, changing the recovery email should require a recent login (Kratos's privileged session age) and notify the old address.

## Common interview and system-design question

*"Walk me through how you would test and harden CSRF protection for a login and account-settings flow."* A strong answer tests with a real browser from a different site, from a sibling subdomain and against the login form, logs `Origin`, `Sec-Fetch-Site`, `Sec-Fetch-Mode` and which cookies arrived, and then layers the fixes: `SameSite=Lax` explicitly, no state changes on safe methods, strict `Content-Type` on JSON endpoints, a synchronizer or signed double-submit token in a `__Host-` cookie, a `same-origin`-only Fetch Metadata check with an `Origin` fallback (in Go, `http.CrossOriginProtection`), login CSRF protection, and re-authentication for sensitive changes like the recovery email. For a hosted identity layer such as Kratos, a strong candidate adds that the custom UI must forward cookies, render hidden fields, and never fall back to API flows in the browser.

## What to build next

Do [[Lab 03 - Naive JWT Validation and How It Fails]], which switches from cookies to tokens and breaks a token validator the same way. When you reach [[Lab 07 - Kratos End to End]], run part B's checks against Ory's reference UI and against your own UI from [[13 - Building a Frontend for Kratos]].

**Next:** [[Lab 03 - Naive JWT Validation and How It Fails]]
