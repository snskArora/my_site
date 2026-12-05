#iam-ory #ory-stack #hydra

# Hydra and Kratos together

> [!abstract] What you will learn
> - Why Hydra and Kratos are separate, and what each one owns when they run together: Kratos authenticates people and keeps identities, Hydra issues OAuth 2.0 and OpenID Connect tokens.
> - Kratos's built-in Hydra integration (`oauth2_provider.url`): how a Kratos login flow accepts Hydra's login challenge for you, and exactly what it sends to Hydra.
> - The full redirect chain from an application through Hydra, your UI and Kratos and back, captured hop by hop from live Hydra and Kratos v26.2.0.
> - How the two sessions interact: single sign-on, forced re-authentication when only Kratos has a session, and a second password prompt when only Hydra has one.
> - How logout through Hydra can end the Kratos session too (`urls.identity_provider.url`), and why logout through Kratos alone does not end Hydra's.
> - What you still build yourself: the UI that renders Kratos flows, the consent screen, and the claims mapping.

## The problem

Hydra has no user database and no login page ([[01 - What Hydra Is]]). It sends the browser to your login URL with a `login_challenge` and waits for your app to tell it who the user is ([[03 - The Login and Consent Challenge Flow]]). Kratos has the user database, passwords, passkeys, social sign-in, recovery and MFA, but it does not speak OAuth 2.0 or OpenID Connect as a provider ([[01 - What Kratos Is]]).

Put together, Kratos becomes the "who is this person" layer behind Hydra's "issue tokens to applications" layer. Applications such as Grafana talk OpenID Connect to Hydra; Hydra asks your UI; your UI runs a Kratos login flow; Kratos tells Hydra the answer. This chapter shows how that wiring works in v26.2.0, where the joints are, and what breaks at each joint. [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] builds the same system step by step with Ory's reference UI.

## Who owns what

