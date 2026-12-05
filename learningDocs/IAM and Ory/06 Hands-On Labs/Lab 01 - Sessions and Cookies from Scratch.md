#iam-ory #labs

# Lab 01 - Sessions and cookies from scratch

> [!abstract] What you will learn
> - How to build a username and password login with server-side sessions in about 250 lines of standard-library Go, and what every line is for.
> - How to store passwords (salted PBKDF2-HMAC-SHA256 with 600,000 iterations) and why unknown usernames must cost the same work as wrong passwords.
> - How to issue a session cookie with the right name and attributes (`__Host-`, `Secure`, `HttpOnly`, `SameSite=Lax`) and store only a hash of its secret part on the server.
> - How rotation on login, server-side logout, idle and absolute timeouts behave, watched request by request with curl.
> - What the browser does with the cookie: page JavaScript cannot read it, it disappears when the browser restarts, and it becomes readable the moment you drop `HttpOnly`.
> - Where this toy differs from production and from Ory Kratos, so you know what a real identity system adds.

## Objective

Build and break a small Go web app with registration, login, a protected page and logout, using server-side sessions carried in a cookie. Every claim from [[03 - Cookies in Depth]] and [[04 - Sessions in Depth]] gets tested against the running app, first with curl (so you see the raw HTTP) and then with headless Chrome (so you see what a real browser does). At the end, one flag deliberately weakens the cookie so you can watch page JavaScript read the session.

> [!warning] Toy code
> The app keeps users and sessions in memory, has no rate limiting, no password blocklist and no account recovery, and its login page accepts the password in the URL so the browser script can submit it. It exists to make the mechanics visible. Run it only on your own machine.

## Prerequisites

- [[Lab 00 - Environment Setup]]: Go 1.27, curl, openssl, jq and Google Chrome. No containers and no Kubernetes.
- Reading: [[03 - Cookies in Depth]] (attributes and prefixes), [[04 - Sessions in Depth]] (session IDs, verifiers, timeouts) and [[05 - Passwords Done Right]] (password hashing). You can do the lab first and read afterwards, but the "Reading the output" sections assume the vocabulary.
- Port 23620 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-01-sessions/`.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Asha's browser or curl"]
        Jar["Cookie jar: __Host-session = id.verifier"]
    end
    subgraph App["app.example.com:23620 (Go, TLS)"]
        COP["http.CrossOriginProtection"]
        H["Handlers: /register /login / /logout"]
        Users["Users: name to salt and PBKDF2 hash"]
        Sessions["Sessions: id to SHA-256 of verifier, user, created, last seen"]
    end
    Jar -->|"Cookie header over HTTPS"| COP
    COP --> H
    H --> Users
    H --> Sessions
```

The trust boundary is the network between the browser and the app. Everything the browser sends (form fields, the cookie, `Origin`, `Sec-Fetch-Site`) is input to check. The app trusts only its own memory: the user table and the session table.

The login flow, message by message:

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as app.example.com
    B->>A: GET /
    A-->>B: 303 Location: /login (no valid session)
    B->>A: GET /login
    A-->>B: 200 login form
    B->>A: POST /login username=asha&password=...
    Note over A: PBKDF2 of the password, constant-time compare, delete any old session, create id and verifier, store SHA-256 of the verifier
    A-->>B: 303 Location: / and Set-Cookie: __Host-session=id.verifier, Secure, HttpOnly, SameSite=Lax
    B->>A: GET / with Cookie: __Host-session=id.verifier
    Note over A: look up id, compare SHA-256 of verifier, check absolute and idle timeouts, update last seen
    A-->>B: 200 Hello, asha (Cache-Control: no-store)
```

### Design decisions in the app

| Decision | Why | Where it is discussed |
|---|---|---|
| Cookie name `__Host-session` with `Secure`, `Path=/` and no `Domain` | The `__Host-` prefix makes the browser refuse the cookie unless it is `Secure`, host-only and for the whole path, so a sibling subdomain cannot plant or overwrite it | [[03 - Cookies in Depth]] |
| `HttpOnly` | Page JavaScript (including injected script) cannot read the cookie | [[07 - XSS, Clickjacking and CSP]] |
| `SameSite=Lax` | Cross-site `POST`s arrive without the cookie | [[06 - CSRF]] |
| No `Max-Age` or `Expires` | A session cookie: the browser forgets it when it restarts. The server's timeouts decide how long the session is valid | [[04 - Sessions in Depth]] |
| Cookie value `id.verifier`, both from `crypto/rand.Text()` (at least 128 bits each); the server stores the `id` and the SHA-256 of the `verifier` | Someone who reads the session table cannot rebuild a working cookie | OWASP Session Management Cheat Sheet, [[04 - Sessions in Depth]] |
| PBKDF2-HMAC-SHA256, 600,000 iterations, 16-byte random salt | In Go's standard library since Go 1.24 (`crypto/pbkdf2`), so the lab needs no dependencies; OWASP's figure for this hash | [[05 - Passwords Done Right]] |
| A dummy user hashed at start-up | An unknown username costs one PBKDF2 run, like a wrong password, so response time does not reveal which usernames exist | [[01 - Threat Model - Password Authentication]] |
| Minimum 15 characters | NIST's minimum for passwords used as a single factor | NIST SP 800-63B-4 §3.1.1.2 |
| A new session on every login, and the old one deleted | Session fixation: a session ID that existed before login must not survive it | OWASP Session Management Cheat Sheet |
| Idle timeout 15 minutes, absolute timeout 8 hours (flags) | Bounds how long a stolen or forgotten session stays useful | OWASP Session Management Cheat Sheet |
| `Cache-Control: no-store` on every page | Authenticated pages must not be stored by the browser or a shared cache | [[01 - HTTP for Identity Engineers]] |
| `http.CrossOriginProtection` around every handler | Rejects cross-origin `POST`s (login CSRF and logout CSRF) using `Sec-Fetch-Site` and `Origin` | [[06 - CSRF]], [[Lab 02 - Break and Fix CSRF]] |
| One generic message, "Invalid username or password." | Does not say which of the two was wrong | [[01 - Threat Model - Password Authentication]] |

The sources for the numbers, quoted:

- OWASP Password Storage Cheat Sheet: "PBKDF2-HMAC-SHA256: 600,000 iterations (recommended)". Its first recommendation is Argon2id; PBKDF2 is the choice "If FIPS-140 compliance is required" ([OWASP Password Storage Cheat Sheet, PBKDF2](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#pbkdf2)). This lab uses PBKDF2 only because Argon2 lives in `golang.org/x/crypto`, outside the standard library.
- NIST SP 800-63B-4 §3.1.1.2, Password Verifiers: "Verifiers and CSPs SHALL require passwords that are used as a single-factor authentication mechanism to be a minimum of 15 characters in length", and "Each Unicode code point SHALL be counted as a single character when evaluating password length" ([NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html#passwordver)). The lab counts bytes (`len(password)`), which is more lenient for non-ASCII passwords (ten two-byte characters count as 20 bytes and pass) and therefore not compliant; extension exercise 2 fixes it.
- OWASP Session Management Cheat Sheet: "The session ID must be renewed or regenerated by the web application after any privilege level change within the associated user session", and on timeouts: "Common idle timeouts ranges are 2-5 minutes for high-value applications and 15-30 minutes for low risk applications", with an absolute timeout "between 4 and 8 hours" for an office worker's full day ([OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#renew-the-session-id-after-any-privilege-level-change)). On storage: "If read-only disclosure of the store is in your threat model, store a one-way verifier instead."

## Step 1: read the app

`go.mod`:

```text
module lab01

