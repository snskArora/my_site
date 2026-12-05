#iam-ory #capstone

# Capstone sequence diagrams

> [!abstract] What you will learn
> - Every path through the finished capstone as a sequence diagram: OIDC tool login and single sign-on, a tool behind a forward-auth gateway, CLI login with the device grant, an API call, a refresh, a machine call, GitHub sign-in, the public path through the tunnel, and four ways of signing out.
> - Where each architecture choice from chapters 02 to 04 changes a diagram, with the variants drawn side by side instead of chosen for you.
> - A captured trace of the paths against real Kratos and Hydra v26.2.0, using the homelab's hostnames, that confirms every browser hop and every back-channel call the diagrams show.
> - A measured "what does sign-out reach" table for Kratos logout, Hydra RP-initiated logout, admin revocation by subject and admin logout by session ID, across Kratos, a forward-auth tool, two OIDC tools, and the CLI's tokens.
> - Three Hydra behaviours the diagrams depend on: revoking login sessions by subject sends no back-channel logout but revoking by `sid` does, a client's `skip_consent` flag does not stop Hydra from calling the consent app, and the device grant reuses an existing browser session without a password prompt.
> - The logout, offboarding, consent, device-confirmation and public-login decisions, mapped to the open decisions of chapters 01 to 04.

## The problem

Requirement R7 of [[01 - Capstone Requirements and Inventory]] says you must know "exactly what 'sign out' ends in each tool", and R10 asks that offboarding remove access everywhere "within a known, written-down time". Neither can be met from configuration files alone. A login in this design crosses up to five components (browser, tool, Hydra, the login and consent UI, Kratos) and leaves behind up to four kinds of session: Kratos's, Hydra's, each tool's own, and the refresh tokens of CLIs. Each sign-out mechanism reaches a different subset.

This chapter draws every path once, marks where your open choices change it, and then checks the drawings against real Kratos and Hydra. A diagram that was never traced is a hypothesis; the trace below turns the browser hops and back-channel calls into captured fact.

## The cast

| Participant | Hostname in the homelab (candidate) | Role | Session it keeps |
|---|---|---|---|
| Browser | | Asha's browser | Cookies for every host below |
| Grafana, Airflow | `grafana.lab.sanskararora.in`, `airflow.lab.sanskararora.in` (LAN), plus their public hostnames through the tunnel | OIDC clients of Hydra (chapter 02 D4 A) | Their own session cookie after login |
| vmui behind a gateway | `metrics.lab.sanskararora.in` | No login of its own; the gateway asks Kratos (chapter 02 D1 B or C) | None |
| Hydra | `auth.lab.sanskararora.in` (chapter 02 D3) | OAuth 2.0 and OIDC provider | `ory_hydra_session` login session, remembered consent |
| Login and consent UI | Same auth host | Glue: sends logins to Kratos, accepts consent and logout at Hydra's admin API | None |
| Kratos | Same auth host | Identities, credentials, the platform session | `ory_kratos_session` |
| Homelab CLI | Your terminal | Public client `homelab-cli` (chapter 03) | Refresh token on disk |
| Homelab API | `api.lab.sanskararora.in` | Resource server (chapter 04) | None |
| Keto | In-cluster only | Permission checks | None |
| GitHub | `github.com` | Upstream identity provider for Kratos | Its own |

In the diagrams, a solid arrow through the browser is a front-channel redirect or request; "back channel" marks a server-to-server call the browser never sees.

## P1. First login to an OIDC tool

This is the authorization code flow with PKCE (Proof Key for Code Exchange, RFC 7636) between Grafana and Hydra, with Hydra delegating the login to Kratos's browser flow through the login UI ([[09 - Hydra and Kratos Together]]). It applies to every tool that speaks OIDC itself (chapter 02 D4 A).

```mermaid
sequenceDiagram
    participant B as Browser
    participant G as Grafana
    participant H as Hydra
    participant U as Login and consent UI
    participant K as Kratos
    B->>G: GET /
    G-->>B: 302 to /login, then 302 to Hydra /oauth2/auth with PKCE challenge
    B->>H: GET /oauth2/auth
    H-->>B: 302 to UI /login?login_challenge
    B->>U: GET /login?login_challenge
    U-->>B: 303 to Kratos /self-service/login/browser?login_challenge
    B->>K: GET login browser flow
    K-->>B: 303 to UI /login?flow
    B->>U: GET /login?flow (UI renders the Kratos form)
    B->>K: POST /self-service/login?flow (password, passkey or GitHub)
    Note over K,H: Kratos accepts the login challenge at Hydra's admin API
    K-->>B: 303 to Hydra /oauth2/auth?login_verifier, sets ory_kratos_session
    B->>H: GET /oauth2/auth?login_verifier
    H-->>B: 302 to UI /consent?consent_challenge, sets ory_hydra_session
    U->>H: back channel: GET consent request, accept with scopes, audience and claims
    U-->>B: 302 to Hydra /oauth2/auth?consent_verifier
    B->>H: GET /oauth2/auth?consent_verifier
    H-->>B: 303 to Grafana callback with code
    B->>G: GET /login/generic_oauth?code
    G->>H: back channel: POST /oauth2/token with code and PKCE verifier
    H-->>G: ID, access and refresh tokens
    G-->>B: 302 to /, sets Grafana's own session cookie
```

Variants:

- **Login method** (chapter 01 D4, chapter 03 D1). Only the `POST` to Kratos changes: a password, a passkey ceremony, or a detour to GitHub (P8).
- **Consent screen** (decision D3 below). The UI may show a screen or accept silently. In v26.2.0 Hydra redirects to the consent UI even for a client with `skip_consent: true`: the trace shows the consent call for both tool clients, which have that flag. The field is stored and validated (`client/validator.go` refuses it for dynamic registration), but the consent strategy in `consent/strategy_default.go` never reads it; showing or skipping the screen is the consent app's decision.
- **Claims** (chapter 03 D2). The consent accept call is where groups or email are copied into the ID token. The run's UI reads the identity from Kratos's admin API and adds `email`.

