#iam-ory #ory-stack #kratos

# Sessions, cookies and tokens in Kratos

> [!abstract] What you will learn
> - What a Kratos session is (a database row with an expiry, an assurance level, authentication methods and device records) and the two ways a client carries it: the `ory_kratos_session` cookie and the `ory_st_…` session token.
> - How `GET /sessions/whoami` works, which headers it accepts, and what it returns, including the `required_aal` check.
> - How lifespan, `earliest_possible_extend` and the admin extend endpoint interact, and why Kratos has no idle timeout.
> - Every way to end a session: logout, "sign out everywhere else", admin revocation, disabling the identity, and plain expiry, all captured from Kratos v26.2.0.
> - What the device list records, where its IP address and location come from, and why you must not trust them as they are.
> - The configuration choices (persistent cookies, cookie domain, lifespan) that decide how a Kratos session behaves in a browser.

## The problem

Authentication happens once; the session carries its result into every later request ([[04 - Sessions in Depth]]). Getting the session wrong undoes everything a careful login achieved: a cookie readable by JavaScript, a token that never expires, a "log out of all devices" button that leaves the phone logged in, an admin who disables an account while its sessions keep working. Kratos gives you a session system with sensible defaults. This chapter shows exactly what those defaults are, what each lever does, and which parts remain your job.

## The mental model

A Kratos session is server-side state. The client holds only a reference to it.

```mermaid
flowchart LR
    subgraph Clients
        B["Browser: ory_kratos_session cookie (encrypted, contains the token)"]
        N["Native app: ory_st_ session token"]
    end
    subgraph Kratos
        W["GET /sessions/whoami"]
        S[("sessions row: id, token, active, expires_at, authenticated_at, aal, methods, plus session_devices rows")]
    end
    B -->|"Cookie header"| W
    N -->|"X-Session-Token or Authorization: Bearer"| W
    W --> S
    BE["Your backend"] -->|"forwards the client's cookie or token"| W
```

The session row (`Session` in `session/session.go`) holds:

| Field | Meaning |
|---|---|
| `id` | The session's UUID, used by admin APIs and the session list; not a credential |
| `token` | The credential: `ory_st_` plus 32 random alphanumeric characters (`NewInactiveSession`), stored verbatim |
| `logout_token` | `ory_lo_` plus 32 characters, used in browser logout URLs |
| `active` | False once revoked |
| `expires_at` | Set to authentication time plus `session.lifespan` (`ActivateSession` in `session/manager_http.go`) |
| `authenticated_at`, `issued_at` | When the last factor was completed, and when the session was issued |
| `authenticator_assurance_level`, `authentication_methods` | The authentication assurance level, `aal1` or `aal2`, and which methods were used when ([[08 - MFA, Passkeys and Step-Up in Kratos]]) |
| `devices` | One record per login: IP address, user agent, location |

A session counts as active only if `active` is true, `expires_at` is in the future, **and** the identity's state is `active` (`Session.IsActive`). That last condition matters: the identity struct's own comment says its state "has currently no effect", but the session check uses it, as the demo shows.

## Cookie or token