go 1.27
```

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"flag"
	"fmt"
	"html"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	iterations   = 600_000
	minPasswordB = 15
)

var (
	addr           = flag.String("addr", "127.0.0.1:23620", "listen address")
	idleTimeout    = flag.Duration("idle", 15*time.Minute, "idle timeout")
	absTimeout     = flag.Duration("absolute", 8*time.Hour, "absolute timeout")
	insecureCookie = flag.Bool("insecure-cookie", false, "BREAK IT: plain cookie name, no HttpOnly, no Secure, no SameSite")
	logger         = log.New(os.Stdout, "[app] ", 0)
)

type user struct{ salt, hash []byte }

type session struct {
	verifierHash      [32]byte
	user              string
	created, lastSeen time.Time
}

type app struct {
	mu       sync.Mutex
	users    map[string]*user
	sessions map[string]*session
	dummy    *user
}

func hashPassword(password string, salt []byte) []byte {
	k, err := pbkdf2.Key(sha256.New, password, salt, iterations, 32)
	if err != nil {
		panic(err)
	}
	return k
}

func newUser(password string) *user {
	salt := make([]byte, 16)
	rand.Read(salt)
	return &user{salt, hashPassword(password, salt)}
}

func cookieName() string {
	if *insecureCookie {
		return "session"
	}
	return "__Host-session"
}

func (a *app) setCookie(w http.ResponseWriter, value string, maxAge int) {
	c := &http.Cookie{Name: cookieName(), Value: value, Path: "/", MaxAge: maxAge}
	if !*insecureCookie {
		c.Secure, c.HttpOnly, c.SameSite = true, true, http.SameSiteLaxMode
	}
	http.SetCookie(w, c)
}

func (a *app) createSession(name string) string {
	id, verifier := rand.Text(), rand.Text()
	now := time.Now()
	a.mu.Lock()
	a.sessions[id] = &session{sha256.Sum256([]byte(verifier)), name, now, now}
	a.mu.Unlock()
	h := sha256.Sum256([]byte(verifier))
	logger.Printf("     new session id=%s… verifier_hash=%s… user=%s", id[:8], hex.EncodeToString(h[:])[:12], name)
	return id + "." + verifier
}

// lookup returns the session ID and record, or a reason for rejecting the cookie.
func (a *app) lookup(r *http.Request) (string, *session, string) {
	c, err := r.Cookie(cookieName())
	if err != nil {
		return "", nil, "no cookie"
	}
	id, verifier, ok := strings.Cut(c.Value, ".")
	if !ok {
		return "", nil, "malformed cookie"
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s, found := a.sessions[id]
	if !found {
		return "", nil, "unknown session"
	}
	h := sha256.Sum256([]byte(verifier))
	if subtle.ConstantTimeCompare(h[:], s.verifierHash[:]) != 1 {
		return "", nil, "bad verifier"
	}
	now := time.Now()
	if now.Sub(s.created) > *absTimeout {
		delete(a.sessions, id)
		return "", nil, fmt.Sprintf("absolute timeout (%s old)", now.Sub(s.created).Round(time.Second))
	}
	if now.Sub(s.lastSeen) > *idleTimeout {
		delete(a.sessions, id)
		return "", nil, fmt.Sprintf("idle timeout (%s idle)", now.Sub(s.lastSeen).Round(time.Second))
	}
	s.lastSeen = now
	return id, s, ""
}

func (a *app) deleteSession(id string) {
	a.mu.Lock()
	delete(a.sessions, id)
	n := len(a.sessions)
	a.mu.Unlock()
	logger.Printf("     deleted session id=%s… (%d left in store)", id[:8], n)
}

func page(w http.ResponseWriter, status int, title, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	fmt.Fprintf(w, "<!doctype html><title>%s</title>\n%s\n", html.EscapeString(title), body)
}

const loginForm = `<h1>Log in</h1><p id="msg">%s</p>
<form method="post" action="/login">
<input name="username" value="%s" autocomplete="username"><input name="password" type="password" value="%s" autocomplete="current-password">
<button>Log in</button></form>%s`

func (a *app) routes() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		_, s, why := a.lookup(r)
		if s == nil {
			logger.Printf("GET  /         -> 303 /login (%s)", why)
			http.Redirect(w, r, "/login", http.StatusSeeOther)
			return
		}
		logger.Printf("GET  /         -> 200 user=%s", s.user)
		page(w, 200, "Hello, "+s.user, `<h1>Hello, `+html.EscapeString(s.user)+`</h1>
