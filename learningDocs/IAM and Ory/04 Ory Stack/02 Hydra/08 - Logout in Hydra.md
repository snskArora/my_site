#iam-ory #ory-stack #hydra

# Logout in Hydra

> [!abstract] What you will learn
> - The three logout mechanisms Hydra implements (RP-initiated, front-channel and back-channel logout), what each one is for, and which specification defines it.
> - The exact request sequence of a Hydra logout, including the logout challenge your app must accept, captured from a live Hydra v26.2.0.
> - What a Hydra logout ends (Hydra's login session and cookie) and what it does not end (access tokens, refresh tokens, consent, and your apps' own sessions).
> - How Hydra delivers back-channel logout, how often it retries, and how its logout token differs from what the specification requires.
> - Why a login UI that accepts with `remember: false` makes RP-initiated logout silently skip every notification.
> - How to log a user out from the admin side, and the difference between revoking login sessions and revoking consent.

## The problem

[[06 - Logout and Why It Is Hard]] explained why logout across many applications is harder than login: every application keeps its own session, and the identity provider has to reach each of them. [[07 - Session Management and Logout in OIDC]] described the OpenID Connect answers. This chapter is about what Hydra actually does with those specifications, and about the parts that remain your job.

The trouble with logout in a Hydra deployment is that there are at least five independent "sessions" involved, and a logout request touches only some of them:

| State | Owned by | Ended by a Hydra logout? |
|---|---|---|
| Hydra's login session (cookie `ory_hydra_session`, plus a database row) | Hydra | Yes |
| Your identity layer's session (for example Kratos's `ory_kratos_session`) | Kratos | Only if configured ([[09 - Hydra and Kratos Together]]) |
| Each application's own session cookie | Each application | Only if the application handles front-channel or back-channel logout |
| Access tokens and refresh tokens | Hydra's database (and every API that caches or validates JWTs locally) | No |
| Consent sessions (remembered grants) | Hydra | No |

The demo below shows each row.

## The three mechanisms, in plain words