## P2. A second OIDC tool in the same browser

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Airflow
    participant H as Hydra
    participant U as Login and consent UI
    participant K as Kratos
    B->>A: GET /
    A-->>B: 302 to Hydra /oauth2/auth
    B->>H: GET /oauth2/auth (ory_hydra_session cookie)
    H-->>B: 302 to UI /login?login_challenge (skip true)
    B->>U: GET /login?login_challenge
    U-->>B: 303 to Kratos login browser flow
    B->>K: GET login browser flow (ory_kratos_session cookie)
    Note over K,H: Valid Kratos session: Kratos accepts the challenge without a form
    K-->>B: 303 to Hydra /oauth2/auth?login_verifier
    B->>H: GET /oauth2/auth?login_verifier
    H-->>B: 302 to consent, then code to Airflow
    A->>H: back channel: POST /oauth2/token
    A-->>B: Airflow's own session cookie
```

Single sign-on here rests on two sessions at once. Hydra's login session makes the request a "skip" request, but it is Kratos that decides whether to show a form: with no Kratos session, Kratos asks for the password even though Hydra remembers the person ([[09 - Hydra and Kratos Together]], and row L1 of the table below). Kratos re-authenticates when Hydra has no session, too ([[12 - Self-Hosted Platform SSO]]).

## P3. A tool behind the gateway (vmui)

Two variants, depending on chapter 02 D1.

**D1 B or C: forward-auth to Kratos (Oathkeeper or your own authorizer).** Traced below. It needs the Kratos cookie to reach `metrics.lab.sanskararora.in`, so it depends on chapter 02 D3 B (cookie domain `lab.sanskararora.in`).

```mermaid
sequenceDiagram
    participant B as Browser
    participant GW as Gateway (Envoy extAuth to authorizer)
    participant K as Kratos
    participant V as vmui
    B->>GW: GET /vmui/ with ory_kratos_session (domain lab.sanskararora.in)
    GW->>K: back channel: GET /sessions/whoami with the Cookie header
    alt session valid
        K-->>GW: 200 identity
        GW->>V: request with X-Auth-User set, client copies stripped
        V-->>B: 200
    else no session
        K-->>GW: 401
        GW-->>B: 303 to Kratos /self-service/login/browser?return_to=vmui URL
        B->>K: login flow as in P1 (no Hydra involved)
        K-->>B: 303 back to return_to
    end
```

**D1 A: OIDC in Envoy Gateway.** The gateway itself becomes an OIDC client of Hydra, so the diagram is P1 with "Grafana" replaced by "Envoy" and a gateway session cookie instead of Grafana's. It was not traced here; [[08 - Login Wall for vmui and VictoriaLogs]] builds it. Its consequence for logout is the same as an OIDC tool without back-channel logout: the gateway's session survives Kratos logout until its next refresh.

## P4. CLI login

**D5 B of chapter 04: device authorization grant (RFC 8628).** Traced below.

```mermaid
sequenceDiagram
    participant C as homelab CLI
    participant H as Hydra
    participant B as Browser
    participant U as Login and consent UI
    participant K as Kratos
    C->>H: POST /oauth2/device/auth (client_id, scope, audience)
    H-->>C: device_code, user_code, verification_uri
    Note over C,B: CLI prints the URI and the code, Asha opens it
    B->>H: GET /oauth2/device/verify
    H-->>B: 302 to UI /device?device_challenge
    B->>U: POST /device with user_code
    U->>H: back channel: PUT device/accept with user_code
    U-->>B: 302 to Hydra /oauth2/device/verify?device_verifier
    B->>H: GET device_verifier
    H-->>B: 302 to UI /login?login_challenge, then Kratos
    Note over B,K: Existing Kratos session: no password prompt
    B->>H: GET login_verifier, then consent
    H-->>B: 302 to UI /done
    C->>H: POST /oauth2/token (device_code grant, polling)
    H-->>C: access and refresh tokens
```

The trace shows one consequence worth a decision (D4 below): because Asha's browser already had a Kratos session, confirming the device took no password, only the code. Hydra's code says that "device initiated flows are never allowed to skip consent" (`consent/strategy_default.go`, `requestConsent`), so the consent app is called; whether it shows a real screen is up to the app. The run's toy UI accepts silently; a real one must show the client and scopes, because the device grant's main attack is a phished code ([[07 - Device Authorization Flow]]).

**D5 A: loopback redirect with PKCE.** P1 with Grafana replaced by the CLI, `redirect_uri` `http://127.0.0.1:<port>/callback`, and no client secret ([[07 - OAuth for Native Apps and CLIs]]). Same session reuse, same consent question.

## P5. An API call and P6. a refresh

```mermaid
sequenceDiagram
    participant C as homelab CLI
    participant API as Homelab API
    participant H as Hydra
    participant KT as Keto
    C->>API: GET /v1/backups, Authorization Bearer access token
    alt chapter 04 D2 A: opaque token
        API->>H: back channel: POST /admin/oauth2/introspect
        H-->>API: active, token_use, aud, scope, sub
    else chapter 04 D2 B: JWT
        API->>API: verify signature with cached JWKS, iss, aud, exp, scp
    end
    opt endpoint needs a permission
        API->>KT: back channel: check Dag backup_check trigger for sub
        KT-->>API: allowed or denied
    end
    API-->>C: 200, or 401 invalid_token, or 403
    Note over C,H: P6, when the access token expires
    C->>H: POST /oauth2/token grant_type refresh_token
    H-->>C: new access token and new refresh token, old refresh token inactive
```

The trace confirms the introspection branch and the rotation: after one refresh, the previous refresh token introspected as inactive. The JWT branch and the Keto branch were captured in [[04 - Capstone API Contracts]].