<p id="js"></p><script>js.textContent = "document.cookie = " + JSON.stringify(document.cookie)</script>
<form method="post" action="/logout"><button>Log out</button></form>`)
	})

	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		auto := ""
		if q.Get("auto") == "1" { // lets the headless-browser script submit the form; never do this in a real app
			auto = `<script>document.forms[0].submit()</script>`
		}
		page(w, 200, "Log in", fmt.Sprintf(loginForm, "", html.EscapeString(q.Get("u")), html.EscapeString(q.Get("p")), auto))
	})

	mux.HandleFunc("POST /login", func(w http.ResponseWriter, r *http.Request) {
		name, password := r.FormValue("username"), r.FormValue("password")
		a.mu.Lock()
		u, known := a.users[name]
		a.mu.Unlock()
		if !known {
			u = a.dummy // same work for unknown users, so response time does not reveal which names exist
		}
		ok := subtle.ConstantTimeCompare(hashPassword(password, u.salt), u.hash) == 1 && known
		if !ok {
			logger.Printf("POST /login    -> 401 user=%q", name)
			page(w, 401, "Log in", fmt.Sprintf(loginForm, "Invalid username or password.", html.EscapeString(name), "", ""))
			return
		}
		if oldID, _, why := a.lookup(r); why == "" {
			a.deleteSession(oldID)
		}
		a.setCookie(w, a.createSession(name), 0)
		logger.Printf("POST /login    -> 303 / user=%s", name)
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})

	mux.HandleFunc("POST /register", func(w http.ResponseWriter, r *http.Request) {
		name, password := r.FormValue("username"), r.FormValue("password")
		if name == "" || len(password) < minPasswordB {
			logger.Printf("POST /register -> 400 user=%q (password %d bytes)", name, len(password))
			http.Error(w, fmt.Sprintf("password must be at least %d characters", minPasswordB), http.StatusBadRequest)
			return
		}
		u := newUser(password)
		a.mu.Lock()
		_, taken := a.users[name]
		if !taken {
			a.users[name] = u
		}
		a.mu.Unlock()
		if taken {
			logger.Printf("POST /register -> 409 user=%q", name)
			http.Error(w, "username taken", http.StatusConflict)
			return
		}
		logger.Printf("POST /register -> 303 /login user=%s salt=%s… pbkdf2-sha256(600000)=%s…", name, hex.EncodeToString(u.salt)[:8], hex.EncodeToString(u.hash)[:12])
		http.Redirect(w, r, "/login", http.StatusSeeOther)
	})

	mux.HandleFunc("POST /logout", func(w http.ResponseWriter, r *http.Request) {
		if id, _, why := a.lookup(r); why == "" {
			a.deleteSession(id)
		}
		a.setCookie(w, "", -1)
		logger.Printf("POST /logout   -> 303 /login")
		http.Redirect(w, r, "/login", http.StatusSeeOther)
	})

	cop := http.NewCrossOriginProtection()
	cop.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		logger.Printf("%-4s %-9s -> 403 cross-origin (Origin %q, Sec-Fetch-Site %q)", r.Method, r.URL.Path, r.Header.Get("Origin"), r.Header.Get("Sec-Fetch-Site"))
		http.Error(w, "cross-origin request rejected", http.StatusForbidden)
	}))
	return cop.Handler(mux)
}

func main() {
	flag.Parse()
	a := &app{users: map[string]*user{}, sessions: map[string]*session{}, dummy: newUser(rand.Text())}
	mode := "__Host-session; Secure; HttpOnly; SameSite=Lax"
	if *insecureCookie {
		mode = "session (no Secure, no HttpOnly, no SameSite)"
	}
	logger.Printf("listening on https://%s idle=%s absolute=%s cookie=%s", *addr, *idleTimeout, *absTimeout, mode)
	srv := &http.Server{Addr: *addr, Handler: a.routes(), ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(srv.ListenAndServeTLS("cert.pem", "key.pem"))
}
```

Read it in this order, and answer each question for yourself before moving on:

1. **`createSession`**: what goes to the browser, and what stays in memory? (The browser gets `id.verifier`; memory keeps `id` as the map key and only the SHA-256 of `verifier`.)
2. **`lookup`**: in which order are the checks done, and why is the verifier compared with `subtle.ConstantTimeCompare`? (Existence, verifier, absolute timeout, idle timeout, then `lastSeen` is updated. A constant-time compare does not leak, through timing, how many leading bytes matched.)
3. **`POST /login`**: what happens for a username that does not exist? (The dummy user's salt and hash are used, so PBKDF2 still runs once; `&& known` makes the result false even if someone guessed the dummy's random password.)
4. **`POST /login` again**: what happens to a session cookie the browser already had? (If it is valid, that session is deleted before the new one is created. This is the rotation that defeats session fixation.)
5. **`POST /logout`**: what does it do on the server, and what on the browser? (Deletes the row; sends the same cookie with `Max-Age=-1` in Go, which becomes `Max-Age=0` on the wire, so the browser deletes it.)

## Step 2: run it

`run.sh` generates a throwaway certificate for `app.example.com`, builds the app, and drives it through 14 steps. After each step it prints what the client saw, then the server's log lines for that step (indented with `[app]`):

