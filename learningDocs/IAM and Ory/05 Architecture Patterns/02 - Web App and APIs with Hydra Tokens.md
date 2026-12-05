#iam-ory #patterns #kratos

# Web app and APIs with Hydra tokens

> [!abstract] What you will learn
> - When a web app plus separate APIs needs an OAuth 2.0 authorization server, and what Ory Hydra adds on top of the Kratos-only pattern.
> - The architecture: a server-side web app that is a confidential OpenID Connect client, Kratos as Hydra's login layer, and APIs that accept Hydra access tokens, with every trust boundary drawn.
> - The exact request flow for login, an API call, a refused token and logout, captured hop by hop against Hydra and Kratos v26.2.0.
> - Where each decision lives across three sessions (Kratos, Hydra, the app) and three token types (access, refresh, ID), and what each store holds.
> - How to choose between local JWT (JSON Web Token) validation and introspection, with the revocation and outage behaviour of each measured in one run.
> - Failure modes and fallbacks, an implementation checklist and a security review checklist, including the Hydra v26.2.0 defaults you must change.

## The problem

The Kratos-only pattern ends when something other than your own web app needs to know who the user is or what they may do ([[01 - Single Web App with Kratos Only]]). Three situations force the change:

- **APIs on their own.** The notes API and the billing API are separate services, perhaps on `api.example.com`, perhaps written by another team. They should not parse Kratos cookies or call Kratos for every request, and they should know which application is calling, not just which user.
- **More than one client.** A second web app, a partner integration, a scheduled job, and later a mobile app ([[03 - Web, Mobile and Backend APIs]]). Each needs its own credentials, its own scopes and its own revocation.
- **Off-the-shelf applications** such as Grafana that sign users in only through OpenID Connect ([[09 - Grafana and Airflow via OIDC]]).

OAuth 2.0 solves exactly this: an authorization server issues access tokens to registered clients, scoped and audience-restricted, and resource servers (APIs) check them ([[01 - The Problem OAuth Solves]]). Ory Hydra is that server; it has no users or login page of its own, so Kratos stays the login layer ([[09 - Hydra and Kratos Together]]). This pattern puts the three together for a first-party web app and its APIs.

## Architecture

```mermaid
flowchart LR
    subgraph Device["Asha's device (untrusted)"]
        B["Browser: web_session, ory_hydra_session, ory_kratos_session, CSRF cookies"]
    end
    subgraph Web["Web tier"]
        WEB["Web app app.example.com: confidential client, server-side token store"]
        UI["Login, consent and logout UI auth.example.com"]
    end
    subgraph Identity["Identity zone"]
        HP["Hydra public :4444 authorize, token, revoke, JWKS, end_session"]
        HA["Hydra admin :4445 login and consent API, introspection, clients"]
        KP["Kratos public :4433"]
        KA["Kratos admin :4434"]
    end
    subgraph APIs["API zone"]
        N["Notes API: validates JWTs locally"]
        BI["Billing API: introspects"]
    end
    B -->|"HTTPS"| WEB
    B -->|"HTTPS"| HP
    B -->|"HTTPS"| UI
    B -->|"HTTPS"| KP
    WEB -->|"code for tokens, refresh, revoke (client secret)"| HP
    WEB -->|"Bearer access token"| N
    WEB -->|"Bearer access token"| BI
    UI -->|"accept consent, read identity"| HA
    UI --> KA
    KP -->|"accept login"| HA
    HA -.->|"on logout, disable Kratos session"| KA
    N -.->|"GET /.well-known/jwks.json (cached)"| HP
    BI -->|"POST /admin/oauth2/introspect"| HA
```