## P7. A machine call

```mermaid
sequenceDiagram
    participant CI as CI job
    participant H as Hydra
    participant API as Homelab API
    CI->>CI: sign a client assertion with its ES256 key (aud = token endpoint)
    CI->>H: POST /oauth2/token client_credentials, scope homelab.deploy, audience, client_assertion
    H-->>CI: access token, sub = ci-deployer, no refresh token
    CI->>API: POST /v1/deployments with Bearer token
    API->>H: back channel: introspect (or local JWT checks)
    API-->>CI: 200
```

Captured in [[04 - Capstone API Contracts]] (`ci-deployer` rows). The variant from chapter 04 D4 B replaces the stored key with the CI platform's own signed token and the RFC 7523 JWT bearer grant ([[03 - CI and CD Workload Identity Federation]]).

## P8. Signing in with GitHub

```mermaid
sequenceDiagram
    participant B as Browser
    participant K as Kratos
    participant GH as GitHub
    B->>K: POST /self-service/login?flow with provider github
    K-->>B: 303 to github.com/login/oauth/authorize with state
    B->>GH: authorize, GitHub login and consent
    GH-->>B: 302 to Kratos /self-service/methods/oidc/callback/github?code
    B->>K: GET callback
    K->>GH: back channel: exchange code, GET /user and /user/emails
    Note over K: identifier github:numeric id, Jsonnet mapper, registration policy
    K-->>B: 303 back into the flow (and on to Hydra if P1 started it)
```

This replaces the password `POST` inside P1, P2's first login or P3's login. It was not traced here (it needs a registered GitHub OAuth app, an action item for you); [[07 - Social Sign-In and Account Linking]] captured the Kratos side and [[07 - Federating GitHub]] wires it for the homelab. Who may complete it is chapter 01 D2 and chapter 03 D3.

## P9. The public path through the tunnel

The inventory found that `grafana.sanskararora.in` and `airflow.sanskararora.in` reach the tools through cloudflared, bypassing Envoy. P1 still works on that path, because the tool itself redirects to Hydra; the question is whether the browser can reach the auth host.

```mermaid
sequenceDiagram
    participant B as Browser away from home
    participant CF as Cloudflare edge and cloudflared
    participant G as Grafana
    participant AUTH as Auth host
    B->>CF: GET https://grafana.sanskararora.in/
    CF->>G: plain HTTP inside the cluster
    G-->>B: 302 to the Hydra issuer URL
    alt chapter 02 D3 A or B: auth.lab.sanskararora.in (LAN only)
        B->>AUTH: public DNS answers 10.10.10.1, unreachable from outside
        Note over B: login cannot start away from home
    else chapter 02 D3 C or D: a public auth host through the tunnel
        B->>CF: GET https://auth.sanskararora.in/oauth2/auth
        CF->>AUTH: tunnel to Hydra and Kratos
        Note over B,AUTH: P1 continues, Grafana's redirect URI must be its public hostname
    end
```

The diagram is the reason chapter 02's D2 and D3 must be decided together: a LAN-only auth host makes every public tool hostname unusable for login (the public DNS answer of `10.10.10.1` is captured in chapter 01, section 4). Grafana's `root_url` names the LAN hostname today, so its redirect URI also follows from this choice ([[09 - Grafana and Airflow via OIDC]]).

## Signing out: four mechanisms

**L1. Kratos logout.** The platform's own sign-out: `GET /self-service/logout/browser` returns a logout URL, the browser follows it, Kratos revokes its session.

**L2. Hydra RP-initiated logout** (OpenID Connect RP-Initiated Logout 1.0). The tool clears its own session and sends the browser to Hydra's `/oauth2/sessions/logout` with `id_token_hint`; the logout UI accepts; Hydra ends its login session, sends back-channel logout tokens to every client of that session that registered a `backchannel_logout_uri`, and, because `urls.identity_provider.url` points at Kratos's admin API in the run's configuration, ends the Kratos session too.

```mermaid
sequenceDiagram
    participant B as Browser
    participant G as Grafana
    participant H as Hydra
    participant U as Logout UI
    participant A as Airflow (back-channel URI registered)
    participant K as Kratos admin
    B->>G: GET /logout
    G-->>B: clears its session, 302 to Hydra /oauth2/sessions/logout?id_token_hint
    B->>H: GET /oauth2/sessions/logout
    H-->>B: 302 to UI /logout?logout_challenge
    U->>H: back channel: PUT logout/accept
    U-->>B: 302 to Hydra ?logout_verifier
    B->>H: GET logout_verifier
    H->>A: back channel: POST logout_token (sid)
    H->>K: back channel: revoke the Kratos session (identity_provider.url)
    H-->>B: 302 to Grafana /logged-out
```

**L3. Admin revocation by subject** (offboarding): `DELETE /admin/identities/{id}/sessions` at Kratos, `DELETE /admin/oauth2/auth/sessions/login?subject=` and `DELETE /admin/oauth2/auth/sessions/consent?subject=&all=true` at Hydra.

**L4. Admin logout of one Hydra login session by `sid`**: `DELETE /admin/oauth2/auth/sessions/login?sid=`. Hydra's handler treats the two parameters differently: with `sid` it runs `HandleHeadlessLogout`, with only `subject` it calls `RevokeSubjectLoginSession` (`consent/handler.go`, `revokeOAuth2LoginSessions`). The run shows what that difference means.

## Seeing it: the paths traced through Kratos and Hydra

`demos/10-capstone/05-sequences/` runs Kratos and Hydra v26.2.0 with the capstone's hostnames (mapped to `127.0.0.1` inside the program only) and a Go program (standard library only) that plays every other participant:

- a login, consent, device and logout UI on `auth.lab.sanskararora.in:24724` that sends logins to Kratos's browser flow, reads the identity's email from Kratos and accepts consent with the requested scopes and audience;
- stand-ins for Grafana and Airflow: confidential OIDC clients with PKCE and their own session cookie; Airflow also registers a `backchannel_logout_uri` and ends the matching session when a logout token arrives;
- a forward-auth gateway for vmui that asks Kratos's `whoami`;
- the chapter 04 API with introspection;
- the CLI, using the device grant;
- a scripted browser that follows every redirect, prints each hop, and types Asha's password or the device code when a form appears.

Kratos runs with `session.cookie.domain: lab.sanskararora.in` (chapter 02 D3 B) and `oauth2_provider.url` pointing at Hydra's admin port; Hydra runs with chapter 03's hardened settings plus `urls.identity_provider.url` pointing at Kratos's admin port. For the sign-out table, the program logs in everywhere from a fresh browser before each mechanism, applies it, and then checks seven things: the Kratos session, vmui through the gateway, Grafana's and Airflow's own sessions, the CLI's access and refresh tokens (by introspection), and whether a new Grafana login asks for the password.

> [!warning] Toy code
> Everything runs over plain HTTP with `--dev`, the stand-ins are a few dozen lines each, the back-channel receiver does not validate the logout token, and the UI accepts consent without a screen. The demo exists to trace the protocol, not to deploy.

Run it with `demos/10-capstone/05-sequences/run.sh` (it needs `kratos` and `hydra` from `demos/build-ory.sh`, or `ORY_BIN`). Output (Kratos and Hydra built from the v26.2.0 tag, Go 1.27.4, captured 2026-11-29; a second run produced byte-identical output, because identity IDs, tokens and codes are never printed):

```text
run on 2026-11-29 with kratos and hydra built from the v26.2.0 tag (hydra reports v26.2.0), go1.27.4

== 0. Setup: Kratos identity for Asha (HTTP 201), Hydra clients grafana, airflow (back-channel logout), homelab-cli

== 1. P1 Grafana, first login (app-native OIDC, chapter 02 D4 A)
    GET  grafana /                                                      -> 302
    GET  grafana /login                                                 -> 302
    GET  hydra   /oauth2/auth?(authz request)                           -> 302
    GET  ui      /login?login_challenge                                 -> 303
    GET  kratos  /self-service/login/browser?login_challenge            -> 303
    GET  ui      /login?flow                                            -> 200
    (Kratos login form shown; Asha types her password)
    POST kratos  /self-service/login?flow                               -> 303
    GET  hydra   /oauth2/auth?(authz request)&login_verifier            -> 302
      [back channel] ui       -> hydra-a  GET /admin/oauth2/auth/requests/consent -> 200
      [back channel] ui       -> kratos-a GET /admin/identities/{asha} -> 200
      [back channel] ui       -> hydra-a  PUT /admin/oauth2/auth/requests/consent/accept -> 200
    GET  ui      /consent?consent_challenge                             -> 302
    GET  hydra   /oauth2/auth?(authz request)&consent_verifier          -> 303
      [back channel] grafana  -> hydra    POST /oauth2/token -> 200
    GET  grafana /login/generic_oauth?(authz request)&code              -> 302
    GET  grafana /                                                      -> 200
    page: grafana: signed in as asha@example.com

== 2. P2 Airflow in the same browser (single sign-on through the Kratos and Hydra sessions)
    GET  airflow /                                                      -> 302
    GET  airflow /login                                                 -> 302
    GET  hydra   /oauth2/auth?(authz request)                           -> 302
    GET  ui      /login?login_challenge                                 -> 303
    GET  kratos  /self-service/login/browser?login_challenge            -> 303
    GET  hydra   /oauth2/auth?(authz request)&login_verifier            -> 302
      [back channel] ui       -> hydra-a  GET /admin/oauth2/auth/requests/consent -> 200
      [back channel] ui       -> kratos-a GET /admin/identities/{asha} -> 200
      [back channel] ui       -> hydra-a  PUT /admin/oauth2/auth/requests/consent/accept -> 200
    GET  ui      /consent?consent_challenge                             -> 302
    GET  hydra   /oauth2/auth?(authz request)&consent_verifier          -> 303
      [back channel] airflow  -> hydra    POST /oauth2/token -> 200
    GET  airflow /login/generic_oauth?(authz request)&code              -> 302
    GET  airflow /                                                      -> 200
    page: airflow: signed in as asha@example.com

== 3. P3 vmui through the forward-auth gateway (chapter 02 D1 B or C, cookie domain lab.sanskararora.in)
      [back channel] vmui-gw  -> kratos  GET /sessions/whoami -> 200
    GET  vmui-gw /vmui/                                                 -> 200
    page: vmui: request seen as asha@example.com
  a second browser with no session:
      [back channel] vmui-gw  -> kratos  GET /sessions/whoami -> 401
    GET  vmui-gw /vmui/                                                 -> 303
    GET  kratos  /self-service/login/browser?return_to                  -> 303
    GET  ui      /login?flow                                            -> 200
    (Kratos login form shown; Asha types her password)
    POST kratos  /self-service/login?flow                               -> 303
      [back channel] vmui-gw  -> kratos  GET /sessions/whoami -> 200
    GET  vmui-gw /vmui/                                                 -> 200
    page: vmui: request seen as asha@example.com

== 4. P4 CLI login with the device authorization grant; Asha confirms in the browser she is signed in with
      [back channel] cli      -> hydra    POST /oauth2/device/auth -> 200
    CLI prints: open http://auth.lab.sanskararora.in:24722/oauth2/device/verify and enter the code shown (8 characters)
    GET  hydra   /oauth2/device/verify                                  -> 302
    GET  ui      /device?device_challenge                               -> 200
    (device page shown; Asha types the code from her terminal)
      [back channel] ui       -> hydra-a  PUT /admin/oauth2/auth/requests/device/accept -> 200
    POST ui      /device                                                -> 302
    GET  hydra   /oauth2/device/verify?(authz request)&device_verifier  -> 302
    GET  ui      /login?login_challenge                                 -> 303
    GET  kratos  /self-service/login/browser?login_challenge            -> 303
    GET  hydra   /oauth2/device/verify?(authz request)&login_verifier   -> 302
      [back channel] ui       -> hydra-a  GET /admin/oauth2/auth/requests/consent -> 200
      [back channel] ui       -> kratos-a GET /admin/identities/{asha} -> 200
      [back channel] ui       -> hydra-a  PUT /admin/oauth2/auth/requests/consent/accept -> 200
    GET  ui      /consent?consent_challenge                             -> 302
    GET  hydra   /oauth2/device/verify?(authz request)&consent_verifier -> 302
    GET  ui      /done?(authz request)                                  -> 200
      [back channel] cli      -> hydra    POST /oauth2/token -> 200

== 5. P5 CLI calls the homelab API (introspection, chapter 04 verifier A)
      [back channel] api      -> hydra-a  POST /admin/oauth2/introspect -> 200
    API: 200 api: sub=<Asha's Kratos identity ID> client=homelab-cli scope=openid offline_access homelab.read

== 6. P6 CLI refreshes
      [back channel] cli      -> hydra    POST /oauth2/token -> 200
    refresh: 200 new access and refresh token
    previous refresh token now active=false

== 7. L1 Asha signs out of the platform (Kratos browser logout)
    GET  kratos  /self-service/logout?token                             -> 303
    GET  ui      /                                                      -> 200

== 8. L2 Asha signs out from Grafana (RP-initiated logout at Hydra, urls.identity_provider.url set to Kratos admin)
    GET  grafana /logout                                                -> 302
    GET  hydra   /oauth2/sessions/logout?id_token_hint&post_logout_redirect_uri -> 302
      [back channel] ui       -> hydra-a  PUT /admin/oauth2/auth/requests/logout/accept -> 200
    GET  ui      /logout?logout_challenge                               -> 302
    GET  hydra   /oauth2/sessions/logout?logout_verifier                -> 302
    GET  grafana /logged-out                                            -> 200
    page: grafana: signed out
    Airflow received a back-channel logout token with claims [aud events iat iss jti sid]

== 9. L3 Ravi offboards Asha with admin calls (Kratos sessions, Hydra login sessions, Hydra consent and tokens)
      [back channel] admin    -> kratos-a DELETE /admin/identities/{asha}/sessions -> 204
      [back channel] admin    -> hydra-a  DELETE /admin/oauth2/auth/sessions/login -> 204
      [back channel] admin    -> hydra-a  DELETE /admin/oauth2/auth/sessions/consent -> 204

== 10. L4 Ravi ends one Hydra login session by its sid (headless logout), nothing else
      [back channel] admin    -> hydra-a  DELETE /admin/oauth2/auth/sessions/login -> 204

== 11. What each sign-out reached (checked right after it; last column: does a new Grafana login ask for the password?)
                                     Kratos   vmui   Grafana  Airflow  CLI AT    CLI RT    new login
  signed in everywhere               active   open   open     open     active    active    no prompt
  L1 Kratos logout                   none     login  open     open     active    active    password
  L2 Hydra RP-initiated logout       none     login  login    login    active    active    password
  L3 admin revocation (offboarding)  none     login  open     open     inactive  inactive  password
  L4 admin headless logout by sid    none     login  open     login    active    active    password
```