```bash
#!/usr/bin/env bash
# Lab 01: drives the session app with curl (raw HTTP) and headless Chrome (browser behaviour).
# Prints each step followed by the server's log lines for that step.
set -u
cd "$(dirname "$0")"
PORT=${PORT:-23620}
APP=https://app.example.com:$PORT
PW='correct horse battery staple'

openssl x509 -in cert.pem -noout -checkend 600 >/dev/null 2>&1 || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=app.example.com \
  -addext "subjectAltName=DNS:app.example.com" -keyout key.pem -out cert.pem 2>/dev/null
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
go build -o sessionapp . || exit 1
rm -rf tmp.*

PID=
start() { : > server.log; ./sessionapp -addr "127.0.0.1:$PORT" "$@" >> server.log 2>&1 & PID=$!; sleep 0.5; LOGPOS=0; }
stop() { kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null; }
trap 'stop; rm -rf tmp.*' EXIT
flush() { sleep 0.2; tail -n +"$((LOGPOS + 1))" server.log | sed 's/^/    /'; LOGPOS=$(wc -l < server.log); }
step() { flush; printf '\n== %s\n' "$1"; }
# req METHOD PATH [curl args...]: prints status, Location, Set-Cookie (value shortened) and Cache-Control
req() {
  local m=$1 p=$2; shift 2
  curl -s -o tmp.body -D tmp.hdr -X "$m" --cacert cert.pem --resolve "app.example.com:$PORT:127.0.0.1" "$@" "$APP$p"
  awk 'NR==1 {sub(/\r/,""); print "  " $0}' tmp.hdr
  grep -i '^\(location\|cache-control\):' tmp.hdr | tr -d '\r' | sed 's/^/  /'
  grep -i '^set-cookie:' tmp.hdr | tr -d '\r' | sed -E 's/=([A-Z2-7]{8})[A-Z2-7]*\.[A-Z2-7]+/=\1…(id).…(verifier)/; s/^/  /'
}
body() { grep -o "$1" tmp.body | head -1 | sed 's/^/  body: /'; }
jar_cookie() { awk '$6 ~ /session/ {print $7}' "$1"; }

start
step "1. GET / without a cookie"
req GET /
step "2. Register asha: a 9-character password, then a 28-character passphrase"
req POST /register -d username=asha -d password=short-pw1
req POST /register -d username=asha --data-urlencode "password=$PW"
step "3. Log in with a wrong password, then with an unknown username (same answer, similar time)"
for who in "asha:wrong-password-123456" "nobody:wrong-password-123456"; do
  T0=$(date +%s%N); req POST /login -d "username=${who%%:*}" -d "password=${who#*:}"; T1=$(date +%s%N)
  echo "  took $(( (T1 - T0) / 1000000 )) ms"; body 'Invalid username or password.'
done
step "4. Log in correctly (cookie jar tmp.jar keeps the cookie, like a browser)"
req POST /login -c tmp.jar -d username=asha --data-urlencode "password=$PW"
step "5. GET / with the cookie"
req GET / -b tmp.jar
body '<h1>[^<]*</h1>'
COOKIE=$(jar_cookie tmp.jar)
step "6. Mallory guesses: right session ID, made-up verifier"
req GET / -H "Cookie: __Host-session=${COOKIE%%.*}.AAAAAAAAAAAAAAAAAAAAAAAAAA"
step "7. Log in again while still holding the old cookie: the old session is deleted, a new one issued"
cp tmp.jar tmp.old
req POST /login -b tmp.jar -c tmp.jar -d username=asha --data-urlencode "password=$PW"
req GET / -b tmp.old
step "8. Log out, then replay the cookie from before logout"
cp tmp.jar tmp.before-logout
req POST /logout -b tmp.jar -c tmp.jar
req GET / -b tmp.before-logout
step "9. A cross-origin POST /logout (what a CSRF page would send) is refused before it reaches the handler"
req POST /logout -b tmp.before-logout -H 'Origin: https://evil.example' -H 'Sec-Fetch-Site: cross-site'
stop

step "10. Idle timeout: restart with -idle 3s, log in, wait 4 s"
start -idle 3s -absolute 9s
req POST /register -d username=asha --data-urlencode "password=$PW" >/dev/null
req POST /login -c tmp.idle -d username=asha --data-urlencode "password=$PW" >/dev/null
sleep 4
req GET / -b tmp.idle
step "11. Absolute timeout: log in and stay active every 2 s (idle 3s, absolute 9s)"
req POST /login -c tmp.abs -d username=asha --data-urlencode "password=$PW" >/dev/null
for i in 1 2 3 4 5 6; do sleep 2; req GET / -b tmp.abs | head -1 | sed "s/^ */  t=$((i * 2))s: /"; done
stop

step "12. Browser: Chrome logs in through the form, then page JavaScript reads document.cookie"
start
req POST /register -d username=asha --data-urlencode "password=$PW" >/dev/null
PROFILE=$(mktemp -d -p "$PWD" tmp.chrome.XXXX)
chrome() {
  google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
    --host-resolver-rules="MAP app.example.com 127.0.0.1" --ignore-certificate-errors-spki-list="$SPKI" \
    --virtual-time-budget=3000 --dump-dom "$1" 2>/dev/null | grep -o '<title>[^<]*</title>\|<p id="js">[^<]*</p>' | sed 's/^/  dom: /'
}
chrome "$APP/login?u=asha&p=$(printf %s "$PW" | jq -sRr @uri)&auto=1"
step "13. Browser: Chrome restarted with the same profile, opens /"
chrome "$APP/"
stop

step "14. BREAK IT: -insecure-cookie (no HttpOnly, no Secure, no SameSite), same browser login"
start -insecure-cookie
req POST /register -d username=asha --data-urlencode "password=$PW" >/dev/null
rm -rf "$PROFILE"; PROFILE=$(mktemp -d -p "$PWD" tmp.chrome.XXXX)
chrome "$APP/login?u=asha&p=$(printf %s "$PW" | jq -sRr @uri)&auto=1" | sed -E 's/(session=[A-Z2-7]{8})[A-Z2-7.]*/\1…/'
flush
```

Three helpers do the work. `req` sends one request with curl, trusting the throwaway certificate with `--cacert` and resolving `app.example.com` to `127.0.0.1` with `--resolve`, and prints the status line, `Location`, `Cache-Control` and `Set-Cookie` (with the cookie value shortened to the first 8 characters of the ID). `-c` and `-b` make curl keep a cookie jar, which is what a browser does. `chrome` runs headless Chrome with a throwaway profile, maps `app.example.com` with `--host-resolver-rules`, trusts the certificate by its public-key hash with `--ignore-certificate-errors-spki-list`, and prints the page title and the line the page's JavaScript wrote. `flush` prints the server log lines written since the last step.

```bash
cd demos/06-labs/lab-01-sessions
./run.sh
```

Output (Go 1.27.4, curl 8.14.1, Google Chrome 148.0.7778.178, captured 2026-11-29):