**Browsers get a cookie.** After a browser flow, Kratos sets `ory_kratos_session` (name configurable with `session.cookie.name`). Its value is not the session token: it is a gorilla `securecookie` (a Go library's signed and encrypted cookie format) whose encrypted payload contains `session_token`, `expires_at` and a random `nonce` (`IssueCookie` in `session/manager_http.go`), keyed from `secrets.cookie`. Its attributes come from configuration: `HttpOnly` always, `SameSite` from `session.cookie.same_site` or `cookies.same_site` (default `Lax`), `Secure` unless Kratos runs with `--dev`, `Path` and `Domain` from `session.cookie.*` or `cookies.*`. With `session.cookie.persistent: true` (the default) the cookie carries a `Max-Age` equal to the session's remaining lifetime, so it survives a browser restart; with `false` it is a browser-session cookie. The schema notes that persistence "affects the Ory OAuth2 and OpenID Provider's remember feature as well".

**Native apps get a token.** Native flows return `session_token` in the response body. The client sends it as `X-Session-Token: ory_st_…` or `Authorization: Bearer ory_st_…` (`extractToken` checks the header first, then the cookie, then the bearer token). The token is a bearer credential: whoever holds it is Asha until it expires or is revoked. Store it in the platform's secure storage ([[14 - Threat Model - Token Storage in Browsers and Mobile]]).

> [!warning] A Kratos session token is not an OAuth access token
> It is opaque, it can only be checked by asking Kratos, and it grants full access to Asha's Kratos account (her sessions, her settings flow). Do not hand it to third-party APIs or accept it as an OAuth token. For APIs, use Hydra-issued access tokens ([[10 - Tokens vs Sessions]]); for edge checks, Oathkeeper can exchange it for a short-lived JWT, a signed JSON Web Token ([[01 - The Ory Ecosystem Map]]).

## `whoami`

`GET /sessions/whoami` (it answers every method except `DELETE`) is the one call your backend needs. It authenticates the request by, in the words of its handler comment, "the `Cookie` HTTP header ... containing an Ory Kratos Session Cookie", "the `Authorization: bearer <ory-session-token>` HTTP header" or "the `X-Session-Token` HTTP header" (`session/handler.go`). It returns the session with the identity (credentials removed), sets `X-Kratos-Authenticated-Identity-Id`, and without a valid session answers 401 with the reason "No valid session credentials found in the request." and no error `id` (`ErrNoSessionFound` in `session/error.go`; block 2 of the demo shows it). If `session.whoami.required_aal` is `highest_available` (the default) and the identity has a second factor the session has not used, it answers 403 `session_aal2_required`. With `tokenize_as=<template>` it also returns the session as a JWT signed with a configured key (`session.whoami.tokenizer.templates`, default TTL `1m`); this chapter does not demonstrate it.

When the request carried a cookie and the session now expires later than the cookie does (for example after an extension), `whoami` re-issues the cookie with the new lifetime (`RefreshCookie`).

## Lifespan and extension

| Setting | Default (v26.2.0 schema) | Effect |
|---|---|---|
| `session.lifespan` | `24h` | `expires_at` = authentication time + lifespan. A refresh login (`?refresh=true`) re-authenticates and moves `expires_at` again |
| `session.earliest_possible_extend` | unset, which means equal to the lifespan (`SessionRefreshMinTimeLeft` in `driver/config/config.go`) | An extension is applied only when less than this much time is left; otherwise it is a no-op. The schema says "We highly recommend setting this value" to avoid excessive database writes |
| `session.cookie.persistent` | `true` | Persistent cookie with `Max-Age` |
| `selfservice.flows.settings.privileged_session_max_age` | `1h` | How recently the user must have authenticated to change credentials in settings |

There is no idle timeout. `whoami` does not slide the expiry. The only ways to extend a session are a new (refresh) login and the admin endpoint `PATCH /admin/sessions/{id}/extend`, which your backend calls when it decides activity justifies it. NIST SP 800-63B-4 (the US guideline for authentication) recommends both reauthentication limits and inactivity timeouts per assurance level ([[05 - Session Lifetimes, Reauthentication and Step-Up]]); with Kratos, the inactivity part is yours.

## Ending a session

| Mechanism | Endpoint | What happens |
|---|---|---|
| Browser logout | `GET /self-service/logout/browser`, then the returned `logout_url` | Session revoked, cookie deleted ([[04 - Registration and Login]]) |
| Native logout | `DELETE /self-service/logout/api` with `{"session_token": …}` | Session revoked |
| Sign out everywhere else | `DELETE /sessions` (as the user) | All other sessions of the identity set `active = false` (`RevokeSessionsIdentityExcept`) |
| Revoke one of my sessions | `DELETE /sessions/{id}` (as the user) | That session revoked |
| Admin revoke one | `DELETE /admin/sessions/{id}` | That session set inactive |
| Admin delete all | `DELETE /admin/identities/{id}/sessions` | All the identity's session rows deleted |
| Disable the identity | `PATCH /admin/identities/{id}` with `state: inactive` | Every session fails the active check while the identity is inactive |
| Expiry | none | Session inactive after `expires_at`; rows stay until `kratos cleanup sql` removes them ([[12 - Kratos Persistence and Database Model]]) |

## Seeing it: one identity, several sessions

The demo runs Kratos v26.2.0 with a one-minute lifespan so expiry fits in the run, logs Asha in from a "browser" and a "phone", and then extends, disables, revokes and expires sessions.

`kratos.yml`:

```yaml
dsn: memory
serve:
  public: { base_url: "http://127.0.0.1:20960/", host: 127.0.0.1, port: 20960 }
  admin: { host: 127.0.0.1, port: 20961 }
identity:
  default_schema_id: person
  schemas: [{ id: person, url: "file://./identity.schema.json" }]
session:
  lifespan: 1m
  earliest_possible_extend: 40s
selfservice:
  default_browser_return_url: http://127.0.0.1:20962/
  flows:
    login: { ui_url: "http://127.0.0.1:20962/login" }
  methods:
    password: { enabled: true, config: { haveibeenpwned_enabled: false } }
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log: { level: warning, format: json }
```

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
export TZ=UTC
PUB=http://127.0.0.1:20960 ADM=http://127.0.0.1:20961
$KRATOS serve -c kratos.yml --dev > kratos.log 2>&1 &
PID=$!
JAR=$(mktemp -p .)
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null; rm -f "$JAR"' EXIT
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
ASHA=$(curl -s -X POST $ADM/admin/identities -H 'Content-Type: application/json' \
  -d '{"schema_id":"person","traits":{"email":"asha@example.com"},"credentials":{"password":{"config":{"password":"correct-horse-battery-9"}}}}' | j 'd["id"]')
LEFT='int(__import__("datetime").datetime.fromisoformat(d["expires_at"][:26].rstrip("Z")).replace(tzinfo=__import__("datetime").timezone.utc).timestamp() - __import__("time").time())'
whoami() { curl -s "$@" $PUB/sessions/whoami | j '"200 session=%s... aal=%s seconds_left=%s" % (d["id"][:8], d["authenticator_assurance_level"], '"$LEFT"') if "id" in d else "%s %s" % (d["error"]["code"], d["error"]["reason"])'; }

echo "== 1. Browser login: the session cookie"
FLOW=$(curl -s -c "$JAR" -H 'Accept: application/json' $PUB/self-service/login/browser)
curl -s -o /dev/null -D - -b "$JAR" -c "$JAR" \
  --data-urlencode "csrf_token=$(echo "$FLOW" | j '[n["attributes"]["value"] for n in d["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0]')" \
  -d method=password -d identifier=asha@example.com -d password=correct-horse-battery-9 \
  -A 'Mozilla/5.0 (X11; Linux x86_64) Chrome/148' "$PUB/self-service/login?flow=$(echo "$FLOW" | j 'd["id"]')" \
  | tr -d '\r' | grep -i '^set-cookie: ory_kratos_session' | sed -E 's/=([A-Za-z0-9_-]{12})[^;]+/=\1...<encrypted>/; s/Expires=[^;]+; //'