### Reading the output

- **Sections 1 and 2 match P1 and P2 hop for hop.** The first login showed the Kratos form once; Airflow's login went through the same seven redirects without a form, because Kratos found its session and accepted Hydra's login challenge itself. Both tools exchanged the code on the back channel and set their own cookie. Both clients were registered with `skip_consent: true`, and the consent UI was still called each time.
- **Section 3 matches P3.** With a session, vmui opened after one `whoami` call. A browser without a session was sent to Kratos's login with `return_to` and came straight back after the password: no Hydra, no consent, no tokens. That is the whole cost and benefit of forward-auth.
- **Section 4 matches P4.** The device page took the code, Hydra accepted it on the back channel, and the login step passed through Kratos without a form because the browser already had a session. The CLI's single token request returned tokens; in real use it would poll until Asha finished.
- **Sections 5 and 6.** The API introspected the CLI's token and accepted it with Asha's identity ID as `sub`. After one refresh, the previous refresh token was inactive: rotation is on.
- **Row L1, Kratos logout.** Kratos's session ended and vmui demanded a login on the next request: the forward-auth path follows the Kratos session exactly. Grafana and Airflow stayed open on their own sessions, and the CLI's tokens stayed active. A new Grafana login asked for the password, although Hydra's login session cookie was still in the browser: Kratos, not Hydra, decides.
- **Row L2, Hydra RP-initiated logout from Grafana.** Grafana's own session ended (it cleared it before redirecting), Airflow's ended through the back-channel logout token, and the Kratos session ended through `urls.identity_provider.url`. The CLI's access and refresh tokens were untouched: Hydra's logout revokes no tokens ([[08 - Logout in Hydra]]). The logout token carried `aud`, `events`, `iat`, `iss`, `jti` and `sid`, and no `exp`, which the OpenID Connect Back-Channel Logout specification requires; strict relying-party libraries reject such tokens ([[07 - Session Management and Logout in OIDC]]).
- **Row L3, admin revocation by subject.** Everything Ory holds ended: Kratos's session, Hydra's login session, and every consent with its access and refresh tokens. But Grafana and Airflow stayed open: revoking login sessions by subject sends no back-channel logout (`RevokeSubjectLoginSession`), so even the tool that registered for it was not told. Offboarding through Ory alone leaves every tool's own session running until it expires.
- **Row L4, admin logout by `sid`.** The same Hydra endpoint with `sid` ran a headless logout: Airflow received the back-channel token, and the Kratos session ended through `identity_provider.url`. Grafana, with no back-channel URI, stayed open, and the CLI's tokens stayed active because no consent was revoked.
- **What no mechanism reached.** Grafana's own session survived every server-side mechanism. Only the tool itself (L2 starts with Grafana clearing its cookie), a back-channel logout endpoint, or Grafana's own session expiry or admin API ends it.