```text
    [app] listening on https://127.0.0.1:23620 idle=15m0s absolute=8h0m0s cookie=__Host-session; Secure; HttpOnly; SameSite=Lax

== 1. GET / without a cookie
  HTTP/2 303 
  location: /login
    [app] GET  /         -> 303 /login (no cookie)

== 2. Register asha: a 9-character password, then a 28-character passphrase
  HTTP/2 400 
  HTTP/2 303 
  location: /login
    [app] POST /register -> 400 user="asha" (password 9 bytes)
    [app] POST /register -> 303 /login user=asha salt=72ec75c8… pbkdf2-sha256(600000)=e39fb12a7bff…

== 3. Log in with a wrong password, then with an unknown username (same answer, similar time)
  HTTP/2 401 
  cache-control: no-store
  took 104 ms
  body: Invalid username or password.
  HTTP/2 401 
  cache-control: no-store
  took 103 ms
  body: Invalid username or password.
    [app] POST /login    -> 401 user="asha"
    [app] POST /login    -> 401 user="nobody"

== 4. Log in correctly (cookie jar tmp.jar keeps the cookie, like a browser)
  HTTP/2 303 
  location: /
  set-cookie: __Host-session=NS7R77NN…(id).…(verifier); Path=/; HttpOnly; Secure; SameSite=Lax
    [app]      new session id=NS7R77NN… verifier_hash=af7f85b94432… user=asha
    [app] POST /login    -> 303 / user=asha

== 5. GET / with the cookie
  HTTP/2 200 
  cache-control: no-store
  body: <h1>Hello, asha</h1>
    [app] GET  /         -> 200 user=asha

== 6. Mallory guesses: right session ID, made-up verifier
  HTTP/2 303 
  location: /login
    [app] GET  /         -> 303 /login (bad verifier)

== 7. Log in again while still holding the old cookie: the old session is deleted, a new one issued
  HTTP/2 303 
  location: /
  set-cookie: __Host-session=6NGWGRQX…(id).…(verifier); Path=/; HttpOnly; Secure; SameSite=Lax
  HTTP/2 303 
  location: /login
    [app]      deleted session id=NS7R77NN… (0 left in store)
    [app]      new session id=6NGWGRQX… verifier_hash=6da347e94e0d… user=asha
    [app] POST /login    -> 303 / user=asha
    [app] GET  /         -> 303 /login (unknown session)

== 8. Log out, then replay the cookie from before logout
  HTTP/2 303 
  location: /login
  set-cookie: __Host-session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax
  HTTP/2 303 
  location: /login
    [app]      deleted session id=6NGWGRQX… (0 left in store)
    [app] POST /logout   -> 303 /login
    [app] GET  /         -> 303 /login (unknown session)

== 9. A cross-origin POST /logout (what a CSRF page would send) is refused before it reaches the handler
  HTTP/2 403 
    [app] POST /logout   -> 403 cross-origin (Origin "https://evil.example", Sec-Fetch-Site "cross-site")

== 10. Idle timeout: restart with -idle 3s, log in, wait 4 s
  HTTP/2 303 
  location: /login
    [app] listening on https://127.0.0.1:23620 idle=3s absolute=9s cookie=__Host-session; Secure; HttpOnly; SameSite=Lax
    [app] POST /register -> 303 /login user=asha salt=5af2fb28… pbkdf2-sha256(600000)=c3e7231aa7c2…
    [app]      new session id=VFSECOPF… verifier_hash=167d656847f3… user=asha
    [app] POST /login    -> 303 / user=asha
    [app] GET  /         -> 303 /login (idle timeout (4s idle))

== 11. Absolute timeout: log in and stay active every 2 s (idle 3s, absolute 9s)
  t=2s: HTTP/2 200 
  t=4s: HTTP/2 200 
  t=6s: HTTP/2 200 
  t=8s: HTTP/2 200 
  t=10s: HTTP/2 303 
  t=12s: HTTP/2 303 
    [app]      new session id=HOWG2B2H… verifier_hash=283f67675269… user=asha
    [app] POST /login    -> 303 / user=asha
    [app] GET  /         -> 200 user=asha
    [app] GET  /         -> 200 user=asha
    [app] GET  /         -> 200 user=asha
    [app] GET  /         -> 200 user=asha
    [app] GET  /         -> 303 /login (absolute timeout (10s old))
    [app] GET  /         -> 303 /login (unknown session)

== 12. Browser: Chrome logs in through the form, then page JavaScript reads document.cookie
  dom: <title>Hello, asha</title>
  dom: <p id="js">document.cookie = ""</p>
    [app] listening on https://127.0.0.1:23620 idle=15m0s absolute=8h0m0s cookie=__Host-session; Secure; HttpOnly; SameSite=Lax
    [app] POST /register -> 303 /login user=asha salt=28782709… pbkdf2-sha256(600000)=7e70271ee45b…
    [app]      new session id=VGMKZAFF… verifier_hash=9099f54b22f5… user=asha
    [app] POST /login    -> 303 / user=asha
    [app] GET  /         -> 200 user=asha

== 13. Browser: Chrome restarted with the same profile, opens /
  dom: <title>Log in</title>
    [app] GET  /         -> 303 /login (no cookie)

== 14. BREAK IT: -insecure-cookie (no HttpOnly, no Secure, no SameSite), same browser login
  dom: <title>Hello, asha</title>
  dom: <p id="js">document.cookie = "session=BUK3XVF6…"</p>
    [app] listening on https://127.0.0.1:23620 idle=15m0s absolute=8h0m0s cookie=session (no Secure, no HttpOnly, no SameSite)
    [app] POST /register -> 303 /login user=asha salt=4490672b… pbkdf2-sha256(600000)=2af089521db2…
    [app]      new session id=BUK3XVF6… verifier_hash=b906a689e888… user=asha
    [app] POST /login    -> 303 / user=asha
    [app] GET  /         -> 200 user=asha
```

A second run gave the same output except for the random values (salts, hashes, session IDs) and the two login timings (99 and 97 ms in that run).

## Reading the output

### Steps 1 to 5: the happy path