The browser never holds an access token. The web app is a confidential client: it authenticates to Hydra with a client secret, keeps the tokens in its own server-side store and gives the browser only its own session cookie. That is the traditional server-side web application, and the same shape RFC 10017 (OAuth 2.0 for Browser-Based Applications, BCP 212) recommends for single-page apps as the backend for frontend, or BFF ([§6.1](https://www.rfc-editor.org/rfc/rfc10017#section-6.1), [[06 - Threat Model - Backend for Frontend]]).

## Actors and trust boundaries

| Actor | Role | Trusts | Must not be trusted for |
|---|---|---|---|
| Asha | Resource owner | | |
| Browser | User agent; follows redirects; holds four kinds of cookies | | Anything in a redirect, a callback or a form |
| Web app | OAuth client, confidential, with a client secret | Hydra's token responses (over TLS, after client authentication); the ID token after validating it | Holding tokens in the browser |
| Login, consent and logout UI | Hydra's login and consent provider; renders Kratos flows | Hydra's admin API answers; Kratos's admin API for traits | Granting more scope or audience than the client is allowed |
| Kratos | Authenticates Asha, keeps the identity session, accepts Hydra's login challenge itself (`oauth2_provider.url`) | Hydra's admin API | Consent |
| Hydra | Issues and revokes tokens, keeps the SSO session and the consent records | The login and consent decisions it receives through its admin API | Knowing who the user is without Kratos |
| Notes API | Resource server validating JWT access tokens offline | Hydra's JWKS and issuer | Seeing revocation before `exp` |
| Billing API | Resource server asking Hydra about every token | Hydra's introspection answer | Working while Hydra's admin API is down |
| Mallory | A copied token, a malicious site, a rogue client registration | | |

Five boundaries carry the risk:

1. **Browser to everything.** Authorization requests, callbacks and logout requests arrive through the browser and can be forged or replayed. `state`, PKCE (Proof Key for Code Exchange) and `nonce` bind them to the web app's own login attempt ([[05 - state, nonce and PKCE - Who Protects Against What]]).
2. **Web app to Hydra's token endpoint.** The client secret is the web app's identity. Whoever holds it and a refresh token can mint access tokens ([[06 - Threat Model - Backend for Frontend]], step 4).
3. **UI and Kratos to Hydra's admin API.** Accepting a login or consent through the admin API is the act of authentication from Hydra's point of view. Hydra's admin API has no authentication of its own, so this boundary is purely a network boundary ([[10 - Hydra Configuration, Database and Deployment]]).
4. **APIs to Hydra.** The notes API needs only the public JWKS. The billing API needs the admin port for introspection, which puts every API that introspects inside the admin boundary. Ory Oathkeeper in front of the APIs moves that dependency to one component ([[03 - Edge Authentication Patterns]]).
5. **Between APIs.** A token for `https://api.example.com` is accepted by every service that identifies as `https://api.example.com`. Distinct audiences per API make a leaked token less useful ([[03 - Resource Indicators and Audience]]).

## Request flow

### Login

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Web app
    participant H as Hydra public
    participant U as Login and consent UI
    participant K as Kratos
    participant HA as Hydra admin
    B->>W: GET /login
    W-->>B: 303 to Hydra /oauth2/auth with client_id, scope, audience, state, nonce, code_challenge, plus Set-Cookie web_login
    B->>H: GET /oauth2/auth?...
    H-->>B: 302 to UI /login?login_challenge=...
    B->>U: GET /login?login_challenge=...
    U-->>B: 303 to Kratos /self-service/login/browser?login_challenge=...
    B->>K: GET /self-service/login/browser?login_challenge=...
    K->>HA: GET login request (skip, client, scopes)
    K-->>B: 303 to UI /login?flow=ID
    B->>K: POST /self-service/login?flow=ID (password goes to Kratos)
    K->>HA: PUT accept login (subject = identity ID, amr, remember)
    K-->>B: 303 to Hydra /oauth2/auth?...&login_verifier=...
    B->>H: GET /oauth2/auth?...&login_verifier=...
    H-->>B: 302 to UI /consent?consent_challenge=...
    B->>U: GET /consent?consent_challenge=...
    U->>HA: GET consent request, then PUT accept (grant_scope, grant_access_token_audience, id_token claims)
    U-->>B: 302 to Hydra /oauth2/auth?...&consent_verifier=...
    B->>H: GET /oauth2/auth?...&consent_verifier=...
    H-->>B: 303 to Web /callback?code=...&state=...
    B->>W: GET /callback?code&state (Cookie web_login)
    W->>H: POST /oauth2/token (code, code_verifier, client secret)
    H-->>W: access token (JWT), refresh token, ID token
    W-->>B: 303 to / plus Set-Cookie web_session
```

The web app checks `state` against the login cookie before it redeems the code, validates the ID token (signature, `iss`, `aud` equal to its client ID, `nonce`, `exp`) per OpenID Connect Core [§3.1.3.7](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation), and then starts its own session. The ID token's job ends there: it tells the client who signed in. It is never sent to an API ([[02 - ID Tokens and Their Validation]]).

### An API call

The web app looks up Asha's tokens by her `web_session` cookie and sends `Authorization: Bearer <access token>` (RFC 6750). Each API then decides on its own:

| Step | Notes API (local JWT) | Billing API (introspection) |
|---|---|---|
| Is it genuine? | RS256 signature with a key from Hydra's cached JWKS | Hydra says `active: true` |
| Is it an access token? | `aud` contains the API's identifier (an ID token's `aud` is the client ID) | `token_use` is `access_token` (a refresh token is also `active`) |
| Is it for me? | `aud` contains `https://api.example.com` | Same, from the `aud` member |
| Is it still valid? | `exp` and `nbf`, with a small leeway | Hydra checks expiry and revocation |
| Is it allowed? | `scp` contains the scope the endpoint needs; otherwise `403` with `WWW-Authenticate: Bearer error="insufficient_scope"` | Same |
| Who is it? | `sub` (Kratos identity ID) and `client_id` | `sub` and `client_id` |

RFC 6750 says that for `insufficient_scope` "The resource server SHOULD respond with the HTTP 403 (Forbidden) status code and MAY include the "scope" attribute with the scope necessary to access the protected resource" ([§3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1)). RFC 9700 makes the audience check mandatory in practice: access tokens "SHOULD be audience-restricted to a specific resource server", and every resource server must verify "whether the access token sent with that request was meant to be used for that particular resource server. If it was not, the resource server MUST refuse to serve the respective request" ([§2.3](https://www.rfc-editor.org/rfc/rfc9700#section-2.3)).

> [!warning] Hydra's JWT access tokens do not carry `typ: at+jwt`
> RFC 9068 (the JWT profile for access tokens) says a resource server "MUST verify that the "typ" header value is "at+jwt" or "application/at+jwt" and reject tokens carrying any other value" ([§4](https://www.rfc-editor.org/rfc/rfc9068#section-4)). Hydra v26.2.0 sets `typ: JWT` ([[11 - JWT Anatomy]]), so a strict RFC 9068 validator rejects Hydra's tokens, and a lenient one cannot use `typ` to tell an access token from an ID token signed by the same issuer. The audience check is what separates them, as the run shows.

### Refresh

When the access token expires, the web app sends the refresh token with its client secret to `/oauth2/token` (`grant_type=refresh_token`). Hydra rotates the refresh token on every use and, if an old one is presented again, revokes the whole grant ([[05 - Refresh Tokens and Rotation]]). Refresh token lifetimes in Hydra v26.2.0 slide forward with each rotation instead of staying capped at the first token's lifetime ([[04 - Threat Model - Public Single-Page Apps]]). Serialize refreshes per session in the web app: two parallel refreshes with the same token look exactly like token theft.

### Logout

Three sessions must end, and the tokens with them:

1. The web app revokes its refresh token at `/oauth2/revoke` (RFC 7009). In Hydra this also revokes the access tokens of the same grant ([[06 - Threat Model - Backend for Frontend]], step 7).
2. It deletes its own session and clears `web_session`.
3. It sends the browser to Hydra's end-session endpoint (`/oauth2/sessions/logout`) with `id_token_hint` and a registered `post_logout_redirect_uri` (OpenID Connect RP-Initiated Logout). Hydra asks the logout UI, ends its own session and, with `urls.identity_provider.url` pointing at Kratos's admin API, disables the Kratos session ([[08 - Logout in Hydra]]).

Hydra's logout does not revoke tokens by itself. Step 1 is the web app's job, and any other client that holds tokens for Asha keeps them until they expire or the client is told through back-channel logout ([[07 - Session Management and Logout in OIDC]]).

## Where each decision lives

| Decision | Lives in | Mechanism |
|---|---|---|
| Who is Asha | Kratos | Identity ID, which becomes `sub` in every token |
| Did she authenticate, and how | Kratos | Login flow; `amr` passed to Hydra (`["password"]`, not RFC 8176's `pwd`) |
| Identity session | Kratos | `ory_kratos_session`, 24h default lifespan |
| Single sign-on across clients | Hydra | `ory_hydra_session`, created when Kratos accepts the login with `remember` set from Kratos's `session.cookie.persistent` (true by default) and `remember_for` equal to the Kratos session lifespan (`AcceptLoginRequest` in Kratos's `hydra/hydra.go`) |
| Which client may ask for which scopes and audiences | Hydra | Client registration: `scope`, `audience`, `grant_types`, `redirect_uris` |
| What Asha agreed to | Consent UI decides, Hydra stores | Consent accept with `grant_scope` and `grant_access_token_audience`; `remember` makes later requests skip the screen |
| Application session | Web app | `web_session` cookie pointing at server-side tokens |
| Is this token genuine and for me | Each API | Local JWT validation or introspection, plus `aud` and token type checks |
| What the caller may do | Each API | Scopes for coarse, client-level permission; the API's own data or Keto for per-object decisions ([[07 - Fine-Grained Permissions with Keto]]) |
| Token lifetime and revocation | Hydra | `ttl.*` defaults or per-client lifespans; `/oauth2/revoke`; consent revocation through the admin API |

Scopes describe what the *client* is allowed to do on the user's behalf. They are not user roles. Asha's token with `notes.read` does not mean Asha may read every note; the notes API still checks that the note is hers ([[04 - Scopes, Consent and Grants]]).

## Token design choices

These are decisions for each deployment; the table gives the trade-offs, measured where the run measures them.

| Choice | Option | Pros | Cons |
|---|---|---|---|
| Access token format | JWT (`access_token_strategy: jwt`, per client or global `strategies.access_token`) | APIs validate offline; keep working while Hydra is down (run, section 5) | Revocation invisible until `exp` (section 4); token contents readable by anyone holding it |
| | Opaque (Hydra's default) | Revocation immediate; nothing readable in the token | Every API call (or a cache) depends on Hydra's admin API |
| API validation | Local JWT validation | Fast, no network | Needs short lifetimes for revocation to matter |
| | Introspection, direct | Sees revocation at once | Introspection needs the unauthenticated admin port; outage means `503` |
| | Introspection through Oathkeeper with a short cache | One component touches the admin port; cache cuts load | Revocation delayed by the cache TTL ([[03 - Edge Authentication Patterns]]) |
| Access token lifetime | Short (5 to 15 minutes) | Bounds a leaked or revoked JWT | More refreshes |
| | Hydra default (`1h`) | Fewer refreshes | A copied JWT works for up to an hour |
| Audience | One per API | A token for billing is useless at notes | More consent bookkeeping |
| | One for all first-party APIs | Simple | Any API can replay a token to another |

Hydra's defaults in v26.2.0 are an opaque access token valid `1h`, a refresh token valid `720h`, an ID token valid `1h` and an authorization code valid `10m` ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]).

## Storage

| Store | Contents | Value to an attacker | Protection |
|---|---|---|---|
| Hydra database | Clients and hashed secrets, consent and login sessions, token signatures (hashed for access tokens) and encrypted token sessions, never the token strings, JSON Web Keys encrypted with `secrets.system` | Signing keys mean forging any token; client rows mean impersonating clients | Separate database user; `secrets.system` in a secret store; `hydra janitor` ([[10 - Hydra Configuration, Database and Deployment]]) |
| Kratos database | Identities, credentials, sessions with verbatim tokens | Account takeover, session theft | As in [[01 - Single Web App with Kratos Only]] |
| Web app session store | Per session: subject, access token, refresh token, ID token | With the client secret, unlimited fresh tokens; without it, the access tokens until they expire | Encrypt at rest, short session lifetime, revoke on logout ([[06 - Threat Model - Backend for Frontend]]) |
| Web app configuration | Client ID and client secret | Client impersonation | Secret store; rotate; consider `private_key_jwt` ([[02 - Roles, Clients and Client Authentication]]) |
| Browser | `web_session` (`HttpOnly`), `ory_hydra_session`, `ory_kratos_session`, CSRF (cross-site request forgery) cookies | Session riding; no tokens | Cookie attributes; CSRF defence on the web app |
| APIs | Cached JWKS; optionally cached introspection answers | Stale trust | Refresh on unknown `kid`; short cache TTL |

## Verifying the pattern

The verification program runs Hydra and Kratos v26.2.0 (in-memory SQLite, `--dev` for plain HTTP on 127.0.0.1) and, in one Go process, the login and consent UI, the web app, the notes API (local JWT validation against Hydra's JWKS, written with the standard library only) and the billing API (introspection). Hydra is configured with `oauth2.pkce.enforced: true` and `ttl.access_token: 10m`. The web client is registered with `access_token_strategy: jwt` and the audience `https://api.example.com`, and asks for `notes.read` only. A second client, `cron`, uses client credentials and has no audience. The program then plays Asha's browser. Lines in brackets are the components' own logs.

Ports: Hydra 23220 (public) and 23221 (admin), Kratos 23222 and 23223, UI 23224, web app 23225, notes API 23226, billing API 23227. Run it with `demos/05-patterns/02-hydra-tokens/run.sh`.

> [!warning] Toy code
> The web app's session store is an in-memory map, the consent UI grants everything the client asks for without showing a screen, and Hydra and Kratos run in `--dev` mode. The JWT validator accepts only RS256 and is written for this demo; use a maintained library in production.

Captured on 2026-11-29 with Hydra v26.2.0, Kratos v26.2.0 and Go 1.27.4:

```text
run on 2026-11-29 with hydra v26.2.0, kratos built from the v26.2.0 tag, go1.27.4
== 0. Setup
  Kratos identity for Asha: HTTP 201 id=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5
  Hydra client web: HTTP 201, confidential (client_secret_basic), access_token_strategy=jwt, audience=[https://api.example.com]
  Hydra client cron: HTTP 201, client_credentials, no audience allowed

== 1. Asha signs in to the web app: web -> Hydra -> UI -> Kratos -> Hydra -> consent -> web
    GET  web    /login                                                  -> 303
    GET  hydra  /oauth2/auth?(authorization request)                    -> 302
    GET  ui     /login?login_challenge                                  -> 303
    GET  kratos /self-service/login/browser?login_challenge             -> 303
    GET  ui     /login?flow                                             -> 200
    (Kratos login form rendered by the UI; Asha types her password)
    POST kratos /self-service/login?flow                                -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier     -> 302
      [consent UI] client=a43cea2c-5730-4afe-be65-5abf2edb7742 scope=[openid offline_access notes.read] audience=[https://api.example.com] skip=false
    GET  ui     /consent?consent_challenge                              -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier   -> 303
      [web app] token response 200; ID token valid (signature, iss, aud=[a43cea2c-5730-4afe-be65-5abf2edb7742], nonce, exp); sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5 amr=[password] email=asha@example.com
    GET  web    /callback?code&scope&state                              -> 303
    GET  web    /                                                       -> 200
  final page: signed in as 983e9031-5afa-41f6-bbae-2fcdfd8fa5c5
  cookies in Asha's browser: csrf_token_<sha256>, ory_hydra_consent_csrf_dev_<n>, ory_hydra_login_csrf_dev_<n>, ory_hydra_session_dev, ory_kratos_session, web_session
  access token (JWT, kept on the server): iss=http://127.0.0.1:23220 sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5 aud=[https://api.example.com] client_id=a43cea2c-5730-4afe-be65-5abf2edb7742 scp=[openid offline_access notes.read] lifetime=601s
  ID token: aud=[a43cea2c-5730-4afe-be65-5abf2edb7742] sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5

== 2. The web app calls both APIs with Asha's access token
      [notes API, local JWT] GET: 200 sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5 client_id=a43cea2c-5730-4afe-be65-5abf2edb7742 scp=[openid offline_access notes.read]
      [billing API, introspection] 200 active=true sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5 token_use=access_token
    GET  web    /notes                                                  -> 200
  GET  /notes: notes API 200  | billing API 200
      [notes API, local JWT] POST: 403, scp=[openid offline_access notes.read] lacks notes.write
      [billing API, introspection] 200 active=true sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5 token_use=access_token
    POST web    /notes                                                  -> 200
  POST /notes: notes API 403 Bearer error="insufficient_scope", scope="notes.write" | billing API 200

== 3. Tokens that are valid but not for this API
  Hydra's JWKS, as cached by the notes API, holds 2 keys [9a8a18de… dc576cf1…]: the ID token key and the access token key
      [notes API, local JWT] GET: 401 (aud [a43cea2c-5730-4afe-be65-5abf2edb7742] does not contain https://api.example.com)
  ID token sent as a bearer token to the notes API -> 401
      [billing API, introspection] 401 (active=true but token_use=refresh_token)
  refresh token sent as a bearer token to the billing API -> 401
  cron's client-credentials token: sub=b6b1c125-b3dc-4155-b394-b474d3139a91 (cron's client ID: true) aud=[] scp=[notes.read]
      [notes API, local JWT] GET: 401 (aud [] does not contain https://api.example.com)
  cron's token to the notes API -> 401
      [billing API, introspection] 401 (aud [])
  cron's token to the billing API -> 401

== 4. Asha signs out: app session, refresh token, Hydra and Kratos sessions
  Kratos whoami before: HTTP 200
      [web app] logout: refresh token revoked at Hydra (HTTP 200), app session deleted, browser sent to Hydra's end_session endpoint
    GET  web    /logout                                                 -> 303
    GET  hydra  /oauth2/sessions/logout?id_token_hint&post_logout_redirect_uri&state -> 302
    GET  ui     /logout?logout_challenge                                -> 302
    GET  hydra  /oauth2/sessions/logout?logout_verifier                 -> 302
    GET  web    /bye?state                                              -> 200
  final page: signed out
  Kratos whoami 2 s later: HTTP 401
  cookies in Asha's browser: csrf_token_<sha256>, ory_hydra_consent_csrf_dev_<n>, ory_hydra_login_csrf_dev_<n>, ory_kratos_session
  the access token Asha's session held, replayed by someone who copied it:
      [notes API, local JWT] GET: 200 sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5 client_id=a43cea2c-5730-4afe-be65-5abf2edb7742 scp=[openid offline_access notes.read]
  notes API (local JWT validation) -> 200
      [billing API, introspection] 401 (active=false)
  billing API (introspection) -> 401
  refresh token at introspection: active=false

== 5. Hydra goes down
    GET  web    /login                                                  -> 303
    GET  hydra  /oauth2/auth?(authorization request)                    -> 302
    GET  ui     /login?login_challenge                                  -> 303
    GET  kratos /self-service/login/browser?login_challenge             -> 303
    GET  ui     /login?flow                                             -> 200
    (Kratos login form rendered by the UI; Asha types her password)
    POST kratos /self-service/login?flow                                -> 303
    GET  hydra  /oauth2/auth?(authorization request)&login_verifier     -> 302
      [consent UI] client=a43cea2c-5730-4afe-be65-5abf2edb7742 scope=[openid offline_access notes.read] audience=[https://api.example.com] skip=true
    GET  ui     /consent?consent_challenge                              -> 302
    GET  hydra  /oauth2/auth?(authorization request)&consent_verifier   -> 303
      [web app] token response 200; ID token valid (signature, iss, aud=[a43cea2c-5730-4afe-be65-5abf2edb7742], nonce, exp); sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5 amr=[password] email=asha@example.com
    GET  web    /callback?code&scope&state                              -> 303
    GET  web    /                                                       -> 200
  final page: signed in as 983e9031-5afa-41f6-bbae-2fcdfd8fa5c5
  Hydra stopped.
      [notes API, local JWT] GET: 200 sub=983e9031-5afa-41f6-bbae-2fcdfd8fa5c5 client_id=a43cea2c-5730-4afe-be65-5abf2edb7742 scp=[openid offline_access notes.read]
      [billing API, introspection] 503 (introspection failed: HTTP 0 Post "http://127.0.0.1:23221/admin/oauth2/introspect": dial tcp 127.0.0.1:23221: connect: connection refused)
    GET  web    /notes                                                  -> 200
  GET /notes: notes API 200  | billing API 503
    GET  web    /login                                                  -> 303
  a new visitor tries to sign in: browser error: dial tcp 127.0.0.1:23220: connect: connection refused
```

### Reading the output

- **Section 1, the full chain.** Every hop of the login diagram, in order. Kratos accepted Hydra's login itself (no UI step between the form post and the `login_verifier` redirect). The consent UI saw the requested `audience` and granted it. The web app validated the ID token before creating `web_session`. The access token is a JWT with `aud` set to the API, `sub` set to the Kratos identity ID, and `client_id` naming the web app. Its `scp` also lists `openid` and `offline_access`, which APIs should ignore. Its lifetime printed as 600 or 601 seconds in different runs, against the configured `10m`. The browser holds six cookies and no token.
- **Section 2, scopes at the API.** The `GET` passed both APIs. The `POST` needed `notes.write`, which the web app never requested, so the notes API answered `403` with `error="insufficient_scope", scope="notes.write"` exactly as RFC 6750 §3.1 describes. Least privilege at the client is what made this a refusal rather than a write.
- **Section 3, the audience check carries the weight.** Hydra's JWKS holds two keys, one for ID tokens and one for access tokens, and both verify against the same issuer. The ID token had a valid signature and was refused only because its `aud` is the client ID. The refresh token was `active` at introspection and was refused only because `token_use` was `refresh_token`. The `cron` token had a valid signature and the right scope but an empty `aud`, so both APIs refused it. Its `sub` equals its own client ID: a client-credentials token has no user, and an API that treats `sub` as a user ID must tell the two apart.
- **Section 4, logout.** The web app revoked the refresh token (`200`), deleted its session, and sent the browser through Hydra's end-session endpoint and the logout UI back to `/bye`. Two seconds later Kratos's `whoami` said `401`: Hydra had disabled the Kratos session. The browser still holds an `ory_kratos_session` cookie, but it is dead server-side. Then the decisive pair: a copy of the old access token was **still accepted by the notes API**, because a JWT validated offline stays valid until `exp`, while the billing API refused it because introspection reported `active=false`. Revoking the refresh token had revoked the access token at Hydra; only the API that asked could see it.
- **Section 5, Hydra outage.** After a fresh sign-in (consent skipped, `skip=true`, because it was remembered), Hydra was stopped. The notes API kept serving from its cached JWKS. The billing API failed closed with `503`. A new visitor could not sign in at all. Existing sessions kept working exactly as long as their tokens.

The second run matched the first except for identity, client and key IDs, which are random, and the 600 or 601 seconds of token lifetime. Hydra's own log records each introspection of an inactive token as an `error`-level entry with `status_code: 401` and the reason "Check that you provided valid credentials in the right format.", although the HTTP response the billing API received was `200` with `active: false`. Expect that noise when reading Hydra logs ([[06 - Reading Ory Logs and Errors]]).

## Failure modes and fallbacks

| Failure | Effect | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Hydra public API down | No logins, no refreshes, no logout; JWT APIs keep working until tokens expire (section 5) | Error page for new logins; let existing sessions run to token expiry | Extending sessions or tokens locally to "ride it out" |
| Hydra admin API down | No logins (login and consent accept), no introspection | Introspecting APIs return `503` (section 5) | Treating introspection failure as `active: true` |
| Kratos down | Hydra's login challenge cannot be answered; existing tokens unaffected | Error page on the UI | A fallback login that bypasses Kratos |
| Token revoked, API validates locally | Revoked token works until `exp` (section 4) | Short access token lifetime; introspect for sensitive operations | Long-lived JWTs with no revocation path |
| Token for one API replayed at another | Accepted if both share an audience or skip the check | Distinct audiences per API; check `aud` in every API (section 3) | Validating only signature and expiry |
| ID token or refresh token sent as access token | Accepted by validators that skip `aud` or `token_use` | Both checks (section 3) | Relying on `typ`, which Hydra sets to `JWT` |
| Signing key rotated | APIs with a stale JWKS reject new tokens | Refetch JWKS on unknown `kid`, rate-limited ([[07 - Hydra JWKS and Key Rotation]]) | Pinning one key in configuration |
| Refresh token reused (two parallel refreshes, or theft) | Hydra revokes the grant; user signed out | Serialize refreshes per session; alert on reuse | Retrying with the old refresh token |
| Logout only at the app | Hydra and Kratos sessions survive; next login is silent | Revoke, delete the app session and use RP-initiated logout (section 4) | Deleting `web_session` and calling it logout |
| Client secret leaked | Attacker with a refresh token can mint tokens | Rotate the secret; revoke the client's tokens (`hydra delete access-tokens <client-id>`); consider `private_key_jwt` | Waiting for tokens to expire |

## Implementation checklist

- [ ] Hydra's admin port and Kratos's admin port are reachable only from the UI, Kratos, Hydra and any introspecting component, enforced by network policy.
- [ ] `oauth2.pkce.enforced: true` (or at least `enforced_for_public_clients`): PKCE is not enforced by default in Hydra v26.2.0, and [[03 - Authorization Code Flow with PKCE]] shows why that matters.
- [ ] Kratos `oauth2_provider.url` points at Hydra's admin API; Hydra `urls.login`, `urls.consent`, `urls.logout` point at the UI; Hydra `urls.identity_provider.url` points at Kratos's admin API so logout ends the Kratos session.
- [ ] Each client registered with exact `redirect_uris`, minimal `scope`, an explicit `audience` list, `post_logout_redirect_uris`, and the access token strategy you chose.
- [ ] The web app requests only the scopes it needs and an explicit `audience`; it checks `state`, uses PKCE, validates the ID token including `nonce`, and never forwards the ID token.
- [ ] The consent UI grants only scopes and audiences the client requested and is allowed, and adds ID token claims from Kratos traits deliberately ([[03 - The Login and Consent Challenge Flow]]).
- [ ] Tokens live server-side; the browser gets an `HttpOnly`, `Secure`, `SameSite` session cookie, and the web app has CSRF protection on its own forms.
- [ ] Refreshes are serialized per session; refresh failure leads to a new login, not a retry loop.
- [ ] Every API validates signature (allow-listed algorithms), `iss`, `aud`, `exp`, `nbf`, token type and scopes, and makes object-level decisions itself.
- [ ] JWKS cached with refetch on unknown `kid`; introspection answers, if cached, for seconds only.
- [ ] Logout revokes the refresh token, deletes the app session and uses RP-initiated logout.
- [ ] Lifetimes decided and written down: `ttl.access_token`, `ttl.refresh_token`, `ttl.id_token`, Kratos `session.lifespan`, consent `remember_for`.
- [ ] `hydra janitor` and `kratos cleanup sql` scheduled; `secrets.system` and `secrets.cookie` in a secret store with a rotation plan.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Admin APIs unreachable from outside and from unrelated workloads | `curl https://auth.example.com/admin/clients` from outside; a test pod in another namespace | Hydra's admin API creates clients, accepts logins and introspects without authentication |
| PKCE enforced | Authorization request without `code_challenge` must fail | Hydra does not enforce it by default |
| Redirect URIs exact, HTTPS | `hydra list clients` and review | Code theft ([[12 - OAuth Attacks and the Security BCP]]) |
| No tokens in the browser | DevTools: storage and network responses to the browser | The point of the server-side client |
| APIs reject ID tokens, refresh tokens and tokens without their audience | Replay each against each API (section 3) | Token confusion |
| APIs reject `alg: none` and HMAC-signed tokens | Send forged tokens ([[13 - JWT Validation and Attacks]]) | Algorithm confusion |
| Revocation behaviour understood per API | Revoke, then call each API (section 4) | Local validation hides revocation until `exp` |
| Logout ends all three sessions | After logout, `whoami` and a `prompt=none` request must both fail | Silent re-login |
| Consent UI cannot be tricked into extra scopes | Request a scope the client lacks | Hydra rejects it at the authorization endpoint; the UI must not add any |
| Refresh token reuse produces an alert | Replay an old refresh token in staging | Theft detection ([[05 - Refresh Tokens and Rotation]]) |
| Front-channel and back-channel logout configured where other clients exist | Client registrations | Hydra logout revokes no tokens; back-channel logout tokens from Hydra v26.2.0 lack `exp` ([[08 - Logout in Hydra]]) |
| Client secrets hashed and rotated | Client listing shows no secrets; rotation runbook exists | Client impersonation |

## In the homelab

The first half of this pattern, Hydra in front of Kratos with off-the-shelf OpenID Connect clients, is the plan for Grafana and Airflow ([[09 - Grafana and Airflow via OIDC]]). Your own APIs and tools add the second half, token validation at each API or at the gateway ([[10 - Securing Your Own Tools, APIs and CLIs]]). Whether internal APIs use JWT or opaque tokens, and whether Envoy Gateway or Oathkeeper validates them, are decisions for [[02 - Capstone Architecture Options and Trust Boundaries]]; nothing is deployed yet.

## When to use this pattern

| Situation | Use |
|---|---|
| One web app and its own backend on one site | [[01 - Single Web App with Kratos Only]]; Hydra adds nothing |
| A web app plus separate APIs, or several first-party clients | This pattern |
| Off-the-shelf apps that sign in only through OpenID Connect | This pattern's login half |
| Mobile apps, partner integrations and machine clients as well | [[03 - Web, Mobile and Backend APIs]] |
| A single-page app that must call APIs | This pattern with the web app as a BFF ([[06 - Threat Model - Backend for Frontend]]) |
| Service-to-service calls without a user | Client credentials ([[06 - Internal Microservices and Service-to-Service Auth]]) |

## Key takeaways

- Add Hydra when APIs, more clients or off-the-shelf OpenID Connect apps arrive. Kratos stays the login layer, and its identity ID becomes `sub` everywhere.
- The web app is a confidential client: tokens stay on the server, the browser holds only session cookies.
- There are three sessions (Kratos, Hydra, the app) and three token types (access, refresh, ID). Logout must revoke the refresh token, end the app session and go through RP-initiated logout.
- Every API must check the audience and token type. Hydra signs ID tokens and access tokens under one issuer and sets `typ: JWT`, so the audience check is what tells them apart.
- Local JWT validation survives a Hydra outage and hides revocation until `exp`; introspection sees revocation at once and fails with Hydra. The run measured both.
- Scopes limit what the client may do; per-object authorization stays in the API.
- Change Hydra's defaults: enforce PKCE, keep both admin APIs internal, choose lifetimes deliberately.

## Common misconceptions

- **"Our APIs verify the signature, so they are safe."** The run's ID token and `cron` token had valid signatures. Only the audience check stopped them.
- **"Logging out at Hydra revokes the tokens."** Hydra's logout ends sessions. The web app revoked the refresh token itself, and a JWT copy still worked at the notes API.
- **"Scopes are permissions."** They are what the client may do for the user, not what the user may do.
- **"The ID token is the user's token for our APIs."** It is a statement to the client about the login. APIs take access tokens.
- **"Introspection is always better."** It sees revocation, but it ties every API to Hydra's unauthenticated admin port and fails when Hydra does.
- **"With OAuth we no longer need cookies."** The browser still has three sessions in cookies; the web app's needs CSRF protection like any other.

## Self-check questions

1. Why does the browser in this pattern never hold an access token, and what does it hold instead?
2. In section 3 the ID token had a valid signature. What exactly made the notes API refuse it, and why can it not rely on `typ` instead?
3. After logout in section 4, one API accepted the old access token and the other refused it. Explain both results.
4. Which component decides whether Asha may read note 42, and which decides whether the web app may read notes on her behalf?
5. What does Kratos send to Hydra when it accepts the login challenge, and which part becomes the `sub` claim?
6. Hydra's admin API goes down. What still works and what does not?

> [!success]- Answers
> 1. The web app is a confidential client and keeps all tokens in its server-side store, keyed by its own session. The browser holds `web_session` (the app's session), Hydra's and Kratos's session cookies and CSRF cookies. Script injected into a page cannot read a token that is not there.
> 2. Its `aud` contained the web app's client ID, not `https://api.example.com`. Hydra sets `typ: JWT` on both ID tokens and JWT access tokens, and publishes both signing keys in one JWKS under one issuer, so neither `typ` nor the key distinguishes them.
> 3. The notes API validates JWTs locally: signature, issuer, audience and expiry were all still fine, so it accepted the token until `exp`. The billing API asked Hydra, which reported `active=false` because revoking the refresh token had revoked the access tokens of the same grant.
> 4. The notes API (or Keto) decides per-object access. Hydra, through the client registration and Asha's consent, decided that the web app may hold a `notes.read` token for her.
> 5. The Kratos identity ID as `subject`, the Kratos session ID as `identity_provider_session_id`, `remember` and `remember_for` from the session settings, and the session's `amr`. The subject becomes `sub`.
> 6. Existing JWT access tokens keep working at APIs that validate locally until they expire. No new login (login and consent accept go through the admin API), no introspection, so introspecting APIs return `503`. Refresh happens at the public API's token endpoint, which would still answer if only the admin listener were unreachable; in the run Hydra stopped completely.

## Exercises

1. Register a second API audience `https://billing.example.com`, make the billing API require it, and change the web app to request both audiences. Then show that a token requested with only the notes audience is refused by billing.
2. Change the web client to `access_token_strategy: opaque` and rerun. Which API breaks, and what would you change so that both APIs work with opaque tokens?
3. Add a refresh path to the web app: shorten `ttl.access_token` to 30 seconds, refresh on `401`, and then make two concurrent refreshes with the same refresh token. Record what Hydra does to the grant.
4. Put Oathkeeper in front of the billing API with an introspection authenticator and a 10-second cache, following [[Lab 11 - Protecting an API with Oathkeeper]], and repeat section 4. Measure the revocation delay.

## What changed in your mental model?

Before: OAuth means "the user gets a token". After: in a first-party web app with APIs, the user gets sessions, and tokens are the web app's credentials for calling APIs on her behalf. Kratos decides who she is, Hydra decides which client may act for her and records her consent, each API decides whether a token is genuine, meant for it and sufficient, and the API still decides per object. Revocation and outages behave differently for each validation method, and logout has three sessions and a refresh token to end.

## Can you explain this to a teammate?

A teammate asks why the notes API rejected a token "that Hydra signed". Using section 3 of the run, explain in two minutes what the audience check is, why Hydra's tokens need it more than RFC 9068 tokens would, and what the API should check besides the signature.

## Red-team this design

> The web app is a single-page app that receives Hydra tokens through a public client and stores them in `localStorage`. All APIs validate JWT access tokens locally, checking the signature and `exp`. No client requests an audience, because "Hydra signs them anyway". Access tokens live 24 hours to save refreshes. Logout calls Hydra's end-session endpoint. The consent UI grants every scope in the client's registration, regardless of what was requested. The billing API introspects through Hydra's admin port, exposed on the public ingress "for the APIs in other clusters".

What can go wrong?

> [!success]- Discussion
> - **Tokens in `localStorage`:** any XSS reads them ([[14 - Threat Model - Token Storage in Browsers and Mobile]]). Use a BFF so tokens stay server-side.
> - **No audience, no audience check:** ID tokens, tokens for other clients and client-credentials tokens are all accepted by every API (section 3). Request audiences and check them.
> - **24-hour JWTs with local validation:** a revoked or stolen token works for a day (section 4). Shorten lifetimes or introspect.
> - **Logout through end-session only:** Hydra's logout revokes no tokens; every stolen token stays valid. Revoke the refresh token.
> - **Consent UI granting the registration's full scope:** clients get more than they asked for, and users consent to things they never saw. Grant only what was requested and allowed.
> - **Admin port on the public ingress:** anyone can introspect tokens, create clients and accept login challenges. Keep it internal; use Oathkeeper or an internal path for other clusters.

## Common interview and system-design question

*"You have a web app and three internal APIs. Design authentication and authorization."* A strong answer separates the layers: an identity service for login (Kratos), an authorization server for tokens (Hydra), the web app as a confidential client with tokens kept server-side, and APIs as resource servers. It specifies the token checks per API (signature with allow-listed algorithms, issuer, audience, expiry, token type, scopes), chooses JWT or opaque with the revocation and outage trade-off stated, and explains logout across all sessions. Strong candidates note that scopes are client permissions, that per-object authorization stays in the API, that audiences per API limit token replay, and that the admin interfaces of both Ory services must never leave the internal network. They also say when not to do this: for one web app on one site, the Kratos-only pattern is simpler and safer.

## What to build next

Do [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] to build the login half with the reference UI, then [[Lab 11 - Protecting an API with Oathkeeper]] for the API half at the edge. Then read [[03 - Web, Mobile and Backend APIs]], which adds a mobile app and machine clients to this design.

**Next:** [[03 - Web, Mobile and Backend APIs]]
