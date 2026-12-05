#iam-ory #protocols #kratos

# What SSO really means

> [!abstract] What you will learn
> - Single sign-on (SSO) as a mechanism: one authentication event at the identity provider (IdP), reused to start a separate session in every app.
> - Exactly what the IdP stores, what each app stores, and which cookie belongs to which host.
> - What the IdP checks before it skips the password prompt, and the request parameters that override it (`prompt`, `max_age`, `id_token_hint`).
> - How to prove that two app sessions come from the same login: the `sid` and `auth_time` claims in the ID token.
> - How Ory Hydra implements the IdP session (`ory_hydra_session`, `remember`, `remember_for`, `skip`), and how it stacks on a Kratos session when Kratos is the login provider.
> - A finding from the v26.2.0 source and a live run: `remember_for: 0` does not give a browser-session cookie, despite what the API description says.
> - The failure modes that come from confusing the IdP session with an app session.

## The problem

[[10 - SSO Concepts]] defined SSO and showed that "SSO" means at least four different projects. This chapter takes the most common one, federated SSO through a central IdP, and opens it up. The goal is that you can look at a browser's cookie jar and an IdP's database during an incident and say, for every row, who created it, what it proves and when it dies.

Teams that skip this step build systems with surprises like these:

- "Logout does nothing": the app ended its own session, the IdP session was still there, and the next visit logged the user straight back in.
- "We disabled the user but they are still in": the IdP refused the next login, but three apps still held sessions created yesterday.
- "SSO is broken in the new app": the new app calls the IdP with `prompt=login` on every visit, so the user types the password every time.
- "The security review asked how long a login lasts, and nobody could answer": there are at least three lifetimes, set in three places by three teams.

Each of these is a confusion between two kinds of session that look alike from the outside.

## The mental model: one authentication event, many sessions

In federated SSO, the user authenticates once, at the IdP. The IdP remembers that event in its own session. Every app that later asks the IdP "who is this?" gets an answer built from that one event, and then starts a session of its own. After that, the app never consults the IdP session again until its own session ends.

```mermaid
flowchart LR
    subgraph IdP["auth.example.com (IdP)"]
        E["Authentication event<br/>Asha, password, 03:49:50"]
        S["IdP session<br/>cookie ory_hydra_session<br/>30 days by default"]
        E --> S
    end
    subgraph A1["app.example.com (RP)"]
        AS["App session<br/>cookie app_session, 8 h"]
    end
    subgraph A2["wiki.example.com (RP)"]
        WS["Wiki session<br/>cookie wiki_session, 8 h"]
    end
    S -- "ID token at 03:49:51<br/>sid=2d42, auth_time=03:49:50" --> AS
    S -- "ID token at 03:49:52<br/>same sid, same auth_time" --> WS
```

Three facts hold in every SSO system, whatever the protocol:

1. **The IdP session and the app sessions are different records**, owned by different servers, with different lifetimes, stored behind cookies on different hosts. NIST says it directly: "In a federated environment, the RP manages its sessions separately from any sessions at the IdP" ([SP 800-63C-4 §4.7](https://pages.nist.gov/800-63-4/sp800-63c.html#federation-session)).
2. **The only link between them is the assertion** (for OpenID Connect, the ID token), handed over once at login. NIST again: "after the RP consumes the assertion, the validity of the RP's session is independent of the validity of the assertion. In most cases, the authenticated session at the RP will far outlive the validity of the assertion."
3. **SSO happens only at app login time.** The IdP session matters when an app *starts* a session. While Asha uses the wiki, the wiki does not ask the IdP anything.

Vocabulary used below: an **IdP** authenticates users and vouches for them. In OpenID Connect (OIDC, the identity layer on top of OAuth 2.0) it is called the **OpenID Provider (OP)**, and the app is the **relying party (RP)**. An **ID token** is a signed JSON Web Token (JWT) in which the OP tells the RP who logged in, when and how ([[01 - What OIDC Adds to OAuth]] covers it fully).

## The actors and what each one stores and trusts

| Actor | Stores | Trusts | Does not know |
|---|---|---|---|
| Asha's browser | One cookie jar: the IdP's cookie under `auth.example.com`, each app's cookie under that app's host | Its cookie rules ([[03 - Cookies in Depth]]) | Which cookies mean "logged in" |
| IdP (`auth.example.com`) | Users and credentials (or delegates them), the IdP session, the list of apps the session has logged in to | Its own login check | Whether any app session still exists |
| Login UI (with Hydra, your login app) | Nothing required; Hydra keeps the state | Hydra's admin API | Anything Hydra does not tell it |
| App (`app.example.com`, an RP) | Its own session: user ID, the claims it cares about, its own expiry | ID tokens signed by the configured issuer, for its own `client_id`, with the `nonce` it sent | Whether the IdP session still exists, unless told |

Two consequences follow from the table. The IdP cannot end an app session by itself: it can only ask the app to (logout protocols, [[06 - Logout and Why It Is Hard]]). And an app cannot tell from its own session whether the user is still logged in at the IdP: it can only ask (a fresh login request, possibly silent with `prompt=none`).

## The mechanics: what happens when the second app asks

The first app login is an ordinary OIDC authorization code flow ([[03 - Authorization Code Flow with PKCE]]). The interesting part is the second app. Here is what the browser, Hydra and the login app do when Asha opens the wiki after logging in to the app, exactly as in the captured run further down:

```mermaid
sequenceDiagram
    autonumber
    actor B as Asha's browser
    participant W as wiki.example.com (RP)
    participant H as auth.example.com (Hydra, OP)
    participant L as login.example.com (login app)
    B->>W: GET /
    W-->>B: 302 to /login (no wiki_session)
    B->>W: GET /login
    W-->>B: 302 to Hydra /oauth2/auth?client_id=wiki&state&nonce&code_challenge
    B->>H: GET /oauth2/auth... Cookie: ory_hydra_session
    Note over H: Cookie decrypts to a session id that is still remembered,<br/>no prompt=login, no max_age exceeded: skip=true
    H-->>B: 302 to login app ?login_challenge=...
    B->>L: GET /login?login_challenge=...
    L->>H: GET admin /oauth2/auth/requests/login (skip=true, subject=asha)
    L->>H: PUT admin .../login/accept {subject: asha}
    L-->>B: 303 back to Hydra with login_verifier
    B->>H: GET /oauth2/auth...&login_verifier=...
    H-->>B: 302 to consent, then back, then 303 to wiki /callback?code=...
    B->>W: GET /callback?code&state
    W->>H: POST /oauth2/token (back channel, client secret, code_verifier)
    H-->>W: ID token: sub=asha, sid=same, auth_time=unchanged
    W-->>B: 302 to /, Set-Cookie: wiki_session
```

Step 6 is the whole of SSO. Everything else is the normal flow. Three details matter:

- **The browser carries the IdP session only to the IdP.** `ory_hydra_session` is a host-only cookie on `auth.example.com`. The wiki never sees it. The browser carries it because the wiki *redirected* the browser there ([[02 - Logged In Here but Not There]]).
- **Hydra still sends the browser to the login app, with `skip=true`.** Hydra never decides alone. The login app may accept (the normal case), or refuse, or ask for more, for example a second factor ([[05 - Session Lifetimes, Reauthentication and Step-Up]]).
- **The ID token says the authentication is old.** OIDC Core defines `auth_time` as the "Time when the End-User authentication occurred" ([OIDC Core §2](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)). On the wiki's ID token it is the time Asha typed her password for the *app*, not the time of the wiki login. NIST requires exactly this: "The IdP SHALL communicate to the RP any information that the IdP has regarding the recency of the subscriber's latest authentication event at the IdP" ([SP 800-63C-4 §4.7](https://pages.nist.gov/800-63-4/sp800-63c.html#federation-session)).

### What the IdP checks before skipping

Hydra's decision is in `requestAuthentication` in `consent/strategy_default.go` (v26.2.0). In order:

1. If the request has `prompt=login`, do not look for a session at all: the user must log in again.
2. Read the session cookie and look up the login session it names. If the cookie is missing or undecryptable, or the session is no longer remembered, the user must log in.
3. If the request has `max_age` and the session's authentication is older than that many seconds, the user must log in (or, with `prompt=none`, the request fails with `login_required`).
4. If the request has an `id_token_hint` whose subject does not match the session's subject, fail with `login_required`.
5. Otherwise forward to the login app with `skip=true` and the remembered subject.

These are the request parameters of OIDC Core: `prompt` asks the OP to "prompt the End-User for reauthentication" (`login`) or to show no user interface at all (`none`), and `max_age` is the "allowable elapsed time in seconds since the last time the End-User was actively authenticated by the OP" ([OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest)). An app that sets them on every request has opted out of SSO.

### The fingerprint of SSO: `sid` and `auth_time`

How can an app, or you during an incident, tell that two app sessions came from one login? Compare two claims in their ID tokens:

| Claim | Meaning | Same across apps from one IdP session? |
|---|---|---|
| `sid` | The OP's identifier for the user's session at the OP. Defined by OIDC Front-Channel and Back-Channel Logout, where "Different `sid` values are used to identify distinct sessions at an OP" ([Back-Channel Logout §2.4](https://openid.net/specs/openid-connect-backchannel-1_0.html#LogoutToken)) | Yes |
| `auth_time` | When the user last actively authenticated | Yes, until the user authenticates again |
| `iat` | When this ID token was issued | No |
| `aud` | Which client the token is for | No |
| `nonce` | The value this app put in its request | No |

`sid` is what makes logout across apps possible: a logout message names a `sid`, and each app ends the sessions it created from ID tokens carrying it. Hydra adds `sid` to every ID token (`claims.Add("sid", flow.SessionID)` in `oauth2/handler.go`).

## Seeing it: Hydra and two apps

The demo runs a real Ory Hydra v26.2.0 as the OP on `auth.example.com`, a small login app on `login.example.com`, and two RPs, `app.example.com` and `wiki.example.com`. Everything is HTTPS with a throwaway certificate authority created at run time. The "browser" is `curl` with one cookie jar, following redirects one hop at a time, so every `Set-Cookie` is visible. The same toolkit (`demos/03-protocols/01-00-fedkit/`, Go 1.27.4, standard library only) runs every demo in this sub-module.

The login app is Hydra's login provider. Hydra owns the protocol, the login app owns the user database and the password check. The heart of it is the decision on each login request (`login.go`, shortened):

```go
lr, err := getLogin(ch) // GET /admin/oauth2/auth/requests/login?login_challenge=...
// ...
if lr.Skip && (!wantMFA || prev.acr == acrMFA) {
	logf("  Hydra already has a login session for %s: accepting without a password (acr=%s)", lr.Subject, prev.acr)
	accept(w, r, ch, map[string]any{"subject": lr.Subject, "remember": true, "acr": prev.acr, "amr": prev.amr})
	return
}
// otherwise render the password form; after checking the password:
accept(w, r, ch, map[string]any{"subject": subject, "remember": remember, "remember_for": *rememberFor, "acr": acr, "amr": amr})
```

Each RP runs the authorization code flow with the Proof Key for Code Exchange (PKCE), validates the ID token (RS256 signature against the issuer's key set, `iss`, `aud`, `exp`, `nonce`), and then starts its own session (`rp.go`, shortened):

```go
idt, err := verifyJWT(tok.IDToken, ks)
switch {
case err != nil:
case idt.str("iss") != *issuer:
	err = fmt.Errorf("iss %q", idt.str("iss"))
case !idt.hasAud(*clientID):
	err = fmt.Errorf("aud does not contain %s", *clientID)
case idt.num("exp") <= now:
	err = fmt.Errorf("expired")
case idt.str("nonce") != t.nonce:
	err = fmt.Errorf("nonce mismatch")
}
// ...
s := &rpSession{sub: idt.str("sub"), sid: idt.str("sid"), idToken: tok.IDToken, acr: idt.str("acr"),
	amr: amr, authTime: idt.num("auth_time"), created: now}
setCookie(w, cookieName, id, 8*3600) // the app's own session: 8 hours, whatever the IdP thinks
```

> [!warning] Toy code
> The login app accepts any consent for any client and keeps state in memory; the RPs keep sessions in memory and expose a `/debug/id-token` endpoint for later demos. They exist to make the protocol visible. Never deploy them.

`hydra.yml` (in-memory database, HTTPS on the public port):

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 20100
    tls:
      enabled: true
      cert: { path: cert.pem }
      key: { path: key.pem }
  admin:
    host: 127.0.0.1
    port: 20101
urls:
  self:
    issuer: https://auth.example.com:20100/
  login: https://login.example.com:20102/login
  consent: https://login.example.com:20102/consent
  logout: https://login.example.com:20102/logout
  post_logout_redirect: https://app.example.com:20103/logged-out
secrets:
  system:
    - local-demo-system-secret-not-for-production
log:
  level: warn
```

`run.sh` (the helpers `visit`, `jar`, `logs` and `hydra_client` are in `01-00-fedkit/lib.sh`):

```bash
#!/usr/bin/env bash
# One login, two apps: the IdP session (Hydra) versus each app's own session.
set -u
cd "$(dirname "$0")"
. ../01-00-fedkit/lib.sh
build_kit
make_certs "DNS:auth.example.com,DNS:login.example.com,DNS:app.example.com,DNS:wiki.example.com"
: > server.log
hydra_up hydra.yml
for app in app wiki; do
  port=$([ $app = app ] && echo 20103 || echo 20104)
  hydra_client '{"client_id":"'$app'","client_secret":"'$app'-secret","redirect_uris":["https://'$app'.example.com:'$port'/callback"],
    "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid email","token_endpoint_auth_method":"client_secret_basic"}'
done
start server.log $FEDKIT login -users users.json -cert cert.pem -key key.pem
start server.log $FEDKIT rp -name app -listen 127.0.0.1:20103 -public https://app.example.com:20103 -client-id app -client-secret app-secret
start server.log $FEDKIT rp -name wiki -listen 127.0.0.1:20104 -public https://wiki.example.com:20104 -client-id wiki -client-secret wiki-secret
wait_url https://127.0.0.1:20102/consent; wait_url https://127.0.0.1:20103/whoami; wait_url https://127.0.0.1:20104/whoami
logs 0.1 > /dev/null
echo "Hydra: $($HYDRA version | head -1 | tr -s ' ')"

step "1. Asha opens app.example.com. No session anywhere."
SHOW_COOKIES=1 visit GET https://app.example.com:20103/
CH=$(python3 -c 'import sys,urllib.parse as u;print(u.parse_qs(u.urlsplit(sys.argv[1]).query)["login_challenge"][0])' "$LAST_URL")
logs

step "2. She submits her password to the login app."
SHOW_COOKIES=1 visit POST https://login.example.com:20102/login --data-urlencode "challenge=$CH" \
  -d username=asha -d password=asha-demo-password -d remember=true
logs

step "3. Later, she opens wiki.example.com, a different app."
SHOW_COOKIES=1 visit GET https://wiki.example.com:20104/
logs

step "4. What each app knows about her session"
for h in app.example.com:20103 wiki.example.com:20104; do
  printf '  %-24s %s\n' "$h" "$(curl -s --cacert cert.pem --connect-to ::127.0.0.1: -b "$JAR" https://$h/whoami)"
done

step "5. The cookie jar: one browser, three sessions"
date -u '+  now: %Y-%m-%d %H:%M UTC'
jar | grep -v '_csrf'

step "6. Asha clears only Hydra's cookie, then opens app.example.com again"
sed -i '/ory_hydra_session/d' "$JAR"
visit GET https://app.example.com:20103/
logs

step "7. Asha opens wiki.example.com after its own session is gone too"
sed -i '/wiki_session/d' "$JAR"
visit GET https://wiki.example.com:20104/
logs
```

Output (Ory Hydra v26.2.0, Go 1.27.4, curl 8.14.1, captured 2026-11-29; long values shortened with `...` by the script):

```text
Hydra: Version: v26.2.0

# 1. Asha opens app.example.com. No session anywhere.
  GET  https://app.example.com:20103/ -> 302
  GET  https://app.example.com:20103/login -> 302
         Set-Cookie: app_state=5AAUksL4o6...; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=RvcU0aYXDAODzj...&code_challenge_method=S256&nonce=twZsf_kHNcUcil...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=5AAUksL4o6aSEm... -> 302
         Set-Cookie: ory_hydra_login_csrf_2039377815=MTc5NTkyND...; Path=/; Expires=Sun, 29 Nov 2026 04:19:50 GMT; Max-Age=1800; HttpOnly; Secure; SameSite=None
  GET  https://login.example.com:20102/login?login_challenge=gBMNKRAklfc8MU... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="gBMNKRAklfc8MU...=">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  | [app] GET / without a local session: starting a login at the IdP
  | [app] redirecting to the authorization endpoint
  | [login] login request: client=app skip=false subject="" prompt="" max_age="" acr_values=[]
  | [login]   no usable login session: showing the password form

# 2. She submits her password to the login app.
  POST https://login.example.com:20102/login -> 303
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=RvcU0aYXDAODzj...&code_challenge_method=S256&login_verifier=uMvj4CAZ7ejZz1...&nonce=twZsf_kHNcUcil...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=5AAUksL4o6aSEm... -> 302
         Set-Cookie: ory_hydra_session=MTc5NTkyND...; Path=/; Expires=Tue, 29 Dec 2026 03:49:51 GMT; Max-Age=2592000; HttpOnly; Secure; SameSite=None
         Set-Cookie: ory_hydra_consent_csrf_2039377815=MTc5NTkyND...; Path=/; Expires=Sun, 29 Nov 2026 04:19:51 GMT; Max-Age=1800; HttpOnly; Secure; SameSite=None
  GET  https://login.example.com:20102/consent?consent_challenge=mjHrIXoPZ8-zrj... -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=RvcU0aYXDAODzj...&code_challenge_method=S256&consent_verifier=RxmJxmLuGeUQdB...&nonce=twZsf_kHNcUcil...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=5AAUksL4o6aSEm... -> 303
  GET  https://app.example.com:20103/callback?code=ory_ac_lIooHzY...&scope=openid+email&state=5AAUksL4o6aSEm... -> 302
         Set-Cookie: app_state=...; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax
         Set-Cookie: app_session=DDFVfrQXoz...; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Lax
  GET  https://app.example.com:20103/ -> 200
         app: hello asha (sid 2d425a13-f40d-49d6-98a0-ffbe371c8516, auth_time 03:49:50, acr urn:example:acr:pwd)

  | [login]   asha authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=true remember_for=0
  | [login] consent request: client=app subject=asha scope=openid email: first-party client, granting
  | [app] ID token valid: sub=asha sid=2d425a13-f40d-49d6-98a0-ffbe371c8516 auth_time=03:49:50 iat=03:49:51 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [app] local session started for asha
  | [app] GET / with a local session for asha

# 3. Later, she opens wiki.example.com, a different app.
  GET  https://wiki.example.com:20104/ -> 302
  GET  https://wiki.example.com:20104/login -> 302
         Set-Cookie: wiki_state=Bb07GwdxPf...; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax
  GET  https://auth.example.com:20100/oauth2/auth?client_id=wiki&code_challenge=8gqkDvSTsutIjM...&code_challenge_method=S256&nonce=Tm79gESfRUzGq4...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=Bb07GwdxPfpTnU... -> 302
         Set-Cookie: ory_hydra_login_csrf_3788063442=MTc5NTkyND...; Path=/; Expires=Sun, 29 Nov 2026 04:19:52 GMT; Max-Age=1800; HttpOnly; Secure; SameSite=None
  GET  https://login.example.com:20102/login?login_challenge=i7ZUCPO0hbaV1l... -> 303
  GET  https://auth.example.com:20100/oauth2/auth?client_id=wiki&code_challenge=8gqkDvSTsutIjM...&code_challenge_method=S256&login_verifier=rxg4i-FwFKbAMB...&nonce=Tm79gESfRUzGq4...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=Bb07GwdxPfpTnU... -> 302
         Set-Cookie: ory_hydra_consent_csrf_3788063442=MTc5NTkyND...; Path=/; Expires=Sun, 29 Nov 2026 04:19:52 GMT; Max-Age=1800; HttpOnly; Secure; SameSite=None
  GET  https://login.example.com:20102/consent?consent_challenge=oikDMzKwBb9ubU... -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=wiki&code_challenge=8gqkDvSTsutIjM...&code_challenge_method=S256&consent_verifier=9KVER1IkgEXhh5...&nonce=Tm79gESfRUzGq4...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=Bb07GwdxPfpTnU... -> 303
  GET  https://wiki.example.com:20104/callback?code=ory_ac_xarEO0h...&scope=openid+email&state=Bb07GwdxPfpTnU... -> 302
         Set-Cookie: wiki_state=...; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax
         Set-Cookie: wiki_session=2_PCOI7kI5...; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Lax
  GET  https://wiki.example.com:20104/ -> 200
         wiki: hello asha (sid 2d425a13-f40d-49d6-98a0-ffbe371c8516, auth_time 03:49:50, acr urn:example:acr:pwd)

  | [wiki] GET / without a local session: starting a login at the IdP
  | [wiki] redirecting to the authorization endpoint
  | [login] login request: client=wiki skip=true subject="asha" prompt="" max_age="" acr_values=[]
  | [login]   Hydra already has a login session for asha: accepting without a password (acr=urn:example:acr:pwd)
  | [login] consent request: client=wiki subject=asha scope=openid email: first-party client, granting
  | [wiki] ID token valid: sub=asha sid=2d425a13-f40d-49d6-98a0-ffbe371c8516 auth_time=03:49:50 iat=03:49:52 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [wiki] local session started for asha
  | [wiki] GET / with a local session for asha

# 4. What each app knows about her session
  app.example.com:20103    {"acr":"urn:example:acr:pwd","amr":["pwd"],"auth_time":"03:49:50","logged_in":true,"sid":"2d425a13-f40d-49d6-98a0-ffbe371c8516","sub":"asha"}
  wiki.example.com:20104   {"acr":"urn:example:acr:pwd","amr":["pwd"],"auth_time":"03:49:50","logged_in":true,"sid":"2d425a13-f40d-49d6-98a0-ffbe371c8516","sub":"asha"}

# 5. The cookie jar: one browser, three sessions
  now: 2026-11-29 03:49 UTC
  app.example.com        app_session                          expires 2026-11-29 11:49
  auth.example.com       ory_hydra_session                    expires 2026-12-29 03:49
  wiki.example.com       wiki_session                         expires 2026-11-29 11:49

# 6. Asha clears only Hydra's cookie, then opens app.example.com again
  GET  https://app.example.com:20103/ -> 200
         app: hello asha (sid 2d425a13-f40d-49d6-98a0-ffbe371c8516, auth_time 03:49:50, acr urn:example:acr:pwd)

  | [app] GET / with a local session for asha

# 7. Asha opens wiki.example.com after its own session is gone too
  GET  https://wiki.example.com:20104/ -> 302
  GET  https://wiki.example.com:20104/login -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=wiki&code_challenge=oTOmySWf8snmZ2...&code_challenge_method=S256&nonce=CNlJuU_rmQdEK-...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=zBdH--LR8BPi44... -> 302
  GET  https://login.example.com:20102/login?login_challenge=aAOFZOiyxMKbOx... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="aAOFZOiyxMKbOx...">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  | [wiki] GET / without a local session: starting a login at the IdP
  | [wiki] redirecting to the authorization endpoint
  | [login] login request: client=wiki skip=false subject="" prompt="" max_age="" acr_values=[]
  | [login]   no usable login session: showing the password form
```

A second run produced the same lines. Random values differ between runs: the `state`, `nonce`, PKCE values, challenges, codes, cookie values and the `sid`. The numeric suffix of the CSRF cookie names (`_2039377815`, `_3788063442`) is derived from the client and stays the same.

### Reading the output

**Step 1: no session anywhere.** The app redirected to Hydra, Hydra found no `ory_hydra_session` and sent the browser to the login app with `skip=false`. Note the cookies so far: the app's short-lived `app_state` (it binds the eventual callback to this browser) and Hydra's `ory_hydra_login_csrf_…` (it binds the login flow to this browser, [[06 - CSRF]]). Neither is a session.

**Step 2: the authentication event.** After the password, Hydra set `ory_hydra_session` with `Max-Age=2592000`, which is 30 days. That cookie is the IdP session. The app then set `app_session` with `Max-Age=28800` (8 hours), its own choice. The app logged the ID token: `sid=2d42…`, `auth_time=03:49:50`, `amr=[pwd]`.

**Step 3: SSO.** The wiki redirected to Hydra, the browser sent `ory_hydra_session`, and the login app logged `skip=true subject="asha"` and accepted without a password. The wiki's ID token has the **same `sid` and the same `auth_time`** as the app's, and a later `iat` (03:49:52). That pair of facts is the proof that one authentication event produced both sessions.

**Step 4: what each app holds.** Both apps hold independent session records that point to the same IdP session.

**Step 5: three sessions in one browser.** The jar has three session cookies on three hosts with two different lifetimes: Hydra's ends on 29 December, the apps' end the same evening. Nobody configured a 30-day IdP session on purpose: it is Hydra's default for `remember_for: 0`, explained below.

**Step 6: removing the IdP session does not log anyone out of the app.** With `ory_hydra_session` deleted, `app.example.com` still greeted Asha. The app never asked Hydra.

**Step 7: it does affect the next app login.** With both the wiki's own session and the IdP session gone, the wiki's login request came back `skip=false` and Asha saw the password form again.

## How it looks in Ory

### Hydra: the IdP session is a "remembered login"

Hydra stores login sessions in its database and points to them from the `ory_hydra_session` cookie, an encrypted cookie (keys derived from `secrets.cookie`, `CookieStore` in `driver/registry_sql.go`) whose name is set by `serve.cookies.names.session` (with a `_dev` suffix in `--dev` mode). Whether a login is remembered is decided by the login app when it accepts the login request:

| Field in `PUT /admin/oauth2/auth/requests/login/accept` | Effect (v26.2.0, `verifyAuthentication` in `consent/strategy_default.go`) |
|---|---|
| `remember: false` | No cookie. Any existing session cookie is removed. The next app login asks again. No SSO. |
| `remember: true`, `remember_for: N > 0` | Cookie with `Max-Age=N`; the session record expires after `min(N, ttl.authentication_session)` |
| `remember: true`, `remember_for: 0` | Cookie with `Max-Age` equal to `ttl.authentication_session` (default `720h`, capped at 180 days in `GetAuthenticationSessionLifespan`) |
| `extend_session_lifespan: true` | Has an effect only when `skip` is true (the API description says it may only be set then); rewrites the cookie with a fresh `Max-Age` |

When the login request has `skip: true`, Hydra forces `remember` to true itself (`acceptOAuth2LoginRequest` in `consent/handler.go`: "If skip is true remember is also true to allow consecutive calls as the same user!") and keeps the original `authenticated_at`, which is why the wiki's `auth_time` did not move.

> [!warning] Trap: `remember_for: 0` is a 30-day persistent cookie, not a browser session
> The API description of `remember_for` in Hydra v26.2.0 says: "If set to `0`, the authorization will be remembered for the duration of the browser session (using a session cookie)" (`flow/consent_types.go`). The code does something else: when `remember_for` is 0 it sets the cookie's `MaxAge` to `ttl.authentication_session`, 720 hours by default. Step 2 of the demo shows the result: `Max-Age=2592000`, a persistent cookie that survives browser restarts for 30 days. If you want the IdP session to end when the browser closes, the API cannot express it; set `remember_for` and `ttl.authentication_session` to the lifetime you actually want and treat it as persistent.

The login app can also store nothing and still recognise the user, because Hydra hands it the remembered `subject`. What Hydra does **not** remember is *how* the user authenticated: the login session record has an ID, a subject, the authentication time and an optional `identity_provider_session_id`, but no `acr` or `amr`. A login app that sets `acr` and `amr` on the first login must set them again when it accepts a skipped login, or the second app's ID token will lack them. The demo's login app keeps its own map from Hydra's session ID to `acr` and `amr` for that reason.

### Kratos under Hydra: two IdP sessions, stacked

When Kratos is Hydra's login provider ([[09 - Hydra and Kratos Together]]), there are two IdP-side sessions: Kratos's session (`ory_kratos_session` on the Kratos host) and Hydra's remembered login. Kratos accepts Hydra's login request with values taken from its own session settings (`AcceptLoginRequest` in `hydra/hydra.go`, Kratos v26.2.0):

- `remember` = `session.cookie.persistent` (default `true`),
- `remember_for` = `session.lifespan` in seconds (default 24 hours),
- `identity_provider_session_id` = the Kratos session ID,
- `amr` = the Kratos method names used in the session, such as `password` or `oidc`. These are Kratos's own names, not the registered values of RFC 8176 such as `pwd`. No `acr` is set.

So with defaults, Hydra remembers a Kratos-backed login for 24 hours, independently of whether the Kratos session is later revoked. The link goes the other way only at logout: if `urls.identity_provider.url` points at the Kratos admin API, Hydra disables the Kratos session named by `identity_provider_session_id` when the Hydra session is logged out (`performBackChannelLogoutAndDeleteSession`).

### Kratos alone: one session for one site

Kratos without Hydra is not a federation server. It gives SSO only in the narrow sense of one session cookie shared by apps on one registrable domain (`session.cookie.domain`, [[10 - SSO Concepts]]). Apps then ask Kratos `GET /sessions/whoami` with the cookie on every request, so there is only one session and no assertion at all. That is simpler and makes logout instant, but it cannot reach off-the-shelf apps that only speak OIDC, and it cannot cross to another site. The next chapter shows why.

## In the homelab

One option the capstone lays out is to put Grafana and Airflow behind Ory through OIDC ([[09 - Grafana and Airflow via OIDC]]; the architecture options are in [[02 - Capstone Architecture Options and Trust Boundaries]]). If you choose it, each tool keeps its own session with its own lifetime, configured in that tool, so the homelab would have exactly the layering of the demo: a Kratos session, a Hydra remembered login, and one session per tool. Choosing the three lifetimes is a decision for the capstone; the trade-offs are in [[05 - Session Lifetimes, Reauthentication and Step-Up]].

## Failure modes

| Symptom | Likely cause |
|---|---|
| "Logout did nothing": the user is back in after clicking logout | The app ended its own session only; the IdP session was still valid and the next login was skipped |
| Every app asks for the password every time | The login app accepts with `remember: false`; or the apps send `prompt=login` or a small `max_age`; or the IdP cookie is not sent (wrong `SameSite`, cookie blocked, IdP served on several hostnames) |
| A disabled user still uses some apps | Their app sessions were created before the IdP refused new logins and live until they expire |
| Second app's ID token lacks `acr` or `amr` | The login app did not set them when accepting the skipped login; Hydra does not remember them |
| "The IdP session lasts 30 days" in a review, and nobody chose that | Hydra login accepted with `remember_for: 0`, which means `ttl.authentication_session` (720 h) |

## Debugging

- **List the cookies by host.** In DevTools, Application, Cookies: one entry per host. Ask of each: whose session is this, and what is its expiry? The IdP's cookie lives only on the IdP host.
- **Compare `sid` and `auth_time`.** Decode the ID tokens two apps received ([[02 - Inspecting and Validating Tokens Safely]]). Same `sid` and `auth_time` means one IdP session; a different `sid` means a separate login.
- **Read Hydra's login request.** `GET /admin/oauth2/auth/requests/login?login_challenge=…` shows `skip`, `subject`, `session_id` and the original `request_url`, including `prompt` and `max_age`. If `skip` is false when you expected true, one of the five checks above failed.
- **Watch the `Set-Cookie` on the login verifier redirect.** That is the response where Hydra writes `ory_hydra_session`. Its `Max-Age` tells you what `remember_for` really produced.

## When to use federated SSO

| Situation | Choice |
|---|---|
| Several apps you write, all under one registrable domain | One shared session (Kratos) checked by each app or the gateway; no federation needed |
| Off-the-shelf apps that speak OIDC or SAML (Grafana, Airflow, a wiki) | Federated SSO through an OP (Hydra), each app keeping its own session |
| Apps on different sites (`example.com`, `example.net`) | Federated SSO; a shared cookie cannot cross sites |
| One app only | No SSO. A local session, possibly with social login |
| High-risk actions inside an SSO'd app | SSO for entry, plus `max_age` or `acr_values` for the risky action ([[05 - Session Lifetimes, Reauthentication and Step-Up]]) |

## Key takeaways

- SSO is one authentication event at the IdP, reused to start a separate session in each app. The sessions are linked only at login time, through the ID token.
- The IdP session lives behind a cookie on the IdP's host; each app's session lives behind its own cookie. The browser carries the IdP cookie to the IdP only, when an app redirects it there.
- The IdP skips the password prompt only if its session is valid and the request does not demand more (`prompt=login`, an exceeded `max_age`, a mismatched `id_token_hint`).
- Two app sessions from one login share `sid` and `auth_time` in their ID tokens.
- In Hydra, the login app decides with `remember` and `remember_for`; `remember_for: 0` produces a cookie that lasts `ttl.authentication_session` (30 days by default), not a browser session.
- Hydra does not remember `acr` and `amr`; the login app must supply them again on skipped logins.
- With Kratos as the login provider there are two IdP-side sessions, and Hydra remembers a Kratos login for `session.lifespan` by default.

## Common misconceptions

- **"SSO means there is one session."** There is one IdP session and one session per app, with separate lifetimes.
- **"When the IdP session ends, the user is logged out everywhere."** Apps keep their own sessions until they expire or are told to end them.
- **"The app checks with the IdP on every request."** Only a shared-session design (Kratos `whoami`) does that. In federated SSO the app checks once, at login.
- **"The ID token's `iat` tells me when the user logged in."** `iat` is when the token was issued. `auth_time` is when the user authenticated, and on an SSO'd login it can be hours earlier.
- **"`remember_for: 0` in Hydra means a browser-session cookie."** Not in v26.2.0: it means `ttl.authentication_session`.

## Self-check questions

1. In step 3 of the demo, which cookie made SSO happen, which host received it, and why did the wiki never see it?
2. The app's and the wiki's ID tokens have the same `sid` and `auth_time` but different `iat`. What does each fact tell you?
3. List the checks Hydra makes before it sends the login app `skip=true`.
4. Why did deleting `ory_hydra_session` in step 6 not log Asha out of `app.example.com`, and what did it change?
5. A login app accepts every login with `remember: true` and `remember_for: 0`. How long does the IdP session last with default Hydra settings, and does it survive a browser restart?
6. With Kratos as Hydra's login provider and default settings, what `amr` will an RP see, and for how long will Hydra skip the login?

> [!success]- Answers
> 1. `ory_hydra_session`, sent to `auth.example.com` when the wiki redirected the browser there. It is a host-only cookie for `auth.example.com`, so the browser never attaches it to requests for `wiki.example.com`.
> 2. Same `sid`: both ID tokens come from the same session at the OP. Same `auth_time`: no new authentication happened for the wiki; it reused the event from the app login. Different `iat`: each token was issued at its own login.
> 3. No `prompt=login`; a session cookie that decrypts to a login session that is still remembered; if `max_age` is present, the authentication is not older than it; if `id_token_hint` is present, its subject matches the session's subject.
> 4. The app had its own `app_session` and never consults Hydra while it is valid. Deleting the IdP cookie only affects the next app login: the wiki's next login (step 7) got `skip=false` and a password form.
> 5. 720 hours (30 days), the default `ttl.authentication_session`. The cookie has `Max-Age=2592000`, so it is persistent and survives browser restarts.
> 6. `amr` values are Kratos method names such as `password`, not RFC 8176 values; no `acr`. Hydra remembers the login for `session.lifespan`, 24 hours by default, because Kratos sends that as `remember_for`.

## Exercises

1. Run the demo with `-remember-for 300` on the login app. Check the new `Max-Age` of `ory_hydra_session` and confirm in Hydra's admin API that the login session expires after five minutes.
2. Change the login app to accept skipped logins without `acr` and `amr`. Run step 3 and compare the wiki's ID token with the app's.
3. Add a third RP that always sends `prompt=login`. Count how many times Asha types her password across the three apps, and explain why this app gains nothing from SSO.
4. Write a one-paragraph incident note explaining to a non-specialist why a disabled user could still use the wiki for eight hours, using the demo's lifetimes.

## What changed in your mental model?

Before: SSO is "being logged in at the IdP", and apps share that login. After: SSO is a moment, not a state. At each app login the IdP turns one old authentication event into a fresh ID token, and the app starts its own session from it. From then on the app's session and the IdP's session live and die separately, each on its own host with its own lifetime, and only `sid` and `auth_time` record that they were born from the same event.

## Can you explain this to a teammate?

Explain in two minutes, with the cookie jar from step 5 on screen, why "log out" in one app does not log the user out of the IdP, and why "disable the user at the IdP" does not end their app sessions. Use the words *IdP session*, *app session*, *ID token*, `sid` and `auth_time`.

## Red-team this design

> A company runs Hydra as its OP. The login app accepts every login with `remember: true, remember_for: 0` because "zero means the browser session". Each internal app keeps its own session for 7 days. Offboarding is "disable the account in the IdP". The finance app needs a fresh password for payments, so it reads the `iat` claim and refuses ID tokens older than 5 minutes. A new reporting app sends `prompt=login` on every visit "to be safe".

What can go wrong?

> [!success]- Discussion
> - **`remember_for: 0`** gives a 30-day persistent IdP session in Hydra v26.2.0, not a browser session. A shared or stolen laptop stays logged in to the IdP for a month.
> - **Offboarding by disabling the IdP account** leaves every app session alive for up to 7 days. Offboarding needs logout signals or session revocation in each app ([[06 - Offboarding Done Completely]]).
> - **Using `iat` for recency** is wrong: on an SSO'd login `iat` is fresh while `auth_time` may be weeks old. The finance app should send `max_age=300` (or `prompt=login`) and check `auth_time` in the ID token.
> - **`prompt=login` everywhere** removes SSO for the reporting app and trains users to type their password whenever asked, which helps phishing.
> - **Not stated, so ask: does the login app set `acr`?** If it does not, apps cannot tell a password login from a multi-factor one, and the finance app cannot demand more than a password.

## Common interview and system-design question

*"Explain how SSO works between two web apps, and what happens at logout."* A strong answer separates the IdP session from the app sessions, walks through the second app's redirect to the IdP and the skipped login, names `sid` and `auth_time` as the evidence that the second session reuses the first authentication, and states that logout must be propagated explicitly (RP-initiated, front-channel or back-channel logout) because the sessions are independent. Strong candidates mention lifetimes at each layer, `prompt` and `max_age`, and that disabling a user at the IdP does not end existing app sessions.

## What to build next

Do the exercises with the demo, then read [[02 - Logged In Here but Not There]] to see why the IdP cookie reaches the IdP only through a redirect. Hydra's login and consent flow is covered in depth in [[03 - The Login and Consent Challenge Flow]].

**Next:** [[02 - Logged In Here but Not There]]
