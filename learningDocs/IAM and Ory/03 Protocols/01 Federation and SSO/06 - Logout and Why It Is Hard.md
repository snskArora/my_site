#iam-ory #protocols #kratos

# Logout and why it is hard

> [!abstract] What you will learn
> - Why logging out of one app does not log you out of single sign-on (SSO), and what "logout" can mean: the app session, the identity provider (IdP) session, or every session.
> - The three OpenID Connect (OIDC) logout specifications: RP-initiated, front-channel and back-channel logout, and what each can and cannot reach.
> - Why front-channel logout depends on third-party cookies, and why back-channel logout is the reliable option for server-side apps.
> - What a logout token is and how a relying party (RP) must validate it.
> - How Ory Hydra v26.2.0 implements logout, run with three apps in headless Chrome, including a logout that silently fails for one app and a logout token that differs from the current specification.
> - What logout cannot do: revoke access tokens already issued, or reach apps that did not register for notifications.

## The problem

Asha signed in once and used three apps ([[01 - What SSO Really Means]]). Now she clicks "Log out" in one of them. What should happen?

- **App-only logout:** the app deletes its own session. The IdP session survives, so the next click on "Log in" signs her straight back in without a password. To Asha it looks like logout is broken.
- **IdP logout:** the app also ends the IdP session. No new app sessions can be minted silently, but the other two apps still hold their own sessions until they time out.
- **Single logout (SLO):** every app session started from that IdP session ends too. This is what most users expect on a shared computer, and it is the hard one.