COOKIE=$(grep ory_kratos_session "$JAR" | awk '{print $NF}')
python3 -c "import base64,sys; v=sys.argv[1]; raw=base64.urlsafe_b64decode(v+'='*(-len(v)%4)); parts=raw.split(b'|'); print('cookie value decodes to %d |-separated parts: timestamp=%s, ciphertext (%d bytes), MAC (%d bytes); contains ory_st_: %s' % (len(parts), parts[0].decode(), len(parts[1]), len(parts[2]), b'ory_st_' in raw))" "$COOKIE"
echo "whoami with the cookie: $(whoami -b "$JAR")"
BROWSER_SID=$(curl -s -b "$JAR" $PUB/sessions/whoami | j 'd["id"]')

echo
echo "== 2. Native login from a phone: a session token, and device data taken from request headers"
APIFLOW=$(curl -s $PUB/self-service/login/api | j 'd["id"]')
PHONE=$(curl -s -A 'AshaPhone/2.1 (Android 16)' -H 'True-Client-IP: 203.0.113.7' -H 'Cf-Ipcity: Mumbai' -H 'Cf-Ipcountry: IN' \
  -H 'Content-Type: application/json' -d '{"method":"password","identifier":"asha@example.com","password":"correct-horse-battery-9"}' \
  "$PUB/self-service/login?flow=$APIFLOW" | j 'd["session_token"]')