- **RP-initiated logout** ([OpenID Connect RP-Initiated Logout 1.0](https://openid.net/specs/openid-connect-rpinitiated-1_0.html)): an application (a "relying party", RP) sends the user's browser to the provider's `end_session_endpoint`, usually with the ID token it received (`id_token_hint`), so the provider knows who is logging out and from which application. In Hydra this endpoint is `/oauth2/sessions/logout` (GET and POST, `oauth2/handler.go`).
- **Front-channel logout** ([OpenID Connect Front-Channel Logout 1.0](https://openid.net/specs/openid-connect-frontchannel-1_0.html)): after logout, the provider renders a page with one hidden `<iframe>` per application, each loading that application's `frontchannel_logout_uri`. The browser carries the application's cookies (if it still sends third-party cookies) so the application can clear its session.
- **Back-channel logout** ([OpenID Connect Back-Channel Logout 1.0](https://openid.net/specs/openid-connect-backchannel-1_0.html)): the provider sends a server-to-server `POST` with a signed JWT, the *logout token*, to each application's `backchannel_logout_uri`. No browser is involved, so browser privacy changes do not affect it.

Hydra advertises all three in discovery (`end_session_endpoint`, `frontchannel_logout_supported`, `backchannel_logout_supported`, both `*_session_supported` flags, in `oauth2/handler.go`). It does not implement OpenID Connect Session Management (`check_session_iframe` appears nowhere in the v26.2.0 source).

## The request sequence

Hydra delegates the logout decision to your application, exactly as it delegates login and consent ([[03 - The Login and Consent Challenge Flow]]). Your logout UI is configured at `urls.logout`.

```mermaid
sequenceDiagram
    participant B as Browser
    participant RP as app.example.com (RP)
    participant H as auth.example.com (Hydra public)
    participant UI as Your logout UI
    participant HA as Hydra admin API
    participant RP2 as Other RPs
    B->>RP: POST /logout
    RP-->>B: 302 to Hydra /oauth2/sessions/logout?id_token_hint=...&post_logout_redirect_uri=...&state=...
    B->>H: GET /oauth2/sessions/logout?id_token_hint=...
    Note over H: verify id_token_hint, find client by aud, check post_logout_redirect_uri, look up the remembered login session by sid
    H-->>B: 302 to urls.logout?logout_challenge=...
    B->>UI: GET /logout?logout_challenge=...
    UI->>HA: GET /admin/oauth2/auth/requests/logout?logout_challenge=...
    UI->>HA: PUT /admin/oauth2/auth/requests/logout/accept?logout_challenge=...
    HA-->>UI: redirect_to = /oauth2/sessions/logout?logout_verifier=...
    UI-->>B: 302 to redirect_to
    B->>H: GET /oauth2/sessions/logout?logout_verifier=...
    Note over H: delete the Hydra cookie and login session row
    H->>RP2: POST backchannel_logout_uri (logout_token), in the background
    H-->>B: 200 HTML page with one iframe per front-channel RP, then redirect to post_logout_redirect_uri?state=...
    B->>RP2: GET frontchannel_logout_uri?iss=...&sid=... (inside iframes)
```

The order matters for the user experience. Hydra's own cookie and login session are gone before any application is notified, and the back-channel requests run in goroutines after the response starts (`executeBackChannelLogout` starts `go execute(t)` for each client, `consent/strategy_default.go`). Hydra never waits for applications to confirm.

## Seeing it: a full logout against a live Hydra

The demo in `demos/04-ory/02-08-logout/` runs Hydra v26.2.0 in memory, a Go program that serves the login, consent and logout UI (accepting every request), and two relying parties: `rp1` registers a front-channel URI, a back-channel URI and a post-logout redirect URI; `rp2` registers only a back-channel URI. A Go HTTP client with a cookie jar plays Asha's browser.

> [!info] What the simulated browser does and does not show
> The Go client follows redirects and loads each `<iframe src>` it finds in Hydra's logout page, so you see which URLs a browser would load. It does not show whether a real browser would attach the application's cookies inside a cross-site iframe; [[09 - Third-Party Cookies and Browser Privacy Changes]] tested cookies in cross-site iframes in Chrome 148 and applies the result to Hydra's front-channel page.

The logout UI is a dozen lines (condensed from `main.go`: the line that prints the logout request is replaced by a comment):

```go
mux.HandleFunc("GET /logout", func(w http.ResponseWriter, r *http.Request) {
	ch := r.URL.Query().Get("logout_challenge")
	_, req := call("GET", admin+"/oauth2/auth/requests/logout?logout_challenge="+ch, nil, "", "")
	// a real UI would show "Log out of all applications?" and check its own CSRF token here
	_, res := call("PUT", admin+"/oauth2/auth/requests/logout/accept?logout_challenge="+ch, nil, "", "")
	http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
})
```

The relying parties' back-channel endpoint decodes and prints the logout token; `rp2` can be told to answer 503 (condensed from `main.go`; the comment stands for the status and printing code):

```go
mux.HandleFunc("POST /backchannel", func(w http.ResponseWriter, r *http.Request) {
	tok := r.FormValue("logout_token")
	// print header and claims, then answer 200 (or 503 for rp2 in step 4)
	w.WriteHeader(st)
})
```

`hydra.yml`:

```yaml
dsn: memory
serve:
  public: {host: 127.0.0.1, port: 21310}
  admin: {host: 127.0.0.1, port: 21311}
urls:
  self: {issuer: http://127.0.0.1:21310}
  login: http://127.0.0.1:21312/login
  consent: http://127.0.0.1:21312/consent
  logout: http://127.0.0.1:21312/logout
  post_logout_redirect: http://127.0.0.1:21312/logged-out
log:
  level: info
  format: json
secrets:
  system: ["logout-demo-system-secret-32chars"]
```

`run.sh` starts Hydra in development mode (`--dev`, which the plain-HTTP issuer needs; it also drops the forced `Secure` cookie flag and adds `_dev` to cookie names), runs the program, and prints the back-channel lines from Hydra's log. Output (Hydra v26.2.0, Go 1.27.4, captured 2026-11-29):

```text
Version:    v26.2.0
== 1. Asha logs in at rp1, then SSO into rp2 with the same browser
  [login UI] client=rp1 skip=false subject=""
  [login UI] client=rp2 skip=true subject="asha"
  rp1 ID token claims: sid=070a5daa-e4c6-471a-b984-0c10da9582f8 sub=asha aud=[79cf7bfc-603f-4f36-a255-3a2d13145bc0]

== 2. RP-initiated logout from rp1 (id_token_hint + post_logout_redirect_uri + state)
  browser: GET http://127.0.0.1:21310/oauth2/sessions/logout?id_token_hint,post_logout_redirect_uri,state=... -> 302
  [logout UI] logout request: subject=asha sid=070a5daa-e4c6-471a-b984-0c10da9582f8 rp_initiated=true client=rp1
  browser: GET http://127.0.0.1:21312/logout?logout_challenge=... -> 302
  browser: GET http://127.0.0.1:21310/oauth2/sessions/logout?logout_verifier=... -> 200 text/html; charset=utf-8
  browser: page has 1 iframe(s) and meta refresh to http://127.0.0.1:21313/bye?state=logout-state-42
  browser: iframe src = http://127.0.0.1:21313/frontchannel?iss=http%3A%2F%2F127.0.0.1%3A21310&sid=070a5daa-e4c6-471a-b984-0c10da9582f8
    09:07:51 rp2 back-channel POST -> answers 200
      logout_token header={"alg":"RS256","kid":"98eb3e06-0024-4a8f-aa0d-ba5445fbaa30","typ":"JWT"}
      logout_token claims={"aud":["34520954-0058-4b57-be50-54bab6e9e773"],"events":{"http://schemas.openid.net/event/backchannel-logout":{}},"iat":1795923471,"iss":"http://127.0.0.1:21310","jti":"db6614c1-6314-4f1e-b830-c8868648307e","sid":"070a5daa-e4c6-471a-b984-0c10da9582f8"}
    09:07:51 rp1 back-channel POST -> answers 200
      logout_token header={"alg":"RS256","kid":"98eb3e06-0024-4a8f-aa0d-ba5445fbaa30","typ":"JWT"}
      logout_token claims={"aud":["79cf7bfc-603f-4f36-a255-3a2d13145bc0"],"events":{"http://schemas.openid.net/event/backchannel-logout":{}},"iat":1795923471,"iss":"http://127.0.0.1:21310","jti":"01608fe9-69c9-47ca-8a12-4a39546abf56","sid":"070a5daa-e4c6-471a-b984-0c10da9582f8"}
    rp1 front-channel GET ?iss=http%3A%2F%2F127.0.0.1%3A21310&sid=070a5daa-e4c6-471a-b984-0c10da9582f8

== 3. What logout did not touch
  rp2 access token introspection: active=true
  rp2 refresh token: HTTP 200 (new tokens issued)
  next authorization at rp1:
  [login UI] client=rp1 skip=false subject=""

== 4. Back-channel endpoint failing: rp2 answers 503
  [login UI] client=rp2 skip=true subject="asha"
  browser: GET http://127.0.0.1:21310/oauth2/sessions/logout?id_token_hint=... -> 302
  [logout UI] logout request: subject=asha sid=9a89bc8e-32f0-4860-b752-6801017c337e rp_initiated=true client=rp1
  browser: GET http://127.0.0.1:21312/logout?logout_challenge=... -> 302
  browser: GET http://127.0.0.1:21310/oauth2/sessions/logout?logout_verifier=... -> 200 text/html; charset=utf-8
  browser: page has 1 iframe(s) and meta refresh to http://127.0.0.1:21312/logged-out
  browser: iframe src = http://127.0.0.1:21313/frontchannel?iss=http%3A%2F%2F127.0.0.1%3A21310&sid=9a89bc8e-32f0-4860-b752-6801017c337e
    09:07:53 rp1 back-channel POST -> answers 200; logout_token sid=9a89bc8e-32f0-4860-b752-6801017c337e
    09:07:53 rp2 back-channel POST -> answers 503; logout_token sid=9a89bc8e-32f0-4860-b752-6801017c337e
    rp1 front-channel GET ?iss=http%3A%2F%2F127.0.0.1%3A21310&sid=9a89bc8e-32f0-4860-b752-6801017c337e
    09:07:54 rp2 back-channel POST -> answers 503; logout_token sid=9a89bc8e-32f0-4860-b752-6801017c337e
    09:07:56 rp2 back-channel POST -> answers 503; logout_token sid=9a89bc8e-32f0-4860-b752-6801017c337e

== 5. Logout requests Hydra refuses or short-circuits
  a) post_logout_redirect_uri without id_token_hint:
  browser: GET http://127.0.0.1:21310/oauth2/sessions/logout?post_logout_redirect_uri=... -> 302
  browser: redirected to error page: error=invalid_request: Logout failed because query parameter post_logout_redirect_uri is set but id_token_hint is missing.
  b) unregistered post_logout_redirect_uri:
  browser: GET http://127.0.0.1:21310/oauth2/sessions/logout?id_token_hint,post_logout_redirect_uri=... -> 302
  browser: redirected to error page: error=invalid_request: Logout failed because query parameter post_logout_redirect_uri is not a whitelisted as a post_logout_redirect_uri for the client.
  c) id_token_hint whose session is already logged out:
  browser: GET http://127.0.0.1:21310/oauth2/sessions/logout?id_token_hint,post_logout_redirect_uri=... -> 302
  browser: GET http://127.0.0.1:21313/bye -> 200 text/plain; charset=utf-8
    (no logout notifications received)

== 6. Admin-initiated logout
  [login UI] client=rp1 skip=false subject=""
  [login UI] client=rp2 skip=true subject="asha"
  a) DELETE /admin/oauth2/auth/sessions/login?subject=asha -> 204
    (no logout notifications received)
  [login UI] client=rp1 skip=false subject=""
  [login UI] client=rp2 skip=true subject="asha"
  b) DELETE /admin/oauth2/auth/sessions/login?sid=<sid> -> 204
    09:08:04 rp1 back-channel POST -> answers 200; logout_token sid=77fdf5f4-a0b6-4575-83aa-3e780bdc39c6
    09:08:04 rp2 back-channel POST -> answers 200; logout_token sid=77fdf5f4-a0b6-4575-83aa-3e780bdc39c6

== 7. Revoking consent instead of (or after) the login session
  [login UI] client=rp2 skip=false subject=""
  before: rp2 access token active=true | refresh: HTTP 200 (new tokens issued)
  [login UI] client=rp2 skip=true subject="asha"
  DELETE /admin/oauth2/auth/sessions/consent?subject=asha&all=true -> 204
  after:  rp2 access token active=false | refresh: HTTP 400 invalid_grant
    (no logout notifications received)

== 8. Login UI accepts with remember=false (the default), then RP-initiated logout
  [login UI] client=rp1 skip=false subject=""
  [login UI] client=rp2 skip=false subject=""
  rp1 ID token sid=73da393e-14d2-4f47-aad5-d1aec879d97a
  browser: GET http://127.0.0.1:21310/oauth2/sessions/logout?id_token_hint,post_logout_redirect_uri=... -> 302
  browser: GET http://127.0.0.1:21313/bye -> 200 text/plain; charset=utf-8
    (no logout notifications received)
== Hydra log lines about back-channel delivery
  level=info msg='Back-Channel Logout Request' client=34520954... 
  level=info msg='Back-Channel Logout Request' client=79cf7bfc... 
  level=info msg='Back-Channel Logout Request' client=79cf7bfc... 
  level=error msg='Unable to execute OpenID Connect Back-Channel Logout Request' client=34520954... POST http://127.0.0.1:21314/backchannel giving up after 3 attempt(s)
  level=info msg='Back-Channel Logout Request' client=79cf7bfc... 
  level=info msg='Back-Channel Logout Request' client=34520954... 
```

A second run produced the same lines apart from random IDs, timestamps, and the order of concurrent back-channel deliveries.

### Reading the output

**Step 1, one session, two applications.** Asha logged in once (`skip=false` at `rp1`) and the second application got single sign-on (`skip=true`, subject already known). The ID token carries a `sid` claim: the identifier of Hydra's login session, shared by every application that used it. Logout notifications identify the session by this value.

**Step 2, RP-initiated logout, end to end.** The request carried `id_token_hint`, a registered `post_logout_redirect_uri` and `state`. Hydra verified the hint, found the client from its `aud`, found the session from its `sid`, and sent the browser to the logout UI with a `logout_challenge`. The logout request the UI fetched says `rp_initiated=true` and names `rp1`. After the UI accepted, Hydra returned an HTML page (not a redirect) because `rp1` registered a front-channel URI: one iframe per such client, with `iss` and `sid` added to the URL (`generateFrontChannelLogoutURLs`), and a `<meta http-equiv="refresh" content="7; …">` fallback to the post-logout redirect, which carries `state=logout-state-42` back to `rp1`. Hydra adds `iss` and `sid` for every client whether or not it set `frontchannel_logout_session_required`.

Both applications received a back-channel `POST`, including `rp1`, which started the logout. That matches the specification: "The RP initiating the logout is to be included in these notifications" ([RP-Initiated Logout §2](https://openid.net/specs/openid-connect-rpinitiated-1_0.html#RPLogout)).

**The logout token is not what the specification requires.** Compare the captured claims with [Back-Channel Logout §2.4](https://openid.net/specs/openid-connect-backchannel-1_0.html#LogoutToken), which lists `exp` as "REQUIRED" and says "It is RECOMMENDED that Logout Tokens be explicitly typed … with a value of logout+jwt". Hydra's token has no `exp` and its header says `"typ":"JWT"`. The claims are built literally in `executeBackChannelLogout` (`iss`, `aud`, `iat`, `jti`, `events`, `sid`). It also has no `sub`, which is allowed ("A Logout Token MUST contain either a sub or a sid Claim, and MAY contain both"). The specification tells RPs to "Validate the iss, aud, iat, and exp Claims in the same way they are validated in ID Tokens" (§2.6), so a library that implements §2.6 strictly will reject every Hydra logout token for the missing `exp`. Check your RP library before relying on back-channel logout, or validate the token yourself and require `iat` to be recent instead (the specification's own security advice is short expiry, "preferably at most two minutes in the future", §4).

**Step 3, what logout did not touch.** After the logout, `rp2`'s access token was still `active=true` at introspection and its refresh token still produced new tokens. A Hydra logout deletes the login session and cookie; it does not revoke tokens or consent. The next authorization at `rp1` needed a fresh login (`skip=false`), so the login session really was gone. The specification puts token cleanup on the application: "Refresh tokens issued without the offline_access property to a session being logged out SHOULD be revoked. Refresh tokens issued with the offline_access property normally SHOULD NOT be revoked" (Back-Channel Logout §2.7). An application that receives a logout token and should drop its tokens must call Hydra's revocation endpoint itself ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]).

**Step 4, delivery failures.** `rp2` answered 503. Hydra retried twice, about one and three seconds later, then logged `giving up after 3 attempt(s)` at error level. The retry count comes from Hydra's HTTP client (`httpx.ResilientClientWithMaxRetry(2)` in `HTTPClient`, `driver/registry_sql.go`); there is no queue and no later redelivery. The browser saw a successful logout either way. If an application is down during a logout, its session survives, and nothing tells the user.

**Step 5, refusals and short-circuits.**
- A `post_logout_redirect_uri` without `id_token_hint` is refused. The specification allows an OP to redirect without a hint only if it "has other means of confirming the legitimacy of the post-logout redirection target" (§3), and Hydra has none, so it refuses (the error text is from `issueLogoutVerifier`).
- An unregistered `post_logout_redirect_uri` is refused: exact string match against the client's `post_logout_redirect_uris`, which closes the open-redirect hole ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).
- An `id_token_hint` whose session no longer exists redirects straight to the post-logout URI: no logout UI, no notifications. The specification says logout requests "are intended to be idempotent" (§4), and Hydra treats "already logged out" as done.

**Step 6, admin logout.** `DELETE /admin/oauth2/auth/sessions/login?subject=asha` removed Asha's login sessions but notified nobody: by subject, Hydra calls `RevokeSubjectLoginSession` and skips back-channel logout (`revokeOAuth2LoginSessions` in `consent/handler.go`). With `?sid=` instead, Hydra runs the same back-channel logic as a browser logout (`HandleHeadlessLogout`). If you want applications told, revoke by `sid`, once per session.

**Step 7, revoking consent.** `DELETE /admin/oauth2/auth/sessions/consent?subject=asha&all=true` made `rp2`'s access token inactive and its refresh token fail with `invalid_grant`, because consent revocation deletes the access-token and refresh-token rows of those grants (`revokeConsentSession` in `persistence/sql/persister_consent.go`). It sent no logout notifications, and it cannot reach JWT access tokens that APIs validate locally: those stay valid until they expire.

**Step 8, the `remember` trap.** This time the login UI accepted with `remember: false`, the default when the field is omitted. There was no single sign-on (`rp2` showed `skip=false`), and RP-initiated logout went straight to `/bye` with no logout UI and no notifications. RP-initiated logout looks up the session with `GetRememberedLoginSession` and treats "not found" as "already logged out" (`issueLogoutVerifier`). A non-remembered login session is not found by that lookup. If your login UI never sets `remember: true`, Hydra's RP-initiated logout does nothing beyond the redirect.

## How it looks in Ory

**Endpoints and APIs (v26.2.0).**

| Purpose | Endpoint |
|---|---|
| RP-initiated logout (browser) | `GET` or `POST /oauth2/sessions/logout` on the public port; parameters `id_token_hint`, `post_logout_redirect_uri`, `state` |
| Read a logout request | `GET /admin/oauth2/auth/requests/logout?logout_challenge=` |
| Accept (continue logout) | `PUT /admin/oauth2/auth/requests/logout/accept?logout_challenge=`; returns `redirect_to` with a `logout_verifier` |
| Reject (stay logged in) | `PUT /admin/oauth2/auth/requests/logout/reject?logout_challenge=`; returns 204 and your UI decides where the browser goes (`rejectOAuth2LogoutRequest`) |
| Admin logout of one session, with back-channel | `DELETE /admin/oauth2/auth/sessions/login?sid=` |
| Admin logout of all sessions of a subject, no back-channel | `DELETE /admin/oauth2/auth/sessions/login?subject=` |
| Revoke grants and their tokens | `DELETE /admin/oauth2/auth/sessions/consent?subject=&client=` or `?subject=&all=true` |

**Client registration fields.** `post_logout_redirect_uris`, `frontchannel_logout_uri`, `frontchannel_logout_session_required`, `backchannel_logout_uri`, `backchannel_logout_session_required` (`client/client.go`). The two `*_session_required` flags are stored but do not change what Hydra sends.

**Logout without `id_token_hint`.** If the browser arrives with no hint, Hydra uses its own session cookie to find the session, then sends the browser to the logout UI with `rp_initiated=false`. With no cookie it redirects to `urls.post_logout_redirect`. A `state` or `post_logout_redirect_uri` without a hint is an error.

**Signing.** The logout token is signed with the current ID-token key (`OpenIDJWTSigner`). The `id_token_hint` is verified with the current ID-token key only, so hints signed by an older key fail after a rotation ([[07 - Hydra JWKS and Key Rotation]], step 5).

**Kratos.** When `urls.identity_provider.url` is set to Kratos's admin URL and the login UI passed `identity_provider_session_id` when accepting the login, Hydra asynchronously disables that Kratos session when it deletes its own login session (`performBackChannelLogoutAndDeleteSession`, `consent/strategy_default.go`; `DisableSession`, `internal/kratos/kratos.go`). [[09 - Hydra and Kratos Together]] tests it.

> [!danger] Your logout UI needs CSRF protection
> The `logout_challenge` arrives in a URL. If your logout UI accepts the logout on a plain `GET` without user confirmation, any site can log users out by sending them to Hydra's logout endpoint. That is only a nuisance for logout, but the RP-Initiated Logout specification says the OP "MUST ask the End-User" whether to log out when no `id_token_hint` was provided (§2), and Hydra passes that decision to your UI through `rp_initiated`. Show a confirmation form, protected by a CSRF token, whenever `rp_initiated` is false ([[06 - CSRF]]).

## In the homelab

Grafana and Airflow will be OpenID Connect clients of Hydra in the capstone ([[09 - Grafana and Airflow via OIDC]]). Whether either supports front-channel or back-channel logout must be checked against the exact version deployed; neither was verified here. If an application supports neither, a Hydra logout ends only Hydra's (and, with the Kratos integration, Kratos's) session, and the application stays logged in until its own session expires. Two homelab-specific points: every homelab name is under `sanskararora.in`, so Hydra's front-channel iframes are same-site with the applications and are not affected by third-party cookie blocking, but only if each application's cookie is not `SameSite=Strict`; and back-channel requests from Hydra to in-cluster services travel inside the cluster, so `clients.http.disallow_private_ip_ranges` must stay `false` (its default) or list exceptions.

## Failure modes

| Symptom | Likely cause |
|---|---|
| User logs out, other apps stay logged in | Apps registered no front-channel or back-channel URI, or third-party cookies were blocked in front-channel iframes |
| RP-initiated logout redirects back instantly, no logout UI, no notifications | Login was accepted with `remember: false`, or the session was already gone |
| Back-channel logout never arrives at one app | The app was down; Hydra retried twice and gave up (`giving up after 3 attempt(s)` in Hydra's log) |
| The app rejects Hydra's logout token | Strict validation of `exp` or `typ`; Hydra v26.2.0 sends no `exp` and `typ: JWT` |
| `post_logout_redirect_uri is not a whitelisted…` | URI not registered exactly in `post_logout_redirect_uris` |
| `post_logout_redirect_uri is set but id_token_hint is missing` | The app lost the ID token; store it in the app's session for logout |
| `error in cryptographic primitive` at logout | `id_token_hint` signed by a previous ID-token key |
| API calls keep working after logout | Logout does not revoke tokens; revoke consent or tokens explicitly, and keep JWT access tokens short |
| Admin "logout user" notified nobody | Revoked by `subject`; revoke by `sid` to trigger back-channel logout |

## Debugging

- Follow the redirects in DevTools ([[03 - Tracing OAuth and OIDC Redirect Chains]]): you should see `/oauth2/sessions/logout?id_token_hint=…`, then your logout UI with `logout_challenge`, then `/oauth2/sessions/logout?logout_verifier=…` returning HTML or a redirect. If the second hop is missing, the session was not found (step 5c or step 8).
- Read the logout request from the admin API while debugging: `subject`, `sid`, `rp_initiated` and `client` tell you what Hydra matched.
- Grep Hydra's log for `Back-Channel Logout Request` (info, success) and `Unable to execute OpenID Connect Back-Channel Logout Request` (error, with the URL and attempt count).
- Decode the ID token the app holds and check it has a `sid`; Hydra refuses hints without one ("id_token_hint is missing sid claim").
- In the app's back-channel handler, log the decoded logout token before validation so you can see which check fails.

## When to use which mechanism

| Situation | Mechanism |
|---|---|
| Server-side web app with its own session store | Back-channel logout, keyed by `sid`; validate the token yourself if your library insists on `exp` |
| App on the same site as Hydra with cookie sessions, no server-side session store | Front-channel logout (same-site iframes keep working) |
| App on a different site | Back-channel; front-channel depends on third-party cookies |
| Single-page app or mobile app holding tokens | RP-initiated logout for the provider session, plus token revocation at Hydra; neither front- nor back-channel reaches the device reliably |
| Account compromise or offboarding | Revoke consent for the subject (kills opaque tokens and refresh tokens), revoke login sessions by `sid` (notifies apps), disable the identity in Kratos, and wait out JWT access-token lifetimes ([[06 - Offboarding Done Completely]]) |

## Key takeaways

- Hydra implements RP-initiated, front-channel and back-channel logout, and delegates the logout decision to your logout UI through a `logout_challenge`.
- A Hydra logout deletes Hydra's login session and cookie. It does not revoke access tokens, refresh tokens or consent, and it ends app sessions only through front-channel or back-channel logout.
- Back-channel delivery runs in the background with two retries; failures are logged and dropped.
- Hydra v26.2.0's logout token has no `exp` and a `typ` of `JWT`, contrary to Back-Channel Logout §2.4. Strict RP libraries reject it.
- RP-initiated logout needs a remembered login session. With `remember: false`, it silently does nothing but redirect.
- `post_logout_redirect_uri` needs an `id_token_hint` and an exact registered match.
- Admin revocation by `subject` notifies nobody; by `sid` it runs back-channel logout. Revoking consent kills opaque and refresh tokens but not locally validated JWTs.

## Common misconceptions

- **"Logout at the identity provider logs the user out everywhere."** Only applications that handle front- or back-channel notifications, and only if those notifications arrive.
- **"Logout revokes tokens."** Not in Hydra. Tokens and consent survive a logout.
- **"Hydra retries back-channel logout until it succeeds."** Three attempts within a few seconds, then it gives up.
- **"Any OpenID Connect library can consume Hydra's logout tokens."** Not if it requires `exp`, as the specification says it should.
- **"Front-channel logout is fine because our apps are on other domains."** Cross-site iframes depend on third-party cookies.
- **"The logout UI is optional."** Hydra always sends the browser to `urls.logout` when it finds a session. Without a working UI, logout stops there.

## Self-check questions

1. List the five kinds of state involved in a Hydra deployment's logout and say which ones a Hydra logout ends.
2. Why did `rp1` receive a back-channel logout although it started the logout?
3. Which two properties of Hydra's logout token differ from Back-Channel Logout §2.4, and what is the practical consequence?
4. In step 8, why did RP-initiated logout skip the logout UI and notify nobody?
5. An admin calls `DELETE /admin/oauth2/auth/sessions/login?subject=asha`. What happens to Asha's sessions at `rp1` and `rp2`, and what should the admin have done instead?
6. After offboarding Asha by revoking her consent, a partner API still accepts her access token for 40 minutes. Why?

> [!success]- Answers
> 1. Hydra's login session and cookie (ended), the identity layer's session such as Kratos (ended only with the `identity_provider` integration), each app's own session (ended only by front- or back-channel logout), access and refresh tokens (not ended), and consent sessions (not ended).
> 2. The specification says the RP initiating the logout is included in the notifications, and Hydra notifies every client that used the session and registered a back-channel URI. The RP should therefore be ready to receive a notification for a logout it started.
> 3. It has no `exp` claim (REQUIRED in §2.4) and its `typ` header is `JWT` rather than the RECOMMENDED `logout+jwt`. RP libraries that validate `exp` as §2.6 requires will reject every Hydra logout token, so those apps never log out.
> 4. The login was accepted with `remember: false`, so the login session is not a remembered session. RP-initiated logout looks up the remembered session for the hint's `sid`, finds none, and treats the request as already completed: redirect, no UI, no notifications.
> 5. Hydra deletes her login sessions, so the next authorization needs a new login, but no back-channel logout is sent, so `rp1` and `rp2` keep their sessions. Revoke by `sid` (which sends back-channel logout), and revoke consent if tokens must stop working too.
> 6. Consent revocation deletes token rows in Hydra, which makes opaque tokens inactive at introspection, but a JWT access token validated locally by the partner API is checked only against its signature and `exp`. It stays valid until it expires.

## Exercises

1. Make `rp1` validate the logout token with an RP library you use in production. Record whether it accepts Hydra's token, and if not, which check fails.
2. Change the demo's logout UI to show a confirmation page for `rp_initiated=false` requests, protected by a CSRF token, and log out by visiting `/oauth2/sessions/logout` without parameters.
3. Add `rp3` with a back-channel endpoint that takes 40 seconds to answer. What does Hydra's log show, and does the browser wait?
4. Write an "offboard user" script for Hydra that revokes consent, revokes every login session by `sid`, and reports which apps were notified. Where do you get the list of `sid` values?
5. Run the front-channel page in headless Chrome with `rp1` on `partner.example.net`, using the setup from [[09 - Third-Party Cookies and Browser Privacy Changes]], with third-party cookies allowed and blocked.

## What changed in your mental model?

Before: logging out at the identity provider logs the user out, and the provider takes care of the applications. After: a Hydra logout ends exactly one session, Hydra's own, and hands the user's browser to your logout UI. Applications are told only if they registered for notifications and were reachable during a few seconds of retries, with a logout token some libraries reject. Tokens and consent are separate and need explicit revocation. Logout is a system you design across every application, not a button.

## Can you explain this to a teammate?

A teammate says "we wired the Logout button to Hydra's end-session endpoint, so security asked for is done". Using steps 3, 4 and 8 of the demo, explain in two minutes what still works after a logout and what you would add.

## Red-team this design

> Every internal app redirects to Hydra's `end_session_endpoint` without `id_token_hint`, because storing ID tokens "is a security risk". The logout UI accepts every logout challenge automatically on `GET`. Apps register `frontchannel_logout_uri` only; three of them live on `partner.example.net`. The login UI omits `remember` "to keep sessions short". Offboarding calls `DELETE /admin/oauth2/auth/sessions/login?subject=...`. APIs validate 1-hour JWT access tokens locally.

What can go wrong?

> [!success]- Discussion
> - **No `id_token_hint`:** apps cannot use `post_logout_redirect_uri` (Hydra refuses it), and without `remember` there is no cookie session for Hydra to find, so logout does nothing at all.
> - **`remember` omitted:** no single sign-on, and RP-initiated logout finds no remembered session: no UI, no notifications.
> - **Auto-accept on `GET`:** any site can log users out (logout CSRF), and the specification's requirement to ask the user when no hint is given is ignored.
> - **Front-channel only, cross-site apps:** the iframes on `partner.example.net` depend on third-party cookies; where blocked, those apps never log out. Add back-channel logout.
> - **Offboarding by subject:** login sessions go, but no app is notified, and tokens and consent remain. Revoke consent, revoke sessions by `sid`, disable the identity.
> - **1-hour local JWTs:** offboarded users keep API access for up to an hour after every revocation. Shorter lifetimes or introspection for sensitive APIs.

## Common interview and system-design question

*"Design logout for a platform with ten web apps behind one OpenID Connect provider."* A strong answer separates the sessions (provider, identity layer, each app, tokens, consent), uses RP-initiated logout with `id_token_hint` and registered post-logout URIs, prefers back-channel logout keyed by `sid` (front-channel only for same-site apps), makes back-channel handlers idempotent and fast, revokes refresh tokens where the session ends, keeps access tokens short, and treats delivery as best effort with monitoring. Strong candidates mention the confirmation step when no hint is given, logout CSRF, the third-party cookie problem, and checking the provider's logout token against the libraries in use.

## What to build next

Add back-channel logout to [[Lab 09 - Kratos as Hydra's Login and Consent Provider]]: a small Go app that keeps server-side sessions keyed by `sid` and drops them on a valid logout token. Then read [[09 - Hydra and Kratos Together]], which connects Hydra's logout to Kratos's session.

**Next:** [[09 - Hydra and Kratos Together]]