- **Step 1.** Without a cookie, `/` answers `303 See Other` to `/login`. A 303 tells the browser to follow with a `GET`, whatever the original method was ([[01 - HTTP for Identity Engineers]]). curl and Go negotiated HTTP/2 over TLS, which is why the status line says `HTTP/2`.
- **Step 2.** A 9-byte password is refused with 400; the 28-character passphrase is accepted. The log shows what is stored: a random 16-byte salt and the 32-byte PBKDF2 output. Nothing reversible.
- **Step 3.** A wrong password for `asha` and any password for `nobody` produce the same 401, the same message and nearly the same time (104 and 103 ms; most of it is the 600,000 PBKDF2 iterations). Without the dummy user, the unknown name would return in well under a millisecond, and timing alone would tell Mallory which usernames exist. Ory Kratos v26.2.0 has exactly this kind of measurable difference for unknown identifiers ([[01 - Threat Model - Password Authentication]]).
- **Step 4.** Login answers 303 to `/` and sets `__Host-session=<id>.<verifier>; Path=/; HttpOnly; Secure; SameSite=Lax`, with no `Max-Age`: a session cookie. The server log shows the other half: the `id` and the first characters of the SHA-256 of the verifier. The verifier itself was never stored.
- **Step 5.** With the cookie, `/` returns 200 and `Cache-Control: no-store`.

### Step 6: a leaked ID is not enough

Mallory has Asha's session ID (it is the key of the session table, and IDs end up in logs) but not the verifier. The app finds the row, hashes the made-up verifier, the comparison fails, and she is sent to the login page (`bad verifier`). If the table stored the whole cookie value, a read-only leak of the table (a backup, a replica, a debug endpoint) would hand Mallory every live session. Storing only the hash closes that, as [[04 - Sessions in Depth]] showed with a simulated database dump.

### Step 7: rotation on login

The browser already had a valid session (`NS7R77NN…`) when it logged in again. The app deleted it (`deleted session id=NS7R77NN… (0 left in store)`) and issued `6NGWGRQX…`. The old cookie is now `unknown session`. This is the defence against session fixation: if Mallory had managed to plant a session cookie in Asha's browser before she logged in (a sibling subdomain without `__Host-`, a URL parameter on a careless app), that planted session would die at login instead of becoming Asha's authenticated session ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).

### Step 8: logout is a server-side action

`POST /logout` deleted the row and sent `Set-Cookie: __Host-session=; Path=/; Max-Age=0; …`, which makes a browser delete its cookie. The copy taken before logout no longer works (`unknown session`). Contrast this with a signed, self-contained cookie: deleting it in Asha's browser does nothing to a copy Mallory already has ([[10 - Tokens vs Sessions]]). Note that the `Set-Cookie` that deletes the cookie repeats the name, `Path` and the `Secure` attribute: a `__Host-` cookie can only be overwritten by a `Set-Cookie` that itself satisfies the prefix rules.

### Step 9: logout CSRF is refused

A `POST /logout` with `Origin: https://evil.example` and `Sec-Fetch-Site: cross-site` (what Chrome sends when a page on another site submits a form to the app) never reached the handler: `http.CrossOriginProtection` answered 403. Without it, any website could log Asha out, and, more damaging, could log her *in* to Mallory's account by posting Mallory's credentials to `/login` (login CSRF). curl sent these headers by hand here; [[Lab 02 - Break and Fix CSRF]] does the same attack with a real browser on a real attacker page.

### Steps 10 and 11: timeouts

- **Idle.** With a 3-second idle timeout, a request after 4 seconds of inactivity was refused (`idle timeout (4s idle)`) and the row deleted.
- **Absolute.** With activity every 2 seconds, the idle timeout never fires, which is exactly what an attacker using a stolen session would do to keep it alive. The absolute timeout (9 seconds here) ended it anyway: requests at 2 to 8 seconds succeeded, the one at about 10 seconds was refused (`absolute timeout (10s old)`). The last line shows the row was deleted (`unknown session`), not just refused.
- Real values are minutes and hours, not seconds; the flags exist so you can watch the mechanism. OWASP's ranges are quoted above. Kratos has no idle timeout at all, only an absolute `session.lifespan` (default 24 hours) ([[05 - Sessions, Cookies and Tokens in Kratos]]).

### Steps 12 to 14: what the browser does

- **Step 12.** Real Chrome submitted the form, followed the 303, sent the cookie back and rendered "Hello, asha". The page's own JavaScript then read `document.cookie` and got an empty string: the cookie is `HttpOnly`. An XSS payload on this page could still *use* the session by sending requests (the browser attaches the cookie), but it cannot *steal* the cookie value to replay it from elsewhere ([[07 - XSS, Clickjacking and CSP]]).
- **Step 13.** Chrome was started again with the same profile. The cookie had no `Max-Age` or `Expires`, so it was a session cookie, and the new browser process did not send it (`no cookie`). Note what did *not* happen: the server still has that session row, valid for up to 8 hours or until 15 idle minutes pass. Closing the browser is not logging out; the server-side timeout is what eventually cleans up. (MDN warns that "Many web browsers have a _session restore_ feature that will save all tabs and restore them the next time the browser is used. Session cookies will also be restored, as if the browser was never closed" ([MDN: Set-Cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie)), so do not rely on this behaviour either way.)
- **Step 14.** With `-insecure-cookie`, the same login produced a cookie called `session` without `HttpOnly`, and the page's JavaScript printed it: `document.cookie = "session=BUK3XVF6…"`. Any script running on the page, including an injected one, can now send the session to Mallory. The missing `Secure` would also let the browser send the cookie over plain HTTP if the app were ever reachable that way, and the missing `SameSite` leaves cross-site sending to the browser's default (in Chrome, `Lax` plus a two-minute window in which top-level cross-site `POST`s still carry the cookie); [[03 - Cookies in Depth]] captures both.

## Expected browser behaviour

Run the app by hand to explore it in a normal browser window with a throwaway profile:

```bash
./sessionapp &        # after ./run.sh has built it and created cert.pem
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
google-chrome --user-data-dir="$(mktemp -d)" --host-resolver-rules="MAP app.example.com 127.0.0.1" \
  --ignore-certificate-errors-spki-list="$SPKI" https://app.example.com:23620/
```

