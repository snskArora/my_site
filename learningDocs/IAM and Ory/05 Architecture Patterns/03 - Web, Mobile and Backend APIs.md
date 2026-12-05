#iam-ory #patterns #kratos

# Web, mobile and backend APIs

> [!abstract] What you will learn
> - How one set of APIs serves three kinds of caller at once: a web app's backend (confidential client), a mobile app (public client) and backend workers with no user (client credentials), all through Ory Hydra with Kratos as the login layer.
> - The architecture, the actors and the trust boundaries that differ per client type, in particular what a phone does and does not prove about the app that receives a redirect.
> - The exact request flow for each client, captured against Hydra and Kratos v26.2.0, including a mobile login refused without PKCE (Proof Key for Code Exchange) and a per-client lifetime policy.
> - Where each decision lives when the same user signs in from two devices and a worker acts with no user, and how the API tells the callers apart.
> - The two ways to sign a first-party mobile app in (OAuth through Hydra, or Kratos's native API flows) with pros, cons and trade-offs.
> - How to revoke one device without signing the user out everywhere, which failures to plan for, and the implementation and security review checklists.

## The problem

Pattern 02 added Hydra for a web app and its APIs ([[02 - Web App and APIs with Hydra Tokens]]). Real products rarely stop there. The same notes API soon has three callers:

- **The web app's backend**, signing Asha in through her laptop's browser and calling the API for her.
- **A mobile app** on Asha's phone, which has no secret it can keep, receives redirects through the operating system, and stores tokens on a device that can be lost or stolen ([[05 - Threat Model - Mobile Apps]]).
- **A backend worker** that generates nightly reports. No user is present; it acts as itself ([[06 - Client Credentials]]).

Each caller needs different credentials, different lifetimes and different permissions, and the API must tell them apart without trusting anything the caller merely says. Revoking one (Asha's lost phone) must not break the others. This pattern is the general shape most products grow into.

## Architecture

```mermaid
flowchart LR
    subgraph Laptop["Asha's laptop (untrusted)"]
        LB["Browser: web app session cookie, Hydra and Kratos sessions"]
    end
    subgraph Phone["Asha's phone (untrusted, can be lost)"]
        APP["Mobile app: tokens in Keychain or Keystore"]
        SB["System browser: its own Hydra and Kratos sessions"]
    end
    subgraph Backend["Backend zone"]
        WEB["Web app backend: confidential client"]
        WK["Report worker: client credentials"]
        API["Notes API api.example.com"]
    end
    subgraph Identity["Identity zone"]
        HP["Hydra public"]
        HA["Hydra admin, internal only"]
        UI["Login and consent UI"]
        KP["Kratos public"]
        KA["Kratos admin, internal only"]
    end
    LB --> WEB
    LB --> HP
    APP -->|"opens"| SB
    SB --> HP
    SB --> UI
    SB --> KP
    HP -.->|"redirect com.example.app:/oauth2redirect or claimed https link"| APP
    APP -->|"code + code_verifier, refresh (no secret)"| HP
    WEB -->|"code + secret, refresh, revoke"| HP
    WK -->|"client_credentials + secret"| HP
    APP -->|"Bearer token"| API
    WEB -->|"Bearer token"| API
    WK -->|"Bearer token"| API
    API -.->|"JWKS"| HP
    UI --> HA
    KP --> HA
    HA -.-> KA
```

There is one authorization server, one login layer and one API. What differs is the client. The table summarizes what each type is and how it authenticates to Hydra.

| Client | OAuth client type | Authenticates to Hydra with | Grant | Where tokens live |
|---|---|---|---|---|
| Web app backend | Confidential | Client secret (`client_secret_basic`) or `private_key_jwt` | Authorization code with PKCE | Server-side session store |
| Single-page app | Prefer a backend for frontend (BFF), which makes it the web app case; a public browser client is possible but exposed to the attacks in [[04 - Threat Model - Public Single-Page Apps]] | The BFF's secret | Authorization code with PKCE, run by the BFF | The BFF's session store ([[06 - Threat Model - Backend for Frontend]]) |
| Mobile app | Public (`token_endpoint_auth_method: none`) | Nothing: PKCE binds the code to the app instance that started the flow | Authorization code with PKCE, through the system browser | Keychain (iOS) or Keystore-backed storage (Android) |
| Report worker | Confidential | Client secret or `private_key_jwt` | Client credentials | Worker memory |
| A CLI | Public | Nothing | Device flow or loopback redirect ([[11 - CLI and Automation Access]]) | OS keychain |

## Actors and trust boundaries

| Actor | Trusted for | Not trusted for |
|---|---|---|
| Asha | Proving who she is to Kratos | |
| Laptop browser and phone system browser | Following redirects; keeping their own cookies | Anything they carry; they share no cookies with each other |
| Mobile app | Starting flows and holding the PKCE verifier | Keeping a secret; any embedded secret is extractable, so the app is a public client |
| The phone's operating system | Delivering a claimed `https` redirect to the app that proved ownership of the domain | Delivering a private-use scheme redirect to the right app: any app can register `com.example.app` (RFC 8252 [§8.1](https://www.rfc-editor.org/rfc/rfc8252#section-8.1)) |
| Web app backend and worker | Holding client secrets | Being reachable from the internet beyond what they serve |
| Hydra | Issuing and revoking tokens per client and per grant | Knowing which app really runs behind a public client ID |
| Notes API | Validating tokens and deciding per endpoint which kinds of client may call | Believing a `client_id` it has not mapped to a client type |
| Mallory | | |

The boundaries that are new compared with pattern 02:

1. **App to app on the phone.** RFC 8252 (OAuth 2.0 for Native Apps) explains that "multiple apps can typically register the same scheme, which makes it indeterminate as to which app will receive the authorization code" (§8.1). PKCE stops a lookalike app from redeeming an intercepted code. It does not stop a lookalike app from starting its own flow with your public client ID and redeeming its own code ([[05 - Threat Model - Mobile Apps]], step 7). Claimed `https` redirects (§7.2), where the operating system checks domain ownership, close that gap.
2. **The device itself.** A refresh token on a phone is a long-lived bearer credential on hardware the user can lose. RFC 9700 requires that "Refresh tokens for public clients MUST be sender-constrained or use refresh token rotation" ([§2.2.2](https://www.rfc-editor.org/rfc/rfc9700#section-2.2.2)); Hydra rotates them, and it does not support sender-constraining with DPoP or mutual TLS in v26.2.0 ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]).
3. **Embedded web views.** RFC 8252 "requires that native apps MUST NOT use embedded user-agents to perform authorization requests" ([§8.12](https://www.rfc-editor.org/rfc/rfc8252#section-8.12)). An embedded web view lets the app read what Asha types into the login page. The system browser keeps the password between Asha and Kratos.
4. **User tokens and machine tokens at the API.** The worker's token has no user. If the API treats every `sub` as a user ID, a machine token that reaches a user endpoint is an identity confusion bug ([[07 - Threat Model - Machine-to-Machine Services]]).

## Request flow

### Web

Identical to [[02 - Web App and APIs with Hydra Tokens]]: the backend sends the laptop browser through Hydra, the UI and Kratos, receives the code at `https://app.example.com/callback`, and redeems it with its secret and PKCE verifier.

### Mobile

```mermaid
sequenceDiagram
    participant A as Mobile app
    participant S as System browser
    participant H as Hydra public
    participant U as Login and consent UI
    participant K as Kratos
    A->>A: create code_verifier, state, nonce
    A->>S: open /oauth2/auth with client_id=mobile, redirect_uri=com.example.app:/oauth2redirect, code_challenge
    S->>H: GET /oauth2/auth?...
    H-->>S: 302 to UI login, UI 303 to Kratos, Kratos form or existing session
    S->>K: POST /self-service/login (only if no Kratos session in this browser)
    K-->>S: 303 back to Hydra with login_verifier
    S->>H: GET /oauth2/auth?...&login_verifier
    H-->>S: 302 to UI consent (never skipped for a private-use scheme redirect)
    S->>H: GET /oauth2/auth?...&consent_verifier
    H-->>S: 303 to com.example.app:/oauth2redirect?code=...&state=...
    S->>A: operating system hands the URL to the app
    A->>H: POST /oauth2/token with client_id, code, code_verifier (no secret)
    H-->>A: access token, refresh token, ID token
    A->>A: store refresh token in Keychain or Keystore
```

With `oauth2.pkce.enforced: true`, a request without `code_challenge` fails, but only at the end: Asha still sees the login and consent screens, and the error arrives at the app's redirect URI ([[05 - Threat Model - Mobile Apps]], step 5; the run below shows the same). Hydra refuses to skip consent for a public client whose redirect is not `https` or loopback, quoting RFC 8252 §8.6 (`requestConsent` in `consent/strategy_default.go`), so a mobile app with a private-use scheme shows the consent screen every time unless your consent UI decides otherwise.

### Worker

`POST /oauth2/token` with `grant_type=client_credentials`, the worker's secret, `scope=reports.generate` and `audience=https://api.example.com`. No browser, no user, no refresh token. In Hydra v26.2.0 the token's `sub` is the worker's client ID.

### The API's decision per request

| Endpoint | Accepts | Rule |
|---|---|---|
| `GET /me/notes` | User tokens from the web and mobile clients | Valid JWT (JSON Web Token) for `https://api.example.com`; `client_id` is one of the registered user-facing clients; `scp` contains `notes.read`; then the notes of `sub` |
| `POST /internal/reports` | Machine tokens from the worker | Valid JWT for the audience; `client_id` is the worker; `scp` contains `reports.generate` |

The API decides "is this a user token" from an allow-list of client IDs it maintains, not from the shape of `sub`. Kratos identity IDs and Hydra client IDs are both UUIDs, so the shape says nothing.

## Two ways to sign a first-party mobile app in

This is a design decision with real trade-offs; it belongs to whoever owns the product.

| Option | How it works | Pros | Cons |
|---|---|---|---|
| A. OAuth through Hydra (this pattern) | System browser, authorization code with PKCE, Hydra access and refresh tokens | One token format for every API; standard libraries (AppAuth); per-client scopes, lifetimes and revocation; SSO (single sign-on) with the system browser; the same design serves third-party apps later | Browser round trip on login; consent screen every time with a private-use scheme unless claimed `https` redirects are used; no sender-constrained tokens in Hydra v26.2.0 |
| B. Kratos native API flows | The app posts to `/self-service/login/api` and its follow-ups, receives an `ory_st_` session token, and sends it as `X-Session-Token` | Native login screens; no browser; no Hydra needed for a single first-party app | The token is a Kratos session, valid for every Kratos account operation, checked only by asking Kratos; APIs must call `whoami` (or a gateway must) instead of validating a JWT; no scopes, no per-client policy, no consent; the app's own screens collect the password, acceptable for a first-party app and never for a third party |

Kratos itself warns against treating its session token as an OAuth token ([[05 - Sessions, Cookies and Tokens in Kratos]]). Option B suits a product with exactly one first-party mobile app talking to APIs that already call `whoami`, such as the Kratos-only pattern ([[01 - Single Web App with Kratos Only]]). Option A suits everything else. Kratos also offers `whoami?tokenize_as=<template>` to turn a session into a short-lived JWT signed with a configured key ([[05 - Sessions, Cookies and Tokens in Kratos]]); that is a third route for option B's APIs, not demonstrated in this book.

## Service-to-service calls on behalf of a user

When the notes API must call a search service for Asha, there are three common choices ([[06 - Internal Microservices and Service-to-Service Auth]]):

| Option | Pros | Cons |
|---|---|---|
| Forward Asha's token, with both APIs in its `aud` | Simple; the downstream sees the real user and client | Every API in the audience can replay the token to every other |
| The notes API uses its own client-credentials token and passes the user ID in a field the downstream trusts | No user token travels further | The downstream trusts the notes API completely for the user's identity |
| Exchange the token for a downstream-specific one (RFC 8693) | Narrow audience and scope per hop | Hydra v26.2.0 does not implement RFC 8693; it needs an RFC 7523 JWT bearer grant or your own token service ([[08 - Token Exchange]]) |

## Where each decision lives

| Decision | Lives in | Notes |
|---|---|---|
| Identity | Kratos | One identity ID across all devices and clients; it becomes `sub` |
| Authentication on the laptop and on the phone | Kratos, separately per browser | The phone's system browser and the laptop's browser share no sessions, so Asha logs in once per device |
| Which apps exist and what each may request | Hydra client registrations | `token_endpoint_auth_method`, `grant_types`, `redirect_uris`, `scope`, `audience` |
| Token lifetimes per client | Hydra | Global `ttl.*`, overridden per client with `PUT /admin/clients/{id}/lifespans` |
| Consent | Consent UI decides, Hydra stores per subject and client | Revocable per client |
| What a token may do at the API | The API | Allow-lists of client IDs per endpoint class, then scopes, then per-object checks |
| Device-level revocation | Hydra consent revocation for the client, plus Kratos session revocation for the device | `DELETE /admin/oauth2/auth/sessions/consent?subject=…&client=…`; Kratos admin `DELETE /admin/sessions/{id}` |
| Machine identity | Hydra client and its secret or key | No Kratos involvement at all |

## Storage

| Store | Contents | Risk | Protection |
|---|---|---|---|
| Phone | Refresh token (90 days in the run's per-client policy), access token, ID token | Lost or stolen phone, backups, malware | Keychain or Keystore, no backup inclusion, rotation, short access token lifetime, server-side revocation ([[14 - Threat Model - Token Storage in Browsers and Mobile]]) |
| Phone system browser | Hydra and Kratos session cookies | Silent new authorizations on an unlocked lost phone | Revoke the device's Kratos session and Hydra login session too |
| Web app backend | Tokens per session, client secret | As in pattern 02 | As in pattern 02 |
| Worker | Client secret, short-lived token | Secret sprawl ([[01 - Machine Identity Basics]]) | Secret store; `private_key_jwt`; or workload identity ([[03 - CI and CD Workload Identity Federation]]) |
| Hydra | Clients, consents per subject and client, token signature hashes | Admin API access | Internal network only |
| API | JWKS (JSON Web Key Set) cache, allow-lists of client IDs | Stale allow-lists after a client is retired | Configuration review; delete retired clients in Hydra |

## Verifying the pattern

The verification program runs Hydra and Kratos v26.2.0 (in-memory SQLite, `--dev`) with `oauth2.pkce.enforced: true`, JWT access tokens globally (`strategies.access_token: jwt`) and a 10-minute default access token lifetime. In one Go process it runs the login and consent UI and the notes API, and plays three callers:

- **web**: a confidential client. A laptop browser (cookie jar) follows the flow; the harness takes the code from the redirect to `https://app.example.com/callback` and redeems it with the client secret, as the web app's backend would.
- **mobile**: a public client with the private-use redirect `com.example.app:/oauth2redirect`, using a second cookie jar as the phone's system browser. When Hydra redirects to the private-use scheme, the harness hands the URL to the "app", as the operating system would. Its per-client policy: access tokens 5 minutes, refresh tokens 2160 hours.
- **worker**: client credentials, access tokens 2 minutes.

The notes API validates JWTs locally and allows `GET /me/notes` only for the web and mobile client IDs and `POST /internal/reports` only for the worker. Ports: Hydra 23240 and 23241, Kratos 23242 and 23243, UI 23244, API 23246. Run it with `demos/05-patterns/03-web-mobile-apis/run.sh`.

> [!warning] Toy code
> The consent UI approves everything requested, the redirect handling stands in for the operating system, and nothing runs on a real phone. The run verifies the server side of the pattern: Hydra's and Kratos's behaviour and the API's decisions.

Captured on 2026-11-29 with Hydra v26.2.0, Kratos v26.2.0 and Go 1.27.4:

```text
run on 2026-11-29 with hydra v26.2.0, kratos built from the v26.2.0 tag, go1.27.4
== 0. Setup: one Kratos identity, three Hydra clients, one API
  Kratos identity for Asha: HTTP 201
  client web     HTTP 201 grant_types=[authorization_code refresh_token] auth=client_secret_basic redirect_uris=[https://app.example.com/callback]
  client mobile  HTTP 201 grant_types=[authorization_code refresh_token] auth=none redirect_uris=[com.example.app:/oauth2redirect]
  client worker  HTTP 201 grant_types=[client_credentials] auth=client_secret_basic redirect_uris=[]
  per-client lifespans: mobile access 5m, refresh 2160h (HTTP 200); worker access 2m (HTTP 200)

== 1. Web: Asha signs in on her laptop; the web app's backend redeems the code with its secret
      [consent UI] client=1d0abf79-c07c-458f-8b28-1ba295dcff1d scope=[openid offline_access notes.read] audience=[https://api.example.com] skip=false
  redirect to app.example.com/callback?code=…; tokens: access (601s), refresh, ID

== 2. Mobile: the app opens the system browser on the phone
  2a. without PKCE:
    GET  hydra  /oauth2/auth?(authorization request)                    -> 302
    GET  ui     /login?login_challenge                                  -> 303
    GET  kratos /self-service/login/browser?login_challenge             -> 303
    GET  ui     /login?flow                                             -> 200
    (Kratos login form in the phone's system browser; Asha types her password)
    POST kratos /self-service/login?flow                                -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier     -> 302
      [consent UI] client=aec7102c-355e-417a-a8e5-7c5d49546142 scope=[openid offline_access notes.read] audience=[https://api.example.com] skip=false
    GET  ui     /consent?consent_challenge                              -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier   -> 303
  OS delivers to the app: com.example.app:/oauth2redirect?error=invalid_request
  error_description: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must include a code_challenge when performing the authorize code flow, but it is missing.
  2b. with PKCE (the phone browser now has Kratos and Hydra sessions):
    GET  hydra  /oauth2/auth?(authorization request)                    -> 302
    GET  ui     /login?login_challenge                                  -> 303
    GET  kratos /self-service/login/browser?login_challenge             -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier     -> 302
      [consent UI] client=aec7102c-355e-417a-a8e5-7c5d49546142 scope=[openid offline_access notes.read] audience=[https://api.example.com] skip=false
    GET  ui     /consent?consent_challenge                              -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier   -> 303
  OS delivers to the app: com.example.app:/oauth2redirect?code=…
  token request with client_id and code_verifier only (no secret): HTTP 200; access (300s), refresh, ID
  refresh (public client, rotation): HTTP 200, new refresh token differs: true

== 3. Worker: client credentials, no user
  access (120s): sub is the worker's client ID: true; aud=[https://api.example.com] scp=[reports.generate]

== 4. One API, three callers
      [api] GET /me/notes: 200 client=web user 93642b86… scp=[openid offline_access notes.read]
      [api] POST /internal/reports: 403 (client web is not a machine client here)
  web    GET /me/notes -> 200   POST /internal/reports -> 403
      [api] GET /me/notes: 200 client=mobile user 93642b86… scp=[openid offline_access notes.read]
      [api] POST /internal/reports: 403 (client mobile is not a machine client here)
  mobile GET /me/notes -> 200   POST /internal/reports -> 403
      [api] GET /me/notes: 403 (client worker is not a user client here)
      [api] POST /internal/reports: 200 client=worker no user scp=[reports.generate]
  worker GET /me/notes -> 403   POST /internal/reports -> 200
  web and mobile tokens: same sub: true, different client_id: true

== 5. Asha loses her phone: revoke the mobile client's grant only
  DELETE /admin/oauth2/auth/sessions/consent?subject=<asha>&client=<mobile>: HTTP 204
  introspection: mobile access active=false, mobile refresh active=false, web access active=true, web refresh active=true
  thief refreshes with the phone's refresh token: HTTP 400 invalid_grant
      [api] GET /me/notes: 200 client=mobile user 93642b86… scp=[openid offline_access notes.read]
  the phone's last access token at the API (local JWT validation): 200
  web backend refreshes: HTTP 200

== 6. The Kratos-native alternative for a first-party mobile app
  native login flow (JSON, no browser, no CSRF cookie): HTTP 200, session_token=ory_st_… (39 chars)
      [api] GET /me/notes: 401 (not a JWT)
  session token at the API: 401
  session token at Kratos whoami (X-Session-Token): 200
```

### Reading the output

- **Section 0, one registration per client type.** The mobile client has `token_endpoint_auth_method: none` (public) and a private-use redirect. The per-client lifespans were accepted (`200`) and took effect: the access tokens lived about 600 seconds for web (the global `10m`), about 300 for mobile and 120 for the worker. The exact second differs between runs by one.
- **Section 1, web.** The laptop's flow needed a consent screen (`skip=false`) the first time, as in pattern 02.
- **Section 2a, PKCE enforced, late.** The phone's browser had no session, so Asha logged in and approved consent, and only then did Hydra refuse: the error went to the app's redirect URI with "Clients must include a code_challenge when performing the authorize code flow, but it is missing." Enforcement works, but the user experience of a misconfigured app is a completed login followed by an error.
- **Section 2b, the phone's own SSO.** The second attempt reused the phone browser's Kratos and Hydra sessions (no form), yet consent was shown again (`skip=false`) because Hydra never skips consent for a private-use scheme redirect. The token request carried only `client_id`, the code and the verifier. The refresh rotated the refresh token, as RFC 9700 §2.2.2 requires for public clients.
- **Section 3, a token with no user.** The worker's `sub` is its own client ID, its audience is the API and its only scope is `reports.generate`.
- **Section 4, the API tells them apart.** Web and mobile carry the same `sub` (Asha) with different `client_id`s, and both reached `/me/notes` and were refused at `/internal/reports`. The worker was refused at `/me/notes` and accepted at `/internal/reports`. Every token was valid; the API's allow-lists made the difference.
- **Section 5, revoking one device.** Revoking the consent of subject Asha for client `mobile` made the phone's access and refresh tokens inactive at once, and a thief's refresh attempt got `invalid_grant`. The web client's tokens stayed active and its refresh worked. The phone's last access token still passed the API's local JWT validation: up to 5 minutes, which is exactly why the mobile client's access token lifetime is short.
- **Section 6, the Kratos-native alternative.** A JSON login with no browser returned an `ory_st_` session token. The JWT-validating API rejected it as "not a JWT"; only Kratos's `whoami` accepts it. Choosing option B means building your APIs around `whoami`, not around Hydra tokens.

The second run matched the first except for identity, client and subject IDs (random) and the one-second variation in token lifetimes.

## Failure modes and fallbacks

| Failure | Effect | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Phone lost or stolen | Refresh token and browser sessions on the device | Revoke the mobile client's consent for the user (section 5) and the device's Kratos session; short access token lifetime | Waiting for the refresh token to expire (90 days in the run) |
| Mobile app shipped without PKCE | Login and consent complete, then an error (section 2a) | Enforce PKCE in Hydra and test the release build against it | Turning enforcement off for the mobile client |
| Lookalike app using the public client ID | Gets its own tokens if Asha approves the consent screen | Claimed `https` redirects; consent screen that names the app clearly; app attestation where available | Relying on PKCE to identify the app |
| App uses an embedded web view | The app can read the password; SSO with the system browser lost | System browser or in-app browser tabs (AppAuth) | Embedded web views "for a nicer UI" |
| Refresh token rotation race (two app threads refresh at once) | Reuse detection revokes the grant; user signed out on the phone | Serialize refreshes in the app | Retrying with the old token |
| Worker secret leaked | Attacker mints machine tokens | Rotate; `private_key_jwt` or workload identity; short token lifetime (2 minutes in the run) | Long-lived secrets in images or repositories |
| Machine token at a user endpoint | Treated as a user whose ID is a client ID | Allow-lists of client IDs per endpoint class (section 4) | Inferring user versus machine from `sub` |
| API's client allow-list outdated | New client refused, or retired client still accepted | Allow-lists from configuration reviewed with client registrations | Accepting any client with the right scope |
| Hydra unreachable | No logins, refreshes or new machine tokens; existing JWTs work until `exp` | As in pattern 02 | As in pattern 02 |

## Implementation checklist

- [ ] One Hydra client per app and per platform (web, iOS, Android, worker, CLI), never shared, each with exact redirect URIs, minimal scopes and an explicit audience list.
- [ ] Mobile clients registered as public (`token_endpoint_auth_method: none`); no secret compiled into the app.
- [ ] `oauth2.pkce.enforced: true` (or `enforced_for_public_clients: true` at minimum).
- [ ] Claimed `https` redirect URIs for mobile where the platform supports them; otherwise reverse-domain private-use schemes, and review registrations because Hydra accepts schemes without a dot ([[05 - Threat Model - Mobile Apps]]).
- [ ] Mobile app uses the system browser or in-app browser tabs, never an embedded web view; refresh tokens in Keychain or Keystore-backed storage, excluded from backups; refreshes serialized.
- [ ] Per-client lifespans set deliberately (`PUT /admin/clients/{id}/lifespans`): short access tokens for public clients, refresh token lifetime matching the product's re-login policy.
- [ ] Workers use client credentials with a short access token lifetime, secrets in a secret store, or `private_key_jwt`.
- [ ] The API validates every token (signature, `iss`, `aud`, `exp`, scopes) and maps `client_id` to a client class per endpoint before trusting `sub` as a user.
- [ ] A "sign out this device" feature that revokes the client's consent for the user and the matching Kratos session; a "sign out everywhere" feature that revokes all consents, Hydra login sessions and Kratos sessions.
- [ ] Downstream calls on behalf of users use one of the documented options, chosen on purpose.
- [ ] If you choose Kratos native flows for mobile instead, the APIs call `whoami` (or a gateway does) and the token is stored like any other credential.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| No secrets in mobile binaries | Decompile the release build; search for `client_secret` | A public client cannot keep secrets |
| PKCE enforced for every public client | Authorization request without `code_challenge` must fail (section 2a) | Code interception |
| Redirect URIs are claimed `https` or reverse-domain schemes | `hydra list clients` | Lookalike apps ([[05 - Threat Model - Mobile Apps]]) |
| No embedded web views for login | Code review of the app's login path | RFC 8252 §8.12 |
| Per-client lifetimes match the risk | Decode tokens from each client | Section 0; a lost phone's last access token is valid until `exp` |
| Machine tokens refused on user endpoints and the reverse | Replay each token type at each endpoint (section 4) | Identity confusion |
| Device revocation is complete | Revoke the mobile consent, then try the refresh token, the old access token at an introspecting endpoint, and a new authorization from the phone browser | Section 5 shows tokens die; browser sessions need separate revocation |
| Refresh token reuse produces an alert | Replay an old refresh token in staging | Theft detection |
| Admin APIs internal | As in pattern 02 | Unauthenticated |
| Each client has an owner and is reviewed | Client inventory | Retired clients keep working until deleted ([[03 - Threat Model - OAuth Clients]]) |

## In the homelab

The homelab has no mobile app, so the mobile part of this pattern is for learning. The machine part is not: scheduled jobs and CI (continuous integration) pipelines calling homelab APIs are workers in this sense, and [[11 - CLI and Automation Access]] and [[10 - Securing Your Own Tools, APIs and CLIs]] apply this pattern's API rules to them. Which clients to register, and their lifetimes, are capstone decisions ([[02 - Capstone Architecture Options and Trust Boundaries]]).

## When to use this pattern

| Situation | Use |
|---|---|
| Web app only | [[01 - Single Web App with Kratos Only]] or [[02 - Web App and APIs with Hydra Tokens]] |
| Web plus mobile plus workers against shared APIs | This pattern |
| One first-party mobile app and APIs that already call `whoami` | Option B (Kratos native flows) can be enough |
| Third-party apps or partners calling your APIs | This pattern, with third-party clients and real consent screens |
| Internal services calling each other without users | [[06 - Internal Microservices and Service-to-Service Auth]] |
| CLIs and CI pipelines | [[11 - CLI and Automation Access]] |
| Enterprise customers with their own IdPs | [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] |

## Key takeaways

- One authorization server, one login layer, one API; the client type is what changes: confidential web backend, public mobile app, machine worker.
- A mobile app is a public client. PKCE protects its codes, rotation protects its refresh tokens, the system browser protects the password, and claimed `https` redirects are the only thing that identifies the app.
- Hydra enforces PKCE only when configured, refuses late in the flow, and never skips consent for private-use scheme redirects.
- The API must tell user tokens from machine tokens by `client_id` allow-lists, not by the shape of `sub`; in Hydra a client-credentials token's `sub` is the client ID.
- Per-client lifespans let the mobile client have short access tokens and a long refresh token without changing other clients.
- Revoking one client's consent for one user kills that device's tokens and leaves the others working; browser sessions on the device need their own revocation.
- Kratos native flows are a legitimate alternative for one first-party mobile app, at the price of building APIs around `whoami` instead of tokens.

## Common misconceptions

- **"The mobile app can have a client secret if we obfuscate it."** Anything in the binary can be extracted. Register the app as public.
- **"PKCE proves the app is ours."** It proves the code is redeemed by whoever started the flow. A lookalike app can start its own.
- **"A web view is the same as the browser."** A web view is controlled by the app and can read the password; the system browser is not.
- **"`sub` is always a user."** In Hydra, a client-credentials token's `sub` is the client ID.
- **"Revoking the user's consent signs them out of the phone."** It kills the tokens; the phone browser's Kratos and Hydra sessions remain until revoked or expired.
- **"One client registration for all our apps is simpler."** It is, until you need to revoke, rate-limit or change lifetimes for one of them.

## Self-check questions

1. Why is the mobile app a public client, and which mechanisms replace the client secret for it?
2. In section 2a, why did Asha see the login and consent screens before the request without PKCE was refused?
3. In section 4, all three tokens were valid. What exactly made the API refuse the worker at `/me/notes`?
4. After section 5, which of the phone's credentials still work, for how long, and what would you revoke in addition?
5. Compare option A and option B for a first-party mobile app in three sentences.
6. Why does RFC 8252 prefer claimed `https` redirects over private-use schemes?

> [!success]- Answers
> 1. Anything shipped in the app binary can be extracted, so the app cannot authenticate with a secret. PKCE binds each authorization code to the app instance that started the flow, refresh token rotation (RFC 9700 §2.2.2) limits a copied refresh token, and the operating system's redirect handling, best with claimed `https` links, decides which app receives the code.
> 2. Hydra checks the missing `code_challenge` when it is about to issue the code, after the login and consent steps have completed, and then redirects the error to the client's redirect URI.
> 3. The worker's `client_id` is not in the API's allow-list of user-facing clients for `/me/notes`. Its signature, issuer, audience and expiry were fine, and its `sub` (the worker's client ID) would otherwise have been treated as a user ID.
> 4. The phone's last access token still passes local JWT validation until its `exp`, at most 5 minutes with the mobile lifespan. The refresh token is dead. The phone's system browser still has Kratos and Hydra sessions, so revoke the device's Kratos session (admin `DELETE /admin/sessions/{id}`) and the Hydra login session, or the next authorization from that phone would need no password.
> 5. Option A gives every API one token format with per-client scopes, lifetimes and revocation, at the cost of a browser round trip and consent screens. Option B gives native login screens and no Hydra, but the credential is a Kratos session token that only `whoami` understands and that grants full account access. A works for any number of apps and third parties; B fits one first-party app with `whoami`-based APIs.
> 6. Because the operating system verifies that the app owns the domain before delivering a claimed `https` link to it, while any app can register the same private-use scheme, making it indeterminate which app receives the code (§8.1).

## Exercises

1. Add a second mobile client for Android with its own client ID and lifespans, then revoke only the iOS client's consent and show that the Android tokens survive.
2. Replace the worker's client secret with `private_key_jwt` authentication (see [[02 - Roles, Clients and Client Authentication]]) and rerun section 3.
3. Extend section 5 into a complete "sign out this device": find the phone's Kratos session through the admin API and revoke it, then show that a new authorization from the phone browser requires the password.
4. Make the notes API call a second "search" API on Asha's behalf, implementing the first two options from "Service-to-service calls on behalf of a user", and write down what the search API can and cannot verify in each.

## What changed in your mental model?

Before: "add mobile" means "give the app the same tokens as the web app". After: each client type has a different trust position. The web backend keeps a secret, the phone keeps nothing secret and lives on hardware that gets lost, and a worker has no user at all. Hydra models each as a separate client with its own grant, lifetimes and revocation, and the API must check which client is calling before it believes anything about the user. Revocation is per client and per device, and browser sessions on a device are a separate thing to revoke.

## Can you explain this to a teammate?

A teammate wants to reuse the web client's ID and secret in the new mobile app "to save a registration". Using the client table and sections 2 and 5 of the run, explain in two minutes why the app must be a separate public client and what you gain at revocation time.

## Red-team this design

> The product has one Hydra client used by the web backend, the iOS app and the Android app. The mobile apps embed the client secret, obfuscated. They log in through an embedded web view so the login page matches the app's style, with the redirect `myapp://callback`. Refresh tokens live in shared preferences and never expire. The report worker uses the same client with client credentials so that "the API only needs to trust one client". The API treats `sub` as the user ID everywhere. "Sign out of this device" deletes the tokens from the phone.

What can go wrong?

> [!success]- Discussion
> - **One shared client:** no per-platform revocation, lifetimes or scopes; a leak anywhere is a leak everywhere.
> - **Secret in the apps:** extracted from the binary, it lets anyone act as the web backend, including redeeming its refresh tokens. Make mobile clients public.
> - **Embedded web view:** the app can read passwords, users cannot see the real address bar, and SSO with the system browser is lost (RFC 8252 §8.12).
> - **`myapp://callback`:** any app can register `myapp`, and Hydra accepts schemes without a dot; use claimed `https` or reverse-domain schemes with PKCE enforced.
> - **Refresh tokens in shared preferences, never expiring:** backups and malware get permanent access. Use Keychain or Keystore, rotation and a finite lifetime.
> - **Worker on the same client, `sub` as user ID:** the worker's tokens are indistinguishable from user tokens by client, and its `sub` (a client ID) is treated as a user. Separate clients and allow-lists per endpoint class.
> - **Device sign-out that only deletes local tokens:** copies stay valid. Revoke the client's consent for the user and the device's sessions server-side.

## Common interview and system-design question

*"Design authentication for a product with a web app, iOS and Android apps, and background jobs, all calling the same APIs."* A strong answer registers separate clients per app and platform with one authorization server and one identity service: the web app as a confidential client with a backend (or BFF for a single-page app), mobile apps as public clients using the system browser, authorization code with enforced PKCE and claimed `https` redirects, and background jobs on client credentials. It defines token checks at the API including a client-class allow-list, per-client lifetimes (short access tokens on mobile), refresh token rotation, secure device storage, and per-device revocation. Strong candidates mention the limits of PKCE against lookalike apps, the lack of sender-constrained tokens in some servers (Hydra v26.2.0 among them), the Kratos native-flow alternative for a single first-party app, and how service-to-service calls carry the user's identity.

## What to build next

Do [[Lab 08 - Hydra Authorization Code with PKCE]] for the mobile flow at the protocol level and [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] for the native-app relatives. Then read [[04 - Multi-Tenant B2B SaaS with Customer IdPs]], which adds customers who bring their own identity providers.

**Next:** [[04 - Multi-Tenant B2B SaaS with Customer IdPs]]