| Concern | Owner | Notes |
|---|---|---|
| Identities, traits, credentials | Kratos | Subject in Hydra tokens is the Kratos identity ID |
| Authentication (password, passkey, social, MFA) | Kratos | Hydra never sees credentials |
| The user's login session at the identity layer | Kratos (`ory_kratos_session`) | Lifespan from `session.lifespan` (24h default) |
| The user's single sign-on session at the OAuth 2.0 server | Hydra (`ory_hydra_session`) | Created when the login challenge is accepted with `remember: true` |
| Consent (which client may get which scopes) | Hydra stores it, **your app** asks the user | Kratos v26.2.0 has no consent handler |
| Tokens, clients, JWKS, discovery | Hydra | |
| UI pages (login form, consent screen, logout confirmation) | Your app (or Ory's reference UI) | Kratos and Hydra both render nothing |

```mermaid
flowchart LR
    subgraph Browser["Asha's browser"]
      C1["cookie ory_hydra_session"]
      C2["cookie ory_kratos_session"]
    end
    APP["app.example.com (OIDC client)"] -->|"1 authorization request"| HP["Hydra public :4444"]
    HP -->|"2 login_challenge"| UI["Your UI (login, consent, logout)"]
    UI -->|"3 login flow with login_challenge"| KP["Kratos public :4433"]
    KP -->|"4 accept login (admin API)"| HA["Hydra admin :4445"]
    UI -->|"5 accept consent (admin API)"| HA
    UI -->|"read identity traits"| KA["Kratos admin :4434"]
    HA -.->|"on logout, disable session"| KA
```

The admin APIs (Hydra 4445, Kratos 4434) must be reachable from Kratos, Hydra and your UI, and from nothing else ([[10 - Hydra Configuration, Database and Deployment]]).

## Kratos's built-in Hydra integration

Kratos v26.2.0 knows about Hydra. Its configuration schema (`embedx/config.schema.json`) describes `oauth2_provider.url`: "If set, the login and registration flows will handle the Ory OAuth 2.0 & OpenID `login_challenge` query parameter to serve as an OpenID Connect Provider. This URL should point to Ory Hydra". The URL is Hydra's **admin** API. With it set:

1. Your UI receives `?login_challenge=…` from Hydra and starts a Kratos browser login flow with the same parameter: `GET /self-service/login/browser?login_challenge=…` (`createBrowserLoginFlow`, `selfservice/flow/login/handler.go`). Kratos fetches Hydra's login request (`GetLoginRequest`, `hydra/hydra.go`) and stores the challenge in the flow (`oauth2_login_challenge`).
2. If Hydra's login request has `skip: false` (Hydra has no session for this browser), Kratos sets `refresh=true` on the flow, which forces re-authentication even if a Kratos session exists. If `skip: true` and a Kratos session exists, Kratos accepts Hydra's login immediately without showing a form.
3. When the login (or registration with the `session` hook) succeeds, Kratos calls Hydra's accept-login endpoint itself and redirects the browser to Hydra (`AcceptLoginRequest` in `hydra/hydra.go`, called from `selfservice/flow/login/hook.go`).

What Kratos sends to Hydra, from `AcceptLoginRequest`:

| Field | Value |
|---|---|
| `subject` | The Kratos identity ID |
| `identity_provider_session_id` | The Kratos session ID (Hydra uses it to end the Kratos session at logout) |
| `remember` | `session.cookie.persistent` (default `true`) |
| `remember_for` | `session.lifespan` in seconds (default 24h, so 86400) |
| `amr` | The authentication methods of the Kratos session, for example `["password"]` |

Note what is not there: no `acr`, no `context`, and no ID-token claims. Claims such as `email` come from your consent handler ([[03 - The Login and Consent Challenge Flow]]).

> [!info] Standard versus implementation
> Nothing in OAuth 2.0 or OpenID Connect defines how a provider learns who the user is; that is always implementation-specific. The `login_challenge` handshake is Hydra's design, and the `oauth2_provider` block is Kratos's convenience for it. The `amr` claim that ends up in the ID token is defined by OpenID Connect Core ([§2](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)) with values registered by RFC 8176 ("Authentication Method Reference Values"); `password` is not one of RFC 8176's registered values (it registers `pwd`), so a client that checks `amr` against RFC 8176 will not recognise it.

## Seeing it: one browser, two apps, two sessions

The demo in `demos/04-ory/02-09-hydra-kratos/` runs Hydra v26.2.0 and Kratos v26.2.0 (both in memory, both with `--dev` so they can serve plain HTTP on `127.0.0.1`, which is why Hydra's cookie names in the output end in `_dev`) and a Go program with three parts:

- **The UI** (port 21324): `/login` forwards Hydra's challenge to Kratos, then renders the Kratos flow's form; `/consent` reads the identity from Kratos's admin API and accepts consent with `email` in the ID token; `/logout` accepts every logout challenge.
- **The application** (port 21325): an OAuth 2.0 client with two registrations, `app1` and `app2`.
- **Asha's browser**: a Go HTTP client with a cookie jar that follows each redirect one at a time, prints the hop, and fills in the login form (CSRF token and all) when one appears.

The login page is the joint that matters. Hydra calls it with `login_challenge`; Kratos calls it with `flow`:

```go
mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
	if ch := r.URL.Query().Get("login_challenge"); ch != "" {
		http.Redirect(w, r, kratosPublic+"/self-service/login/browser?login_challenge="+url.QueryEscape(ch), http.StatusSeeOther)
		return
	}
	// Fetch the flow with the browser's cookies forwarded, then render its form nodes
	// (including the hidden csrf_token) as an HTML form that posts to Kratos.
	st, flow := kratosAsBrowser(r, "/self-service/login/flows?id="+url.QueryEscape(r.URL.Query().Get("flow")))
	...
})
```

`kratos.yml` (the parts that matter for the integration; the full file is in the demo folder). `oauth2_provider.url` is Hydra's admin API:

```yaml
selfservice:
  default_browser_return_url: http://127.0.0.1:21324/
  flows:
    login:
      ui_url: http://127.0.0.1:21324/login
oauth2_provider:
  url: http://127.0.0.1:21321
```

`hydra.yml` (`urls.identity_provider.url` is Kratos's admin API, used at logout):

```yaml
dsn: memory
serve:
  public: {host: 127.0.0.1, port: 21320}
  admin: {host: 127.0.0.1, port: 21321}
urls:
  self: {issuer: http://127.0.0.1:21320}
  login: http://127.0.0.1:21324/login
  consent: http://127.0.0.1:21324/consent
  logout: http://127.0.0.1:21324/logout
  identity_provider:
    url: http://127.0.0.1:21323
log:
  level: warn
  format: json
secrets:
  system: ["hydra-kratos-demo-system-secret-32"]
```

Output (Hydra v26.2.0 and Kratos built from the v26.2.0 tag with `-tags sqlite`, Go 1.27.4, captured 2026-11-29; a second run produced the same output apart from IDs and cookie-name suffixes):

```text
hydra v26.2.0, kratos built from the v26.2.0 tag
== 0. Kratos identity for Asha created: HTTP 201 id=2f284e99-f8cd-4121-bbb7-fda630b1a299

== 1. First login: app1 -> Hydra -> UI -> Kratos login flow -> Hydra -> consent -> app1
    GET  hydra  /oauth2/auth?(authorization request)                -> 302
    GET  ui     /login?login_challenge                              -> 303
    GET  kratos /self-service/login/browser?login_challenge         -> 303
    GET  ui     /login?flow                                         -> 200
    (login form shown: refresh=false oauth2_login_challenge=true; Asha types her password)
    POST kratos /self-service/login?flow                            -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier -> 302
  [consent UI] subject=2f284e99-f8cd-4121-bbb7-fda630b1a299 amr=[password] skip=false; Kratos identity email=asha@example.com
    GET  ui     /consent?consent_challenge                          -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier -> 303
  ID token: sub=2f284e99-f8cd-4121-bbb7-fda630b1a299 email=asha@example.com amr=[password] sid=7ec503d8-2b51-4ea4-8128-894856aaea54
  Kratos whoami: HTTP 200 session id=8e0082a8-722f-4147-8561-64de821a1191 active=true identity=2f284e99-f8cd-4121-bbb7-fda630b1a299
  cookies in the browser: ory_hydra_login_csrf_dev_2299143773, csrf_token_3d77376692c26d759df76909a76922f1248c14b0d437bdfb61ca1d5c1fb54680, ory_kratos_session, ory_hydra_session_dev, ory_hydra_consent_csrf_dev_2299143773

== 2. Second app, same browser: single sign-on through both sessions
    GET  hydra  /oauth2/auth?(authorization request)                -> 302
    GET  ui     /login?login_challenge                              -> 303
    GET  kratos /self-service/login/browser?login_challenge         -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier -> 302
  [consent UI] subject=2f284e99-f8cd-4121-bbb7-fda630b1a299 amr=[password] skip=false; Kratos identity email=asha@example.com
    GET  ui     /consent?consent_challenge                          -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier -> 303

== 3. Kratos session alive, Hydra session cookie gone
    GET  hydra  /oauth2/auth?(authorization request)                -> 302
    GET  ui     /login?login_challenge                              -> 303
    GET  kratos /self-service/login/browser?login_challenge         -> 303
    GET  ui     /login?flow                                         -> 200
    (login form shown: refresh=true oauth2_login_challenge=true; Asha types her password)
    POST kratos /self-service/login?flow                            -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier -> 302
  [consent UI] subject=2f284e99-f8cd-4121-bbb7-fda630b1a299 amr=[password password] skip=true; Kratos identity email=asha@example.com
    GET  ui     /consent?consent_challenge                          -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier -> 303

== 4. Logout through Hydra (RP-initiated) with urls.identity_provider.url pointing at Kratos admin
    GET  hydra  /oauth2/auth?(authorization request)                -> 302
    GET  ui     /login?login_challenge                              -> 303
    GET  kratos /self-service/login/browser?login_challenge         -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier -> 302
  [consent UI] subject=2f284e99-f8cd-4121-bbb7-fda630b1a299 amr=[password password] skip=true; Kratos identity email=asha@example.com
    GET  ui     /consent?consent_challenge                          -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier -> 303
  before: Kratos whoami: HTTP 200 session id=8e0082a8-722f-4147-8561-64de821a1191 active=true identity=2f284e99-f8cd-4121-bbb7-fda630b1a299
    GET  hydra  /oauth2/sessions/logout?id_token_hint&post_logout_redirect_uri -> 302
    GET  ui     /logout?logout_challenge                            -> 302
    GET  hydra  /oauth2/sessions/logout?logout_verifier             -> 302
    GET  app    /bye                                                -> 200
  2 s later: Kratos whoami: HTTP 401 (no valid Kratos session)

== 5. Logout through Kratos only
    GET  hydra  /oauth2/auth?(authorization request)                -> 302
    GET  ui     /login?login_challenge                              -> 303
    GET  kratos /self-service/login/browser?login_challenge         -> 303
    GET  ui     /login?flow                                         -> 200
    (login form shown: refresh=false oauth2_login_challenge=true; Asha types her password)
    POST kratos /self-service/login?flow                            -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier -> 302
  [consent UI] subject=2f284e99-f8cd-4121-bbb7-fda630b1a299 amr=[password] skip=true; Kratos identity email=asha@example.com
    GET  ui     /consent?consent_challenge                          -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier -> 303
    GET  kratos /self-service/logout?token                          -> 303
    GET  ui     /                                                   -> 200
  Kratos whoami: HTTP 401 (no valid Kratos session)
  next authorization at app2:
    GET  hydra  /oauth2/auth?(authorization request)                -> 302
    GET  ui     /login?login_challenge                              -> 303
    GET  kratos /self-service/login/browser?login_challenge         -> 303
    GET  ui     /login?flow                                         -> 200
    (login form shown: refresh=false oauth2_login_challenge=true; Asha types her password)
    POST kratos /self-service/login?flow                            -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier -> 302
  [consent UI] subject=2f284e99-f8cd-4121-bbb7-fda630b1a299 amr=[password] skip=true; Kratos identity email=asha@example.com
    GET  ui     /consent?consent_challenge                          -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier -> 303
```

### Reading the output

**Step 1, the full chain.** Ten hops. Hydra sent the browser to the UI with `login_challenge`; the UI handed it to Kratos; Kratos created a flow and sent the browser back to the UI with `flow`; the UI rendered the form; the browser posted to Kratos. After the password check, Kratos itself accepted Hydra's login (the browser never visited the UI again for login) and answered `303` straight to Hydra's `/oauth2/auth?…&login_verifier`. Then the usual consent hop. The UI's form showed `oauth2_login_challenge=true`, so the flow carried the challenge.

The ID token's `sub` is the Kratos identity ID, `amr` is `["password"]` as Kratos reported it, `email` came from the consent handler (which read Kratos's identity traits), and `sid` is Hydra's login session ID, which is not the Kratos session ID shown by `whoami`. Two sessions, two IDs. The browser now holds both session cookies plus Hydra's two CSRF cookies and Kratos's CSRF cookie.

**Step 2, single sign-on.** For `app2`, Kratos answered the login-flow request with `303` straight to Hydra: no form. Hydra's login request had `skip: true` (Hydra had a remembered session because Kratos accepted with `remember: true`) and Kratos had a session, so `createBrowserLoginFlow` accepted Hydra's login on the spot. Consent still ran (`skip=false`) because consent is per client; `app2` had never been granted anything.

**Step 3, only Kratos has a session.** With Hydra's session cookie removed, Kratos still had a valid session, yet Asha had to type her password again (`refresh=true`). Kratos sets `refresh=true` whenever Hydra's login request has `skip: false` (the branch `if !hydraLoginRequest.GetSkip()` in `createBrowserLoginFlow`). The result is a refreshed Kratos session: `amr` now lists `password` twice, once per authentication in that session. This is the behaviour users notice as "I was already logged in, why does it ask again?". It happens when the Hydra session expired before the Kratos session, when Hydra's cookie was lost (a different `serve.cookies.domain`, a cookie secret rotation), or when an application sends `prompt=login` or a `max_age` shorter than the time since Hydra's last login (both make Hydra forward the request with `skip: false`, `requestAuthentication` in `consent/strategy_default.go`).

**Step 4, logout through Hydra ends the Kratos session too.** After an RP-initiated logout, Kratos's `whoami` returned 401. Hydra deleted its login session, read the `identity_provider_session_id` that Kratos had supplied at login, and called Kratos's admin API to disable that session, because `urls.identity_provider.url` was set (`performBackChannelLogoutAndDeleteSession`, `consent/strategy_default.go`; `DisableSession`, `internal/kratos/kratos.go`). The call runs in a goroutine after the response, which is why the demo waits two seconds: in one development run, a `whoami` sent immediately after the final redirect still returned 200. If the call fails, Hydra logs "Unable to revoke session in Ory Kratos." at error level and the logout still looks successful to the user.

**Step 5, logout through Kratos only.** Kratos's self-service logout ended the Kratos session (401), but nothing told Hydra: Kratos v26.2.0 does not call Hydra on logout. At the next authorization (for `app2`), Hydra still had a session (`skip: true`, so the flow showed `refresh=false`), Kratos had none, and Kratos showed the login form. Asha had to log in again, so the failure mode is benign here, but the two sessions are now out of step, and any application that only checks Hydra's session (for example with `prompt=none`) would still see Asha as logged in.

## How it looks in Ory

**Configuration checklist**

| Setting | Component | Value |
|---|---|---|
| `oauth2_provider.url` | Kratos | Hydra admin URL; add `oauth2_provider.headers` if the admin API needs a token |
| `oauth2_provider.override_return_to` | Kratos | `true` to keep the OAuth 2.0 request when the user detours through registration or recovery (schema description: "Override the return_to query parameter with the OAuth2 provider request URL") |
| `urls.login` | Hydra | Your UI's login page (which forwards `login_challenge` to Kratos) |
| `urls.consent`, `urls.logout` | Hydra | Your UI's consent and logout pages |
| `urls.identity_provider.url` | Hydra | Kratos admin URL, so logout disables the Kratos session (schema: "ORY Hydra will use this URL to log out the user in addition to removing the Hydra session") |
| `selfservice.flows.registration.after.<method>.hooks: [{hook: session}]` | Kratos | Recommended: the `session` hook signs the new user in to Kratos and accepts the login challenge (`selfservice/hook/session_issuer.go`). Without it, v26.2.0 still accepts the challenge at the end of registration (`selfservice/flow/registration/hook.go`) but sets no Kratos session cookie in the browser (read in the source, not run) |

**The UI.** Ory's reference UI (`kratos-selfservice-ui-node`) implements the login forwarding, a consent page and a logout page. In its master branch as of 2026-07-27, the consent route is enabled when `HYDRA_ADMIN_URL` (or `ORY_SDK_URL`) and the CSRF cookie settings are present, and it skips the consent screen when Hydra says `skip`, when the client has `skip_consent`, or when the client ID is listed in `TRUSTED_CLIENT_IDS` (`src/pkg/index.ts`). Hydra's client model has `skip_consent` and `skip_logout_consent` fields (`client/client.go`), which your own UI can honour the same way.

> [!question] Verify against current documentation
> The reference UI is versioned separately from Kratos and Hydra. Pin a specific image tag and check its environment variables against that tag's README before deploying.

**Claims.** The consent handler decides what goes into the ID token (`session.id_token`) and into access-token claims (`session.access_token`). Read traits with Kratos's admin API (`GET /admin/identities/{id}`) as the demo does, and map only what the client's granted scopes justify ([[04 - UserInfo, Claims and Scopes]]). Kratos `metadata_public` is a good home for claims users must not edit, such as roles ([[10 - Admin APIs and Identity Management]]).

**Lifetimes.** Kratos sets Hydra's `remember_for` to Kratos's session lifespan at the moment of login. After that the two sessions expire independently: extending or refreshing the Kratos session does not extend Hydra's, and Hydra caps a login session at `ttl.authentication_session` (schema default `720h`; `GetAuthenticationSessionLifespan` caps it at 180 days).

> [!warning] Trap: the subject is an internal ID, and it is permanent
> The `sub` claim is the Kratos identity UUID. Applications must key accounts on `sub` (plus `iss`), never on `email`, which users can change in Kratos settings. If you ever migrate identities to a new Kratos database, keep the identity IDs, or every application loses the link to its users ([[05 - Identity Resolution]]).

## In the homelab

This is the shape of the capstone: Kratos as the login layer for humans (with GitHub federated through Kratos, [[07 - Federating GitHub]]), Hydra as the OpenID Connect provider for Grafana and Airflow ([[09 - Grafana and Airflow via OIDC]]), and one UI deployment serving both. Two homelab-specific decisions follow from this chapter, and both belong to you:

- **Cookie scope.** Hydra and Kratos must see their own cookies on the hostnames the browser uses. Running both under one auth hostname (for example `auth.lab.sanskararora.in` with path prefixes) or on two subdomains changes cookie and CSRF settings; [[06 - Deploying Kratos and Hydra with Flux]] presents the options.
- **Session lifetimes.** Matching Kratos's `session.lifespan` and Hydra's `ttl.authentication_session` avoids the step 3 password prompt in normal use; making Hydra's shorter forces more re-authentication. Neither value was chosen here.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `refusing to parse login_challenge query parameter because oauth2_provider.url is invalid or unset` | Kratos was given a `login_challenge` but `oauth2_provider.url` is not configured (`GetLoginChallengeID`, `hydra/hydra.go`) |
| Users who are logged in are asked for their password again when opening an app | Hydra's session expired or its cookie was lost while Kratos's session is alive; Kratos forces `refresh` when Hydra says `skip: false` |
| `Unable to accept OAuth 2.0 Login Challenge` from Kratos | Kratos cannot reach Hydra's admin API, or the challenge expired (`ttl.login_consent_request`, 30m default) or was already used |
| Kratos error page instead of the app after login | Kratos could not fetch Hydra's login request (wrong admin URL, network policy) |
| Logout from an app leaves the user logged in to Kratos | `urls.identity_provider.url` not set, or Kratos admin unreachable from Hydra (look for "Unable to revoke session in Ory Kratos.") |
| Logout from Kratos leaves `prompt=none` logins working | Kratos does not notify Hydra; log out through Hydra, or revoke Hydra's login session by subject or `sid` from your UI |
| ID tokens have no `email` | The consent handler did not set `session.id_token` |
| CSRF errors on the Kratos login form | The UI does not forward cookies to Kratos or does not render `csrf_token` ([[06 - CSRF]]) |

## Debugging

- Trace the hops in DevTools and compare with the chain above. Every hop has a fixed purpose; the first one that differs is where to look ([[03 - Tracing OAuth and OIDC Redirect Chains]]).
- Fetch the Kratos flow (`GET /self-service/login/flows?id=…` with the browser's cookies) and check `oauth2_login_challenge` and `refresh`. A missing challenge means the UI did not pass `login_challenge` to Kratos.
- Fetch Hydra's login request with the admin API while debugging: `skip`, `subject`, `client` and `requested_scope` explain Kratos's behaviour.
- Check both sessions independently: Kratos with `/sessions/whoami`, Hydra by starting an authorization with `prompt=none`.
- Read both logs. Kratos logs its calls to Hydra as errors when they fail; Hydra logs failed Kratos session revocations.

## When to use this integration

| Situation | Approach |
|---|---|
| Your own apps only, all on one site, cookie sessions are enough | Kratos alone; Hydra adds nothing ([[01 - Single Web App with Kratos Only]]) |
| Third-party or off-the-shelf apps that speak OpenID Connect (Grafana, Airflow) | Hydra with Kratos as the login layer, as in this chapter |
| APIs needing access tokens for several clients | Hydra with Kratos ([[02 - Web App and APIs with Hydra Tokens]]) |
| Custom login logic Kratos cannot express | Your own login handler that accepts Hydra's challenge, calling Kratos's APIs yourself instead of `oauth2_provider.url` |
| Enterprise customers' SAML IdPs | Polis in front of Kratos or Hydra ([[01 - Ory Polis - Enterprise SSO as OAuth]]) |

## Key takeaways

- Kratos authenticates and stores identities; Hydra issues tokens. Your UI connects them and owns consent.
- With `oauth2_provider.url`, a Kratos login flow started with `login_challenge` accepts Hydra's login itself, sending the identity ID as subject, the Kratos session ID, `remember` and `remember_for` from Kratos's session settings, and the `amr`.
- Hydra's `skip` drives Kratos: `skip: true` plus a Kratos session means no form; `skip: false` forces re-authentication even with a Kratos session.
- There are two sessions with two IDs (`sid` in tokens is Hydra's). They expire independently after login.
- Logout through Hydra disables the Kratos session (asynchronously) when `urls.identity_provider.url` is set. Logout through Kratos does not touch Hydra.
- Claims come from your consent handler, not from Kratos's acceptance.

## Common misconceptions

- **"Kratos is an OpenID Connect provider."** Not by itself. It becomes one only behind Hydra, or on Ory Network.
- **"Kratos handles consent too."** Kratos v26.2.0 has no consent handler. Your UI asks and accepts.
- **"Being logged in to Kratos means apps will not ask for a password."** Only while Hydra also has a session; otherwise Kratos forces `refresh`.
- **"Logging out of Kratos logs you out of all apps."** It does not touch Hydra's session or any app session.
- **"The `sid` in the ID token is the Kratos session ID."** It is Hydra's login session ID.
- **"`email` in the ID token comes from Kratos automatically."** It comes from what your consent handler puts in `session.id_token`.

## Self-check questions

1. In step 1, which component accepted Hydra's login challenge, and how did the browser get back to Hydra?
2. What five values does Kratos send when it accepts a login, and where does each come from?
3. Why did step 3 show a password form although Kratos had a valid session?
4. Explain why step 4 ended the Kratos session but step 5 did not end Hydra's.
5. A colleague's ID tokens have `sub` equal to an email address. What does that tell you about their setup, and why is it a problem?
6. Which three pieces must your own UI implement even when you use Kratos's built-in integration?

> [!success]- Answers
> 1. Kratos accepted it, in the login hook after the password check, by calling Hydra's admin API. It then answered the form `POST` with `303` to the `redirect_to` URL Hydra returned (`/oauth2/auth?…&login_verifier=…`).
> 2. `subject` (the Kratos identity ID), `identity_provider_session_id` (the Kratos session ID), `remember` (`session.cookie.persistent`), `remember_for` (`session.lifespan` in seconds) and `amr` (the Kratos session's authentication methods).
> 3. Hydra had no session for that browser, so its login request said `skip: false`. Kratos treats that as "Hydra wants authentication" and sets `refresh=true` on the flow, which requires the user to authenticate again even with a valid session.
> 4. Hydra stores the Kratos session ID it received at login and, when `urls.identity_provider.url` is set, calls Kratos's admin API to disable that session when Hydra's login session is deleted. Kratos v26.2.0 has no equivalent call to Hydra when its own session ends.
> 5. They are not using Kratos's integration (which uses the identity UUID), or their login handler sets the subject to the email. Emails change and can be reassigned, so applications keyed on `sub` would mix up or lose accounts.
> 6. The login page that forwards `login_challenge` to Kratos and renders Kratos's flow, the consent page (including claims mapping), and the logout page (with confirmation and CSRF protection).

## Exercises

1. Add registration to the demo: start a Kratos registration flow with `login_challenge`, enable the `session` hook, and confirm the browser lands in the app after signing up. Then disable the hook and record what happens.
2. In step 5, log in at Kratos as a second identity (Ravi) while Hydra still has Asha's session. What does Hydra do when Kratos accepts the login with a different subject?
3. Make the consent handler put `metadata_public.role` into the access token, and verify it in an introspection response.
4. Send an authorization request with `prompt=login` while both sessions are alive. Which component shows the form, and what does `refresh` say?
5. Point `urls.identity_provider.url` at a wrong port, log out, and find the error in Hydra's log.

## What changed in your mental model?

Before: "Kratos plus Hydra" is one identity product with a login page and tokens. After: it is two servers with two sessions, joined by a challenge handshake that runs through your UI. Kratos decides who the user is and Hydra decides what applications get, and each joint (login forwarding, consent, claims, logout, session lifetimes) is a place where you make a choice and where things drift apart if you do not.

## Can you explain this to a teammate?

A teammate asks "why do users sometimes have to type their password again in Grafana when they are clearly still logged in to our portal?". Using steps 2 and 3 of the demo, explain in two minutes what is happening and two ways to make it rarer.

## Red-team this design

> The team sets the Hydra subject to the user's email "so Grafana shows something readable". Consent is auto-accepted for every client, including clients registered through dynamic client registration. Logout links in every app point at Kratos's self-service logout. Kratos's session lifespan is 30 days, Hydra's authentication session lifespan is left at its default, and `urls.identity_provider.url` is unset. Hydra's and Kratos's admin APIs are exposed on the same ingress as the public APIs "for the UI".

What can go wrong?

> [!success]- Discussion
> - **Email as subject:** a user who changes email becomes a new account in every app; a recycled address inherits someone else's accounts. Use the identity ID and put `email` in a claim.
> - **Auto-consent for all clients:** any client, including dynamically registered ones, receives tokens for any user who is logged in, without the user ever seeing a consent screen. Skip consent only for first-party clients by ID or `skip_consent`.
> - **Logout through Kratos only:** Hydra's session survives, so `prompt=none` and silent re-authentication keep working for apps; app sessions are never told. Log out through Hydra.
> - **`urls.identity_provider.url` unset:** even a Hydra logout leaves the Kratos session alive.
> - **Lifetimes:** Hydra's default authentication session (720h) and Kratos's 30 days mean a stolen device stays signed in everywhere for weeks; decide lifetimes deliberately and pair them with re-authentication for sensitive actions ([[05 - Session Lifetimes, Reauthentication and Step-Up]]).
> - **Admin APIs on the public ingress:** anyone can accept login challenges for any subject (Hydra admin) or read and change identities (Kratos admin). Keep admin APIs internal.

## Common interview and system-design question

*"How would you add OpenID Connect single sign-on for off-the-shelf tools to a product that already uses Ory Kratos for login?"* A strong answer puts Hydra in front as the provider and Kratos behind it as the login layer, using Kratos's `oauth2_provider` integration and a UI that forwards `login_challenge`; describes consent as a separate decision (skipped only for first-party clients); explains the two sessions, how `skip` and `refresh` interact, and how logout must go through Hydra with `identity_provider` configured; keys applications on `sub` and maps claims in consent; and keeps both admin APIs internal. Strong candidates mention lifetime alignment and the failure modes when one session outlives the other.

## What to build next

Do [[Lab 09 - Kratos as Hydra's Login and Consent Provider]], which runs this wiring with Ory's reference UI and a real browser. Then read [[10 - Hydra Configuration, Database and Deployment]] to see how to run Hydra this way outside a laptop.

**Next:** [[10 - Hydra Configuration, Database and Deployment]]