echo "session token: ${PHONE:0:10}... (length ${#PHONE})"
echo "X-Session-Token header:      $(whoami -H "X-Session-Token: $PHONE")"
echo "Authorization: Bearer header: $(whoami -H "Authorization: Bearer $PHONE")"
echo "token in a cookie named ory_kratos_session: $(whoami -H "Cookie: ory_kratos_session=$PHONE")"

echo
echo "== 3. Asha's browser lists her other sessions (GET /sessions)"
curl -s -b "$JAR" $PUB/sessions | j '"\n".join("  session=%s... devices=%s" % (s["id"][:8], [(x["ip_address"], x["user_agent"], x["location"]) for x in s["devices"]]) for s in d)'
echo "admin view of all her sessions (GET /admin/identities/<id>/sessions): $(curl -s $ADM/admin/identities/$ASHA/sessions | j 'len(d)') sessions"

echo
echo "== 4. Extending a session (admin PATCH /admin/sessions/<id>/extend, earliest_possible_extend=40s)"
echo "right after login: HTTP $(curl -s -o /dev/null -w '%{http_code}' -X PATCH $ADM/admin/sessions/$BROWSER_SID/extend) -> $(whoami -b "$JAR")"
sleep 22
echo "22s later, before extend: $(whoami -b "$JAR")"
echo "extend: HTTP $(curl -s -o /dev/null -w '%{http_code}' -X PATCH $ADM/admin/sessions/$BROWSER_SID/extend) -> $(whoami -b "$JAR")"
echo "the next whoami re-issues the cookie: $(curl -s -o /dev/null -D - -b "$JAR" -c "$JAR" $PUB/sessions/whoami | tr -d '\r' | grep -i '^set-cookie: ory_kratos_session' | grep -o 'Max-Age=[0-9]*')"

echo
echo "== 5. Disabling the identity"
curl -s -o /dev/null -X PATCH $ADM/admin/identities/$ASHA -H 'Content-Type: application/json' -d '[{"op":"replace","path":"/state","value":"inactive"}]'
echo "state=inactive: browser $(whoami -b "$JAR") | phone $(whoami -H "X-Session-Token: $PHONE")"
curl -s -o /dev/null -X PATCH $ADM/admin/identities/$ASHA -H 'Content-Type: application/json' -d '[{"op":"replace","path":"/state","value":"active"}]'
echo "state=active again: browser $(whoami -b "$JAR") | phone $(whoami -H "X-Session-Token: $PHONE")"

echo
echo "== 6. Revoking: 'sign out everywhere else' from the browser (DELETE /sessions)"
curl -s -b "$JAR" -X DELETE $PUB/sessions | j '"revoked %s other session(s)" % d["count"]'
echo "phone: $(whoami -H "X-Session-Token: $PHONE") | browser: $(whoami -b "$JAR")"
echo "admin DELETE /admin/sessions/<browser session>: HTTP $(curl -s -o /dev/null -w '%{http_code}' -X DELETE $ADM/admin/sessions/$BROWSER_SID) -> browser: $(whoami -b "$JAR")"
echo "rows left for Asha (admin list, active and inactive): $(curl -s "$ADM/admin/identities/$ASHA/sessions" | j '[s["active"] for s in d]')"