Register first with curl (`curl --cacert cert.pem --resolve app.example.com:23620:127.0.0.1 -d username=asha --data-urlencode 'password=correct horse battery staple' https://app.example.com:23620/register`), because the app has no registration page. Then, with DevTools open (F12):

- **Network tab.** Opening `/` shows a 303 to `/login`. Submitting the form shows `POST /login` with status 303, a `Set-Cookie` response header, and a `GET /` that carries the cookie in its `Cookie` request header. The request headers of the `POST` include `Origin: https://app.example.com:23620` and `Sec-Fetch-Site: same-origin`, which is why `CrossOriginProtection` lets it through.
- **Application tab, Cookies.** One cookie, `__Host-session`, for `app.example.com`, with the HttpOnly and Secure columns ticked, SameSite `Lax`, and "Session" as its expiry.
- **Console.** `document.cookie` returns `""`.
- **Log out.** The cookie disappears from the Application tab, and the server log shows `deleted session`.

[[01 - Browser DevTools for Identity]] covers these panels in depth.

## How to verify success

- [ ] `./run.sh` output matches the captured output apart from random values and timings.
- [ ] Step 3's two timings are within a few milliseconds of each other on your machine.
- [ ] The replayed cookie in steps 7 and 8 is refused with `unknown session`, not accepted.
- [ ] Step 12 prints `document.cookie = ""` and step 14 prints a `session=` value.
- [ ] You can explain, without looking, why step 6 fails even though Mallory has the session ID.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `bind: address already in use` | Something already uses port 23620 (often a previous `sessionapp`) | `pkill sessionapp`, or `PORT=23621 ./run.sh` (and use `-addr` when running by hand) |
| curl: `SSL certificate problem` | `--cacert cert.pem` missing, or `cert.pem` regenerated while an old server ran | Use the script's `req` helper; restart the app after deleting `cert.pem` |
| Chrome shows a certificate error | The SPKI hash does not match `cert.pem`, or you used `127.0.0.1` in the URL instead of `app.example.com` | Recompute `SPKI`; always browse to `app.example.com` with `--host-resolver-rules` |
| The browser never keeps the cookie | Browsing over `http://`, or to a name that is not the one the certificate covers | `__Host-` cookies require `Secure`, which requires HTTPS; use `https://app.example.com:23620` |
| Login from your own form returns 403 | The form was served from a different origin (another port or host) than the app | Serve the form from the app, or add that origin with `CrossOriginProtection.AddTrustedOrigin` |
| Step 11 shows 303 one step early or late | Timing on a slow machine | Raise `-absolute` and the sleep interval together |
| Registration accepts a password shorter than 15 characters, for example ten `é` | The check counts bytes, not characters, and `é` is two bytes in UTF-8 | Extension exercise 2 |

## Cleanup

`run.sh` stops the app and deletes its temporary files and Chrome profiles on exit. To remove everything it generated:

```bash
pkill sessionapp; rm -f sessionapp server.log cert.pem key.pem
```

## Extension exercises

1. **Blocklist.** NIST requires checking new passwords against a blocklist of common and compromised values. Add a file of the 1,000 most common passwords and refuse them at registration. Then add the Have I Been Pwned range API with k-anonymity, as Kratos does ([[05 - Passwords Done Right]]).
2. **Count characters, not bytes.** Change the length check to `utf8.RuneCountInString` and normalise the password to NFC before hashing (NIST SP 800-63B-4 §3.1.1.2). Test with ten `é` characters (20 bytes, accepted before the change, refused after it) and a 15-character password that contains `é` (accepted both times).
3. **Throttling.** Count failed logins per account and refuse further attempts after 100 consecutive failures, the upper bound NIST SP 800-63B-4 sets for rate limiting. Make sure an attacker cannot use it to lock Asha out forever.
4. **Persistence.** Move users and sessions into SQLite. Restart the app between login and `GET /` and confirm the session survives. Then dump the database and confirm that no row contains a usable cookie.
5. **Log out everywhere.** Add `POST /logout-all`, which deletes every session of the current user. Log in from curl and from Chrome, call it from one, and show that the other is logged out.
6. **Remember me.** Add a checkbox that sets `Max-Age` to 30 days. Repeat step 13 with and without it, and decide which timeout should apply to a remembered session.
7. **Argon2id.** Replace PBKDF2 with Argon2id from `golang.org/x/crypto/argon2` using OWASP's minimum parameters (19 MiB, 2 iterations, 1 thread), and compare login times.

## Key takeaways

- A server-side session is a random handle in a cookie plus a row on the server. Everything that matters (who, since when, last seen) lives in the row, so logout and timeouts are enforceable.
- Split the cookie into an ID and a verifier and store only the verifier's hash: a leaked session table or log line is then not a list of live sessions.
- `__Host-` + `Secure` + `HttpOnly` + `SameSite=Lax` is the default for a session cookie. Dropping `HttpOnly` made the session readable by page JavaScript in one flag.
- Rotate the session on login and on any privilege change. Delete the old row, do not just issue a new cookie.
- Idle timeouts stop forgotten sessions; only absolute timeouts stop an attacker who keeps a stolen session busy.
- Closing the browser removes a session cookie from the browser, not the session from the server.
- Unknown usernames must cost the same work as wrong passwords, and the error message must not say which one was wrong.

## Common misconceptions

- **"Logging out means deleting the cookie."** Deleting the cookie in one browser leaves every copy valid unless the server deletes the session (step 8).
- **"A long random session ID is safe to store as it is."** It is safe against guessing, not against someone reading the table. Store a hash of the secret part.
- **"`HttpOnly` stops XSS."** It stops XSS from *reading* the cookie. Injected script can still send requests that carry it.
- **"The idle timeout limits a stolen session."** An attacker keeps it active. Only the absolute timeout and server-side revocation limit it (step 11).
- **"If the browser is closed, the user is logged out."** The server row lives until a timeout (step 13), and some browsers restore session cookies.
- **"Login does not need CSRF protection because the user is not logged in yet."** Login CSRF logs the victim into the attacker's account (step 9, [[06 - CSRF]]).