NIST SP 800-63C-4 states the default plainly: "The IdP terminating the subscriber's session at the IdP will not necessarily terminate any sessions that subscriber might have at downstream RPs. The RP and IdP MAY communicate end-session events to each other if supported by the federation protocol or through shared signaling" ([§4.7](https://pages.nist.gov/800-63-4/sp800-63c.html#federation-session)). And from the user's side: "Users may not realize that ending their session with the RP will not necessarily end their session with the IdP; users will need to explicitly “log out” of the IdP" ([User Mental Models and Beliefs](https://pages.nist.gov/800-63-4/sp800-63c.html#user-mental-models-and-beliefs)).

Single logout is hard because the IdP must tell every app, each app keeps its session in a different place, some apps are unreachable, and the browser increasingly refuses to carry cookies into the cross-site requests that older logout designs rely on ([[02 - Logged In Here but Not There]]).

## The OIDC logout specifications

```mermaid
flowchart TB
    A["app.example.com<br/>user clicks Log out"] -->|"1 RP-initiated: browser redirect<br/>to end_session_endpoint"| I["IdP<br/>ends its own session"]
    I -->|"2a front-channel: hidden iframes<br/>in the user's browser"| P["partner.example.net<br/>frontchannel_logout_uri"]
    I -->|"2b back-channel: server-to-server<br/>POST logout_token"| R["reports.example.com<br/>backchannel_logout_uri"]
    I -->|"3 browser redirect to<br/>post_logout_redirect_uri"| A
```

### RP-initiated logout: the app asks the IdP to log out

[OpenID Connect RP-Initiated Logout 1.0](https://openid.net/specs/openid-connect-rpinitiated-1_0.html#RPLogout): the app redirects the browser to the IdP's `end_session_endpoint` (published in discovery) with:

- `id_token_hint`: "RECOMMENDED. ID Token previously issued by the OP to the RP", proving which session and which app this is about.
- `post_logout_redirect_uri`: where to send the browser afterwards, and `state` to carry through.

Two protections matter. The IdP "SHOULD ask the End-User whether to log out of the OP as well" and "MUST ask the End-User this question if an id_token_hint was not provided", because "Logout requests without a valid id_token_hint value are a potential means of denial of service" ([§2](https://openid.net/specs/openid-connect-rpinitiated-1_0.html#RPLogout), [§6](https://openid.net/specs/openid-connect-rpinitiated-1_0.html#Security)): any page could otherwise log Asha out with an image tag. And the redirect target must be registered: "The OP also MUST NOT perform post-logout redirection if the post_logout_redirect_uri value supplied does not exactly match one of the previously registered post_logout_redirect_uris values" ([§3](https://openid.net/specs/openid-connect-rpinitiated-1_0.html#RedirectionAfterLogout)), otherwise logout becomes an open redirector. The same section adds: "The post-logout redirection is performed after the OP has finished notifying the RPs".

### Front-channel logout: the browser carries the news

[OpenID Connect Front-Channel Logout 1.0](https://openid.net/specs/openid-connect-frontchannel-1_0.html#OPLogout): each app registers a `frontchannel_logout_uri`. At logout, "The OP renders `<iframe src="frontchannel_logout_uri">` in a page", and "the RP clears state associated with the logged-in session, including any cookies and HTML5 local storage" ([§2](https://openid.net/specs/openid-connect-frontchannel-1_0.html#RPLogout)). With `frontchannel_logout_session_required`, the IdP adds `iss` and `sid` to the URL ([§2](https://openid.net/specs/openid-connect-frontchannel-1_0.html#RPLogout)).

The iframe is a cross-site request inside the IdP's page, so the app's cookie is a third-party cookie there. The specification itself warns: "the frontchannel_logout_uri might not be able to access the RP's login state when rendered by the OP in an iframe because the iframe is in a different origin than the OP's page" and recommends that deployments "notify the End-User that the requested RP logouts could not be performed" ([§4.1](https://openid.net/specs/openid-connect-frontchannel-1_0.html#ThirdPartyContent)). It also depends on the user's browser staying on the logout page long enough for every iframe to load.

### Back-channel logout: the IdP calls each app's server

[OpenID Connect Back-Channel Logout 1.0 (incorporating errata set 1)](https://openid.net/specs/openid-connect-backchannel-1_0.html): each app registers a `backchannel_logout_uri`, and the IdP's server POSTs a **logout token** to it. No browser, no cookies. The front-channel specification notes back-channel "is not known to be affected by these developments" (§4.1).

The logout token is a signed JSON Web Token (JWT) "similar to an ID Token" ([§2.4](https://openid.net/specs/openid-connect-backchannel-1_0.html#LogoutToken)):

| Claim | Requirement |
|---|---|
| `iss`, `aud`, `iat`, `jti` | REQUIRED |
| `exp` | REQUIRED |
| `events` | REQUIRED, containing `http://schemas.openid.net/event/backchannel-logout` |
| `sub`, `sid` | "A Logout Token MUST contain either a sub or a sid Claim, and MAY contain both" |
| `nonce` | "MUST NOT be present", so a logout token cannot be replayed as an ID token |
| Header `typ` | "RECOMMENDED that Logout Tokens be explicitly typed" as `logout+jwt` |

The RP validates it like an ID token (signature, `alg`, `iss`, `aud`, `iat`), checks the event and the absence of `nonce`, and may reject a `jti` it has seen ([§2.6](https://openid.net/specs/openid-connect-backchannel-1_0.html#Validation)). It then "locates the session(s) identified by the iss and sub Claims and/or the sid Claim" and clears them; "Refresh tokens issued without the offline_access property to a session being logged out SHOULD be revoked" ([§2.7](https://openid.net/specs/openid-connect-backchannel-1_0.html#BCActions)). It answers `200 OK` ([§2.8](https://openid.net/specs/openid-connect-backchannel-1_0.html#BCResponse)). The specification advises short expiry, "preferably at most two minutes in the future, to prevent captured Logout Tokens from being replayable" ([§4](https://openid.net/specs/openid-connect-backchannel-1_0.html#Security)).

Back-channel has its own requirements: the app must keep **server-side sessions indexed by `sid`** (a purely cookie-based session cannot be found and deleted), and the IdP must be able to reach the app's server.

There is also OIDC Session Management 1.0 (an IdP iframe the app polls with `postMessage`), which suffers the same third-party cookie problems; Hydra does not implement it. See [[07 - Session Management and Logout in OIDC]].

## Seeing it: single logout across three apps

The demo runs Hydra v26.2.0 with the federation toolkit from [[01 - What SSO Really Means]] and three apps, driven by headless Chrome with a real cookie jar:

| App | Site | Session cookie | Front-channel | Back-channel |
|---|---|---|---|---|
| app | `app.example.com` | `SameSite=Lax` | registered | registered, reachable |
| partner | `partner.example.net` (a different site) | `SameSite=None` | registered | registered, reachable |
| reports | `reports.example.com` | `SameSite=Lax` | not registered | registered, **nothing listening** |

Each app keeps server-side sessions indexed by `sid`. Its front-channel endpoint logs whether the session cookie arrived and then ends sessions with that `sid`; its back-channel endpoint validates the logout token, reports which recommended claims are missing, and ends sessions with that `sid`. The whole sequence runs twice: once with Chrome's default cookie settings, and once with third-party cookies blocked.

`run.sh` (the toolkit's `rp.go` and `login.go` are in `demos/03-protocols/01-00-fedkit/`):

```bash
#!/usr/bin/env bash
# Logout across three apps with Hydra: RP-initiated, front-channel and back-channel logout, in headless Chrome.
set -u
cd "$(dirname "$0")"
. ../01-00-fedkit/lib.sh
build_kit
make_certs "DNS:auth.example.com,DNS:login.example.com,DNS:app.example.com,DNS:reports.example.com,DNS:partner.example.net"
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
: > server.log; : > hydra.log
hydra_up hydra.yml
reg() { # reg <client_id> <base URL> <front-channel URI or empty> <back-channel URI>
  local fc=""; [ -n "$3" ] && fc='"frontchannel_logout_uri":"'$3'","frontchannel_logout_session_required":true,'
  hydra_client '{"client_id":"'$1'","client_secret":"'$1'-secret","redirect_uris":["'$2'/callback"],
    "post_logout_redirect_uris":["'$2'/logged-out"],'"$fc"'
    "backchannel_logout_uri":"'$4'","backchannel_logout_session_required":true,
    "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid email"}'
}
reg app https://app.example.com:20103 https://app.example.com:20103/frontchannel-logout http://127.0.0.1:20113/backchannel-logout
reg partner https://partner.example.net:20104 https://partner.example.net:20104/frontchannel-logout http://127.0.0.1:20114/backchannel-logout
reg reports https://reports.example.com:20105 "" http://127.0.0.1:20115/backchannel-logout
start server.log $FEDKIT login -users users.json -cert cert.pem -key key.pem -autofill asha
start server.log $FEDKIT rp -name app -listen 127.0.0.1:20103 -internal 127.0.0.1:20113 -public https://app.example.com:20103 -client-id app -client-secret app-secret
start server.log $FEDKIT rp -name partner -listen 127.0.0.1:20104 -internal 127.0.0.1:20114 -public https://partner.example.net:20104 -client-id partner -client-secret partner-secret -samesite none
start server.log $FEDKIT rp -name reports -listen 127.0.0.1:20105 -public https://reports.example.com:20105 -client-id reports -client-secret reports-secret
for p in 20102 20103 20104 20105; do wait_url https://127.0.0.1:$p/login; done
logs 0.2 > /dev/null
echo "Hydra: $($HYDRA version | head -1 | tr -s ' '); $(google-chrome --version)"

chrome() { # chrome <url>: one navigation in the shared profile; prints the final page text
  timeout 20 google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
    --host-resolver-rules="MAP *.example.com 127.0.0.1, MAP *.example.net 127.0.0.1" \
    --ignore-certificate-errors-spki-list="$SPKI" --virtual-time-budget=10000 --dump-dom "$1" 2>/dev/null \
    | sed -e 's/<[^>]*>//g' -e '/^\s*$/d' -e 's/^/  page: /' | head -3
}
for mode in default blocked; do
  PROFILE=$(mktemp -d -p "$PWD")
  if [ $mode = blocked ]; then mkdir -p "$PROFILE/Default"; echo '{"profile":{"cookie_controls_mode":1}}' > "$PROFILE/Default/Preferences"; fi
  echo; echo "################ Chrome with third-party cookies: $mode"
  step "1. Asha signs in to app.example.com"; chrome https://app.example.com:20103/; logs
  step "2. She opens partner.example.net (SSO)"; chrome https://partner.example.net:20104/; logs
  step "3. She opens reports.example.com (SSO)"; chrome https://reports.example.com:20105/; logs
  step "4. She clicks log out in app.example.com"
  : > hydra.log; chrome https://app.example.com:20103/logout; logs 2
  hydra_bc() { grep -i 'back-channel' hydra.log | python3 -c '
import sys,re
for l in sys.stdin:
    g=lambda k: (re.search(k+r"=(\S+)", l) or [None,"?"])[1]
    m=re.search(r"msg=(.*?) (audience|backchannel_logout_url|error)=", l)
    print("  | hydra: level=%s client_id=%s url=%s msg=%s" % (g("level"), g("client_id"), g("backchannel_logout_url"), m.group(1) if m else "?"))' | sort; }
  echo "  Hydra log, back-channel lines so far:"; hydra_bc
  step "5. Is she still logged in anywhere?"
  for u in https://app.example.com:20103 https://partner.example.net:20104 https://reports.example.com:20105; do
    echo "  $u/whoami"; chrome "$u/whoami"
  done
  sleep 20; echo "  Hydra log, back-channel lines 20 seconds later:"; hydra_bc
  rm -rf "$PROFILE"
done
```

Output (Ory Hydra v26.2.0, Google Chrome 148.0.7778.178 headless; captured 2026-11-29):

```text
Hydra: Version: v26.2.0; Google Chrome 148.0.7778.178 

################ Chrome with third-party cookies: default

# 1. Asha signs in to app.example.com
  page: app: hello asha (sid f78a8d45-522f-4cdf-95a5-65c43f54b866, auth_time 03:46:34, acr urn:example:acr:pwd)
  | [app] GET / without a local session: starting a login at the IdP
  | [app] redirecting to the authorization endpoint
  | [login] login request: client=app skip=false subject="" prompt="" max_age="" acr_values=[]
  | [login]   no usable login session: showing the password form
  | [login]   asha authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=true remember_for=0
  | [login] consent request: client=app subject=asha scope=openid email: first-party client, granting
  | [app] ID token valid: sub=asha sid=f78a8d45-522f-4cdf-95a5-65c43f54b866 auth_time=03:46:34 iat=03:46:34 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [app] local session started for asha
  | [app] GET / with a local session for asha

# 2. She opens partner.example.net (SSO)
  page: partner: hello asha (sid f78a8d45-522f-4cdf-95a5-65c43f54b866, auth_time 03:46:34, acr urn:example:acr:pwd)
  | [partner] GET / without a local session: starting a login at the IdP
  | [partner] redirecting to the authorization endpoint
  | [login] login request: client=partner skip=true subject="asha" prompt="" max_age="" acr_values=[]
  | [login]   Hydra already has a login session for asha: accepting without a password (acr=urn:example:acr:pwd)
  | [login] consent request: client=partner subject=asha scope=openid email: first-party client, granting
  | [partner] ID token valid: sub=asha sid=f78a8d45-522f-4cdf-95a5-65c43f54b866 auth_time=03:46:34 iat=03:46:35 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [partner] local session started for asha
  | [partner] GET / with a local session for asha

# 3. She opens reports.example.com (SSO)
  page: reports: hello asha (sid f78a8d45-522f-4cdf-95a5-65c43f54b866, auth_time 03:46:34, acr urn:example:acr:pwd)
  | [reports] GET / without a local session: starting a login at the IdP
  | [reports] redirecting to the authorization endpoint
  | [login] login request: client=reports skip=true subject="asha" prompt="" max_age="" acr_values=[]
  | [login]   Hydra already has a login session for asha: accepting without a password (acr=urn:example:acr:pwd)
  | [login] consent request: client=reports subject=asha scope=openid email: first-party client, granting
  | [reports] ID token valid: sub=asha sid=f78a8d45-522f-4cdf-95a5-65c43f54b866 auth_time=03:46:34 iat=03:46:36 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [reports] local session started for asha
  | [reports] GET / with a local session for asha

# 4. She clicks log out in app.example.com
  page: app: you are logged out
  | [app] local session for asha ended; redirecting to the end_session_endpoint (RP-initiated logout)
  | [login] logout request: subject=asha sid=f78a8d45-522f-4cdf-95a5-65c43f54b866 rp_initiated=true client=app: accepting
  | [partner] back-channel logout token header: {"alg":"RS256","kid":"d813bc11-a191-451d-81b6-8c2ea65e3e0e","typ":"JWT"}
  | [partner] back-channel logout token claims: {"aud":["partner"],"events":{"http://schemas.openid.net/event/backchannel-logout":{}},"iat":1795923997,"iss":"https://auth.example.com:20100/","jti":"117e1817-8937-403f-8a53-7a9cb3bb89e9","sid":"f78a8d45-522f-4cdf-95a5-65c43f54b866"}
  | [partner]   valid; claims or header values not present: [exp sub typ logout+jwt]
  | [partner]   ended 1 local session(s) with sid f78a8d45-522f-4cdf-95a5-65c43f54b866
  | [app] back-channel logout token header: {"alg":"RS256","kid":"d813bc11-a191-451d-81b6-8c2ea65e3e0e","typ":"JWT"}
  | [app] back-channel logout token claims: {"aud":["app"],"events":{"http://schemas.openid.net/event/backchannel-logout":{}},"iat":1795923997,"iss":"https://auth.example.com:20100/","jti":"be51086c-1da4-4005-a793-e5c23d2a616f","sid":"f78a8d45-522f-4cdf-95a5-65c43f54b866"}
  | [app]   valid; claims or header values not present: [exp sub typ logout+jwt]
  | [app]   ended 0 local session(s) with sid f78a8d45-522f-4cdf-95a5-65c43f54b866
  | [app] front-channel logout: iss=https://auth.example.com:20100/ sid=f78a8d45-522f-4cdf-95a5-65c43f54b866 Sec-Fetch-Dest=iframe session cookie received=no
  | [app]   ended 0 local session(s) with that sid
  | [partner] front-channel logout: iss=https://auth.example.com:20100/ sid=f78a8d45-522f-4cdf-95a5-65c43f54b866 Sec-Fetch-Dest=iframe session cookie received=yes
  | [partner]   ended 0 local session(s) with that sid
  | [app] back at post_logout_redirect_uri (state=8NF4jfHen2Y2LF7Z)
  Hydra log, back-channel lines so far:
  | hydra: level=info client_id=app url=http://127.0.0.1:20113/backchannel-logout msg=Back-Channel Logout Request
  | hydra: level=info client_id=partner url=http://127.0.0.1:20114/backchannel-logout msg=Back-Channel Logout Request

# 5. Is she still logged in anywhere?
  https://app.example.com:20103/whoami
  page: {"logged_in":false}
  https://partner.example.net:20104/whoami
  page: {"logged_in":false}
  https://reports.example.com:20105/whoami
  page: {"acr":"urn:example:acr:pwd","amr":["pwd"],"auth_time":"03:46:34","logged_in":true,"sid":"f78a8d45-522f-4cdf-95a5-65c43f54b866","sub":"asha"}
  Hydra log, back-channel lines 20 seconds later:
  | hydra: level=error client_id=reports url=http://127.0.0.1:20115/backchannel-logout msg=Unable to execute OpenID Connect Back-Channel Logout Request
  | hydra: level=info client_id=app url=http://127.0.0.1:20113/backchannel-logout msg=Back-Channel Logout Request
  | hydra: level=info client_id=partner url=http://127.0.0.1:20114/backchannel-logout msg=Back-Channel Logout Request

################ Chrome with third-party cookies: blocked

# 1. Asha signs in to app.example.com
  page: app: hello asha (sid 0526ee4c-86c5-4eb5-9244-ac212b6e3f5b, auth_time 03:47:00, acr urn:example:acr:pwd)
  | [app] GET / without a local session: starting a login at the IdP
  | [app] redirecting to the authorization endpoint
  | [login] login request: client=app skip=false subject="" prompt="" max_age="" acr_values=[]
  | [login]   no usable login session: showing the password form
  | [login]   asha authenticated (amr=[pwd] acr=urn:example:acr:pwd); accepting with remember=true remember_for=0
  | [login] consent request: client=app subject=asha scope=openid email: first-party client, granting
  | [app] ID token valid: sub=asha sid=0526ee4c-86c5-4eb5-9244-ac212b6e3f5b auth_time=03:47:00 iat=03:47:00 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [app] local session started for asha
  | [app] GET / with a local session for asha

# 2. She opens partner.example.net (SSO)
  page: partner: hello asha (sid 0526ee4c-86c5-4eb5-9244-ac212b6e3f5b, auth_time 03:47:00, acr urn:example:acr:pwd)
  | [partner] GET / without a local session: starting a login at the IdP
  | [partner] redirecting to the authorization endpoint
  | [login] login request: client=partner skip=true subject="asha" prompt="" max_age="" acr_values=[]
  | [login]   Hydra already has a login session for asha: accepting without a password (acr=urn:example:acr:pwd)
  | [login] consent request: client=partner subject=asha scope=openid email: first-party client, granting
  | [partner] ID token valid: sub=asha sid=0526ee4c-86c5-4eb5-9244-ac212b6e3f5b auth_time=03:47:00 iat=03:47:00 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [partner] local session started for asha
  | [partner] GET / with a local session for asha

# 3. She opens reports.example.com (SSO)
  page: reports: hello asha (sid 0526ee4c-86c5-4eb5-9244-ac212b6e3f5b, auth_time 03:47:00, acr urn:example:acr:pwd)
  | [reports] GET / without a local session: starting a login at the IdP
  | [reports] redirecting to the authorization endpoint
  | [login] login request: client=reports skip=true subject="asha" prompt="" max_age="" acr_values=[]
  | [login]   Hydra already has a login session for asha: accepting without a password (acr=urn:example:acr:pwd)
  | [login] consent request: client=reports subject=asha scope=openid email: first-party client, granting
  | [reports] ID token valid: sub=asha sid=0526ee4c-86c5-4eb5-9244-ac212b6e3f5b auth_time=03:47:00 iat=03:47:01 acr="urn:example:acr:pwd" amr=[pwd] email=asha@example.com
  | [reports] local session started for asha
  | [reports] GET / with a local session for asha

# 4. She clicks log out in app.example.com
  page: app: you are logged out
  | [app] local session for asha ended; redirecting to the end_session_endpoint (RP-initiated logout)
  | [login] logout request: subject=asha sid=0526ee4c-86c5-4eb5-9244-ac212b6e3f5b rp_initiated=true client=app: accepting
  | [partner] back-channel logout token header: {"alg":"RS256","kid":"d813bc11-a191-451d-81b6-8c2ea65e3e0e","typ":"JWT"}
  | [partner] back-channel logout token claims: {"aud":["partner"],"events":{"http://schemas.openid.net/event/backchannel-logout":{}},"iat":1795924022,"iss":"https://auth.example.com:20100/","jti":"8bcba472-67c9-4087-a075-4abf3ea23f6b","sid":"0526ee4c-86c5-4eb5-9244-ac212b6e3f5b"}
  | [partner]   valid; claims or header values not present: [exp sub typ logout+jwt]
  | [partner]   ended 1 local session(s) with sid 0526ee4c-86c5-4eb5-9244-ac212b6e3f5b
  | [app] back-channel logout token header: {"alg":"RS256","kid":"d813bc11-a191-451d-81b6-8c2ea65e3e0e","typ":"JWT"}
  | [app] back-channel logout token claims: {"aud":["app"],"events":{"http://schemas.openid.net/event/backchannel-logout":{}},"iat":1795924022,"iss":"https://auth.example.com:20100/","jti":"3cca2127-9620-486a-958c-88c4367f4900","sid":"0526ee4c-86c5-4eb5-9244-ac212b6e3f5b"}
  | [app]   valid; claims or header values not present: [exp sub typ logout+jwt]
  | [app]   ended 0 local session(s) with sid 0526ee4c-86c5-4eb5-9244-ac212b6e3f5b
  | [app] front-channel logout: iss=https://auth.example.com:20100/ sid=0526ee4c-86c5-4eb5-9244-ac212b6e3f5b Sec-Fetch-Dest=iframe session cookie received=no
  | [app]   ended 0 local session(s) with that sid
  | [partner] front-channel logout: iss=https://auth.example.com:20100/ sid=0526ee4c-86c5-4eb5-9244-ac212b6e3f5b Sec-Fetch-Dest=iframe session cookie received=no
  | [partner]   ended 0 local session(s) with that sid
  | [app] back at post_logout_redirect_uri (state=1cXbYKJpz-q2jbnP)
  Hydra log, back-channel lines so far:
  | hydra: level=info client_id=app url=http://127.0.0.1:20113/backchannel-logout msg=Back-Channel Logout Request
  | hydra: level=info client_id=partner url=http://127.0.0.1:20114/backchannel-logout msg=Back-Channel Logout Request

# 5. Is she still logged in anywhere?
  https://app.example.com:20103/whoami
  page: {"logged_in":false}
  https://partner.example.net:20104/whoami
  page: {"logged_in":false}
  https://reports.example.com:20105/whoami
  page: {"acr":"urn:example:acr:pwd","amr":["pwd"],"auth_time":"03:47:00","logged_in":true,"sid":"0526ee4c-86c5-4eb5-9244-ac212b6e3f5b","sub":"asha"}
  Hydra log, back-channel lines 20 seconds later:
  | hydra: level=error client_id=reports url=http://127.0.0.1:20115/backchannel-logout msg=Unable to execute OpenID Connect Back-Channel Logout Request
  | hydra: level=info client_id=app url=http://127.0.0.1:20113/backchannel-logout msg=Back-Channel Logout Request
  | hydra: level=info client_id=partner url=http://127.0.0.1:20114/backchannel-logout msg=Back-Channel Logout Request
```

A second run gave the same results. Identifiers and times differ per run, and the order of concurrent log lines from the two back-channel calls can swap.

### Reading the output

**Steps 1 to 3** are SSO as before: one password, three ID tokens with the same `sid`.

**Step 4, RP-initiated logout.** The app deleted its own session and cookie first, then redirected to Hydra's `end_session_endpoint` with `id_token_hint`. Hydra sent the logout request to the login app (`rp_initiated=true`), which accepted. Then:

- **Back-channel:** Hydra POSTed logout tokens to app and partner. Partner ended one session; app had already ended its own. Both tokens were valid, but look at what is missing: the header has `"typ":"JWT"`, not `logout+jwt`, and the claims have **no `exp` and no `sub`**. Missing `sub` is allowed (`sid` is present). Missing `exp` is not: the errata-corrected specification marks `exp` REQUIRED. An RP library that follows the current specification strictly will reject Hydra's logout tokens; this demo's RP accepts them and logs the gap.
- **Front-channel:** Hydra's logout page loaded the two registered iframes. In the **default** mode, partner's iframe received its `SameSite=None` cookie (`session cookie received=yes`). With third-party cookies **blocked**, it did not (`received=no`). App's iframe never had a cookie because the app had already cleared it. Here partner's session was already gone thanks to back-channel, and the RP can end sessions by `sid` without the cookie; but an app whose session lives only in the cookie, or that must clear browser storage, could not log out through this iframe in blocked mode.
- **reports** has no front-channel URI and its back-channel endpoint is down.

**Step 5, the result.** App and partner are logged out. **Reports is still logged in**, with the old `sid`, and nothing told the user or the app. The browser was already back at the app's `post_logout_redirect_uri` saying "you are logged out".

**Hydra's log** at the moment of redirect shows only the two successful calls. Twenty seconds later the failure appears: `Unable to execute OpenID Connect Back-Channel Logout Request` for reports. Hydra runs each back-channel request in a goroutine and retries it (up to 2 retries); failures are only logged.

## How it looks in Ory

### Hydra

From `consent/strategy_default.go`, `oauth2/handler.go` and `consent/handler.go` in v26.2.0:

| Behaviour | Detail |
|---|---|
| Logout endpoint | `/oauth2/sessions/logout` (the discovery `end_session_endpoint`). Hydra redirects to your logout UI (`urls.logout`) with a `logout_challenge`; the UI accepts or rejects it through the admin API |
| Who is notified | The clients that authenticated in this login session (`sid`) and registered a front-channel or back-channel URI |
| Back-channel | Logout token claims `iss`, `aud`, `iat`, `jti`, `events`, `sid`; no `exp`, no `sub`, header `typ` JWT. Sent asynchronously, one goroutine per client, retried up to 2 times; errors are logged and not reported to anyone |
| Front-channel | A Hydra-rendered page with one hidden iframe per client, URL plus `iss` and `sid`. It redirects when all iframes have loaded, or after 7 seconds |
| Order | Back-channel requests are started, then the login session is deleted, then the front-channel page is shown, then the post-logout redirect |
| Kratos | If `urls.identity_provider.url` (the Kratos admin URL) is set and the login session carries a Kratos session ID, Hydra also disables that Kratos session, asynchronously |
| Admin revoke by `sid` | `DELETE /admin/oauth2/auth/sessions/login?sid=…` performs back-channel logout |
| Admin revoke by subject | `DELETE /admin/oauth2/auth/sessions/login?subject=…`: per its API description, "No OpenID Connect Front- or Back-channel logout is performed in this case", and the endpoint "does not invalidate any tokens" |
| Tokens | The logout path deletes the login session; it does not revoke access or refresh tokens. Revoking consent sessions (`DELETE /admin/oauth2/auth/sessions/consent`) "invalidates all associated OAuth 2.0 Access Tokens" |
| Session Management iframe | Not implemented |

> [!warning] Trap: offboarding by subject does not reach the apps
> Revoking all of a user's Hydra login sessions by `subject` is the obvious offboarding call, and it sends no logout notifications. Revoke per `sid`, revoke consent sessions to kill tokens, and handle apps' own sessions separately ([[06 - Offboarding Done Completely]]).

Details and configuration: [[08 - Logout in Hydra]].

### Kratos

Kratos sessions end through the browser logout flow (`GET /self-service/logout/browser` returns a `logout_url` with a token, which the UI follows), the API flow (`DELETE /self-service/logout/api` with the session token), or the admin API (`DELETE /admin/sessions/{id}`, `DELETE /admin/identities/{id}/sessions`). Kratos sends no OIDC logout notifications itself; in the Hydra plus Kratos setup Hydra does that, and Kratos's logout UI should also end Hydra's session (see [[09 - Hydra and Kratos Together]] and [[05 - Sessions, Cookies and Tokens in Kratos]]).

## In the homelab

If you connect Grafana and Airflow to Hydra as RPs (one of the options in [[09 - Grafana and Airflow via OIDC]]), whether each can receive back-channel logout, keeps server-side sessions indexed by `sid`, and can be reached from Hydra inside the cluster, needs checking per app and version before choosing a logout design. The logout design is your decision D1 in [[05 - Capstone Sequence Diagrams]]. The options:

| Option | Pros | Cons |
|---|---|---|
| App-only logout plus short app sessions | Nothing to integrate | SSO re-logs the user in; other apps stay logged in until timeout |
| RP-initiated logout from each app, no notifications | IdP session ends, so no silent re-login | Other apps stay logged in |
| RP-initiated plus back-channel to every app that supports it | Reliable single logout for supporting apps | Each app needs server-side sessions by `sid`; failures are silent in Hydra |
| Add front-channel for apps without back-channel | Covers more apps | Breaks when third-party cookies are blocked |

## Failure modes

| Symptom | Likely cause |
|---|---|
| "Logout doesn't work": clicking Log in signs straight back in | App-only logout; the IdP session survived. Add RP-initiated logout |
| Logout shows a confirmation page | No or invalid `id_token_hint`; the IdP must ask (RP-Initiated §2) |
| IdP refuses the post-logout redirect | `post_logout_redirect_uri` not registered exactly, or no `id_token_hint` |
| One app stays logged in after single logout | Its back-channel endpoint was unreachable or failed, or it did not register one; check Hydra's error log |
| Front-channel logout works in one browser, not another | Third-party cookies blocked; the iframe gets no session cookie |
| RP library rejects Hydra's logout tokens | It requires `exp` or `typ: logout+jwt`, which Hydra v26.2.0 does not send |
| App receives a valid logout token but nothing is logged out | Sessions are not indexed by `sid`, or the stored `sid` is stale after a reauthentication ([[05 - Session Lifetimes, Reauthentication and Step-Up]]) |
| User logged out everywhere but an API call still works | Access tokens are not revoked by logout; they live until they expire |
| Anyone can log users out with a link | The IdP accepts logout without `id_token_hint` and without confirmation |

## Debugging

- **Read Hydra's log for `Back-Channel Logout Request`** lines and errors, per `client_id`. Remember they arrive after the user has already been redirected.
- **Decode a logout token** your app receives and compare it with §2.4. If your library rejects it, log the reason before changing settings.
- **For front-channel, open the browser's developer tools on Hydra's logout page** and check whether each iframe request carries the app's cookie.
- **List the clients registered for logout**: `hydra get oauth2-client <id>` shows `frontchannel_logout_uri` and `backchannel_logout_uri`.
- **After logout, test each app** with the old cookie, and test the old access token against the API.

## When to use which

| Situation | Logout design |
|---|---|
| Server-side web apps with session stores | RP-initiated plus back-channel |
| Apps whose session is only a cookie (stateless) | Front-channel, or move to server-side sessions; accept that blocked third-party cookies break it |
| Single-page apps holding tokens in the browser | RP-initiated logout, short-lived access tokens, refresh token revocation |
| APIs | Logout does not apply; short token lifetimes, revocation and introspection ([[09 - Introspection and Revocation]]) |
| Offboarding a user | Admin revocation of every session and consent, plus each app's own sessions and tokens |
| SAML apps | SAML Single Logout, with similar limits ([[09 - Single Logout and Its Limits]]) |

## Key takeaways

- "Logout" means one of three things: the app session, the IdP session, or all sessions. Users expect the third.
- RP-initiated logout ends the IdP session; it needs `id_token_hint` and a registered `post_logout_redirect_uri`.
- Front-channel logout runs in the browser and fails when third-party cookies are blocked; back-channel logout is server to server and needs server-side sessions indexed by `sid`.
- Single logout fails silently: in the demo one app stayed logged in while the user saw "you are logged out", and Hydra logged the failure 20 seconds later.
- Hydra v26.2.0's logout token has no `exp` (REQUIRED in Back-Channel Logout 1.0 with errata) and `typ` JWT; strict libraries may reject it.
- Logout does not revoke access tokens already issued; Hydra's revoke-by-subject sends no logout notifications at all.

## Common misconceptions

- **"Logging out of the app logs out of SSO."** Only if the app also sends the user to the IdP's logout endpoint.
- **"Single logout is guaranteed."** It is best effort; unreachable or unregistered apps stay logged in, often silently.
- **"Front-channel logout is the simple, safe default."** It depends on third-party cookies and on the user staying on the page.
- **"Logout revokes tokens."** OIDC logout ends sessions; access tokens remain valid until they expire unless something revokes them.
- **"A logout endpoint without CSRF protection is harmless."** Forced logout is a denial of service and can be a step in phishing; that is why `id_token_hint` and confirmation exist.

## Self-check questions

1. Asha logs out of the app, clicks "Log in" and is signed in without a password. What kind of logout did the app perform?
2. Why did partner's front-channel iframe get its cookie in one Chrome mode and not the other?
3. Why did reports stay logged in, and how would anyone find out?
4. Which claim that the current Back-Channel Logout specification requires is missing from Hydra's logout token, and what is the practical consequence?
5. Why does back-channel logout need server-side sessions indexed by `sid`?
6. What does `DELETE /admin/oauth2/auth/sessions/login?subject=asha` not do?

> [!success]- Answers
> 1. App-only logout: it ended its own session but not the IdP session, so the next login was skipped.
> 2. The iframe on Hydra's page is a cross-site request to partner.example.net; partner's cookie is third-party there. Chrome's default sent `SameSite=None` cookies; with third-party cookies blocked it did not.
> 3. It registered no front-channel URI and its back-channel endpoint was down. Hydra logged an error after its retries; the user and the app were not told. Only log monitoring would find it.
> 4. `exp`. Libraries that enforce the current specification will reject Hydra's tokens, so back-channel logout silently fails for those apps unless they relax that check.
> 5. The logout token arrives from Hydra's server with no browser cookie; the app can only find the session by the `sid` (or `sub`) it contains.
> 6. Send front-channel or back-channel logout to any app, or invalidate any tokens. It only ends Hydra's login sessions for that subject.

## Exercises

1. Start a listener on port 20115 for reports and rerun: confirm reports is logged out and the Hydra error disappears.
2. Make the demo RP reject logout tokens without `exp`, as a strict library would, and observe the result.
3. Remove `id_token_hint` from the app's logout redirect and find out what Hydra and the login app do.
4. After single logout, call an API with the app's old access token. Then revoke the consent session and try again.

## What changed in your mental model?

Before: logout is a button that ends "the session". After: there are several sessions and several channels to end them, and the IdP's best effort can fail silently for any one app. A reliable logout design is chosen per app (back-channel where possible), checked by monitoring, and backed by short session and token lifetimes for the cases where notification fails.

## Can you explain this to a teammate?

Explain in two minutes, using step 5 of the demo, why the user saw "you are logged out" while one app still had a valid session. Use *RP-initiated*, *front-channel*, *back-channel* and *logout token*.

## Red-team this design

> A company portal uses SSO for twelve internal apps. Logout is front-channel only, because "it needs no server changes". Apps keep their session in a signed cookie with no server state. The IdP's logout endpoint accepts requests without `id_token_hint` and never asks for confirmation. Offboarding calls the IdP's "revoke all sessions for user" API. Access tokens for internal APIs live 24 hours.

What can go wrong?

> [!success]- Discussion
> - **Front-channel only**: blocked third-party cookies, closed tabs and slow apps mean some apps never log out; nobody is told.
> - **Cookie-only sessions** cannot be ended by a back-channel notification and are only cleared if the iframe gets the cookie.
> - **No `id_token_hint`, no confirmation**: any web page can log users out (denial of service), and an attacker can chain it with a login-CSRF or phishing page.
> - **Offboarding by "revoke all sessions"** may send no notifications (Hydra's revoke by subject does not) and does not revoke tokens; the leaver keeps app sessions and 24-hour API tokens.
> - **24-hour access tokens** outlive every logout. Shorten them, revoke refresh tokens, or use introspection for sensitive APIs.

## Common interview and system-design question

*"Design logout for a suite of SSO-connected web apps, some legacy."* A strong answer distinguishes app, IdP and global logout; uses RP-initiated logout with `id_token_hint`; prefers back-channel logout with server-side sessions indexed by `sid`; uses front-channel only as a fallback, noting third-party cookie blocking; monitors failed notifications; covers token revocation and short lifetimes for APIs; and has a separate, complete offboarding procedure. Strong candidates say that SLO is best effort and design for its failure.

## What to build next

Do exercise 1 and 2, then read [[08 - Logout in Hydra]] for configuration, and [[09 - Third-Party Cookies and Browser Privacy Changes]] for the browser side.

**Next:** [[07 - Social, Enterprise and B2B SSO]]