echo
echo "== 7. Native logout and plain expiry"
T1=$(curl -s -H 'Content-Type: application/json' -d '{"method":"password","identifier":"asha@example.com","password":"correct-horse-battery-9"}' "$PUB/self-service/login?flow=$(curl -s $PUB/self-service/login/api | j 'd["id"]')" | j 'd["session_token"]')
T2=$(curl -s -H 'Content-Type: application/json' -d '{"method":"password","identifier":"asha@example.com","password":"correct-horse-battery-9"}' "$PUB/self-service/login?flow=$(curl -s $PUB/self-service/login/api | j 'd["id"]')" | j 'd["session_token"]')
echo "DELETE /self-service/logout/api with token 1: HTTP $(curl -s -o /dev/null -w '%{http_code}' -X DELETE -H 'Content-Type: application/json' -d "{\"session_token\":\"$T1\"}" $PUB/self-service/logout/api) -> $(whoami -H "X-Session-Token: $T1")"
echo "token 2 now: $(whoami -H "X-Session-Token: $T2")"
sleep 61
echo "token 2 after 61s (lifespan 1m): $(whoami -H "X-Session-Token: $T2")"
```

Output (Kratos built from the v26.2.0 tag, Python 3.13, captured 2026-11-29; the run takes about 90 seconds; two consecutive runs were identical apart from session IDs, tokens, the cookie value and its timestamp):

```text
== 1. Browser login: the session cookie
Set-Cookie: ory_kratos_session=MTc5NTkyMzIx...<encrypted>; Path=/; Max-Age=59; HttpOnly; SameSite=Lax
cookie value decodes to 3 |-separated parts: timestamp=1795923216, ciphertext (276 bytes), MAC (32 bytes); contains ory_st_: False
whoami with the cookie: 200 session=5bbf4e50... aal=aal1 seconds_left=59

== 2. Native login from a phone: a session token, and device data taken from request headers
session token: ory_st_BKr... (length 39)
X-Session-Token header:      200 session=3ccbcddf... aal=aal1 seconds_left=59
Authorization: Bearer header: 200 session=3ccbcddf... aal=aal1 seconds_left=59
token in a cookie named ory_kratos_session: 401 No valid session credentials found in the request.

== 3. Asha's browser lists her other sessions (GET /sessions)
  session=3ccbcddf... devices=[('203.0.113.7', 'AshaPhone/2.1 (Android 16)', 'Mumbai, IN')]
admin view of all her sessions (GET /admin/identities/<id>/sessions): 2 sessions

== 4. Extending a session (admin PATCH /admin/sessions/<id>/extend, earliest_possible_extend=40s)
right after login: HTTP 200 -> 200 session=5bbf4e50... aal=aal1 seconds_left=59
22s later, before extend: 200 session=5bbf4e50... aal=aal1 seconds_left=37
extend: HTTP 200 -> 200 session=5bbf4e50... aal=aal1 seconds_left=59
the next whoami re-issues the cookie: Max-Age=59

== 5. Disabling the identity
state=inactive: browser 401 No valid session credentials found in the request. | phone 401 No valid session credentials found in the request.
state=active again: browser 200 session=5bbf4e50... aal=aal1 seconds_left=59 | phone 200 session=3ccbcddf... aal=aal1 seconds_left=37

== 6. Revoking: 'sign out everywhere else' from the browser (DELETE /sessions)
revoked 1 other session(s)
phone: 401 No valid session credentials found in the request. | browser: 200 session=5bbf4e50... aal=aal1 seconds_left=59
admin DELETE /admin/sessions/<browser session>: HTTP 204 -> browser: 401 No valid session credentials found in the request.
rows left for Asha (admin list, active and inactive): [False, False]

