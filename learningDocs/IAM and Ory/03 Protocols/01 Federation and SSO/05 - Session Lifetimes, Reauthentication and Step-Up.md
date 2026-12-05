#iam-ory #protocols #kratos

# Session lifetimes, reauthentication and step-up

> [!abstract] What you will learn
> - The timeouts that bound a session (idle, absolute, renewal), what each defends against, and the limits NIST SP 800-63B sets per assurance level.
> - Why "remember me" is a decision about the identity provider (IdP) session, not the app session, in a single sign-on (SSO) setup.
> - How an app forces a fresh login (`prompt=login`, `max_age`) and how it asks for a stronger one (`acr_values`), and what the ID token's `auth_time`, `acr` and `amr` claims tell it back.
> - Why the app, not the IdP, must enforce what it asked for.
> - How Ory Hydra handles `max_age`, `prompt` and `acr_values`, run against a real Hydra, including two non-obvious behaviours: a forced reauthentication gets a new `sid`, and a step-up through a skipped login keeps the old `auth_time`.
> - How Ory Kratos handles session lifespan and privileged (recently authenticated) sessions, run for real.

## The problem

A session is a standing permission: "whoever holds this cookie is Asha". The longer it lives, the longer a stolen cookie works, the longer an unattended laptop stays logged in, and the longer a fired employee keeps access. The shorter it lives, the more often Asha types her password, the more she reuses weak ones, and the more she learns to type them into anything that asks.

And not every action deserves the same proof. Reading a dashboard with yesterday's login is fine. Changing the account's email, adding a new login method or approving a payment is not: an attacker with a stolen session cookie goes straight for exactly those actions, because they turn a temporary foothold into a permanent one.

So a design needs three answers: how long each session lives, when the user must prove presence again, and how the app asks for a stronger proof for one action without logging everyone out.

## Timeouts

[[04 - Sessions in Depth]] introduced the vocabulary; here it is in one table:

| Timeout | Ends the session when | Defends against | OWASP note |
|---|---|---|---|
| Idle (inactivity) | No request for N minutes | Unattended devices, guessed or leaked session IDs that are not in use | "if the attacker is able to hijack a given session, the idle timeout does not limit the attacker's actions, as they can generate activity" ([OWASP Session Management, Idle Timeout](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#idle-timeout)) |
| Absolute (overall) | N hours after login, whatever the activity | A hijacked session being kept alive forever | "limits the amount of time an attacker can use a hijacked session" ([Absolute Timeout](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#absolute-timeout)) |
| Renewal | Every N minutes the session ID is replaced, the session continues | Long-lived reuse of one captured ID | Complements the other two ([Renewal Timeout](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#renewal-timeout)) |

NIST SP 800-63B-4 sets the upper limits by authentication assurance level (AAL):

| AAL | Overall timeout | Inactivity timeout | Source |
|---|---|---|---|
| AAL1 | SHOULD be no more than 30 days | MAY be applied | [§2.1.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal1reauth) |
| AAL2 | SHOULD be no more than 24 hours | SHOULD be no more than 1 hour | [§2.2.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal2reauth) |
| AAL3 | SHALL be no more than 12 hours | SHOULD be no more than 15 minutes | [§2.3.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal3reauth) |

At AAL2, NIST also allows a cheaper reauthentication after an inactivity timeout: "the verifier MAY allow the subscriber to reauthenticate using only a successful password or biometric comparison in conjunction with the session secret" (§2.2.3). And one rule applies everywhere: "Session activity SHALL reset the inactivity timeout, and successful reauthentication during a session SHALL reset both timeouts" ([§5.2](https://pages.nist.gov/800-63-4/sp800-63b.html#sessionreauthn)).

### Timeouts in SSO: three clocks

With federation ([[01 - What SSO Really Means]]) there are at least three sessions, each with its own clock:

```mermaid
flowchart LR
    U["Upstream IdP session<br/>(GitHub, a company IdP)"] -->|"used once at login"| K["Your IdP session<br/>Kratos: session.lifespan"]
    K -->|"used at each app login"| H["Hydra remembered login<br/>remember_for"]
    H -->|"used once at login"| A["App session<br/>the app's own timeout"]
```

NIST is blunt about how independent they are: "Since the IdP and RP manage sessions separately from each other and the federation protocol does not connect the session management between the IdP and RP, the termination of the subscriber's sessions at an IdP and RP are independent of each other" ([SP 800-63B-4 §5.2](https://pages.nist.gov/800-63-4/sp800-63b.html#sessionreauthn)). Consequences:

- The **app's timeout** decides how long a stolen app cookie works in that app.
- The **IdP's timeout** decides how often the user types a password, and how long a stolen IdP cookie can mint new app sessions. It also bounds how fresh the authentication behind each new app session can be.
- **"Remember me"** in an SSO world is a choice about the IdP session: a persistent IdP cookie that survives browser restarts, versus one that dies with the browser. Choosing it per login is a usability feature; making it the default is a policy decision.

## Forcing a fresh login: `prompt` and `max_age`

An OpenID Connect (OIDC) relying party (RP) controls freshness through the authentication request ([OIDC Core §3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest)):

- **`prompt=login`**: "The Authorization Server SHOULD prompt the End-User for reauthentication. If it cannot reauthenticate the End-User, it MUST return an error, typically login_required."
- **`max_age=N`**: the "allowable elapsed time in seconds since the last time the End-User was actively authenticated by the OP. If the elapsed time is greater than this value, the OP MUST attempt to actively re-authenticate the End-User." Also: "Note that max_age=0 is equivalent to prompt=login", and "When max_age is used, the ID Token returned MUST include an auth_time Claim Value."
- **`prompt=none`**: "The Authorization Server MUST NOT display any authentication or consent user interface pages", returning an error such as `login_required` instead. It is the silent "is the user still logged in at the IdP?" check.

The answer comes back in the ID token as **`auth_time`**, the "Time when the End-User authentication occurred" ([OIDC Core §2](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)). NIST requires the IdP to send it: "The IdP SHALL communicate to the RP any information that the IdP has regarding the recency of the subscriber's latest authentication event at the IdP" and suggests the RP can then decide: "If the authentication time is not sufficient for the RP, the RP can request the IdP to prompt the subscriber for a fresh authentication event" ([SP 800-63C-4 §4.7](https://pages.nist.gov/800-63-4/sp800-63c.html#federation-session)).

> [!danger] The RP must check what it asked for
> The request travels through the browser, so an attacker can strip `max_age` or `prompt=login` from it. The RP must compare `auth_time` in the returned ID token with its own requirement (`auth_time + max_age >= now`), not trust that the IdP saw the parameter. The demo's RP does this check.

## Asking for a stronger login: `acr`, `amr` and step-up

Two ID token claims describe *how* the user authenticated ([OIDC Core §2](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)):

- **`acr`** (Authentication Context Class Reference): a string naming the class of authentication the login satisfied. "Parties using this claim will need to agree upon the meanings of the values used." The value `"0"` means no confidence and "SHOULD NOT be used to authorize access to any resource of any monetary value".
- **`amr`** (Authentication Methods References): a list of method identifiers, "For instance, values might indicate that both password and OTP authentication methods were used." Values "SHOULD be from those registered in the IANA Authentication Method Reference Values registry" created by [RFC 8176](https://www.rfc-editor.org/rfc/rfc8176), which defines names such as `pwd`, `otp`, `hwk` (hardware-bound key), `mfa` and `sms`.

The RP asks for a class with **`acr_values`** ("Requested Authentication Context Class Reference values ... in order of preference"). Note the wording in OIDC Core: "The acr Claim is requested as a Voluntary Claim by this parameter." The IdP may return something weaker; the RP decides what to do with it.

**Step-up** is the pattern of logging in at a low level and asking for a higher one only when needed:

```mermaid
sequenceDiagram
    autonumber
    actor B as Asha's browser
    participant R as app.example.com
    participant I as IdP
    B->>R: POST /payments/approve
    Note over R: Session acr is pwd, this action needs mfa
    R-->>B: 302 to IdP /authorize?acr_values=mfa&...
    B->>I: GET /authorize... (IdP session exists)
    I-->>B: "Enter your one-time code" (no password)
    B->>I: code
    I-->>B: 302 back with an authorization code
    B->>R: GET /callback?code=...
    R->>I: token request
    I-->>R: ID token acr=mfa, amr=[pwd, otp]
    Note over R: Check acr, then upgrade the session or allow this one action
```

For APIs, the same idea is standardised by RFC 9470 (OAuth 2.0 Step Up Authentication Challenge): the API answers `401` with `error="insufficient_user_authentication"` and the `acr_values` or `max_age` it needs ([[05 - Step-Up Authentication Challenge]]).

## Seeing it: reauthentication and step-up with Hydra and Kratos

The first part of the demo runs Ory Hydra v26.2.0 with the federation toolkit from [[01 - What SSO Really Means]]. The app's `/login` passes `prompt`, `max_age` and `acr_values` through to Hydra and checks `auth_time` against `max_age` when the ID token comes back. The login app shows a password form, or only a one-time-code form when Hydra says the session exists but the request wants `urn:example:acr:mfa` and the session's `acr` is `urn:example:acr:pwd`. It sets `amr` to `pwd`, or `pwd` plus `otp`.

The second part runs Ory Kratos v26.2.0 with `selfservice.flows.settings.privileged_session_max_age: 5s`, so that a password change requires a login no older than five seconds. It uses Kratos's API flows (the flows for native apps), which need no browser.

`kratos.yml`:

```yaml
dsn: memory
serve:
  public:
    base_url: https://auth.example.com:20110/
    host: 127.0.0.1
    port: 20110
    tls:
      cert: { path: cert.pem }
      key: { path: key.pem }
  admin:
    host: 127.0.0.1
    port: 20111
identity:
  default_schema_id: default
  schemas:
    - id: default
      url: file://./identity.schema.json
session:
  lifespan: 24h
selfservice:
  default_browser_return_url: https://app.example.com:20103/
  flows:
    settings:
      ui_url: https://app.example.com:20103/settings
      privileged_session_max_age: 5s
    login:
      ui_url: https://app.example.com:20103/login
  methods:
    password:
      enabled: true
secrets:
  cookie: [local-demo-cookie-secret-not-for-production]
  cipher: [32-char-local-demo-cipher-secret]
log:
  level: error
```

`run.sh` (Hydra configuration and users are the same as in [[01 - What SSO Really Means]]):

```bash
#!/usr/bin/env bash
# Reauthentication and step-up: max_age, prompt=login, acr_values with Hydra; privileged sessions with Kratos.
set -u
cd "$(dirname "$0")"
. ../01-00-fedkit/lib.sh
build_kit
make_certs "DNS:auth.example.com,DNS:login.example.com,DNS:app.example.com"
: > server.log
hydra_up hydra.yml
hydra_client '{"client_id":"app","client_secret":"app-secret","redirect_uris":["https://app.example.com:20103/callback"],
  "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid email","token_endpoint_auth_method":"client_secret_basic"}'
start server.log $FEDKIT login -users users.json -cert cert.pem -key key.pem
start server.log $FEDKIT rp -name app -listen 127.0.0.1:20103 -public https://app.example.com:20103 -client-id app -client-secret app-secret
wait_url https://127.0.0.1:20102/login; wait_url https://127.0.0.1:20103/whoami; logs 0.1 > /dev/null
APP=https://app.example.com:20103
password_form() { # submit the login form the browser is looking at
  visit POST https://login.example.com:20102/login --data-urlencode "challenge=$(qparam "$LAST_URL" login_challenge)" -d username=asha -d password=asha-demo-password -d remember=true "$@"
}
otp_form() { visit POST https://login.example.com:20102/login --data-urlencode "challenge=$(qparam "$LAST_URL" login_challenge)" -d otp=246810 -d remember=true; }
echo "Hydra: $($HYDRA version | head -1 | tr -s ' ')"

step "1. Asha signs in to app.example.com with her password"
visit GET $APP/login; password_form; logs

step "2. Ten seconds later the app asks for a login no older than 60 seconds (max_age=60)"
sleep 10; visit GET "$APP/login?max_age=60"; logs

step "3. The app asks for a login no older than 5 seconds (max_age=5)"
visit GET "$APP/login?max_age=5"; logs
password_form; logs

step "4. Two seconds later the app forces a fresh login (prompt=login)"
sleep 2; visit GET "$APP/login?prompt=login"; logs
password_form; logs

step "5. The app needs a second factor for a sensitive page (acr_values=urn:example:acr:mfa)"
visit GET "$APP/login?acr_values=urn:example:acr:mfa"; logs
otp_form; logs

step "6. Silent check: prompt=none with max_age=1, two seconds later"
sleep 2; visit GET "$APP/login?prompt=none&max_age=1"; logs

step "Hydra's session cookie after step 5"
jar | grep ory_hydra_session

# ---- Kratos: the same ideas inside a first-party session
echo; echo "Kratos: $("$KRATOS" version | grep -i '^Version' | tr -s '\t ' ' ') (built from the v26.2.0 tag), settings.privileged_session_max_age=5s"
start kratos.log "$KRATOS" serve --sqa-opt-out -c kratos.yml
wait_url http://127.0.0.1:20111/health/ready
KR=https://auth.example.com:20110
k() { curl -s --cacert cert.pem --connect-to ::127.0.0.1: "$@"; }
curl -s -X POST -H 'Content-Type: application/json' http://127.0.0.1:20111/admin/identities -d '{"schema_id":"default",
  "traits":{"email":"asha@example.com"},"credentials":{"password":{"config":{"password":"asha-kratos-password-1"}}}}' > /dev/null
api_login() { # api_login [refresh]: native (API) login flow, returns the session token
  local q=""; [ -n "${1:-}" ] && q="?refresh=true"
  local flow; flow=$(k ${TOKEN:+-H "X-Session-Token: $TOKEN"} "$KR/self-service/login/api$q" | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
  k -H 'Content-Type: application/json' ${TOKEN:+-H "X-Session-Token: $TOKEN"} "$KR/self-service/login?flow=$flow" \
    -d '{"method":"password","identifier":"asha@example.com","password":"'"${PW:-asha-kratos-password-1}"'"}'
}
show_session() {
  k -H "X-Session-Token: $TOKEN" "$KR/sessions/whoami" | python3 -c '
import sys,json; s=json.load(sys.stdin)
print("  session", s["id"][:8], "aal", s["authenticator_assurance_level"], "authenticated_at", s["authenticated_at"][11:19],
      "expires_at", s["expires_at"][:19], "methods", [(m["method"], m["completed_at"][11:19]) for m in s["authentication_methods"]])'
}
change_password() {
  local flow; flow=$(k -H "X-Session-Token: $TOKEN" "$KR/self-service/settings/api" | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
  k -H 'Content-Type: application/json' -H "X-Session-Token: $TOKEN" "$KR/self-service/settings?flow=$flow" \
    -d '{"method":"password","password":"'"$1"'"}' | python3 -c '
import sys,json; d=json.load(sys.stdin)
if "error" in d: print("  settings: HTTP", d["error"]["code"], d["error"]["id"], "-", d["error"]["reason"][:70])
else: print("  settings: state", d.get("state"), "-", [m["text"] for m in d["ui"].get("messages",[])], [m["text"] for n in d["ui"]["nodes"] for m in n.get("messages",[])])'
}

step "7. Kratos: Asha logs in (API flow) and changes her password at once"
TOKEN=""; TOKEN=$(api_login | python3 -c 'import sys,json; print(json.load(sys.stdin)["session_token"])')
show_session; change_password "a-new-long-passphrase-2"

step "8. Six seconds later she tries to change it again"
sleep 6; show_session; change_password "a-new-long-passphrase-3"

step "9. She re-enters her password (login flow with refresh=true) and retries"
PW=a-new-long-passphrase-2 api_login refresh > /dev/null; show_session; change_password "a-new-long-passphrase-3"
```

Output (Ory Hydra v26.2.0 and Ory Kratos built from the v26.2.0 tag with `-tags sqlite`, which reports its version as `master`; captured 2026-11-29):

```text
Hydra: Version: v26.2.0

# 1. Asha signs in to app.example.com with her password
  GET  https://app.example.com:20103/login -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=3jaGBTfu9viw7y...&code_challenge_method=S256&nonce=3IBJejMIU6rbxN...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=zQyovQeLmFrKLx... -> 302
  GET  https://login.example.com:20102/login?login_challenge=RUhuqE5pKxwi6T... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="RUhuqE5pKxwi6T...=">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  POST https://login.example.com:20102/login -> 303
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=3jaGBTfu9viw7y...&code_challenge_method=S256&login_verifier=AsUNylt167Gu9s...&nonce=3IBJejMIU6rbxN...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=zQyovQeLmFrKLx... -> 302
  GET  https://login.example.com:20102/consent?consent_challenge=BsKkdUxWkLAVdm... -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=3jaGBTfu9viw7y...&code_challenge_method=S256&consent_verifier=PWVzx8wdN3Xx_H...&nonce=3IBJejMIU6rbxN...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=zQyovQeLmFrKLx... -> 303
  GET  https://app.example.com:20103/callback?code=ory_ac_H3-caYk...&scope=openid+email&state=zQyovQeLmFrKLx... -> 302
  GET  https://app.example.com:20103/ -> 200
         app: hello asha (sid 735a47c0-a5e2-40ee-8469-ff8bdc7f6098, auth_time 03:45:38, acr urn:example:acr:pwd)

  | [app] redirecting to the authorization endpoint
  | [login] login request: client=app skip=false subject="" prompt="" max_age="" acr_values=[]
  | [login]   no usable login session: showing the password form
  | [login]   asha authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=true remember_for=0
  | [login] consent request: client=app subject=asha scope=openid email: first-party client, granting
  | [app] ID token valid: sub=asha sid=735a47c0-a5e2-40ee-8469-ff8bdc7f6098 auth_time=03:45:38 iat=03:45:38 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [app] local session started for asha
  | [app] GET / with a local session for asha

# 2. Ten seconds later the app asks for a login no older than 60 seconds (max_age=60)
  GET  https://app.example.com:20103/login?max_age=60 -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=uWMeZkLgcf-NZS...&code_challenge_method=S256&max_age=60&nonce=Fvk259hVRVz3Mv...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=TW_hu8a24I92fl... -> 302
  GET  https://login.example.com:20102/login?login_challenge=ThdSWbl6Np0Ddh... -> 303
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=uWMeZkLgcf-NZS...&code_challenge_method=S256&login_verifier=CthzdHSOQOpSXQ...&max_age=60&nonce=Fvk259hVRVz3Mv...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=TW_hu8a24I92fl... -> 302
  GET  https://login.example.com:20102/consent?consent_challenge=HCim7ihhIi3qSG... -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=uWMeZkLgcf-NZS...&code_challenge_method=S256&consent_verifier=I_Bk794NlJniLO...&max_age=60&nonce=Fvk259hVRVz3Mv...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=TW_hu8a24I92fl... -> 303
  GET  https://app.example.com:20103/callback?code=ory_ac_wynlfxZ...&scope=openid+email&state=TW_hu8a24I92fl... -> 302
  GET  https://app.example.com:20103/ -> 200
         app: hello asha (sid 735a47c0-a5e2-40ee-8469-ff8bdc7f6098, auth_time 03:45:38, acr urn:example:acr:pwd)

  | [app] redirecting to the authorization endpoint max_age=60
  | [login] login request: client=app skip=true subject="asha" prompt="" max_age="60" acr_values=[]
  | [login]   Hydra already has a login session for asha: accepting without a password (acr=urn:example:acr:pwd)
  | [login] consent request: client=app subject=asha scope=openid email: first-party client, granting
  | [app] ID token valid: sub=asha sid=735a47c0-a5e2-40ee-8469-ff8bdc7f6098 auth_time=03:45:38 iat=03:45:49 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [app] local session started for asha
  | [app] GET / with a local session for asha

# 3. The app asks for a login no older than 5 seconds (max_age=5)
  GET  https://app.example.com:20103/login?max_age=5 -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=2t9tvhA9h_kLxK...&code_challenge_method=S256&max_age=5&nonce=mhennfox7bK8xk...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=FHNqa9XziX0NDl... -> 302
  GET  https://login.example.com:20102/login?login_challenge=XrTQ_uu9ZrRjOn... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="XrTQ_uu9ZrRjOn...">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  | [app] redirecting to the authorization endpoint max_age=5
  | [login] login request: client=app skip=false subject="" prompt="" max_age="5" acr_values=[]
  | [login]   no usable login session: showing the password form
  POST https://login.example.com:20102/login -> 303
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=2t9tvhA9h_kLxK...&code_challenge_method=S256&login_verifier=oGKHp0whOEmHRO...&max_age=5&nonce=mhennfox7bK8xk...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=FHNqa9XziX0NDl... -> 302
  GET  https://login.example.com:20102/consent?consent_challenge=6DgUNF3ebWiBkc... -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=2t9tvhA9h_kLxK...&code_challenge_method=S256&consent_verifier=Fp_kJAN5T1b1NV...&max_age=5&nonce=mhennfox7bK8xk...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=FHNqa9XziX0NDl... -> 303
  GET  https://app.example.com:20103/callback?code=ory_ac_YkrJrPV...&scope=openid+email&state=FHNqa9XziX0NDl... -> 302
  GET  https://app.example.com:20103/ -> 200
         app: hello asha (sid cad6c788-9d2e-4bfe-b93e-e76101e2d3ac, auth_time 03:45:49, acr urn:example:acr:pwd)

  | [login]   asha authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=true remember_for=0
  | [login] consent request: client=app subject=asha scope=openid email: first-party client, granting
  | [app] ID token valid: sub=asha sid=cad6c788-9d2e-4bfe-b93e-e76101e2d3ac auth_time=03:45:49 iat=03:45:50 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [app] local session started for asha
  | [app] GET / with a local session for asha

# 4. Two seconds later the app forces a fresh login (prompt=login)
  GET  https://app.example.com:20103/login?prompt=login -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=tTRbiJu7HDLsoh...&code_challenge_method=S256&nonce=YXIv4YuzrBV-eJ...&prompt=login&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=7LR1nYGfjXG9KL... -> 302
  GET  https://login.example.com:20102/login?login_challenge=tMh87OxeI4ZFzq... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="tMh87OxeI4ZFzq...==">
         <input name="username" value=""> <input name="password" type="password" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  | [app] redirecting to the authorization endpoint prompt=login
  | [login] login request: client=app skip=false subject="" prompt="login" max_age="" acr_values=[]
  | [login]   no usable login session: showing the password form
  POST https://login.example.com:20102/login -> 303
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=tTRbiJu7HDLsoh...&code_challenge_method=S256&login_verifier=PXB9Lg8RpAVYdz...&nonce=YXIv4YuzrBV-eJ...&prompt=login&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=7LR1nYGfjXG9KL... -> 302
  GET  https://login.example.com:20102/consent?consent_challenge=2dAaUv0rGmek4T... -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=tTRbiJu7HDLsoh...&code_challenge_method=S256&consent_verifier=EWj8NaMekM25pI...&nonce=YXIv4YuzrBV-eJ...&prompt=login&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=7LR1nYGfjXG9KL... -> 303
  GET  https://app.example.com:20103/callback?code=ory_ac_NshWqAz...&scope=openid+email&state=7LR1nYGfjXG9KL... -> 302
  GET  https://app.example.com:20103/ -> 200
         app: hello asha (sid ea2aa27a-50e7-4ebf-ae9b-938bc0812836, auth_time 03:45:52, acr urn:example:acr:pwd)

  | [login]   asha authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=true remember_for=0
  | [login] consent request: client=app subject=asha scope=openid email: first-party client, granting
  | [app] ID token valid: sub=asha sid=ea2aa27a-50e7-4ebf-ae9b-938bc0812836 auth_time=03:45:52 iat=03:45:52 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [app] local session started for asha
  | [app] GET / with a local session for asha

# 5. The app needs a second factor for a sensitive page (acr_values=urn:example:acr:mfa)
  GET  https://app.example.com:20103/login?acr_values=urn:example:acr:mfa -> 302
  GET  https://auth.example.com:20100/oauth2/auth?acr_values=urn%3Aexample%...&client_id=app&code_challenge=Co3FGaKt6UYlb2...&code_challenge_method=S256&nonce=SjJH7SIFo3FL18...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=6eV1C9shiuLGc5... -> 302
  GET  https://login.example.com:20102/login?login_challenge=8DU8-jfLbcH-Nc... -> 200
         <!doctype html><title>Sign in</title>
         <form method="post" action="/login"><input type="hidden" name="challenge" value="8DU8-jfLbcH-Nc...==">
         <p>Signed in as asha. This app needs a second factor.</p>
         <input name="otp" value="">
         <input type="hidden" name="remember" value="true"><button>Sign in</button></form>

  | [app] redirecting to the authorization endpoint acr_values=urn:example:acr:mfa
  | [login] login request: client=app skip=true subject="asha" prompt="" max_age="" acr_values=[urn:example:acr:mfa]
  | [login]   session exists but acr="urn:example:acr:pwd" does not satisfy [urn:example:acr:mfa]: asking for a second factor (step-up)
  POST https://login.example.com:20102/login -> 303
  GET  https://auth.example.com:20100/oauth2/auth?acr_values=urn%3Aexample%...&client_id=app&code_challenge=Co3FGaKt6UYlb2...&code_challenge_method=S256&login_verifier=bewa7bUyhtqwW9...&nonce=SjJH7SIFo3FL18...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=6eV1C9shiuLGc5... -> 302
  GET  https://login.example.com:20102/consent?consent_challenge=8hsmXxkVKQP9d7... -> 302
  GET  https://auth.example.com:20100/oauth2/auth?acr_values=urn%3Aexample%...&client_id=app&code_challenge=Co3FGaKt6UYlb2...&code_challenge_method=S256&consent_verifier=IXxeylHF6Jk7Pm...&nonce=SjJH7SIFo3FL18...&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=6eV1C9shiuLGc5... -> 303
  GET  https://app.example.com:20103/callback?code=ory_ac_svBuql8...&scope=openid+email&state=6eV1C9shiuLGc5... -> 302
  GET  https://app.example.com:20103/ -> 200
         app: hello asha (sid ea2aa27a-50e7-4ebf-ae9b-938bc0812836, auth_time 03:45:52, acr urn:example:acr:mfa)

  | [login]   asha authenticated (amr=[pwd otp] acr=urn:example:acr:mfa); accepting with remember=true remember_for=0
  | [login] consent request: client=app subject=asha scope=openid email: first-party client, granting
  | [app] ID token valid: sub=asha sid=ea2aa27a-50e7-4ebf-ae9b-938bc0812836 auth_time=03:45:52 iat=03:45:53 acr="urn:example:acr:mfa" amr=[pwd otp] email=asha@example.com
  | [app] local session started for asha
  | [app] GET / with a local session for asha

# 6. Silent check: prompt=none with max_age=1, two seconds later
  GET  https://app.example.com:20103/login?prompt=none&max_age=1 -> 302
  GET  https://auth.example.com:20100/oauth2/auth?client_id=app&code_challenge=PMJZAhXX72Xm8e...&code_challenge_method=S256&max_age=1&nonce=BtDrA_x4BK6qqn...&prompt=none&redirect_uri=https%3A%2F%2F...&response_type=code&scope=openid+email&state=ffQdoeUJWeVq9E... -> 303
  GET  https://app.example.com:20103/callback?error=login_required&error_description=The+Authorization+Server+requires+End-User+authentication.+Request+failed+because+prompt+is+set+to+%27none%27+and+authentication+time+reached+%27max_age%27.&state=ffQdoeUJWeVq9E... -> 400
         login_required: The Authorization Server requires End-User authentication. Request failed because prompt is set to 'none' and authentication time reached 'max_age'.

  | [app] redirecting to the authorization endpoint prompt=none max_age=1
  | [app] callback with error=login_required: The Authorization Server requires End-User authentication. Request failed because prompt is set to 'none' and authentication time reached 'max_age'.

# Hydra's session cookie after step 5
  auth.example.com       ory_hydra_session                    expires 2026-12-29 03:45

Kratos: Version: master (built from the v26.2.0 tag), settings.privileged_session_max_age=5s

# 7. Kratos: Asha logs in (API flow) and changes her password at once
  session 9a85fad5 aal aal1 authenticated_at 03:45:57 expires_at 2026-11-30T03:45:57 methods [('password', '03:45:57')]
  settings: state success - ['Your changes have been saved!'] []

# 8. Six seconds later she tries to change it again
  session 9a85fad5 aal aal1 authenticated_at 03:45:57 expires_at 2026-11-30T03:45:57 methods [('password', '03:45:57')]
  settings: HTTP 403 session_refresh_required - The login session is too old and thus not allowed to update these fiel

# 9. She re-enters her password (login flow with refresh=true) and retries
  session 9a85fad5 aal aal1 authenticated_at 03:46:03 expires_at 2026-11-30T03:46:03 methods [('password', '03:45:57'), ('password', '03:46:03')]
  settings: state success - ['Your changes have been saved!'] []
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

A second run produced the same sequence of decisions. Times, `sid` values, session IDs and all challenges and codes differ per run.

### Reading the output

**Step 1: a normal login.** `auth_time` is the moment of the password; `acr` is `urn:example:acr:pwd`, `amr` is `[pwd]`.

**Step 2: `max_age=60` is satisfied.** Eleven seconds later Hydra sent the login app `skip=true` and the ID token kept the original `auth_time` with a newer `iat`. The RP checked `auth_time + 60 >= now` and accepted. SSO and freshness requirements coexist.

**Step 3: `max_age=5` is not.** The authentication was 11 seconds old, so Hydra sent `skip=false` and the user typed the password. The ID token has a new `auth_time`. Look at the `sid`: it **changed**. Hydra's forced reauthentication started a new login session (in `requestAuthentication`, an exceeded `max_age` forwards the request with no session, and `forwardAuthenticationRequest` then generates a fresh session ID) and the cookie now points to it. Any app that logs out by `sid` ([[06 - Logout and Why It Is Hard]]) must expect the `sid` to change across reauthentications.

**Step 4: `prompt=login` forces it unconditionally.** Same result: `skip=false`, password, new `auth_time`, new `sid`.

**Step 5: step-up.** With `acr_values=urn:example:acr:mfa`, Hydra still sent `skip=true` (a valid session existed); the login app saw that the session's `acr` was only `pwd` and asked for the one-time code alone. The new ID token has `acr=urn:example:acr:mfa` and `amr=[pwd otp]`, **but the same `auth_time` and `sid` as step 4**. Hydra keeps the original authentication time whenever a login is accepted with `skip=true` (`acceptOAuth2LoginRequest` in `consent/handler.go` sets a new `authenticated_at` only for non-skipped logins). So an RP that wants both a stronger and a fresher login must send `acr_values` together with `max_age` (or `prompt=login`), and check both claims.

**Step 6: a silent check fails cleanly.** `prompt=none&max_age=1`, two seconds after the last authentication, came straight back to the callback with `error=login_required`; Hydra showed no page. This is what an app gets when it asks "is she still there?" and the answer is "not recently enough".

**Hydra's cookie** still expires 30 days out: none of this changed the IdP session lifetime, which comes from `remember_for` and `ttl.authentication_session` ([[01 - What SSO Really Means]]).

**Steps 7 to 9: Kratos's privileged session.** Right after login, the password change succeeded. Six seconds later the same request on the same session failed with `403 session_refresh_required`: the session was still valid (`expires_at` a day away) but its `authenticated_at` was older than `privileged_session_max_age`. After a login flow with `refresh=true` on the same session token, the session kept its ID, gained a second `password` entry in its authentication methods, got a new `authenticated_at`, and the password change succeeded. In this run `expires_at` also moved forward to 24 hours after the refresh.

## How it looks in Ory

### Hydra

| Feature | v26.2.0 behaviour |
|---|---|
| `prompt=login` | The existing session is ignored; the login app gets `skip=false` (`requestAuthentication`, `consent/strategy_default.go`) |
| `max_age` | If the session's authentication is older, `skip=false`; with `prompt=none`, error `login_required`. When the ID token is generated, Hydra also refuses (server error) if `auth_time` does not satisfy `max_age` (`fosite/handler/openid/strategy_jwt.go`) |
| `prompt=none` | Error `login_required` if there is no usable session |
| `acr_values` | Passed to the login app in `oidc_context.acr_values`. Hydra does not enforce it. If it was requested and the login app sets no `acr`, Hydra puts `"0"` in the ID token (`strategy_jwt.go`) |
| `acr`, `amr` | Whatever the login app sends in the accept-login body, for this login only; Hydra does not store them with the remembered session |
| `auth_time` | Set when a login is accepted with `skip=false`; kept unchanged on skipped logins |

With Kratos as the login provider ([[09 - Hydra and Kratos Together]]), Kratos sends `amr` as its own method names (`password`, `oidc`, `totp`, `webauthn`, …) and sends no `acr`. Step-up across the Hydra boundary then means: the login UI reads `oidc_context.acr_values`, asks Kratos for a higher AAL, and sets `acr` itself when accepting.

### Kratos

| Setting | Default (v26.2.0 `embedx/config.schema.json`) | Meaning |
|---|---|---|
| `session.lifespan` | `24h` | Absolute lifetime of a session; there is no idle timeout in Kratos |
| `session.earliest_possible_extend` | unset | How close to expiry a session may be extended |
| `session.cookie.persistent` | `true` | The cookie survives browser restarts |
| `selfservice.flows.settings.privileged_session_max_age` | `1h` | Maximum age of the last authentication for changing credentials and other protected settings |
| `selfservice.flows.settings.required_aal` and `session.whoami.required_aal` | `highest_available` | Whether the user must use their second factor (AAL2) when they have one configured |

A Kratos session records `authenticated_at`, `authenticator_assurance_level` (`aal1` or `aal2`) and `authentication_methods`, all visible in `GET /sessions/whoami`. Reauthentication is a login flow with `refresh=true` on the existing session; step-up to a second factor is a login flow with `aal=aal2` ([[08 - MFA, Passkeys and Step-Up in Kratos]]). Your own apps can enforce freshness the same way Kratos does for settings: read `authenticated_at` from `whoami` and, if it is too old, send the user to a refresh login.

> [!warning] Trap: Kratos sessions have no idle timeout
> With defaults a Kratos session lives 24 hours whether or not it is used, and the cookie is persistent. That is within NIST's AAL2 overall limit, but NIST's AAL2 inactivity guidance (1 hour) has to be implemented elsewhere: in each app's own session, or by your UI calling a refresh login after inactivity.

## In the homelab

If Grafana and Airflow log in through Hydra (one of the options in [[09 - Grafana and Airflow via OIDC]]), the capstone has four lifetimes: the Kratos session, Hydra's remembered login (Kratos sets `remember_for` to its own `session.lifespan` when it accepts Hydra logins), and Grafana's and Airflow's own sessions. Which values to use, and which actions should demand a fresh login or a second factor (for example Grafana admin changes, Airflow DAG triggers, linking a new GitHub account), are your decisions (Kratos's session lifetime is decision D5 in [[03 - Capstone Identity Schema and Data Model]]), with these trade-offs:

| Option | Pros | Cons |
|---|---|---|
| Long IdP session (days), short app sessions (hours) | Few password prompts; apps recheck the IdP often | A stolen IdP cookie mints new app sessions for days |
| Short IdP session (hours), long app sessions | A stolen IdP cookie expires soon | Users stay in apps long after leaving; offboarding is slower |
| Both short, plus step-up for admin actions | Matches NIST AAL2 most closely | More prompts; every app must support `max_age` or `acr_values` |

## Failure modes

| Symptom | Likely cause |
|---|---|
| Users "log in again" and are never asked for a password | The app's reauthentication relied on its own session ending, while the IdP session was still valid and the login was skipped. Use `prompt=login` or `max_age` |
| `max_age` is set but stale logins are accepted | The RP does not check `auth_time`; someone stripped the parameter, or the IdP ignored it |
| Step-up "worked" but `auth_time` is old | Hydra kept `auth_time` on a skipped login; add `max_age` to the step-up request |
| Logout by `sid` misses sessions after a reauthentication | The reauthentication created a new Hydra login session with a new `sid` |
| ID tokens carry `acr: "0"` | `acr_values` was requested and the login app set no `acr` |
| Kratos settings fail with `session_refresh_required` | Working as designed: the last authentication is older than `privileged_session_max_age`; send the user to a login flow with `refresh=true` |
| Users complain about too many prompts after enabling MFA | `required_aal: highest_available` on `whoami` for every app, instead of only for sensitive ones |

## Debugging

- **Decode the ID token and compare `auth_time`, `iat`, `acr`, `amr` and `sid`** with what the app asked for ([[02 - Inspecting and Validating Tokens Safely]]).
- **Read Hydra's login request** (`GET /admin/oauth2/auth/requests/login?login_challenge=…`): `skip`, `request_url` (with `prompt`, `max_age`, `acr_values`) and `oidc_context.acr_values` show what the login app was asked to do.
- **For Kratos, call `whoami`** and read `authenticated_at`, `authenticator_assurance_level` and `authentication_methods`.
- **Write down every session lifetime in the chain** (upstream IdP, Kratos, Hydra, each app) with where it is configured. Most "why am I still logged in" questions are answered by that list.

## When to require what

| Action | Requirement |
|---|---|
| Browsing, reading | The app session, whatever its age |
| Changing profile data that does not affect login | A session within the app's normal lifetime |
| Changing email, password, second factor, linked logins, recovery settings | A recent authentication (minutes): `max_age` or `prompt=login` at the IdP, Kratos `privileged_session_max_age` |
| Payments, admin actions, exporting data | A recent authentication at a higher class: `acr_values` plus `max_age`, checked in the ID token; or Kratos `aal2` |
| An API that needs a stronger login | RFC 9470 step-up challenge |

## Key takeaways

- Sessions need an absolute timeout, usually an idle timeout, and NIST sets upper limits per AAL (AAL2: 24 hours overall, 1 hour idle).
- In SSO there are several independent clocks; the IdP's decides password prompts and how long a stolen IdP cookie can mint app sessions.
- `prompt=login` and `max_age` ask for a fresh login; `acr_values` asks for a stronger one; `auth_time`, `acr` and `amr` report what happened. The RP must check them.
- In Hydra v26.2.0, a forced reauthentication gets a new `sid`, and a step-up accepted with `skip=true` keeps the old `auth_time`.
- Hydra does not enforce `acr_values` and does not remember `acr` or `amr`; the login app and the RP do that work.
- Kratos sessions have an absolute lifespan (24 hours) and no idle timeout; sensitive settings need a recent authentication (`privileged_session_max_age`, 1 hour by default), refreshed with a `refresh=true` login on the same session.

## Common misconceptions

- **"Logging out of the app and back in proves the user is present."** Not if the IdP session silently re-logs them in.
- **"The IdP enforces `max_age` and `acr_values`, so the app need not check."** The request can be altered, and IdPs may treat `acr_values` as a hint. Check the ID token.
- **"`iat` is the login time."** `auth_time` is. On SSO'd and stepped-up logins they differ.
- **"An idle timeout stops a session hijacker."** The hijacker can keep the session busy; only an absolute timeout bounds them.
- **"MFA once at login is enough for everything."** Sensitive actions should still demand a recent authentication.

## Self-check questions

1. In step 2, why was `max_age=60` satisfied without a password, and what did the RP check?
2. Why did the `sid` change in steps 3 and 4 but not in step 5?
3. After the step-up in step 5, `acr` is `mfa` but `auth_time` is unchanged. Why, and what should an RP add to its request if it wants a fresh second factor?
4. What happens if an RP sends `acr_values` to Hydra and the login app ignores it?
5. In step 8, the Kratos session was valid for another day. Why was the password change refused?
6. What are NIST's AAL2 limits for overall and inactivity timeouts, and which of them does a default Kratos session not implement?

> [!success]- Answers
> 1. The authentication was about 11 seconds old, less than 60, so Hydra skipped the login and kept the original `auth_time`. The RP checked that `auth_time + 60` was not earlier than the current time.
> 2. In steps 3 and 4, Hydra ignored the existing session (exceeded `max_age`, `prompt=login`), so the new login created a new login session with a new ID. In step 5 the login was skipped, so the existing session and its `sid` were reused.
> 3. Hydra keeps `authenticated_at` on logins accepted with `skip=true`, and the step-up went through a skipped login. Add `max_age` (or `prompt=login`) to the step-up request and check both `acr` and `auth_time`.
> 4. Hydra passes `acr_values` to the login app but does not enforce it. If the login app sets no `acr`, Hydra puts `"0"` in the ID token; the RP must reject it for actions that need more.
> 5. Its `authenticated_at` was older than `privileged_session_max_age` (5 seconds in the demo), which Kratos requires for credential changes. Session validity and recency are different checks.
> 6. Overall no more than 24 hours, inactivity no more than 1 hour. Kratos has a 24-hour lifespan by default but no inactivity timeout.

## Exercises

1. Add `max_age=60` to the step-up request in step 5 after a 70-second pause. Show that the login app now asks for the password and the code, and that `auth_time` moves.
2. Make the login app ignore `acr_values` and set no `acr`. Show the `"0"` value in the ID token and make the RP reject it.
3. In the Kratos part, set `privileged_session_max_age: 1m` and find, by experiment, whether reading `whoami` changes `authenticated_at`.
4. Write a one-page session policy for the homelab using NIST's AAL2 limits: the four lifetimes and three actions that require step-up.

## What changed in your mental model?

Before: a session is valid or not, and a login is a login. After: a session has an age, an assurance level and several clocks, and different actions ask different questions of it. "Is she logged in?" is answered by the app session; "did she prove it recently?" by `auth_time`; "did she prove it strongly?" by `acr` and `amr`. The app must ask the IdP for what it needs and check the answer itself.

## Can you explain this to a teammate?

Explain in two minutes, with steps 3 and 5 of the demo, why "require MFA for payments" needs `acr_values` *and* `max_age`, and why the app must read `acr` and `auth_time` from the ID token instead of trusting the request. Use *step-up*, *acr*, *amr* and *auth_time*.

## Red-team this design

> An admin console uses the company IdP. Sessions last 30 days and are refreshed on every request. To protect admin actions, the console redirects to the IdP with `acr_values=mfa` and trusts that the IdP enforced it; it does not read the ID token's `acr`. Logout is by `sid`, stored at first login. Changing a user's email requires only a valid session.

What can go wrong?

> [!success]- Discussion
> - **30-day sliding sessions** never expire while used, so a hijacked cookie lives forever. Add an absolute timeout within NIST's limits.
> - **Not checking `acr`**: an attacker can drop `acr_values` from the redirect, or the IdP may return a weaker class (in Hydra, `acr: "0"` if the login app sets none). Check `acr` and `auth_time`.
> - **Step-up without `max_age`** can be satisfied with an old authentication.
> - **Stored `sid` from first login**: after any reauthentication the IdP may issue a new `sid` (Hydra does), so logout notifications for the new session are missed. Update `sid` on every login.
> - **Email change with only a valid session** lets a session thief take over the account through recovery. Require a recent authentication.

## Common interview and system-design question

*"How would you design session lifetimes and step-up authentication for a banking web app that uses SSO?"* A strong answer separates the IdP session from the app session, sets absolute and idle timeouts within NIST AAL2 limits, requires `max_age` and `acr_values` for payments and credential changes, verifies `auth_time` and `acr` in the ID token, mentions RFC 9470 for APIs, and explains the user-experience cost of each prompt. Strong candidates note that `sid` can change on reauthentication and that "remember me" should affect only the IdP session.

## What to build next

Do exercise 1, then read [[06 - Logout and Why It Is Hard]]: ending sessions is the other half of managing them. For APIs, continue with [[05 - Step-Up Authentication Challenge]].

**Next:** [[06 - Logout and Why It Is Hard]]
