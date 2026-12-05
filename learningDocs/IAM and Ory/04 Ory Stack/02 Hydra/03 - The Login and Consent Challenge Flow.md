#iam-ory #ory-stack #hydra

# The login and consent challenge flow

> [!abstract] What you will learn
> - Why Hydra hands login and consent to your application, and the exact handshake: challenge, admin API accept or reject, verifier, back to Hydra.
> - What every field of the login and consent requests means (`skip`, `subject`, `requested_scope`, `oidc_context`, `client.skip_consent`) and what your app must send back.
> - How "remember me" works at both steps: Hydra's `ory_hydra_session` cookie, remembered consent, `prompt=login`, `prompt=consent`, `prompt=none` and `max_age`.
> - What Hydra's per-client CSRF cookies protect against, demonstrated with a login CSRF attempt, and which verifiers can and cannot be replayed.
> - The trust boundary: Hydra signs whatever subject, claims and scopes your app grants, including scopes the client never asked for.
> - A complete login and consent app in Go (standard library only) driven through eight scenarios against a real Hydra v26.2.0.

## The problem

An OAuth authorization server must authenticate the user and obtain their consent before it issues a code, but RFC 6749 leaves the how open: "The way in which the authorization server authenticates the resource owner (e.g., username and password login, session cookies) is beyond the scope of this specification" ([RFC 6749 §3.1](https://www.rfc-editor.org/rfc/rfc6749#section-3.1)). Hydra fills that gap by redirecting the browser to an application you write, waiting for that application to report the outcome over the admin API, and then resuming the OAuth flow. [[01 - What Hydra Is]] showed the shape; this chapter builds the application and probes every edge of the handshake.

The design has to answer three questions safely. How does Hydra know the answer came from your app and not from the user? How does it know the answer belongs to *this* browser and not to someone else's? And how does it avoid asking the user to log in and consent every single time?

## The handshake, step by step

```mermaid
sequenceDiagram
    participant B as Browser
    participant H as Hydra public
    participant L as Login and consent app
    participant HA as Hydra admin
    B->>H: GET /oauth2/auth?client_id&scope&state&...
    Note over H: validates client, redirect_uri, scope, state length
    H-->>B: 302 urls.login?login_challenge=C1 + Set-Cookie ory_hydra_login_csrf_N
    B->>L: GET /login?login_challenge=C1
    L->>HA: GET /admin/oauth2/auth/requests/login?login_challenge=C1
    HA-->>L: client, requested_scope, skip, subject, oidc_context
    L-->>B: 200 sign-in form (or accept at once if skip=true)
    B->>L: POST /login (credentials)
    L->>HA: PUT .../login/accept {subject, remember, remember_for, acr, amr}
    HA-->>L: redirect_to = /oauth2/auth?...&login_verifier=V1
    L-->>B: 302 redirect_to
    B->>H: GET /oauth2/auth?...&login_verifier=V1 (with login CSRF cookie)
    Note over H: decrypts V1, checks CSRF cookie, stores login session
    H-->>B: 302 urls.consent?consent_challenge=C2 + Set-Cookie ory_hydra_session, ory_hydra_consent_csrf_N
    B->>L: GET /consent?consent_challenge=C2
    L->>HA: GET .../consent, then PUT .../consent/accept {grant_scope, session claims, remember}
    HA-->>L: redirect_to with consent_verifier=V2
    L-->>B: 302 redirect_to
    B->>H: GET /oauth2/auth?...&consent_verifier=V2 (with consent CSRF cookie)
    H-->>B: 303 redirect_uri?code&state
```

Four tokens travel through the browser: two challenges (Hydra to your app) and two verifiers (your app back to Hydra). In v26.2.0 all four are the same thing: the whole flow state, compressed and encrypted with XChaCha20-Poly1305 under `secrets.system`, with a different "purpose" bound in as additional data so a challenge cannot be used as a verifier (`flow/encoding.go`). The browser can carry them but cannot read or forge them.

**Your app talks to Hydra twice per step, over the admin API:** `GET` to learn what is being asked, then `PUT .../accept` or `PUT .../reject`. The accept response contains `redirect_to`, the URL the browser must go to next. Your app never builds Hydra URLs itself.

## What each party trusts

| Party | Trusts | Is protected by |
|---|---|---|
| Hydra (public) | The verifier's ciphertext, because only Hydra and the admin API can produce it | AEAD encryption, the challenge lifetime (`ttl.login_consent_request`, default `30m`), and its CSRF cookies |
| Hydra (admin) | Whatever the caller says: subject, scopes, claims | Network isolation only |
| Login and consent app | Hydra's admin API responses | Its own CSRF protection on its forms, its own credential checks |
| Browser | Nothing | Hydra's cookies are `HttpOnly`, `Secure` outside `--dev` |
| OAuth client | Hydra's code and ID token | `state`, PKCE, `nonce` |

## The login request and your reply

The login request (`GET /admin/oauth2/auth/requests/login?login_challenge=…`, `getOAuth2LoginRequest` in `consent/handler.go`) contains:

| Field | Meaning |
|---|---|
| `skip` | `true` if Hydra already has a remembered login session for this browser. Your app should accept immediately with the same subject, without showing a form |
| `subject` | The remembered subject when `skip` is `true`, empty otherwise |
| `client` | The full client record (secret removed), including `client_name`, `logo_uri`, `metadata` |
| `requested_scope`, `requested_access_token_audience` | What the client asked for |
| `oidc_context` | `acr_values`, `ui_locales`, `display`, `login_hint`, and decoded `id_token_hint` claims from the request |
| `request_url` | The original authorization request |
| `session_id` | The login session ID that becomes the ID token's `sid` |

If the challenge was already used, the endpoint answers `410 Gone` with a `redirect_to`, so your app can send the browser back to the original request.

The accept body (`flow.HandledLoginRequest`, `flow/consent_types.go`):

| Field | Effect |
|---|---|
| `subject` (required) | The user's stable ID. Goes into `sub` (or is transformed for `pairwise` clients) |
| `remember`, `remember_for` | Set Hydra's `ory_hydra_session` cookie so later requests get `skip=true`. `remember_for` is seconds; `0` means "use `ttl.authentication_session`" (default `720h`), not a browser-session cookie |
| `extend_session_lifespan` | On a skipped login, refresh the remembered session's lifetime |
| `acr`, `amr` | Authentication context class and methods, copied into the ID token |
| `context` | Arbitrary JSON carried to the consent step |
| `identity_provider_session_id` | The upstream session (for example Kratos's) for logout ([[08 - Logout in Hydra]]) |
| `force_subject_identifier` | Overrides the pairwise subject |

Three rules in the handler that you must know:

- **On a skipped login, `remember` is forced to `true`** "to allow consecutive calls as the same user" (`acceptOAuth2LoginRequest`).
- **If a skipped login is accepted with a different subject,** Hydra does not error: it returns a `redirect_to` that repeats the original request with `prompt=login`, forcing a fresh login.
- **`acr` and `amr` are not remembered.** The login session table stores the subject, authentication time and remember flag, not the methods (`hydra_oauth2_authentication_session`). If your app accepts a skipped login with only `subject`, the next ID token has no `acr` or `amr`. Send them again on every accept.

The reject body (`flow.RequestDeniedError`) has `error`, `error_description`, `error_hint`, `status_code`; Hydra sends the error to the client's redirect URI.

## The consent request and your reply

The consent request adds `login_challenge`, `login_session_id`, `acr`, `amr`, `context` from the login step, and its own `skip`. Consent `skip` is `true` when this subject previously granted, with `remember: true`, a superset of the scopes now requested (`requestConsent`, `consent/strategy_default.go`). Two exceptions: Hydra never sets consent `skip` for device-flow requests from public clients, and for public clients whose redirect URI is neither `https` nor `http` on `localhost`, `*.localhost` or a loopback IP, because their identity cannot be proven (RFC 6749 §10.2, quoted in the source).

The accept body (`flow.AcceptOAuth2ConsentRequest`):

| Field | Effect |
|---|---|
| `grant_scope` | The scopes that go into the tokens |
| `grant_access_token_audience` | The access token's `aud` |
| `session.id_token`, `session.access_token` | Extra claims for the ID token and the access token ([[14 - Access, ID and Refresh Tokens]]) |
| `remember`, `remember_for` | Store this consent so the next request gets `skip=true`; `remember_for: 0` means no expiry |
| `context` | Stored with the consent session |

> [!danger] Production-critical
> Hydra does not check `grant_scope` or `grant_access_token_audience` against what the client requested or is registered for. Scenario H below grants a scope the client never requested and is not allowed, and an audience it is not registered for, and Hydra issues the token. Your consent app must grant only the intersection of `requested_scope` and what the user approved, and only `requested_access_token_audience`.

Hydra also does not act on the client's `skip_consent` flag; it only shows it to you in `client.skip_consent` ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]). The demo app honours it.

## The `prompt` and `max_age` parameters

OpenID Connect lets the client steer the authorization server ([OpenID Connect Core 1.0 §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest)). For `prompt=none` the specification says the server "MUST NOT display any authentication or consent user interface pages" and returns an error such as `login_required` if the user is not already authenticated. For `prompt=login` it "SHOULD prompt the End-User for reauthentication". Hydra implements these in `requestAuthentication` and `forwardConsentRequest`:

| Parameter | Hydra v26.2.0 behaviour |
|---|---|
| `prompt=login` | Ignores the remembered session; login request has `skip=false` |
| `prompt=consent` | Ignores remembered consent; consent request has `skip=false` |
| `prompt=none` | Returns `login_required` (no session) or `consent_required` (no remembered consent) to the client, without visiting your app |
| `prompt=registration` | Redirects to `urls.registration` (defaults to `urls.login`) instead of `urls.login` |
| `max_age=N` | If the remembered login is older than N seconds, treat it as absent (or `login_required` with `prompt=none`) |
| `id_token_hint` | If its `sub` does not match the remembered subject, `login_required` |

Allowed prompt values are `login`, `none`, `consent` and `registration` (`GetAllowedPrompts`, `fositex/config.go`); `select_account` is not supported.

## Hydra's cookies

| Cookie | Set when | Purpose |
|---|---|---|
| `ory_hydra_login_csrf_<N>` | Hydra redirects to the login app | Binds the login challenge to this browser |
| `ory_hydra_consent_csrf_<N>` | Hydra redirects to the consent app | Binds the consent challenge to this browser |
| `ory_hydra_session` | A login is accepted with `remember: true` | Points at the remembered login session; deleted when a later login has `remember: false` |

`<N>` is a 32-bit MurmurHash3 of the client ID (`CookieSuffix`, `client/client.go`), so flows for different clients do not overwrite each other's CSRF cookies. All three are `HttpOnly`; outside `--dev` they are always `Secure` and, with an `https` issuer, `SameSite=None` by default (`serve.cookies.same_site_mode`, [[03 - Cookies in Depth]]). Names get a `_dev` suffix in development mode.

When the browser returns with a verifier, Hydra decrypts it, reads the CSRF value inside, and compares it with the value in the matching cookie (`validateCSRFCookie`, `consent/csrf.go`). A verifier opened in a different browser fails, because that browser does not have the cookie.

## Seeing it: a login and consent app against Hydra v26.2.0

The app below is a complete login and consent provider: a hard-coded user table, a sign-in form, a consent form, skip handling, and calls to Hydra's admin API with the standard library (no Go SDK is published for v26.2.0, see [[01 - What Hydra Is]]). It serves TLS on `auth.example.com:21223` with the same self-signed certificate as Hydra's public listener on `auth.example.com:21221`.

`loginapp/main.go`:

```go
// Toy login and consent provider for Ory Hydra: stdlib only, talks to Hydra's admin API.
package main

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"html/template"
	"log"
	"net/http"
	"net/url"
	"os"
)

type user struct{ ID, Email, Name, Password string }

var users = map[string]user{
	"asha@example.com": {"user-7f3c2a", "asha@example.com", "Asha", "asha-demo-password"},
}

var admin = os.Getenv("HYDRA_ADMIN_URL")

func call(method, path, challengeParam, challenge string, body any, out any) int {
	u := admin + path + "?" + url.Values{challengeParam: {challenge}}.Encode()
	var rd *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, _ := http.NewRequest(method, u, rd)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	json.NewDecoder(resp.Body).Decode(out)
	log.Printf("  [login-app -> hydra admin] %s %s -> %d", method, path, resp.StatusCode)
	return resp.StatusCode
}

type loginRequest struct {
	Skip    bool   `json:"skip"`
	Subject string `json:"subject"`
	Client  struct {
		ClientID   string `json:"client_id"`
		ClientName string `json:"client_name"`
	} `json:"client"`
	RequestedScope []string `json:"requested_scope"`
}

type consentRequest struct {
	Skip    bool   `json:"skip"`
	Subject string `json:"subject"`
	Client  struct {
		ClientName  string `json:"client_name"`
		SkipConsent bool   `json:"skip_consent"`
	} `json:"client"`
	RequestedScope []string       `json:"requested_scope"`
	RequestedAud   []string       `json:"requested_access_token_audience"`
	Context        map[string]any `json:"context"`
}

type redirect struct {
	RedirectTo string `json:"redirect_to"`
	Error      string `json:"error"`
	ErrorDesc  string `json:"error_description"`
}

var loginForm = template.Must(template.New("l").Parse(`<h1>Sign in to {{.Client}}</h1>
<form method="post" action="/login"><input type="hidden" name="challenge" value="{{.Challenge}}">
<input name="email"> <input name="password" type="password"> <label><input type="checkbox" name="remember" value="1"> Remember me</label>
<button name="action" value="login">Sign in</button> <button name="action" value="deny">Cancel</button></form>{{if .Error}}<p>{{.Error}}</p>{{end}}`))

var consentForm = template.Must(template.New("c").Parse(`<h1>{{.Client}} wants access</h1>
<form method="post" action="/consent"><input type="hidden" name="challenge" value="{{.Challenge}}">
{{range .Scopes}}<label><input type="checkbox" name="scope" value="{{.}}" checked> {{.}}</label>{{end}}
<label><input type="checkbox" name="remember" value="1"> Do not ask again</label>
<button name="action" value="allow">Allow</button> <button name="action" value="deny">Deny</button></form>`))

func byID(id string) user {
	for _, u := range users {
		if u.ID == id {
			return u
		}
	}
	return user{}
}

func claims(u user, scopes []string) map[string]any {
	c := map[string]any{}
	for _, s := range scopes {
		switch s {
		case "email":
			c["email"], c["email_verified"] = u.Email, true
		case "profile":
			c["name"] = u.Name
		}
	}
	return c
}

func login(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		ch := r.URL.Query().Get("login_challenge")
		var lr loginRequest
		call("GET", "/admin/oauth2/auth/requests/login", "login_challenge", ch, nil, &lr)
		if lr.Skip {
			log.Printf("  [login-app] skip=true, subject=%s: Hydra already authenticated this browser, accepting without a form", lr.Subject)
			var rd redirect
			call("PUT", "/admin/oauth2/auth/requests/login/accept", "login_challenge", ch, map[string]any{"subject": lr.Subject}, &rd)
			http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
			return
		}
		log.Printf("  [login-app] skip=false: showing the sign-in form for client %q", lr.Client.ClientName)
		loginForm.Execute(w, map[string]string{"Client": lr.Client.ClientName, "Challenge": ch})
		return
	}
	r.ParseForm()
	ch := r.PostForm.Get("challenge")
	var rd redirect
	if r.PostForm.Get("action") == "deny" {
		call("PUT", "/admin/oauth2/auth/requests/login/reject", "login_challenge", ch,
			map[string]any{"error": "access_denied", "error_description": "The user cancelled the login."}, &rd)
		http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
		return
	}
	u, ok := users[r.PostForm.Get("email")]
	if !ok || subtle.ConstantTimeCompare([]byte(u.Password), []byte(r.PostForm.Get("password"))) != 1 {
		log.Printf("  [login-app] wrong email or password; Hydra is not told anything")
		w.WriteHeader(http.StatusUnauthorized)
		loginForm.Execute(w, map[string]string{"Challenge": ch, "Error": "Wrong email or password"})
		return
	}
	remember := r.PostForm.Get("remember") == "1"
	log.Printf("  [login-app] password ok for %s, accepting login (subject=%s, remember=%v)", u.Email, u.ID, remember)
	call("PUT", "/admin/oauth2/auth/requests/login/accept", "login_challenge", ch, map[string]any{
		"subject": u.ID, "remember": remember, "remember_for": 3600, "amr": []string{"pwd"}, "acr": "urn:example:pwd",
	}, &rd)
	http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
}

func consent(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		ch := r.URL.Query().Get("consent_challenge")
		var cr consentRequest
		call("GET", "/admin/oauth2/auth/requests/consent", "consent_challenge", ch, nil, &cr)
		if cr.Skip || cr.Client.SkipConsent {
			log.Printf("  [login-app] consent skip=%v client.skip_consent=%v: granting %v without asking", cr.Skip, cr.Client.SkipConsent, cr.RequestedScope)
			var rd redirect
			call("PUT", "/admin/oauth2/auth/requests/consent/accept", "consent_challenge", ch, map[string]any{
				"grant_scope": cr.RequestedScope, "grant_access_token_audience": cr.RequestedAud,
				"session": map[string]any{"id_token": claims(byID(cr.Subject), cr.RequestedScope)},
			}, &rd)
			http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
			return
		}
		log.Printf("  [login-app] consent skip=false: asking %s about %v", cr.Subject, cr.RequestedScope)
		consentForm.Execute(w, map[string]any{"Client": cr.Client.ClientName, "Challenge": ch, "Scopes": cr.RequestedScope})
		return
	}
	r.ParseForm()
	ch := r.PostForm.Get("challenge")
	var rd redirect
	if r.PostForm.Get("action") == "deny" {
		call("PUT", "/admin/oauth2/auth/requests/consent/reject", "consent_challenge", ch,
			map[string]any{"error": "access_denied", "error_description": "The user denied the request."}, &rd)
		http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
		return
	}
	var cr consentRequest
	call("GET", "/admin/oauth2/auth/requests/consent", "consent_challenge", ch, nil, &cr)
	granted := r.PostForm["scope"]
	log.Printf("  [login-app] user allowed %v (remember=%v)", granted, r.PostForm.Get("remember") == "1")
	call("PUT", "/admin/oauth2/auth/requests/consent/accept", "consent_challenge", ch, map[string]any{
		"grant_scope": granted, "grant_access_token_audience": cr.RequestedAud,
		"remember": r.PostForm.Get("remember") == "1", "remember_for": 0,
		"session": map[string]any{"id_token": claims(byID(cr.Subject), granted)},
	}, &rd)
	http.Redirect(w, r, rd.RedirectTo, http.StatusFound)
}

func main() {
	log.SetFlags(0)
	http.HandleFunc("/login", login)
	http.HandleFunc("/consent", consent)
	addr := os.Getenv("LISTEN")
	fmt.Fprintln(os.Stderr, "login app on", addr)
	log.Fatal(http.ListenAndServeTLS(addr, "tls.crt", "tls.key", nil))
}
```

> [!warning] Toy code
> The user table and password are hard-coded, the password is compared in constant time but not hashed, and the forms have no CSRF token of their own. Hydra's CSRF cookies protect the return to Hydra; they do not protect your form ([[06 - CSRF]]). A real app uses a password hash, rate limiting, and a CSRF token on both forms, or delegates the whole thing to Kratos ([[09 - Hydra and Kratos Together]]).

The driver, `run.sh`, plays the browser with curl and a cookie jar per person. Its `walk` function follows redirects, submits Asha's credentials when it sees the sign-in form and ticks every scope when it sees the consent form; `hop` prints one line per HTTP request with `trace.py` (in the demo folder), followed by the login app's log lines for that request. Challenges, verifiers and codes are shown only by length. The scenario part of the script:

```bash
C=$(curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d "{\"client_name\":\"Reports\",\"redirect_uris\":[\"$CB\"],
  \"grant_types\":[\"authorization_code\",\"refresh_token\"],\"response_types\":[\"code\"],\"scope\":\"openid email profile offline_access\"}")
ID=$(echo "$C" | j 'd["client_id"]'); SECRET=$(echo "$C" | j 'd["client_secret"]')
AUTH="$PUB/oauth2/auth?client_id=$ID&response_type=code&scope=openid+email+profile&state=state-$RANDOM$RANDOM&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback"

echo "== A. Asha's first sign-in (remember me ticked, 'do not ask again' ticked)"
REMEMBER=1 walk asha.jar "$AUTH"; exchange
echo
echo "== B. Same browser, second authorization: Hydra reports skip=true for login and consent"
walk asha.jar "$AUTH"; exchange
echo
echo "== C. What Hydra remembers about Asha (admin API), and revoking it"
curl -s "$ADM/admin/oauth2/auth/sessions/consent?subject=user-7f3c2a" | python3 -c '
import sys,json
for s in json.load(sys.stdin):
    print("  consent session: client=%s granted=%s remember=%s remember_for=%s" % (s["consent_request"]["client"]["client_name"], s["grant_scope"], s["remember"], s["remember_for"]))'
printf '  DELETE /admin/oauth2/auth/sessions/consent?subject=user-7f3c2a&client=<id> -> HTTP %s\n' "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$ADM/admin/oauth2/auth/sessions/consent?subject=user-7f3c2a&client=$ID")"
REMEMBER=1 walk asha.jar "$AUTH" > walk.out; grep -E 'GET  login-app|skip' walk.out
printf '  DELETE /admin/oauth2/auth/sessions/login?subject=user-7f3c2a -> HTTP %s\n' "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$ADM/admin/oauth2/auth/sessions/login?subject=user-7f3c2a")"
REMEMBER=1 walk asha.jar "$AUTH" > walk.out; grep -E 'GET  login-app|skip' walk.out
echo
echo "== D. Same browser with prompt=login, and this time Asha does not tick 'remember me'"
walk asha.jar "$AUTH&prompt=login"
echo "  next authorization in the same browser:"
walk asha.jar "$AUTH" > walk.out; grep -E 'GET  login-app /login|skip=' walk.out
echo
echo "== E. A fresh browser with prompt=none: no session, so Hydra answers the client directly"
walk fresh.jar "$AUTH&prompt=none"
echo
echo "== F. prompt=consent and Asha clicks Deny"
CONSENT=deny walk asha.jar "$AUTH&prompt=consent" | tail -n 3
echo
echo "== G. Login CSRF: Mallory signs in in her own browser, stops before Hydra, and sends the login_verifier link to Asha"
hop mallory.jar GET "$AUTH" >/dev/null
LC=$(qp "$(cat next.txt)" login_challenge)
VERIFIER_URL=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/login/accept?login_challenge=$LC" -d '{"subject":"mallory"}' | j 'd["redirect_to"]')
echo "  Asha's browser opens the link:"
hop fresh.jar GET "$VERIFIER_URL"
echo "  error_description: $(qp "$(cat next.txt)" error_description)"
echo "  The same link in Mallory's own browser, twice:"
hop mallory.jar GET "$VERIFIER_URL"
hop mallory.jar GET "$VERIFIER_URL"
CC=$(qp "$(cat next.txt)" consent_challenge)
CV_URL=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/consent/accept?consent_challenge=$CC" -d '{"grant_scope":["openid"]}' | j 'd["redirect_to"]')
echo "  The consent_verifier link, twice in Mallory's browser:"
hop mallory.jar GET "$CV_URL"
hop mallory.jar GET "$CV_URL"
echo "  error_description: $(qp "$(cat next.txt)" error_description)"
echo
echo "== H. A buggy consent app grants scopes the client never requested and is not registered for"
hop fresh.jar GET "$AUTH" >/dev/null
LC=$(qp "$(cat next.txt)" login_challenge)
R=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/login/accept?login_challenge=$LC" -d '{"subject":"user-7f3c2a"}' | j 'd["redirect_to"]')
hop fresh.jar GET "$R" >/dev/null
CC=$(qp "$(cat next.txt)" consent_challenge)
R=$(curl -s -X PUT "$ADM/admin/oauth2/auth/requests/consent/accept?consent_challenge=$CC" -d '{"grant_scope":["openid","admin"],"grant_access_token_audience":["https://billing.example.com"]}' | j 'd["redirect_to"]')
hop fresh.jar GET "$R"
LAST=$(cat next.txt)
if [ "$(qp "$LAST" code)" ]; then
  T=$(B -u "$ID:$SECRET" -d grant_type=authorization_code --data-urlencode "code=$(qp "$LAST" code)" -d redirect_uri=$CB $PUB/oauth2/token)
  echo "  token response scope: $(echo "$T" | j 'd.get("scope", d)')"
  echo "  introspection: $(curl -s -d "token=$(echo "$T" | j 'd["access_token"]')" $ADM/admin/oauth2/introspect | j '{k:d[k] for k in ("scope","aud")}')"
fi

kill $HPID $APID; wait $HPID $APID 2>/dev/null
rm -f asha.jar mallory.jar fresh.jar hdr.txt body.html next.txt challenge.txt walk.out
```

`hydra.yml` is the production-mode configuration from [[01 - What Hydra Is]] with ports `21221`/`21222`, `dsn: memory`, `urls.login: https://auth.example.com:21223/login` and `urls.consent: https://auth.example.com:21223/consent`.

Output (Hydra v26.2.0 built from source, Go 1.27.4, curl 8.14.1, captured 2026-11-29; two consecutive runs produced the same lines apart from the random `state`, the cookie suffix (it hashes the random client ID), challenge and verifier lengths, token prefixes, `auth_time` and `sid`):

```text
== A. Asha's first sign-in (remember me ticked, 'do not ask again' ticked)
  GET  hydra /oauth2/auth?state=state-286723758 -> 302 Location: login-app /login?login_challenge=<1112 chars>  Set-Cookie: ory_hydra_login_csrf_2259501456
  GET  login-app /login?login_challenge=<1112 chars> -> 200 [sign-in form]
  [login-app -> hydra admin] GET /admin/oauth2/auth/requests/login -> 200
  [login-app] skip=false: showing the sign-in form for client "Reports"
  POST login-app /login -> 302 Location: hydra /oauth2/auth?login_verifier=<1164 chars>&state=state-286723758
  [login-app] password ok for asha@example.com, accepting login (subject=user-7f3c2a, remember=true)
  [login-app -> hydra admin] PUT /admin/oauth2/auth/requests/login/accept -> 200
  GET  hydra /oauth2/auth?login_verifier=<1164 chars>&state=state-286723758 -> 302 Location: login-app /consent?consent_challenge=<1232 chars>  Set-Cookie: ory_hydra_session, ory_hydra_consent_csrf_2259501456
  GET  login-app /consent?consent_challenge=<1232 chars> -> 200 [consent form: openid email profile]
  [login-app -> hydra admin] GET /admin/oauth2/auth/requests/consent -> 200
  [login-app] consent skip=false: asking user-7f3c2a about [openid email profile]
  POST login-app /consent -> 302 Location: hydra /oauth2/auth?consent_verifier=<1300 chars>&state=state-286723758
  [login-app -> hydra admin] GET /admin/oauth2/auth/requests/consent -> 200
  [login-app] user allowed [openid email profile] (remember=true)
  [login-app -> hydra admin] PUT /admin/oauth2/auth/requests/consent/accept -> 200
  GET  hydra /oauth2/auth?consent_verifier=<1300 chars>&state=state-286723758 -> 303 Location: app /callback?code=<94 chars>&state=state-286723758
  token response: scope='openid email profile', access_token=ory_at_rg1..., refresh_token=no
  ID token: {"sub": "user-7f3c2a", "email": "asha@example.com", "email_verified": true, "amr": ["pwd"], "acr": "urn:example:pwd", "auth_time": 1795923315, "sid": "34d78b25-1e3b-4df2-9ede-a61f8376f5cd"}

== B. Same browser, second authorization: Hydra reports skip=true for login and consent
  GET  hydra /oauth2/auth?state=state-286723758 -> 302 Location: login-app /login?login_challenge=<1132 chars>  Set-Cookie: ory_hydra_login_csrf_2259501456
  GET  login-app /login?login_challenge=<1132 chars> -> 302 Location: hydra /oauth2/auth?login_verifier=<1136 chars>&state=state-286723758
  [login-app -> hydra admin] GET /admin/oauth2/auth/requests/login -> 200
  [login-app] skip=true, subject=user-7f3c2a: Hydra already authenticated this browser, accepting without a form
  [login-app -> hydra admin] PUT /admin/oauth2/auth/requests/login/accept -> 200
  GET  hydra /oauth2/auth?login_verifier=<1136 chars>&state=state-286723758 -> 302 Location: login-app /consent?consent_challenge=<1216 chars>  Set-Cookie: ory_hydra_consent_csrf_2259501456
  GET  login-app /consent?consent_challenge=<1216 chars> -> 302 Location: hydra /oauth2/auth?consent_verifier=<1272 chars>&state=state-286723758
  [login-app -> hydra admin] GET /admin/oauth2/auth/requests/consent -> 200
  [login-app] consent skip=true client.skip_consent=false: granting [openid email profile] without asking
  [login-app -> hydra admin] PUT /admin/oauth2/auth/requests/consent/accept -> 200
  GET  hydra /oauth2/auth?consent_verifier=<1272 chars>&state=state-286723758 -> 303 Location: app /callback?code=<94 chars>&state=state-286723758
  token response: scope='openid email profile', access_token=ory_at_Sz4..., refresh_token=no
  ID token: {"sub": "user-7f3c2a", "email": "asha@example.com", "email_verified": true, "auth_time": 1795923315, "sid": "34d78b25-1e3b-4df2-9ede-a61f8376f5cd"}

== C. What Hydra remembers about Asha (admin API), and revoking it
  consent session: client=Reports granted=['openid', 'email', 'profile'] remember=True remember_for=0
  DELETE /admin/oauth2/auth/sessions/consent?subject=user-7f3c2a&client=<id> -> HTTP 204
  GET  login-app /login?login_challenge=<1136 chars> -> 302 Location: hydra /oauth2/auth?login_verifier=<1140 chars>&state=state-286723758
  [login-app] skip=true, subject=user-7f3c2a: Hydra already authenticated this browser, accepting without a form
  GET  login-app /consent?consent_challenge=<1208 chars> -> 200 [consent form: openid email profile]
  [login-app] consent skip=false: asking user-7f3c2a about [openid email profile]
  DELETE /admin/oauth2/auth/sessions/login?subject=user-7f3c2a -> HTTP 204
  GET  login-app /login?login_challenge=<1104 chars> -> 200 [sign-in form]
  [login-app] skip=false: showing the sign-in form for client "Reports"
  GET  login-app /consent?consent_challenge=<1240 chars> -> 302 Location: hydra /oauth2/auth?consent_verifier=<1300 chars>&state=state-286723758
  [login-app] consent skip=true client.skip_consent=false: granting [openid email profile] without asking

== D. Same browser with prompt=login, and this time Asha does not tick 'remember me'
  GET  hydra /oauth2/auth?state=state-286723758&prompt=login -> 302 Location: login-app /login?login_challenge=<1124 chars>  Set-Cookie: ory_hydra_login_csrf_2259501456
  GET  login-app /login?login_challenge=<1124 chars> -> 200 [sign-in form]
  [login-app -> hydra admin] GET /admin/oauth2/auth/requests/login -> 200
  [login-app] skip=false: showing the sign-in form for client "Reports"
  POST login-app /login -> 302 Location: hydra /oauth2/auth?login_verifier=<1172 chars>&prompt=login&state=state-286723758
  [login-app] password ok for asha@example.com, accepting login (subject=user-7f3c2a, remember=false)
  [login-app -> hydra admin] PUT /admin/oauth2/auth/requests/login/accept -> 200
  GET  hydra /oauth2/auth?login_verifier=<1172 chars>&prompt=login&state=state-286723758 -> 302 Location: login-app /consent?consent_challenge=<1252 chars>  Set-Cookie: ory_hydra_session(deleted), ory_hydra_consent_csrf_2259501456
  GET  login-app /consent?consent_challenge=<1252 chars> -> 302 Location: hydra /oauth2/auth?consent_verifier=<1316 chars>&prompt=login&state=state-286723758
  [login-app -> hydra admin] GET /admin/oauth2/auth/requests/consent -> 200
  [login-app] consent skip=true client.skip_consent=false: granting [openid email profile] without asking
  [login-app -> hydra admin] PUT /admin/oauth2/auth/requests/consent/accept -> 200
  GET  hydra /oauth2/auth?consent_verifier=<1316 chars>&prompt=login&state=state-286723758 -> 303 Location: app /callback?code=<94 chars>&state=state-286723758
  next authorization in the same browser:
  GET  login-app /login?login_challenge=<1112 chars> -> 200 [sign-in form]
  [login-app] skip=false: showing the sign-in form for client "Reports"
  [login-app] consent skip=true client.skip_consent=false: granting [openid email profile] without asking

== E. A fresh browser with prompt=none: no session, so Hydra answers the client directly
  GET  hydra /oauth2/auth?state=state-286723758&prompt=none -> 303 Location: app /callback?error=login_required&state=state-286723758

== F. prompt=consent and Asha clicks Deny
  POST login-app /consent -> 302 Location: hydra /oauth2/auth?consent_verifier=<1356 chars>&prompt=consent&state=state-286723758
  [login-app -> hydra admin] PUT /admin/oauth2/auth/requests/consent/reject -> 200
  GET  hydra /oauth2/auth?consent_verifier=<1356 chars>&prompt=consent&state=state-286723758 -> 303 Location: app /callback?error=access_denied&state=state-286723758

== G. Login CSRF: Mallory signs in in her own browser, stops before Hydra, and sends the login_verifier link to Asha
  Asha's browser opens the link:
  GET  hydra /oauth2/auth?login_verifier=<1124 chars>&state=state-286723758 -> 303 Location: app /callback?error=request_forbidden&state=state-286723758
  error_description: The request is not allowed. No CSRF value available in the session cookie.
  The same link in Mallory's own browser, twice:
  GET  hydra /oauth2/auth?login_verifier=<1124 chars>&state=state-286723758 -> 302 Location: login-app /consent?consent_challenge=<1192 chars>  Set-Cookie: ory_hydra_session(deleted), ory_hydra_consent_csrf_2259501456
  GET  hydra /oauth2/auth?login_verifier=<1124 chars>&state=state-286723758 -> 302 Location: login-app /consent?consent_challenge=<1192 chars>  Set-Cookie: ory_hydra_session(deleted), ory_hydra_consent_csrf_2259501456
  The consent_verifier link, twice in Mallory's browser:
  GET  hydra /oauth2/auth?consent_verifier=<1216 chars>&state=state-286723758 -> 303 Location: app /callback?code=<94 chars>&state=state-286723758
  GET  hydra /oauth2/auth?consent_verifier=<1216 chars>&state=state-286723758 -> 303 Location: app /callback?error=access_denied&state=state-286723758
  error_description: The resource owner or authorization server denied the request. The consent verifier has already been used.

== H. A buggy consent app grants scopes the client never requested and is not registered for
  GET  hydra /oauth2/auth?consent_verifier=<1252 chars>&state=state-286723758 -> 303 Location: app /callback?code=<94 chars>&state=state-286723758
  token response scope: openid admin
  introspection: {'scope': 'openid admin', 'aud': ['https://billing.example.com']}
```

### Reading the output

- **A, the full handshake.** Seven browser requests. Hydra set the login CSRF cookie with its first redirect, the session cookie and consent CSRF cookie when the login verifier came back, and answered the consent verifier with a `303` carrying the code. The login app made two admin calls per step. The ID token carries exactly what the app reported: `sub`, `amr`, `acr` from the login accept; `email` and `email_verified` from the consent accept; `auth_time` from when the login was accepted; `sid` from Hydra's login session. No refresh token, because `offline_access` was not requested.
- **B, both steps skipped.** The login request said `skip=true` with the remembered subject, the app accepted without a form, and consent was skipped because Asha had ticked "do not ask again" for the same scopes. Five requests and no user interaction: this is single sign-on from Hydra's side. The ID token kept the original `auth_time` but lost `amr` and `acr`, because the app accepted the skipped login with only `subject`.
- **C, revocation.** The admin API listed one remembered consent with `remember_for=0` (no expiry). Deleting it brought the consent form back while login stayed skipped. Deleting the subject's login sessions brought the sign-in form back. The second walk ended with consent skipped again, because the first walk had re-remembered it.
- **D, `prompt=login` and not remembering.** The form was shown despite the session. Asha did not tick "remember me", so when the verifier came back Hydra deleted `ory_hydra_session` (`Set-Cookie: ory_hydra_session(deleted)`) and the login session behind it. The next authorization in the same browser needed the form again. Not remembering on one login forgets the previous one too.
- **E, `prompt=none` without a session.** Hydra answered the client directly with `error=login_required` and never involved the login app, as OIDC requires.
- **F, deny.** The consent app called `reject`, and the client received `error=access_denied` with its own `state`.
- **G, login CSRF.** Mallory produced a valid login verifier for her own account and sent it to Asha. In Asha's browser Hydra refused with `request_forbidden`, "No CSRF value available in the session cookie", and sent that error to the client, so Asha could not be logged into the client as Mallory. In Mallory's own browser the same login verifier worked twice: v26.2.0 flows are stateless: `DecodeAndInvalidateLoginVerifier` (`flow/flow_encoding.go`) marks only the decoded copy as used, and the login session is stored with an upsert (`ConfirmLoginSession` in `persistence/sql/persister_consent.go`), so a login verifier can be replayed in the browser that holds the CSRF cookie until the challenge expires. The consent verifier is single-use: its second use failed with "The consent verifier has already been used", because storing the consent session violates a unique key. The consent verifier is what leads to a code, so a replayed login verifier cannot produce a second code without a fresh consent.
- **H, the trust boundary.** The consent call granted `admin`, which the client neither requested nor is registered for, and an audience the client is not registered for. Hydra issued a token with `scope: openid admin` and `aud: ["https://billing.example.com"]`.

> [!info] Standard versus implementation
> OIDC requires that the authorization server authenticates the user and obtains consent, and defines `prompt`, `max_age`, `acr`, `amr` and `auth_time`. The challenge and verifier exchange, the admin API, the `skip` flags and the CSRF cookies are Hydra's own design. Another OpenID Provider can be fully compliant with entirely different internals.

## How it looks in Ory

- **Endpoints** (`consent/handler.go`): `GET`, `PUT .../accept`, `PUT .../reject` under `/admin/oauth2/auth/requests/login` and `/admin/oauth2/auth/requests/consent`; `GET` and `DELETE /admin/oauth2/auth/sessions/consent?subject=…[&client=…]`; `DELETE /admin/oauth2/auth/sessions/login?subject=…` (or `?sid=…`).
- **Kratos as the login app.** Kratos can serve as Hydra's login provider when `oauth2_provider.url` points at Hydra's admin API ([[09 - Hydra and Kratos Together]], [[Lab 09 - Kratos as Hydra's Login and Consent Provider]]). Consent still needs an app, or `skip_consent` handled by Kratos's consent UI.
- **Ory's reference login and consent app** exists in Ory's repositories as a Node example; this book uses its own Go code and Kratos instead.
- **Timeouts.** A challenge older than `ttl.login_consent_request` (`30m`) fails with "The login request has expired, please try again" (`decodeFlow`). Users who leave a login page open over lunch see this.

## In the homelab

The capstone uses Kratos as the login app and a small consent handler that auto-accepts for first-party clients marked `skip_consent` (Grafana) and shows a real consent screen for anything else. Two rules from this chapter carry over directly: the consent handler grants only requested scopes, and it re-sends `acr` and `amr` on skipped logins so Grafana's ID token stays consistent. Nothing has been deployed for this chapter.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `request_forbidden`: "No CSRF value available in the session cookie" | The verifier was opened in another browser or profile, cookies were blocked, or the login app is on a different site and `SameSite` stopped the cookie ([[09 - Third-Party Cookies and Browser Privacy Changes]]) |
| "The login request has expired, please try again" | Challenge older than `ttl.login_consent_request` |
| `410 Gone` from the login request endpoint | The challenge was already used; follow `redirect_to` |
| Users must log in every time despite "remember me" | The app sends `remember: false` on skipped logins (Hydra forces true, so check the non-skip path), or a later login without remember deleted the session (scenario D) |
| ID tokens from SSO logins lack `amr` | The app accepts skipped logins with only `subject` |
| Consent screen every time for a native app | Public client whose redirect URI is neither `https` nor `http` on `localhost` or a loopback IP (for example a custom scheme): Hydra never skips its consent |
| Tokens carry scopes nobody approved | Consent app grants more than `requested_scope` (scenario H) |

## Debugging

- **Fetch the request behind a challenge** with `GET /admin/oauth2/auth/requests/login?login_challenge=…`; it shows `skip`, `subject` and the client without changing anything.
- **Inspect cookies in DevTools** (Application, Cookies) on the Hydra origin: the CSRF cookie name ends with the client's hash; if it is missing when the verifier arrives, the CSRF error follows.
- **Trace the hops** like `trace.py`: method, path, status, `Location`, `Set-Cookie` names. Most login loops are visible as a repeating pair of lines.
- **List consent sessions** for a subject to explain unexpected skips; delete them to force consent.

## When to use which login and consent setup

| Situation | Choice |
|---|---|
| You already run Kratos | Kratos as login provider, small consent handler ([[09 - Hydra and Kratos Together]]) |
| Existing user database, no Kratos | Your own login and consent app, like the demo, with CSRF and rate limiting |
| Only first-party clients | Consent auto-accept based on `client.skip_consent`, granting requested scopes only |
| Third-party clients | A real consent screen showing client name, logo, policy URI and each scope; remember per client |
| Step-up for sensitive clients | Check `oidc_context.acr_values` and `max_age`, re-authenticate, report the achieved `acr` and `amr` |

## Key takeaways

- Hydra redirects to your login and consent app with encrypted challenges, learns the outcome over the admin API, and resumes when the browser returns with verifiers.
- Per-client CSRF cookies bind each challenge to the browser that started it; a verifier opened elsewhere fails.
- `skip` tells your app that Hydra already authenticated the browser or already has consent. Accept skipped logins with the same subject, and re-send `acr` and `amr`.
- `remember: false` on a login deletes the existing remembered session; `remember_for: 0` means the configured maximum, not a browser session.
- Hydra signs whatever subject, scopes, audiences and claims the admin caller supplies. Your consent app is the policy.
- Login verifiers can be replayed in the same browser until the challenge expires; consent verifiers are single-use.

## Common misconceptions

- **"Hydra checks that granted scopes were requested."** It does not (scenario H).
- **"The `login_challenge` is a CSRF token for my login form."** It identifies the flow. Your form needs its own CSRF protection.
- **"`skip=true` means I can ignore the request."** You must still call accept, with the same subject.
- **"Unticking 'remember me' only affects this login."** It also deletes the previous remembered session.
- **"`skip_consent` on the client makes Hydra skip consent."** Your consent app has to read it.

## Self-check questions

1. What does a `login_challenge` contain, and why can the browser not forge one?
2. In scenario G, why did Mallory's verifier fail in Asha's browser but work in her own?
3. Why did the ID token in scenario B have no `amr`, and how do you fix it?
4. What happens when the login app accepts a skipped login with a different subject than the one Hydra remembered?
5. Under which conditions does Hydra refuse to skip consent for a client even though the user remembered it?
6. Name two checks your consent app must perform that Hydra does not.

> [!success]- Answers
> 1. The whole flow state (client, requested scopes, CSRF value, timestamps), compressed and encrypted with XChaCha20-Poly1305 under a key from `secrets.system`, with its purpose as additional data. Without the key the browser can neither read nor produce a valid ciphertext.
> 2. Hydra compares the CSRF value inside the verifier with the `ory_hydra_login_csrf_<N>` cookie. Only Mallory's browser had the cookie set when her flow started.
> 3. Hydra does not store `acr`/`amr` with the remembered login session, and the app's skip path sent only `subject`. Store the methods yourself (for example in the login `context` or your session) and send `acr` and `amr` on every accept.
> 4. Hydra returns a `redirect_to` that repeats the original authorization request with `prompt=login`, forcing a fresh login.
> 5. For public clients whose redirect URI is neither `https` nor `http` on a `localhost` name or loopback IP, for device-flow requests from public clients, when `prompt=consent` is sent, and when the requested scopes are not covered by the remembered grant.
> 6. Grant only scopes that were requested and that the user approved; grant only requested audiences; honour `client.skip_consent` deliberately; and decide which claims to release for which scopes.

## Exercises

1. Add `max_age=5` to the authorization URL, wait six seconds after scenario A, and run scenario B again. What does the login request look like?
2. Change the login app to accept with `acr` and `amr` on the skip path too, rerun, and confirm scenario B's ID token now has them.
3. Make the consent handler grant `intersect(requested_scope, form scopes)` and rerun scenario H through the app instead of the admin API.
4. Start a flow, wait 31 minutes (or set `ttl.login_consent_request: 1m`), then submit the form. Record the exact error and where it is shown.

## What changed in your mental model?

Before: an authorization server logs users in, and "SSO" is its built-in session. After: Hydra splits the job. It owns the protocol, the remembered session pointer and the per-browser binding; your app owns authentication, consent and every claim. The browser is only a courier for encrypted state, and the admin API is where trust is actually decided.

## Can you explain this to a teammate?

A teammate wants to "just auto-accept everything in the consent handler to save time". In two minutes, using scenario H, explain what Hydra checks, what it does not, and what the minimum safe auto-accept looks like (first-party clients only, requested scopes only, claims chosen per scope).

## Red-team this design

> The login app reads `login_challenge` from the URL, shows a form, and on POST calls accept with `subject` set to the email the user typed and `remember: true, remember_for: 0`. It handles `skip=true` by showing the form anyway "to be safe". The consent handler accepts every request with `grant_scope` copied from the client's registered scope list and `grant_access_token_audience` copied from the client's audience list, plus all profile claims in the ID token. The login form has no CSRF token because "Hydra has CSRF protection".

What can go wrong?

> [!success]- Discussion
> - **Email as subject:** emails change and get reused; the `sub` must be a stable opaque ID.
> - **`remember_for: 0`:** the cookie lives for `ttl.authentication_session` (30 days by default) on every device, including shared ones. Choose a lifetime and respect an unticked "remember me".
> - **Showing the form on `skip=true`:** if the user signs in as someone else, Hydra redirects with `prompt=login`, and users get confusing loops; follow the skip contract and use `prompt=login` from the client when re-authentication is wanted.
> - **Granting registered scopes instead of requested ones:** every token gets the client's maximum privilege, defeating least privilege and incremental consent. Grant only requested scopes.
> - **All profile claims always:** releases data the client did not ask for; map claims to granted scopes.
> - **No CSRF token on the login form:** Mallory can make Asha's browser submit Mallory's credentials to the login app, logging Asha into Mallory's account at the login app layer; Hydra's cookie only covers the hop back to Hydra.

## Common interview and system-design question

*"How would you add a consent screen and SSO to an OAuth server that delegates login?"* A strong answer walks the challenge and verifier exchange, explains how the server binds a flow to a browser (encrypted state plus CSRF cookie), how remembered login and remembered consent create SSO and how `prompt` and `max_age` override them, and where trust sits (the admin API, network-isolated). It treats the consent handler as a policy engine: requested scopes only, per-scope claims, first-party auto-consent by explicit flag, revocation through consent-session deletion. Strong candidates mention step-up through `acr_values` and re-reporting `amr` on SSO logins.

## What to build next

Do exercises 2 and 3 so the demo app becomes a reasonable starting point, then read [[04 - Authorization Code with PKCE in Hydra]], which puts a real native client in front of this flow.

**Next:** [[04 - Authorization Code with PKCE in Hydra]]