== 7. Native logout and plain expiry
DELETE /self-service/logout/api with token 1: HTTP 204 -> 401 No valid session credentials found in the request.
token 2 now: 200 session=f7ed066c... aal=aal1 seconds_left=59
token 2 after 61s (lifespan 1m): 401 No valid session credentials found in the request.
```

### Reading the output

**Block 1: the cookie is an envelope.** The `Set-Cookie` header has `HttpOnly`, `SameSite=Lax`, `Path=/` and `Max-Age=59`, the one-minute lifespan as a persistent cookie (no `Secure` because of `--dev`). The value decodes to three `|`-separated parts: a timestamp, 276 bytes of ciphertext and a 32-byte MAC. The session token is inside the ciphertext, not visible (`contains ory_st_: False`). `whoami` with the cookie returned the session, 59 seconds left.

**Block 2: tokens work in two headers, not as a cookie.** The phone's token, `ory_st_` plus 32 characters (39 in total), worked as `X-Session-Token` and as `Authorization: Bearer`. Put into a cookie named `ory_kratos_session`, it failed: the cookie must be Kratos's encrypted envelope.

**Block 3: device records believe request headers.** Listing her other sessions from the browser showed the phone session with IP `203.0.113.7` and location `Mumbai, IN`. Those values came from headers the client sent: `True-Client-IP`, `Cf-Ipcity`, `Cf-Ipcountry`. Kratos takes the client IP from `True-Client-IP`, then `Cf-Connecting-IP`, `X-Real-IP` and `X-Forwarded-For` (skipping internal addresses), and only then the TCP peer address (`ClientIP` in `oryx/httpx/client_info.go`, used by `SetSessionDeviceInformation`); location comes only from Cloudflare's headers. There is no trusted-proxy setting in that path.

> [!danger] Session device data can be forged
> Unless a proxy you control overwrites `True-Client-IP`, `Cf-Connecting-IP`, `X-Real-IP`, `X-Forwarded-For`, `Cf-Ipcity` and `Cf-Ipcountry` on every request to Kratos, any client can choose the IP address and location shown in "your devices" lists and recorded for the session. Mallory can make her stolen-session login look like it came from Asha's city. Strip or overwrite these headers at the edge, and do not use Kratos's device data for security decisions or alerts without that.

**Block 4: extension respects `earliest_possible_extend`.** Right after login (59 s left, more than the 40 s window) the admin extend returned 200 and changed nothing. Twenty-two seconds later, with 37 s left, the same call moved the expiry back to 59 s. The next `whoami` re-issued the cookie with the new `Max-Age`. Status 200 with a session body is the legacy behaviour; a feature flag (`FeatureFlagFasterSessionExtend`) switches it to 204.

**Block 5: disabling the identity suspends every session, reversibly.** With the identity `inactive`, both the browser and the phone got 401. Set back to `active`, both sessions worked again, with their original expiry. Disabling is a suspension, not a revocation. If you disable an account because it was compromised, also revoke its sessions.

**Block 6: revocation.** `DELETE /sessions` from the browser revoked one other session (the phone, now 401) and kept the current one. The admin `DELETE /admin/sessions/{id}` revoked the browser session (204, then 401). The admin list still shows both rows, now `active: false`: revocation flips a flag; the rows remain.

**Block 7: logout and expiry.** Native logout returned 204 and the token stopped working. An untouched second token was valid, then 401 after 61 s: nothing extended it.

## How it looks in Ory

Endpoints (v26.2.0, `session/handler.go`):

| Public (as the user) | Admin |
|---|---|
| `GET /sessions/whoami` | `GET /admin/sessions`, `GET /admin/sessions/{id}` |
| `GET /sessions` (my other sessions) | `GET /admin/identities/{id}/sessions` |
| `DELETE /sessions` (all my other sessions) | `DELETE /admin/sessions/{id}` |
| `DELETE /sessions/{id}` | `DELETE /admin/identities/{id}/sessions` |
| `GET /sessions/token-exchange` (native social sign-in) | `PATCH /admin/sessions/{id}/extend` |

The public session endpoints are excluded from Kratos's CSRF middleware (`IgnorePath` and `IgnoreGlob` calls in `RegisterPublicRoutes`). The `DELETE` endpoints are not simple requests, so a cross-site page cannot send them without a CORS (cross-origin resource sharing) preflight that Kratos would have to allow ([[05 - CORS]]); keep Kratos's CORS allow list tight for that reason.

> [!info] Standard versus implementation
> Sessions, `whoami`, session tokens and the device list are Kratos's design. The cookie attributes follow the cookie specification ([[03 - Cookies in Depth]]); the lifetimes you choose should follow NIST SP 800-63B-4 and the OWASP Session Management Cheat Sheet ([[04 - Sessions in Depth]]).

## In the homelab

The capstone will share one Kratos session across several homelab hostnames, which needs `session.cookie.domain` (or `cookies.domain`) set to the parent domain, with the trade-offs from [[03 - Cookies in Depth]]: every host under that domain receives the cookie. Traffic from the internet arrives through the Cloudflare tunnel, so `Cf-Connecting-IP` and the `Cf-Ip*` headers are set by Cloudflare there, but LAN clients reach the gateway directly and can send any of these headers. Whether the gateway should overwrite them, and which lifespan and persistence to choose, are decisions for [[03 - Capstone Identity Schema and Data Model]] and [[11 - Capstone Security Review and Threat Model]].

## Failure modes

| Symptom | Likely cause |
|---|---|
| Users stay logged in for 24 hours however idle | No idle timeout in Kratos; implement one in the app or reduce `lifespan` |
| "Log out everywhere" leaves another device logged in | The UI called logout for the current session only, not `DELETE /sessions` |
| Disabled user is logged in again after re-enabling | Disabling suspends sessions; it does not revoke them |
| Session lost after a browser restart | `session.cookie.persistent: false` |
| Session cookie not sent to a sibling subdomain | Cookie is host-only; set `session.cookie.domain` deliberately |
| `whoami` returns 403 `session_aal2_required` | Identity has a second factor and `whoami.required_aal` is `highest_available` |
| Device list shows impossible locations | Spoofed or unstripped client IP headers |
| `sessions` table keeps growing | Expired and revoked rows are kept until `kratos cleanup sql` runs |

## Debugging

- **Ask `whoami` with the exact credential** the failing request carried; compare cookie versus token.
- **Read `expires_at` and `authenticated_at`** in the response before assuming a cookie problem.
- **Check `Set-Cookie` attributes in DevTools**: `Domain`, `Path`, `Secure`, `SameSite` and `Max-Age` explain most "session disappears" reports.
- **List the identity's sessions through the admin API** to see `active`, expiry and device records.
- **Remember the cookie is encrypted with `secrets.cookie`**: rotating that secret without keeping the old value invalidates every browser session ([[08 - Session Loss After Deployment and Other Production Surprises]]).

## When to use which session setting

| Situation | Setting |
|---|---|
| Consumer web app | Cookie session, `lifespan` 24h to 30 days by risk, persistent cookie, app-side idle timeout for sensitive areas |
| Admin console | Short `lifespan`, `persistent: false`, `required_aal: highest_available`, frequent refresh logins for sensitive actions |
| Mobile app | Session token in secure storage, long lifespan with refresh login on sensitive actions, server-side revocation on logout |
| Several subdomains share login | `session.cookie.domain` set to the parent, and no untrusted content on any sibling |
| Third-party API access | Not Kratos sessions: Hydra tokens |

## Key takeaways

- A Kratos session is a server-side row; browsers carry it in an encrypted `ory_kratos_session` cookie, native apps in an `ory_st_` session token sent as `X-Session-Token` or `Authorization: Bearer`.
- `whoami` is the single check for backends; it honours `required_aal` and re-issues the cookie after an extension.
- `expires_at` is authentication time plus `lifespan` (24h by default); there is no idle timeout, and only a refresh login or the admin extend endpoint (gated by `earliest_possible_extend`) moves it.
- Sessions end through logout, user or admin revocation (`active = false`), deletion, or expiry. Disabling the identity only suspends them.
- Device IP and location come from client-supplied headers without a trusted-proxy check; strip them at the edge before trusting them.

## Common misconceptions

- **"The session cookie contains the session token in readable form."** It contains it encrypted, inside a signed envelope.
- **"Using the session slides its expiry."** Not in Kratos; nothing extends a session except a refresh login or an admin call.
- **"Disabling an account logs the user out."** It suspends sessions while disabled; re-enabling revives them.
- **"Revoked sessions are deleted."** They are flagged inactive; deletion is separate.
- **"The device list shows where the user really was."** It shows what the request headers said.

## Self-check questions

1. Name the two ways a client presents a Kratos session, and the headers accepted for the second.
2. Why did the phone's token fail when placed in a cookie named `ory_kratos_session`?
3. With `lifespan: 1m` and `earliest_possible_extend: 40s`, why did the first extend call change nothing?
4. What is the difference between disabling an identity and revoking its sessions, as the demo showed?
5. How did the demo make the phone session appear to come from Mumbai, and what must the edge do about it?
6. Your app needs a 30-minute idle timeout. Where do you implement it with Kratos?

> [!success]- Answers
> 1. A cookie (`ory_kratos_session`, for browsers) and a session token (for native apps), sent as `X-Session-Token` or `Authorization: Bearer`.
> 2. The cookie value must be Kratos's signed and encrypted envelope containing the token; a raw token in that cookie fails decoding, so Kratos found no valid session.
> 3. An extension only applies when less than 40 seconds remain. Right after login 59 seconds remained, so the call was a no-op.
> 4. Disabling made both sessions fail while the identity was inactive, and they worked again after re-enabling. Revoking set them inactive permanently. To lock out a compromised account, do both.
> 5. It sent `True-Client-IP`, `Cf-Ipcity` and `Cf-Ipcountry` headers, which Kratos uses for device records. The edge must strip or overwrite these headers on every request to Kratos.
> 6. In your application or gateway: track last activity per session and, on timeout, revoke the session through Kratos (or force a refresh login). Kratos has no idle timeout setting.

## Exercises

1. Add a second factor to the demo identity (TOTP, [[08 - MFA, Passkeys and Step-Up in Kratos]]) and show `whoami` returning `session_aal2_required` for an `aal1` session.
2. Configure a tokenizer template with an ES256 key generated at run time and capture `whoami?tokenize_as=…`; validate the JWT with a local Python script.
3. Write a small Go middleware that calls `whoami`, enforces a 15-minute idle timeout using a last-seen map, and revokes the session through the admin API on timeout.
4. Set `session.cookie.persistent: false`, rerun block 1 and compare the `Set-Cookie` header.

## What changed in your mental model?

Before: a session is a cookie that expires. After: it is a server-side row with an absolute expiry and an assurance level, referenced by an encrypted cookie or a bearer token, checked by `whoami`, extended only on purpose, ended by several distinct mechanisms with different effects, and annotated with device data that is only as trustworthy as the proxy in front of Kratos.

## Can you explain this to a teammate?

A teammate builds "log out of all devices" and "your recent devices" screens. In two minutes, explain which endpoints to call, why disabling an account is not enough after a compromise, why Kratos has no idle timeout and what to do about it, and why the device IP list needs header stripping at the edge.

## Red-team this design

> A product sets `session.lifespan: 720h` and `persistent: true`. A cron job calls the admin extend endpoint for every session nightly "so active users never get logged out". Account lockout for fraud is done by setting the identity `inactive`; support re-enables accounts after a phone call. The security team alerts when a session's device location differs from the user's country. Kratos sits behind a load balancer that passes all request headers through unchanged. Mobile apps store the session token in plain app preferences.

What can go wrong?

> [!success]- Discussion
> - **Nightly extend for everyone:** sessions never expire, including stolen ones. Extend only on real activity, and keep an absolute maximum.
> - **720-hour persistent cookies:** a 30-day bearer credential on every device; combine with a shorter lifespan for sensitive actions or refresh logins.
> - **Lockout by `inactive` only:** sessions revive when support re-enables the account, including the fraudster's. Revoke all sessions when locking.
> - **Location alerts from device data:** with headers passed through, attackers choose their own location and evade the alert; legitimate users can be framed. Overwrite the headers at the load balancer.
> - **Plain-text token storage:** any app backup or malware reading preferences gets a long-lived session; use the platform keystore.

## Common interview and system-design question

*"Design session management for a web and mobile product with 'sign out everywhere'."* A strong answer chooses server-side sessions referenced by an `HttpOnly`, `Secure`, `SameSite` cookie for browsers and an opaque token in secure storage for mobile; defines absolute and idle lifetimes per risk level; explains revocation (per session, all others, all) and that disabling accounts must also revoke; covers re-authentication for sensitive actions and assurance levels; treats device and IP data as untrusted unless set by a trusted proxy; and mentions storage hygiene (tokens stored verbatim in some systems, backups, cleanup jobs).

## What to build next

Run `demos/04-ory/01-05-sessions/` and then repeat block 6 from a real browser with DevTools open. Do [[Lab 07 - Kratos End to End]] once you have read [[06 - Recovery and Verification]], which builds on sessions for recovery.

**Next:** [[06 - Recovery and Verification]]