## Self-check questions

1. What exactly does the server store for a session, and why is the cookie value `id.verifier` rather than a single random string?
2. Why does `POST /login` run PBKDF2 for a username that does not exist?
3. In step 7, what would go wrong if the app issued a new cookie on login but did not delete the old session row?
4. Step 11 kept the session active every 2 seconds with a 3-second idle timeout. Why was it still ended, and what does that protect against?
5. In step 13, Chrome restarted and sent no cookie. Is Asha's session gone? What would end it?
6. Which line of output proves the cookie was `HttpOnly`, and what can an XSS payload still do despite it?

> [!success]- Answers
> 1. The `id` (as the map key), the SHA-256 of the `verifier`, the user name, and the creation and last-seen times. With a single random value stored verbatim, anyone who reads the store (a backup, a replica, a debug dump) can build working cookies. With the split, the store holds only a hash of the secret part, and step 6 showed that the ID alone is refused.
> 2. So that an unknown username takes the same time as a wrong password. Otherwise the response time reveals which usernames exist (step 3 shows 104 and 103 ms; without the dummy hash the unknown name would return almost instantly).
> 3. A session cookie planted in the browser before login (session fixation), or a copy of the old cookie, would stay valid after login. Deleting the old row is what makes it useless (`unknown session`).
> 4. The absolute timeout (9 seconds) counts from creation, regardless of activity. It limits how long a stolen session stays useful to an attacker who keeps it busy, which the idle timeout cannot do.
> 5. No. The browser forgot the session cookie, but the row is still on the server. The idle timeout (15 minutes), the absolute timeout (8 hours), or a server-side "log out everywhere" would end it.
> 6. Step 12's `document.cookie = ""` while the page was rendered for a logged-in Asha. Injected script can still send same-origin requests that carry the cookie (change settings, read data shown to Asha), just not exfiltrate the cookie value itself.

## Exercises

1. Draw the session table after steps 4, 7 and 8 of the captured run, with the ID prefixes from the output.
2. Run `./sessionapp -insecure-cookie` by hand, log in with Chrome, and use the Console to send `document.cookie` to a second local server on another port. Then switch back to the secure cookie and repeat.
3. Change `SameSite` to `Strict`, follow a link to the app from another site (a local page on another port), and describe what happens to Asha's experience and why.
4. Write the three log lines you would want to see during an incident when a stolen session is replayed from another country, and add them to the app (session ID prefix, IP address, user agent, decision).

## What changed in your mental model?

Before: a session is a cookie the browser keeps, and logging in means setting it. After: a session is a server-side record with a lifetime and an owner, and the cookie is only a handle to it. Its safety depends on how the handle is built (ID plus verifier), how it is stored (hash only), how it is scoped and protected in the browser (prefix and attributes), when it is replaced (login and privilege changes), and when the server ends it (idle, absolute, logout). The browser forgetting a cookie and the server ending a session are two different events.

## Can you explain this to a teammate?

A teammate says: "Our logout button deletes the session cookie with JavaScript, and we never expire sessions on the server because users hate logging in." In two minutes, using steps 8, 11 and 13 of the output, explain what an attacker with a copied cookie can do today and the three changes you would make.

## Red-team this design

> A small internal tool issues a cookie `sid=<username>-<unix timestamp>` after login, with `Domain=example.com` so it also works on `reports.example.com`, and no `HttpOnly` because the front end reads it to display the user name. The server keeps a table of valid `sid` values in plain text. Passwords are stored as unsalted SHA-256. Login returns "unknown user" or "wrong password" as appropriate. The session ID stays the same after an admin elevates a user to admin. Sessions never expire; logout deletes the cookie in the browser.

What can go wrong?

> [!success]- Discussion
> - **Predictable session IDs:** a username and a timestamp can be guessed or brute-forced in seconds. Use at least 128 bits from a CSPRNG, plus a separate verifier.
> - **`Domain=example.com`:** every subdomain receives the cookie and can overwrite it (cookie tossing, fixation). Use a host-only `__Host-` cookie and give `reports.example.com` its own login or SSO.
> - **No `HttpOnly`:** any XSS reads and exfiltrates the session. Display the user name from an API response or the page itself, not from the cookie.
> - **Plain-text session table:** a read-only leak is a list of live sessions. Store a hash of the verifier.
> - **Unsalted SHA-256 passwords:** a leaked table falls to precomputed tables and GPU cracking. Use Argon2id, or PBKDF2-HMAC-SHA256 with 600,000 iterations when FIPS is required, with a random salt.
> - **Different error messages:** they enumerate valid usernames. One generic message, and equal work for unknown users.
> - **No rotation on elevation:** a session ID known to an attacker before elevation becomes an admin session. Regenerate the session on every privilege change.
> - **No expiry and client-side logout:** a copied cookie works forever. Add idle and absolute timeouts and delete the server-side record on logout.

## Common interview and system-design question

*"Design session management for a web application with username and password login."* A strong answer covers password storage (a slow, salted hash; equal work for unknown users; generic errors; throttling), session creation (CSPRNG identifiers, an ID plus a verifier with only the verifier's hash stored, rotation on login and privilege change), the cookie (`__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Lax`, session cookie unless "remember me"), lifetime (idle and absolute timeouts, server-side logout, log out everywhere), CSRF protection on every state-changing request including login, `Cache-Control: no-store` on authenticated pages, and storage (a shared store so any instance can validate, encrypted backups). Strong candidates explain why server-side sessions make logout and revocation simple, and when a token-based design is worth the extra complexity ([[10 - Tokens vs Sessions]]).

## What to build next

Do [[Lab 02 - Break and Fix CSRF]], which attacks a cookie-authenticated app from a real attacker page and adds the defences one by one. Later, [[Lab 07 - Kratos End to End]] replaces this hand-built session layer with Ory Kratos; compare its `ory_kratos_session` cookie and session lifetime settings with what you built here ([[05 - Sessions, Cookies and Tokens in Kratos]]).

**Next:** [[Lab 02 - Break and Fix CSRF]]