## How it looks in Ory

- **Kratos** owns the platform session and decides whether a login challenge needs a form (P2, L1). `oauth2_provider.url` lets Kratos accept Hydra's login challenges itself. `/self-service/logout/browser` ends only Kratos's session.
- **Hydra** owns the login session (`ory_hydra_session`), consent grants and tokens. `urls.identity_provider.url` makes its logouts end the Kratos session as well. `DELETE /admin/oauth2/auth/sessions/login` behaves differently with `sid` (headless logout with back-channel notifications) and `subject` (silent revocation). `DELETE /admin/oauth2/auth/sessions/consent?subject=&all=true` revokes grants and their tokens. Back-channel logout tokens lack `exp` in v26.2.0.
- **The consent app** is yours: it decides whether a screen is shown (Hydra's `skip_consent` does not decide it), which claims go into tokens, and must always show device-flow requests.
- **Oathkeeper**, if chosen for P3, asks Kratos per request just like the run's gateway ([[02 - Oathkeeper Rules]]).

## In the homelab

What the traced design needs from the lab repository, as input for [[06 - Deploying Kratos and Hydra with Flux]]:

- **Hostnames.** One auth hostname serving Hydra's public port, Kratos's public port and the UI (chapter 02 D3). P9 shows that a LAN-only auth host rules out login on the public tool hostnames.
- **Back-channel reachability.** Hydra must reach each tool's `backchannel_logout_uri` from inside the cluster (in the run, `http://127.0.0.1:24726/...`). In the homelab that is an in-cluster Service URL, which is a NetworkPolicy allow from Hydra to the tool, and `clients.http.disallow_private_ip_ranges: true` (chapter 03's hardened setting, "Disallow all outgoing HTTP calls to private IP ranges" in Hydra's configuration schema) blocks it unless the exact URI is listed in `clients.http.private_ip_exception_urls`, which the schema says needs "an exact and case-sensitive match".
- **Admin API callers.** The login and consent UI calls Hydra's admin API and Kratos's admin API (to read traits); Kratos calls Hydra's admin API; Hydra calls Kratos's admin API (`identity_provider.url`); the API calls Hydra's admin API for introspection. These four arrows are the NetworkPolicy allow-list for the admin ports.
- **Grafana and Airflow sessions.** Whether each tool supports back-channel logout on its deployed version is a per-version check in [[09 - Grafana and Airflow via OIDC]]; the table shows what happens if it does not.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Second tool asks for the password although the first login just happened | Kratos session missing on the auth host (cookie blocked, different auth hostname per tool) |
| Logged out of the platform, Grafana still open | Expected for L1, L3 and L4: Grafana keeps its own session; only L2 from Grafana or a back-channel endpoint ends it |
| Offboarded person still in Airflow after admin revocation | Login sessions revoked by `subject`, which sends no back-channel logout; revoke by `sid` or end the tool's sessions with its own admin API |
| Back-channel logout configured, tool never logs anyone out | Tool rejects Hydra's logout token (no `exp`), or Hydra cannot reach the URI (NetworkPolicy, `disallow_private_ip_ranges`) |
| CLI keeps working after sign-out | Kratos and Hydra logouts revoke no tokens; only consent revocation does (L3) |
| Consent screen never shown although the app should show it | Consent app accepts everything; Hydra does not enforce `skip_consent` either way |
| A phished device code is approved with one click | Device verification reused the browser's session; no fresh authentication was required (D4) |
| Public Grafana login hangs at the auth redirect | Auth host is LAN-only (P9) |
| Forward-auth tool loops back to login | Kratos cookie does not reach the tool's host (chapter 02, step A) |

## Debugging

- **Trace the hops.** Run the demo with your hostnames, or in a browser record the redirect chain with DevTools "Preserve log" ([[03 - Tracing OAuth and OIDC Redirect Chains]]). Compare it with the diagram for that path; the first hop that differs is the bug.
- **Ask each session store separately.** `GET /sessions/whoami` (Kratos), `GET /admin/oauth2/auth/sessions/consent?subject=` (Hydra grants), introspection (tokens), and the tool's own session view. The sign-out table is these four questions.
- **Watch the back channel.** Log every logout token on the receiving side, with the result of its validation: a tool that silently rejects Hydra's token (for example for the missing `exp`) looks exactly like a tool that never received one.
- **Check the consent request.** `GET /admin/oauth2/auth/requests/consent?consent_challenge=` shows `skip`, the client and requested scopes and audience before your app decides.

## When to use which sign-out mechanism

| Goal | Mechanism | Reaches (from the table) |
|---|---|---|
| Everyday "sign out" button in the platform UI | L1 Kratos logout | Kratos and gateway tools only |
| "Sign out" inside an OIDC tool that should end everything you can | L2 RP-initiated logout with `identity_provider.url` and back-channel URIs | Kratos, gateway tools, the tool itself and back-channel tools; not tokens |
| Offboarding or a stolen account | L3 plus L4 for each `sid`, plus each tool's own session revocation | Everything Ory holds; tools only through back-channel or their own admin APIs |
| End one session on one device | L4 by `sid` | That Hydra session, its back-channel tools and Kratos |

## Decisions for you

Every decision below is yours. Each lists options with their trade-offs and the open items it closes or depends on.

### D1. The logout design

Closes: "DECIDE capstone logout design: app-only, RP-initiated, back-channel or front-channel" ([[06 - Logout and Why It Is Hard]]); "DECIDE logout strategy: Hydra back-channel logout tokens lack exp ... Option: logout app calling DELETE /admin/oauth2/auth/sessions/consent?subject=… plus short RP sessions" ([[07 - Session Management and Logout in OIDC]]); "use back-channel logout" (Module 02). Depends on: chapter 02 D1 and D4 (which tools are OIDC clients), chapter 03 D5 (session lifetimes).

| Option | Pros | Cons |
|---|---|---|
| A. Kratos logout only, short tool sessions | Simplest; gateway tools follow instantly | OIDC tools stay open until their own session expires (L1) |
| B. RP-initiated logout at Hydra with `identity_provider.url`, back-channel URIs on every tool that supports them | One sign-out ends Kratos and every cooperating tool (L2) | Tools must accept tokens without `exp`, or you patch or proxy; tokens survive |
| C. B plus a logout app that also revokes the person's consents (and so their tokens) | Also ends CLI and API access | Signing out on one device ends every device's tokens |
| D. Front-channel logout (iframes) | No server-to-server reachability needed | Depends on third-party cookies in iframes ([[09 - Third-Party Cookies and Browser Privacy Changes]]) |

### D2. The offboarding sequence

Closes, with chapter 13: the part of R10 ("removes access everywhere within a known time") that Ory can do. Depends on: chapter 01 D6 (existing tool accounts).

| Option | Pros | Cons |
|---|---|---|
| A. L3 only (Kratos sessions, Hydra login sessions by subject, all consents) | Three calls; everything Ory holds ends | Tool sessions stay (L3 row) until they expire |
| B. Look up the person's Hydra login session IDs first, L4 each `sid`, then L3 | Back-channel tools are told | Hydra has no endpoint that lists login sessions; `sid` values come from the consent sessions it lists (`consent_request.login_session_id`, `flow/flow.go`) or from your own record (ID tokens, logs) |
| C. A or B, plus deactivating the identity and revoking each tool's sessions through its own admin API | Complete, written-down end state | A script per tool to maintain; tool admin credentials to hold |

### D3. Consent for first-party tools

Closes: "Decide first-party consent (show or skip)" ([[04 - Scopes, Consent and Grants]]); the consent half of chapter 03 D7. The run showed that `skip_consent` does not decide this for you.

| Option | Pros | Cons |
|---|---|---|
| A. Consent app skips the screen when the client has `skip_consent: true` (and never for device flows) | Smooth logins for your own tools | The skip logic is your code; test it |
| B. Always show consent once, then remember it | People see what each tool receives | One extra click per tool |
| C. Always show it | Maximum visibility | Friction with no security gain for your own tools |

### D4. Fresh authentication when confirming a device

Depends on: chapter 04 D5 (whether the device grant is used at all).

| Option | Pros | Cons |
|---|---|---|
| A. Reuse the browser session (as traced) | One step for Asha | A phished code is approved by anyone already signed in |
| B. Require a fresh login for device confirmations (the consent or login app forces re-authentication, for example through Kratos's `refresh=true` login) | A stolen code also needs Asha's credential | One more prompt per CLI login |
| C. Require a passkey step-up for device confirmations | Phishing-resistant confirmation | Needs the step-up glue from [[05 - Step-Up Authentication Challenge]] |

### D5. Whether login must work on the public tool hostnames

Depends on and constrains together: chapter 01 D3, chapter 02 D2 and D3 (P9).

| Option | Pros | Cons |
|---|---|---|
| A. No: public tool hostnames are removed or LAN-only auth is accepted | Ory never faces the internet | Tools unusable away from home |
| B. Yes, through a public auth host on the tunnel | Works everywhere | Ory's login pages on the internet: rate limits, HSTS and redirects first (chapter 01 G1, G2) |
| C. Yes, through Cloudflare Access in front of the public hostnames, Ory on the LAN | Internet path gated by Cloudflare | Two logins or a trust link to design |

### Summary list

- [ ] D1: logout design (A Kratos only, B RP-initiated with back-channel, C B plus consent revocation, D front-channel).
- [ ] D2: offboarding sequence (A L3, B L4 per `sid` then L3, C plus identity deactivation and tool admin APIs).
- [ ] D3: first-party consent (A skip by flag, B once and remember, C always).
- [ ] D4: device confirmation (A reuse session, B fresh login, C passkey step-up).
- [ ] D5: login on public hostnames (A no, B public auth host, C Cloudflare Access).

## Key takeaways

- Every capstone path is a short list of front-channel redirects and back-channel calls; the trace confirmed each diagram hop for hop on Kratos and Hydra v26.2.0.
- Single sign-on into OIDC tools rests on Kratos's session: with no Kratos session, Kratos shows the form even when Hydra remembers the person.
- Each sign-out mechanism reaches a different set: Kratos logout ends Kratos and gateway access only; Hydra RP-initiated logout also ends the calling tool and back-channel tools; admin revocation by subject ends everything Ory holds but tells no tool.
- Hydra's login-session revocation sends back-channel logout only when called with `sid`, never with `subject`.
- No logout revokes tokens except consent revocation; a CLI keeps working after every browser sign-out.
- A tool's own session (Grafana in the run) survives every server-side mechanism without back-channel support; offboarding must include the tools.
- Hydra's `skip_consent` flag does not skip anything by itself, and the device grant reuses the browser's session without a password: both are consent-app decisions.

## Common misconceptions

- **"Signing out of the identity provider signs you out everywhere."** Row L1: two tools and the CLI kept working.
- **"Admin revocation is the strongest sign-out, so it notifies every tool."** Row L3: by subject, no tool was told.
- **"Back-channel logout just works once the URI is registered."** Hydra's token lacks `exp`, Hydra must reach the URI, and it is sent only for logouts that run Hydra's logout flow (RP-initiated or `sid`).
- **"`skip_consent: true` hides the consent screen."** In v26.2.0 it is a flag for your consent app to read.
- **"The device grant always asks for the password."** It asks for whatever the login step asks for; with a session, that is nothing.
- **"If the gateway sees the Kratos session, so do the OIDC tools."** The gateway asks Kratos on every request; OIDC tools asked once at login and keep their own session.

## Self-check questions

1. Why did Airflow's login in section 2 show no form, and which component decided that?
2. After L1, why did vmui ask for a login while Grafana stayed open?
3. In L2, which three mechanisms ended Grafana's, Airflow's and Kratos's sessions respectively?
4. Why did L3 leave Airflow open although Airflow registered a back-channel logout URI?
5. Which sign-out ended the CLI's tokens, and why did none of the others?
6. What does P9 show about choosing `auth.lab.sanskararora.in` while keeping `grafana.sanskararora.in` public?

> [!success]- Answers
> 1. Kratos found a valid `ory_kratos_session` when Hydra's login challenge arrived and accepted the challenge itself; Hydra's session made it a skip request, but Kratos decided no form was needed.
> 2. The gateway asks Kratos's `whoami` on every request, so it saw the session end immediately. Grafana checked Hydra once at login and then relies on its own session cookie, which Kratos logout does not touch.
> 3. Grafana cleared its own session before redirecting to Hydra; Hydra sent Airflow a back-channel logout token for the shared `sid`; and Hydra called Kratos's admin API because `urls.identity_provider.url` is set.
> 4. Revoking Hydra login sessions by `subject` calls `RevokeSubjectLoginSession`, which deletes the sessions without running the logout flow, so no back-channel token is sent. Only the `sid` form runs `HandleHeadlessLogout`.
> 5. L3, through `DELETE /admin/oauth2/auth/sessions/consent?subject=&all=true`, which revokes the grants and their tokens. Logouts end login sessions, not grants, and Hydra's logout revokes no tokens.
> 6. Grafana's public login redirects the browser to `auth.lab.sanskararora.in`, which the public DNS answers with the private address `10.10.10.1`; away from home the login cannot start. A public auth host (or no public tools) is needed.

## Exercises

1. Register a `backchannel_logout_uri` for the Grafana stand-in too and rerun. Which rows change?
2. Make the Airflow stand-in reject logout tokens without `exp` (as a strict library would) and rerun L2. What does the table show now, and what does Hydra log?
3. Remove `urls.identity_provider.url` from `hydra.yml` and rerun. Which column changes in rows L2 and L4?
4. Change the consent UI to show a screen for device flows and require `refresh=true` on the Kratos login for device confirmations (D4 B). Trace P4 again.
5. Write the offboarding script for D2 B: find every `sid` for a subject from your own records, call L4 for each, then L3. What record would you need to keep, and where?

## What changed in your mental model?

Before: logout is a button, and SSO means one session. After: the capstone keeps four kinds of session (Kratos, Hydra, each tool's, and refresh tokens), every path creates or consults a specific subset, and each sign-out mechanism ends a different subset. The trace turned "what does sign-out end" from an assumption into a table, and showed which pieces (back-channel tokens, `sid` versus `subject`, consent revocation, the tools' own sessions) you have to wire yourself.

## Can you explain this to a teammate?

A teammate says offboarding is "one call to delete the user's sessions in Hydra". Using rows L3 and L4 of the table, explain in two minutes what that call leaves running, why Airflow was not told even though it registered for back-channel logout, and what the complete sequence needs.

## Red-team this design

> The homelab's sign-out button calls Kratos logout. Offboarding deletes the person's Kratos identity and calls `DELETE /admin/oauth2/auth/sessions/login?subject=`. Grafana and Airflow use app-native OIDC with 30-day sessions. Every tool client has `skip_consent: true`, so "there is no consent screen". The CLI uses the device grant, and the device page is the same page people already have open in their browser.

What can go wrong?

> [!success]- Discussion
> - **Kratos-only sign-out:** Grafana and Airflow stay signed in for up to 30 days, and the CLI's tokens keep working (L1).
> - **Offboarding by subject:** no tool is told (L3), the person's Hydra consents and refresh tokens survive because consents were not revoked, and deleting the identity does not end Grafana's or Airflow's sessions.
> - **`skip_consent` assumed to hide consent:** Hydra still calls the consent app; if that app auto-accepts everything, device flows are approved silently too.
> - **Device page in an already signed-in browser:** a phished user code is approved with no credential at all (P4 trace).
> - **Better design:** a logout that runs Hydra's logout flow with back-channel URIs and short tool sessions; offboarding that revokes consents, ends each `sid`, deactivates the identity and ends tool sessions through their admin APIs; a consent app that always shows device requests and requires fresh authentication for them.

## Common interview and system-design question

*"Users complain they are still logged into some apps after signing out of SSO. Explain why and design a fix."* A strong answer lists the sessions involved: the identity provider's session, the OAuth server's login session, each application's own session created at login, and refresh tokens held by native clients. It explains that RP-initiated logout ends the provider sessions and the calling application, that other applications learn of it only through back-channel or front-channel logout (each with failure modes: unreachable endpoints, strict token validation, blocked third-party cookies), and that logout ends sessions, not grants, so tokens survive unless consents are revoked. The fix combines short application sessions, back-channel logout where supported, a logout or offboarding process that revokes grants and calls each application's own session API, and a test that measures what every mechanism reaches.

## What to build next

Run exercises 1 and 2 to see how much of the sign-out table depends on each tool's back-channel support. Then [[06 - Deploying Kratos and Hydra with Flux]] turns the components in these diagrams into Flux manifests for the homelab, with the admin-API callers from "In the homelab" as its NetworkPolicy allow-list.

**Next:** [[06 - Deploying Kratos and Hydra with Flux]]
