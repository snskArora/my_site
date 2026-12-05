#iam-ory #patterns #kratos

# Self-hosted platform SSO

> [!abstract] What you will learn
> - How to put many self-hosted tools (dashboards such as Grafana, workflow UIs such as Airflow, metrics UIs with no login at all, and your own APIs) behind one login, with people signing in through GitHub: the generic version of this book's capstone.
> - The three integration shapes and when each applies: tools that speak OpenID Connect get a Hydra client; tools with no login get a forward-auth gateway that asks Kratos; tools that trust a header get it only from a gateway they cannot be reached around.
> - Where each decision lives: who may use the platform at all (one policy at login and consent), what role a person has in each tool (a groups claim each tool maps), and which sessions exist (Kratos, Hydra and one per tool).
> - The decisions that are yours, as options with pros and cons: who may sign in, where groups come from, which gateway, how logout and offboarding work, and what stays as break-glass access.
> - A captured run with a real Grafana 13.3.2, Hydra and Kratos v26.2.0: role mapping from a groups claim, single sign-on that depends on which tool you open first, a refused user, a bypassed gateway, a logout that does not reach Grafana, and an offboarding that does, after one access-token lifetime.
> - Failure modes, an implementation checklist and a security review checklist.

## The problem

A small platform team runs a dozen tools: Grafana, a workflow scheduler such as Airflow, a metrics UI, a log viewer, a Git server, an artifact registry, a few internal APIs. Each started with its own login: a local admin password, a user table, or nothing at all because "it is only on the LAN". People have a password per tool, nobody knows who still has access after they leave, and the tools without a login are one misrouted port away from the internet.

The goal is single sign-on (SSO): one identity, one login, one place to grant and revoke access, and GitHub as the way people prove who they are, because everyone on the team already has a GitHub account with a second factor ([[01 - What SSO Really Means]]). The Ory stack plays the identity provider: Kratos owns identities, the GitHub federation link and the session; Hydra is the OpenID Connect (OIDC) provider that tools trust ([[09 - Hydra and Kratos Together]]). OpenID Connect is the protocol by which a tool sends the browser to a login service and gets back a signed ID token saying who logged in.

This is the generic version of [[02 - Capstone Architecture Options and Trust Boundaries]]. Everything here applies to any self-hosted set of tools; the capstone chooses among these options for a specific homelab.

## Architecture

```mermaid
flowchart LR
    subgraph Device["Person's device (untrusted)"]
        B["Browser: Kratos, Hydra and per-tool cookies"]
    end
    subgraph Edge["Edge: TLS, routing, forward-auth"]
        GW["Gateway: Envoy Gateway SecurityPolicy, Oathkeeper or a small proxy"]
    end
    subgraph Id["Identity zone"]
        KP["Kratos public: login, GitHub federation, whoami"]
        H["Hydra public: OIDC provider for tools"]
        UI["Login and consent UI: platform-wide access policy, groups claim"]
        KA["Kratos and Hydra admin APIs (internal)"]
    end
    subgraph Tools["Tool zone"]
        G["Grafana: OIDC client, role from groups"]
        AF["Workflow UI (Airflow): OIDC client"]
        V["Metrics UI with no login: only reachable through the gateway"]
    end
    GH["GitHub (upstream identity provider)"]
    B --> GW
    GW --> G
    GW --> AF
    GW -->|"forward-auth: whoami ok, X-Auth-User set"| V
    GW -.->|"whoami with the browser's cookie"| KP
    G -->|"OIDC"| H
    AF -->|"OIDC"| H
    H --> UI
    UI --> KP
    KP -->|"OIDC sign-in"| GH
    UI -.-> KA
```

Three integration shapes cover almost every tool:

| Shape | Tools | How | Who checks the session |
|---|---|---|---|
| A. OIDC client | Anything with "generic OAuth" or OIDC support: Grafana, Airflow with an auth manager that supports it, Argo CD, Gitea, Harbor, MinIO, Vault | A Hydra client per tool; the tool keeps its own session after login | The tool, from its own session cookie |
| B. Forward-auth gateway | Tools with no login (Prometheus-style UIs, vmui, internal dashboards) | The gateway asks Kratos `whoami` with the browser's cookie on every request and passes identity headers to the tool ([[03 - Edge Authentication Patterns]]) | The gateway, from the Kratos session |
| C. Trusted header | Tools that can take the user from a header (Grafana's `auth.proxy`, many internal apps) | Shape B, plus the tool believes `X-Auth-User` | The gateway; the tool believes whoever reaches it |

Shape C is shape B with a sharper edge: Grafana's own documentation for `auth.proxy` says to restrict where such requests come from "to prevent users spoofing the X-WEBAUTH-USER header" ([Grafana, auth proxy](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/auth-proxy/), read 2026-11-29). Section 5 of the run shows why.

### Decision 1: who may sign in at all

GitHub authenticates *anyone* with a GitHub account. The platform has to decide which of them are its users.

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Allow-list by pre-provisioning | Disable Kratos self-service registration; an admin creates each identity with its GitHub link imported as an `oidc` credential (`github:<numeric user ID>`, as in [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]]) | Nobody gets an identity without an admin; the GitHub numeric ID survives username changes | Onboarding is a manual step; you need each person's numeric GitHub ID |
| B. Self-registration, access by group | Anyone may create an identity by signing in with GitHub; access needs a group that an admin grants (this demo's policy) | Smooth onboarding; identities exist before access is granted | Identities for strangers accumulate; the group check must be in every path (consent and gateway) |
| C. GitHub organisation membership | A registration webhook checks organisation or team membership through GitHub's API before Kratos creates the identity ([[09 - Hooks, Webhooks and Customization]]) | Access follows GitHub teams the team already manages | Needs a GitHub scope that can read organisation membership and a webhook you run; membership is checked at registration, not on every login, unless you add that too |

With option A, open-source Kratos v26.2.0 blocks a first GitHub sign-in by an unknown person: the OIDC strategy turns an unknown subject into a registration flow (`selfservice/strategy/oidc/strategy_login.go`, `NewRegistrationFlow`), and `NewRegistrationFlow` refuses with `ErrRegistrationDisabled` when `selfservice.flows.registration.enabled` is false (`selfservice/flow/registration/handler.go`). This was read from source, not run against GitHub.

> [!question] Verify against current documentation
> Which GitHub OAuth scopes reveal organisation and team membership, and whether a GitHub App or an OAuth App suits you better, are GitHub's to define; check GitHub's documentation for the scopes before writing the webhook. Kratos's GitHub provider and the subject it stores are covered in [[07 - Social Sign-In and Account Linking]].

### Decision 2: where groups come from and how tools see them

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Kratos `metadata_public.groups`, put into the ID token at consent (this demo) | Admins set groups through the admin API; the consent UI copies them into a `groups` claim | One source of truth; users cannot edit `metadata_public` ([[02 - Identity Schemas and Traits]]) | Group changes reach a tool only at its next login or token refresh |
| B. Keto relations | `group:platform-admins#member@<identity>` in Keto; the consent UI and gateway ask Keto ([[07 - Fine-Grained Permissions with Keto]]) | Scales to per-tool and per-resource rules | Another service on the login path |
| C. GitHub teams, copied at login | The registration or login webhook maps teams to groups | Teams already managed in GitHub | Depends on GitHub at login; stale until the next login |

Each tool then maps the claim to its own roles. Grafana does it with a JMESPath expression in `role_attribute_path`, and `role_attribute_strict = true` "denies user access if no role or an invalid role is returned" ([Grafana, generic OAuth](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/generic-oauth/), read 2026-11-29). Airflow 3 delegates users and permissions to an *auth manager*; the built-in one is the Simple auth manager, and others come from provider packages ([Airflow, auth manager](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/auth-manager/index.html), read 2026-11-29). Which provider auth manager to use for OIDC, and how it maps groups, is a per-version choice to check before wiring Airflow.

### Decision 3: the gateway for tools without a login

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Envoy Gateway `SecurityPolicy` `extAuth` to a small auth service or Oathkeeper | Envoy asks the authorizer per request; the authorizer calls Kratos `whoami` ([[08 - API Gateway Authorization]]) | Uses the gateway you already run; per-route policy | One more service on every request; header allow-lists must be exact |
| B. Envoy Gateway `SecurityPolicy` `oidc` | The gateway itself is an OIDC client of Hydra and keeps its own session cookie | No extra service | A second session system (the gateway's); groups need the `authorization` rules on claims |
| C. Oathkeeper as the proxy | Oathkeeper's `cookie_session` authenticator calls `whoami` and its mutators set headers ([[02 - Oathkeeper Rules]]) | Ory-native rules | Another proxy hop; Oathkeeper checks `iss` and `aud` only when configured ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]) |

### Decision 4: logout and offboarding

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Per-tool logout, accept the gaps | Each tool's logout ends its own session; Kratos logout ends the gateway session | Simple; honest about what logout means | Section 6: logging out of the platform leaves Grafana signed in |
| B. Platform logout through Hydra | Tools redirect to Hydra's end-session endpoint; the logout UI ends the Kratos session; Hydra's back-channel logout tells tools that support it ([[08 - Logout in Hydra]]) | Closest to single logout | Only tools that implement back-channel or front-channel logout react; Hydra's logout revokes no tokens |
| C. Short tool sessions plus refresh | Tools that use refresh tokens (Grafana with `use_refresh_token`) re-check with Hydra every access-token lifetime | Offboarding takes effect within one access-token lifetime (section 7) | More token traffic; only for tools that refresh |

Offboarding is not logout. It must disable the Kratos identity, revoke its sessions, revoke Hydra's consent and login sessions, and remove the person from groups; section 7 shows what each switch does.

### Decision 5: break-glass access

Every tool that moves to SSO keeps some way in when the identity platform is down. Grafana keeps its built-in admin account and login form unless you disable them; Airflow keeps whatever its auth manager provides. Options: keep one local admin per tool with a long random password in a sealed vault entry and the tool's login form reachable only from the admin network (pro: recovery without the platform; con: a second credential to audit), or remove local logins entirely (pro: one front door; con: an identity outage locks you out of the dashboards you would use to debug it).

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Ravi (platform admin), Asha (engineer), Kabir (has an identity, no access) | People | Authenticating with GitHub (or a password in the demo) | Granting themselves groups |
| GitHub | Upstream identity provider | That the person controls a GitHub account with this numeric ID | Membership in your platform |
| Kratos | Identities, the GitHub link, the session, `whoami` | Who the person is; whether the session is alive | Which tools they may use |
| Login and consent UI | Turns Hydra's challenges into Kratos logins; applies the platform policy; builds the ID token's claims | The platform-wide "may sign in to tools at all" decision | Per-tool roles |
| Hydra | OIDC provider for every tool | Issuing ID and access tokens to registered tools | Knowing when Kratos sessions end |
| Gateway | Forward-auth for tools without login | Asking Kratos on every request and setting identity headers | Being the only path to the tool, unless the network makes it so |
| Tools | Grafana, workflow UI, metrics UI | Mapping groups to their roles; their own sessions | Being reachable around the gateway (shapes B and C) |
| Mallory | Any GitHub user; anyone on the network | Nothing | |

Five trust boundaries matter ([[11 - Trust Boundaries and Threat Modeling Basics]]):

1. **Browser to edge.** Cookies for Kratos, Hydra and every tool travel here. Kratos's session cookie on a parent domain reaches every tool host under it ([[03 - Cookies in Depth]]); keep untrusted content off that domain.
2. **Kratos to GitHub.** A third party vouches for the person; your policy (decision 1) decides what that is worth.
3. **Tools to Hydra.** Each tool is a separate OAuth client with its own secret, redirect URI and allowed scopes. A tool that does not validate the ID token signature trusts the TLS connection to Hydra's token endpoint instead: Grafana's `validate_id_token` defaults to `false` and `use_pkce` defaults to `false` (Grafana generic OAuth configuration table); turn both on.
4. **Gateway to tool.** The tool trusts identity headers from the gateway. Anything else that can reach the tool's port can claim any identity (section 5). Network policy, not the gateway's logic, enforces this boundary.
5. **Admin APIs.** Kratos's and Hydra's admin APIs are unauthenticated. They write groups, revoke sessions and register clients; keep them inside the identity zone.

## Request flow

### First login, starting at an OIDC tool

```mermaid
sequenceDiagram
    participant B as Browser (Ravi)
    participant G as Grafana
    participant H as Hydra
    participant U as Login and consent UI
    participant K as Kratos
    B->>G: GET /login/generic_oauth
    G-->>B: 302 to Hydra /oauth2/auth (client grafana, PKCE, state)
    B->>H: GET /oauth2/auth
    H-->>B: 302 to UI /login?login_challenge
    B->>U: GET /login?login_challenge
    U-->>B: 303 to Kratos /self-service/login/browser?login_challenge
    B->>K: GET, then POST the login form (GitHub in production)
    Note over K: accepts Hydra's login request with remember = session.cookie.persistent and remember_for = session.lifespan
    K-->>B: 303 back to Hydra, Set-Cookie ory_kratos_session
    B->>H: GET /oauth2/auth (login verifier), Hydra sets ory_hydra_session
    H-->>B: 302 to UI /consent
    U->>K: GET /admin/identities/{subject}: groups
    U->>H: accept consent: id_token claims email, groups (or reject: not a platform user)
    H-->>B: 303 to Grafana callback with code
    G->>H: POST /oauth2/token (secret, code_verifier)
    H-->>G: ID token with groups
    Note over G: role from role_attribute_path, own session cookie
```

Kratos's native Hydra integration (`oauth2_provider.url` in Kratos's configuration) handles the login challenge itself: the UI only forwards the challenge to Kratos, and Kratos accepts Hydra's login request after a successful login (`AcceptLoginRequest` in `hydra/hydra.go`, which sets `remember` from `session.cookie.persistent` and `remember_for` from `session.lifespan`).

### Every request to a tool without a login

The gateway removes any `X-Auth-User` and `X-Auth-Groups` headers the client sent, calls `whoami` with the browser's `Cookie` header, and then: `401` → redirect to Kratos login with `return_to`; `5xx` or timeout → `503`; a session without the `platform-users` group → `403`; otherwise it sets the identity headers, drops the Kratos cookie and proxies to the tool. This is pattern 01's middleware moved into the edge ([[01 - Single Web App with Kratos Only]]).

### Why single sign-on depends on which tool you open first

Two different sessions give SSO to the two shapes:

- **Gateway tools** need a **Kratos session**. Any Kratos login, including one started by an OIDC tool, creates it.
- **OIDC tools** need a **Hydra login session** (`ory_hydra_session`). Only an OIDC login creates it. When Hydra has none, its login request has `skip: false`, and Kratos then forces re-authentication even if a Kratos session exists: `createBrowserLoginFlow` in `selfservice/flow/login/handler.go` sets `refresh=true` whenever `!hydraLoginRequest.GetSkip()`.

So opening an OIDC tool first gives SSO into everything (sections 1 and 2), but opening a gateway tool first and then the first OIDC tool asks for the password again (section 3); every further OIDC tool is silent. With GitHub as the only login method, "the password again" is a redirect to GitHub that usually completes without typing anything, because GitHub has its own session; it is still a visible hop.

## Where each decision lives

| Decision | Lives in | Mechanism |
|---|---|---|
| Who is this person (authentication) | Kratos, with GitHub as the upstream | OIDC sign-in, identity ID, GitHub numeric ID in the `oidc` credential |
| May they use the platform at all | Kratos registration settings (decision 1) and the consent UI and gateway (group check) | Registration disabled or a webhook; `platform-users` checked at consent and at the gateway |
| Which role in Grafana | Grafana | `role_attribute_path` over the `groups` claim; `role_attribute_strict` |
| Which role in the workflow UI | Its auth manager | Group mapping in the auth manager's configuration |
| Is the session alive (gateway tools) | Kratos | `whoami` on every request |
| Is the session alive (OIDC tools) | Each tool, then Hydra at refresh | Tool cookie; refresh token checked against Hydra's grants |
| Tokens | Hydra | Per-tool ID, access and refresh tokens; access token lifetime |
| Logout | Each tool, Kratos, Hydra separately (decision 4) | No single switch |
| Offboarding | Kratos and Hydra admin APIs, group removal | Identity inactive, sessions revoked, consent and login sessions revoked |

> [!info] Standard versus implementation
> The tool-to-Hydra leg is OpenID Connect Core with PKCE (Proof Key for Code Exchange, RFC 7636); the GitHub leg is GitHub's OAuth, which is not full OIDC ([[07 - Social Sign-In and Account Linking]]). Forward-auth, trusted identity headers, Kratos's `whoami`, Hydra's login and consent challenges, and Grafana's JMESPath role mapping are product features, not standards.

## Storage

| Store | Contents | Value to an attacker | Protection |
|---|---|---|---|
| Kratos database | Identities, GitHub links, groups in `metadata_public`, sessions | Writing groups grants access to every tool | Admin API internal; database access restricted ([[12 - Kratos Persistence and Database Model]]) |
| Hydra database | Tool clients (secrets hashed), consent and login sessions, token signatures, signing keys | Registering a client or reading keys | [[10 - Hydra Configuration, Database and Deployment]] |
| Each tool's database | Users created at first SSO login, roles, its sessions | A tool session outlives platform logout (section 6) | Short tool sessions; refresh tokens where supported |
| Tool OAuth client secrets | In each tool's configuration or a Kubernetes Secret | Impersonating the tool to Hydra | Secret store; one secret per tool |
| Break-glass credentials | One local admin per tool | Full access to that tool | Sealed vault entry, login form reachable only from the admin network, use alerted |

## Verifying the pattern

The verification program (`demos/05-patterns/12-platform-sso/`, Go 1.27.4 standard library) runs Kratos v26.2.0 (public 23520, admin 23521) with its native Hydra integration and self-service registration disabled, Hydra v26.2.0 (public 23522, admin 23523, access tokens of 20 seconds so that section 7 is quick), and a **real Grafana 13.3.2** container (port 23527) configured with generic OAuth against Hydra: PKCE on, ID token signature validation on, refresh tokens on, `role_attribute_path` set to `contains(groups[*], 'platform-admins') && 'Admin' || contains(groups[*], 'platform-users') && 'Viewer'` and `role_attribute_strict` on. The Go program provides the login and consent UI (23524), a forward-auth gateway (23525) in front of a metrics UI with no login (23526), a second OIDC tool standing in for Airflow's UI (23528), and scripted browsers with cookie jars that follow every redirect and type a password whenever a Kratos login form appears.

People: Ravi in `platform-users` and `platform-admins`, Asha in `platform-users`, Kabir in no group. The demo uses passwords where production would use GitHub; GitHub federation is the subject of [[Lab 12 - Federating GitHub and Keycloak via OIDC]].

> [!warning] Toy code
> The consent UI accepts every first-party client without a screen, the second OIDC tool reads its ID token without validating it (it received it directly from Hydra's token endpoint), the gateway is a few lines of Go, and Kratos and Hydra run with `--dev` over plain HTTP. Grafana is real; everything around it demonstrates the joints.

Run it with `demos/05-patterns/12-platform-sso/run.sh` (Docker or Podman; Podman users set `DOCKER_HOST` to the Podman socket). Captured on 2026-11-29 with Kratos and Hydra v26.2.0, Grafana 13.3.2 and Go 1.27.4. Lines starting with `[consent]` come from the consent UI as it runs, so they print before the hop list of the same visit:

```text
run on 2026-11-29 with kratos and hydra built from the v26.2.0 tag, docker.io/grafana/grafana:13.3.2 (13.3.2), go1.27.4
== 0. Kratos identity ravi@example.com   HTTP 201 groups=[platform-users platform-admins]
== 0. Kratos identity asha@example.com   HTTP 201 groups=[platform-users]
== 0. Kratos identity kabir@example.com  HTTP 201 groups=[]

== 1. Ravi signs in to Grafana (OpenID Connect through Hydra, login by Kratos)
      [consent] ravi@example.com for grafana: groups=[platform-users platform-admins] -> accept, first-party client, no screen
    GET grafana  /login/generic_oauth 302
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 302
    GET platform /login?login_challenge 303
    GET kratos   /self-service/login/browser?login_challenge 303
    GET platform /login?flow 200
    (login form: ravi types the password)
    POST kratos   /self-service/login?flow 303
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 302
    GET platform /consent?consent_challenge 302
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 303
    GET grafana  /login/generic_oauth?code,scope,state 302
    GET grafana  / 200
  final: 200 Grafana HTML page
  Grafana user ravi@example.com, org role Admin
  cookies for 127.0.0.1: [csrf_token_cc79f3fad23861f327092658e7e1517798ace383139e9ee3c716b5663e87b464 grafana_session grafana_session_expiry ory_hydra_consent_csrf_dev_1089339318 ory_hydra_login_csrf_dev_1089339318 ory_hydra_session_dev ory_kratos_session]

== 2. Ravi opens the tool without its own login: the gateway asks Kratos, no second login
    GET gateway  /vmui/ 200
  final: 200 metrics UI: 1,204 series; request seen as ravi@example.com

== 3. Asha, new browser: the tool first, then Grafana
    GET gateway  /vmui/ 303
    GET kratos   /self-service/login/browser?return_to 303
    GET platform /login?flow 200
    (login form: asha types the password)
    POST kratos   /self-service/login?flow 303
    GET gateway  /vmui/ 200
  final: 200 metrics UI: 1,204 series; request seen as asha@example.com
      [consent] asha@example.com for grafana: groups=[platform-users] -> accept, first-party client, no screen
    GET grafana  /login/generic_oauth 302
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 302
    GET platform /login?login_challenge 303
    GET kratos   /self-service/login/browser?login_challenge 303
    GET platform /login?flow 200
    (login form: asha types the password)
    POST kratos   /self-service/login?flow 303
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 302
    GET platform /consent?consent_challenge 302
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 303
    GET grafana  /login/generic_oauth?code,scope,state 302
    GET grafana  / 200
  final: 200 Grafana HTML page
  Grafana user asha@example.com, org role Viewer
  then the second OIDC tool (stand-in for Airflow):
      [consent] asha@example.com for airflow: groups=[platform-users] -> accept, first-party client, no screen
    GET workflow / 302
    GET workflow /login 302
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 302
    GET platform /login?login_challenge 303
    GET kratos   /self-service/login/browser?login_challenge 303
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 302
    GET platform /consent?consent_challenge 302
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 303
    GET workflow /callback?code,scope,state 302
    GET workflow / 200
  final: 200 workflow UI: signed in as asha@example.com

== 4. Kabir has a Kratos identity but is not a platform user
    GET gateway  /vmui/ 303
    GET kratos   /self-service/login/browser?return_to 303
    GET platform /login?flow 200
    (login form: kabir types the password)
    POST kratos   /self-service/login?flow 303
    GET gateway  /vmui/ 403
  final: 403 403 kabir@example.com is not in platform-users
      [consent] kabir@example.com for grafana: not in platform-users -> reject
  Grafana login attempt ended at: 200 (Grafana's login page with an OAuth error); GET /api/user -> 401 (not signed in to Grafana); GET /login -> 200
      [consent] kabir@example.com for airflow: not in platform-users -> reject
  second OIDC tool: 403 403 login refused: access_denied

== 5. Around the gateway
  Mallory sends X-Auth-User: ravi@example.com to the gateway, no cookie -> 303 to http://127.0.0.1:23520/self-service/login/browser
  Mallory reaches the tool's own port directly with the same header -> 200 metrics UI: 1,204 series; request seen as ravi@example.com

== 6. Asha logs out of the platform (Kratos logout)
  logout -> 200; cookies now: [csrf_token_cc79f3fad23861f327092658e7e1517798ace383139e9ee3c716b5663e87b464 grafana_session grafana_session_expiry ory_hydra_consent_csrf_dev_1089339318 ory_hydra_consent_csrf_dev_2053508096 ory_hydra_login_csrf_dev_1089339318 ory_hydra_login_csrf_dev_2053508096 ory_hydra_session_dev tool_login tool_session]
  the tool behind the gateway: 200 login form shown, password required
  Grafana: Grafana user asha@example.com, org role Viewer
  the second OIDC tool after its own session ended:
    GET workflow / 302
    GET workflow /login 302
    GET hydra    /oauth2/auth?client_id,code_challenge,code_chall 302
    GET platform /login?login_challenge 303
    GET kratos   /self-service/login/browser?login_challenge 303
    GET platform /login?flow 200
  final: 200 login form shown, password required

== 7. Offboarding Ravi: Kratos identity disabled and sessions revoked, Hydra grants revoked
  Kratos state inactive 200, sessions 204; Hydra consent 204, login 204
  the tool behind the gateway, immediately: 303
  Grafana, immediately: Grafana user ravi@example.com, org role Admin
  Grafana, 25 s later (Hydra access token TTL 20 s, Grafana use_refresh_token=true): GET /api/user -> 401 (not signed in to Grafana)
```

### Reading the output

- **Section 1, an OIDC tool with roles from groups.** Grafana sent Ravi to Hydra with PKCE, Hydra to the UI, the UI to Kratos, and back. The consent UI found `platform-admins` and put the groups into the ID token; Grafana validated it and made Ravi an `Admin`. The browser now holds a Kratos session, a Hydra session and Grafana's own session: three sessions from one login.
- **Section 2, SSO into a gateway tool.** One request, `200`: the gateway's `whoami` succeeded with the Kratos session that section 1 created, and the tool saw `ravi@example.com` in the header the gateway set.
- **Section 3, order matters.** Asha opened the gateway tool first and logged in (Kratos session only). Grafana then asked for her password again, because Hydra had no login session for her and Kratos forces a refresh when Hydra's `skip` is false. The third tool went straight through: Hydra's session from the Grafana login made `skip` true, and Kratos accepted it from her Kratos session without a form. Grafana mapped her `platform-users` group to `Viewer`.
- **Section 4, one policy, two enforcement points.** Kabir authenticated successfully, then got `403` from the gateway and a rejected consent for both OIDC tools: Grafana ended on its login page and did not sign him in (`/api/user` answered `401`); the workflow tool received `access_denied`. The policy "only `platform-users`" is enforced at consent for OIDC tools and at the gateway for the rest, so no tool needs to know about it.
- **Section 5, the gateway is not a boundary on its own.** A forged `X-Auth-User` sent to the gateway was stripped and Mallory was redirected to log in. The same header sent straight to the tool's port was believed. Only network policy makes the gateway the sole path.
- **Section 6, platform logout is not single logout.** Kratos logout removed `ory_kratos_session`; the gateway tool now demanded a login. Grafana still had Asha signed in through its own session. Hydra's `ory_hydra_session_dev` cookie survived too, but it did not let anyone in on its own: the next OIDC login reached Kratos, which had no session and showed the form.
- **Section 7, offboarding.** Disabling Ravi in Kratos, revoking his Kratos sessions and his Hydra consent and login sessions locked the gateway tool immediately (`303` to login). Grafana kept serving him on its own session until its access token expired: 25 seconds later, Grafana's refresh against Hydra failed and Grafana signed him out. With Hydra's default one-hour access tokens, the window is up to an hour.

The second run produced identical output: the cookie names are derived from fixed configuration, and no random values are printed.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Kratos or Hydra down | No new logins; gateway tools fail; OIDC tools work until their sessions or tokens expire | Gateway returns `503`; break-glass local admins for the tools you need during the outage (decision 5) | Gateway failing open; `extAuth.failOpen: true` ([[08 - API Gateway Authorization]]) |
| GitHub down or GitHub account lost | Nobody can log in, or one person cannot | A second login method for admins (a passkey on the Kratos identity), recovery runbook | Re-enabling self-registration in a hurry |
| Tool reachable around the gateway (shapes B and C) | Nothing visible; anyone can claim any identity (section 5) | NetworkPolicy so that only the gateway reaches the tool; tools bound to cluster-internal addresses | Relying on "nobody knows the port" |
| Role mapping too permissive | Everyone becomes Editor or Admin | `role_attribute_strict = true`; explicit mapping per group; test with a user in no group (section 4) | Grafana's default `auto_assign_org_role` for unmapped users |
| Groups changed but tools still show old roles | A demoted admin keeps admin rights | Short tool sessions; refresh tokens; force re-login after group removal | Waiting for the user to log out |
| Platform logout leaves tool sessions (section 6) | User thinks they are logged out everywhere | Decision 4B for tools that support back-channel logout; short tool sessions; clear messaging | Promising "log out everywhere" |
| Offboarding misses a switch | Access lingers in one tool or for one token lifetime (section 7) | One runbook: Kratos identity and sessions, Hydra consent and login sessions, groups, tool-local accounts, PATs ([[11 - CLI and Automation Access]]) | Disabling only the GitHub link |
| Kratos re-prompts on the first OIDC tool (section 3) | An extra login hop | Expected; open an OIDC tool (or the platform portal as an OIDC client) first, or accept the hop | Patching Kratos to skip re-authentication |
| Kratos cookie on a parent domain shared with untrusted apps | Session theft or cookie tossing | Tools and identity on a dedicated subdomain tree; no user content there ([[02 - Threat Model - Session Cookies]]) | Hosting a public site under the same cookie domain |

## Implementation checklist

- [ ] Inventory every tool: shape A, B or C; its own session lifetime; whether it supports refresh tokens and back-channel logout; its break-glass path.
- [ ] Decision 1 made: registration disabled with pre-provisioned GitHub links, group-gated self-registration, or an organisation-membership webhook.
- [ ] Decision 2 made: source of groups; consent UI puts `groups` (and `email`) into the ID token; tools map groups with strict defaults.
- [ ] One Hydra client per OIDC tool: confidential, `authorization_code` and `refresh_token`, exact redirect URI, minimal scopes; PKCE and ID token validation turned on in the tool (Grafana: `use_pkce`, `validate_id_token`, `jwk_set_url`).
- [ ] Consent UI rejects identities outside the platform group; first-party tools skip the consent screen deliberately, third-party clients never do.
- [ ] Gateway strips client-supplied identity headers, calls `whoami`, distinguishes `401`, `403` and outage, fails closed, and sets headers only after a successful check.
- [ ] NetworkPolicy so that shape B and C tools accept traffic only from the gateway.
- [ ] Kratos and Hydra admin APIs reachable only from the identity zone and admin tooling.
- [ ] Logout behaviour per tool written down (decision 4); offboarding runbook covering every switch, tested.
- [ ] Break-glass accounts decided per tool (decision 5), stored sealed, use alerted.
- [ ] HTTPS everywhere with HSTS before Kratos goes live ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| A user in no group gets in nowhere | Log in as such a user to every tool | Section 4 |
| Tools unreachable around the gateway | From another pod or host, call each shape B and C tool's port with a forged identity header | Section 5 |
| Gateway strips client identity headers | Send `X-Auth-User` without a session | Section 5 |
| Tools validate ID tokens and use PKCE | Read each tool's OIDC settings | Grafana defaults both to off |
| Role mapping strict | Remove a user's groups, log in again | Unmapped users must not get a default role |
| Offboarding takes effect within a known window | Run the runbook, then try every tool at once and after one access-token lifetime | Section 7 |
| Logout behaviour matches what users are told | Log out of the platform, then open each tool | Section 6 |
| No unauthenticated admin API on the edge | `curl` Kratos and Hydra admin paths through the public hostname | Both admin APIs are unauthenticated |
| Registration policy enforced | Sign in with a GitHub account that has no identity (option A) or no group (option B) | Decision 1 |
| Break-glass logins alerted | Log in with a local admin and check the alert | Silent bypass of SSO |

## In the homelab

This pattern is the generic shape of the capstone. What the homelab has today, read from the lab repository on 2026-11-29 and not changed: Grafana from the community chart 14.6.1 with an admin password from a secret, `allow_sign_up: false` and the root URL `https://grafana.lab.sanskararora.in`; Airflow 3.2.2 from chart 1.22.0, public through the Cloudflare tunnel; vmui and the VictoriaLogs UI with no login; Envoy Gateway v1.9.1 as the gateway. Which shape each tool uses, whether Grafana keeps a break-glass admin, which gateway option applies to vmui, how people are allowed in through GitHub, and how logout is explained are decisions for [[02 - Capstone Architecture Options and Trust Boundaries]], [[08 - Login Wall for vmui and VictoriaLogs]] and [[09 - Grafana and Airflow via OIDC]]. Nothing was deployed or changed in the homelab.

## When to use this pattern

| Situation | Use |
|---|---|
| A team's self-hosted tools, people signing in with GitHub or a company IdP | This pattern |
| One application of your own | [[01 - Single Web App with Kratos Only]] |
| Customers bring their own identity providers | [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] |
| An enterprise IdP stays the source of truth | Federate it into Kratos as the upstream instead of GitHub ([[05 - Enterprise SSO with SAML and OIDC]]) |
| CLIs and CI (continuous integration) calling the tools' APIs | Add [[11 - CLI and Automation Access]] |

## Key takeaways

- Three shapes cover most tools: OIDC client (Hydra), forward-auth gateway (Kratos `whoami`), and trusted header (gateway plus a tool that believes it). Pick per tool.
- One platform policy ("who may use tools at all") is enforced at two points: consent for OIDC tools, the gateway for the rest. Per-tool roles come from a groups claim each tool maps strictly.
- A login creates up to three sessions: Kratos, Hydra and the tool's own. SSO into gateway tools needs the first, into OIDC tools the second, and Kratos forces re-authentication for the first OIDC tool when only a Kratos session exists.
- The gateway protects a tool only if nothing else can reach it; a tool that trusts headers believes whoever connects.
- Platform logout ends the Kratos session, not tool sessions; offboarding must revoke Kratos and Hydra state and then waits one access-token lifetime for tools that refresh.
- GitHub authenticates anyone; registration settings, groups or a membership webhook decide who is a platform user.

## Common misconceptions

- **"Logging in with GitHub restricts access to our team."** GitHub authenticates every GitHub user; decision 1 restricts.
- **"SSO means one session."** Section 1 ended with three, and each ends differently.
- **"A Kratos session is enough for every tool."** Not for OIDC tools: Hydra needs its own login session, and Kratos re-authenticates when Hydra has none (section 3).
- **"The gateway secures the tool."** Only together with network policy (section 5).
- **"Logging out of the platform logs out of Grafana."** Section 6: Grafana kept its session.
- **"Disabling the user in the identity provider is instant everywhere."** Gateway tools, yes; OIDC tools after their next refresh (section 7), or at their session expiry if they do not refresh.

## Self-check questions

1. Which integration shape would you use for Grafana, for a metrics UI with no login, and for an internal app that can read a user header? What extra control does the third need?
2. Why did Asha have to log in twice in section 3 but not for the third tool?
3. Where is the "only `platform-users`" policy enforced, and why does Grafana not need to know about it?
4. What did section 5 prove about the gateway, and what fixes it?
5. After Kratos logout in section 6, why could nobody get into the workflow tool with just the surviving Hydra cookie?
6. Why did Grafana lose Ravi's session only 25 seconds after offboarding, and what would the window be with Hydra's default access-token lifetime?

> [!success]- Answers
> 1. Grafana: OIDC client (shape A). Metrics UI: forward-auth gateway (shape B). The header-reading app: trusted header (shape C), which additionally needs network policy (and, where supported, a source allow-list like Grafana's `whitelist`) so that only the gateway can reach it.
> 2. The gateway login created a Kratos session but no Hydra login session. For Grafana, Hydra's login request had `skip: false`, so Kratos set `refresh=true` and showed the form. That login created a Hydra session, so the third tool's request had `skip: true` and Kratos accepted it from the existing Kratos session.
> 3. At consent (the consent UI rejects identities without the group, so Hydra never issues them tokens for any tool) and at the gateway (it answers `403`). Grafana only sees users who passed consent, and maps their groups to roles.
> 4. The gateway strips forged headers, but the tool believes any request that reaches it, so a direct connection bypasses everything. NetworkPolicy (or binding the tool to an address only the gateway can reach) fixes it.
> 5. Hydra's skip still sends the browser through the login UI to Kratos; with no Kratos session, Kratos showed the login form. The Hydra session alone does not authenticate anyone.
> 6. Grafana refreshes its tokens when the access token expires (`use_refresh_token`); Hydra had revoked the grant, so the refresh failed and Grafana ended the session. The demo's access tokens lived 20 seconds; with Hydra's default of one hour, the window is up to an hour.

## Exercises

1. Turn the platform's own landing page into an OIDC client of Hydra and send people there first. Rerun section 3 and confirm that the double login disappears.
2. Replace the demo gateway with an Envoy `ext_authz` configuration as in [[08 - API Gateway Authorization]], keeping the header stripping and the group check.
3. Implement decision 4B: send Grafana's `signout_redirect_url` to Hydra's end-session endpoint and make the logout UI end the Kratos session. Record which sessions end now.
4. Move the groups from `metadata_public` to Keto and have both the consent UI and the gateway ask Keto.
5. Write the offboarding runbook as a script and measure, for each tool, how long access lingers.

## What changed in your mental model?

Before: SSO means putting an identity provider in front of every tool, and after that one login and one logout cover everything. After: a platform has tools of three shapes, each integrated differently; one policy decides who is a platform user and is enforced where each shape can enforce it; and a login creates several sessions with different lifetimes, so SSO, logout and offboarding each have their own reach. The network matters as much as the identity stack: a gateway protects only what cannot be reached around it.

## Can you explain this to a teammate?

A teammate says: "We'll put Grafana, Airflow and the metrics UI behind GitHub login, and when someone leaves we remove them from the GitHub org." Using the integration shapes, decision 1 and sections 5 to 7 of the run, explain in two minutes what that leaves open and what the platform must do instead.

## Red-team this design

> The platform uses Kratos with GitHub sign-in and self-registration enabled. Grafana uses generic OAuth with default settings and `auto_assign_org_role = Editor`. The metrics UI trusts `X-Auth-User` from the gateway and listens on a NodePort "for debugging". The gateway passes all request headers through to the tools. Groups live in a Kratos trait called `groups`. Logout is a link to Kratos's logout. Offboarding removes the person from the GitHub organisation.

What can go wrong?

> [!success]- Discussion
> - **Self-registration with no group gate:** any GitHub user gets an identity and, through Grafana's default role, Editor access.
> - **Grafana defaults:** no PKCE, no ID token signature validation, and unmapped users become Editors.
> - **NodePort plus trusted header:** anyone on the network sends `X-Auth-User: admin` to the NodePort (section 5).
> - **Gateway passes all headers:** a client-supplied `X-Auth-User` reaches the tool even through the gateway.
> - **Groups in a trait:** users edit their own traits through the settings flow and add themselves to `platform-admins`.
> - **Logout through Kratos only:** Grafana sessions survive (section 6).
> - **Offboarding by GitHub org removal:** the Kratos identity, its sessions, Hydra grants and tool sessions all remain; GitHub org membership is not even consulted after registration unless a webhook checks it.

## Common interview and system-design question

*"Design SSO for a company's self-hosted tools: Grafana, Airflow, a metrics UI with no auth, and internal APIs, with GitHub as the login."* A strong answer separates identity (Kratos with GitHub federation), the OIDC provider for tools (Hydra), and edge enforcement for tools without login (forward-auth calling the session service). It states the access policy (who is a platform user) and enforces it at consent and at the gateway, carries groups in a claim that each tool maps strictly, and keeps tools that trust headers reachable only through the gateway. It explains the session model (identity session, OIDC provider session, per-tool sessions), what logout and offboarding each reach and how long access lingers, keeps break-glass accounts sealed, and secures the admin APIs. Strong candidates mention PKCE and ID token validation in each tool, the re-authentication quirk when the OIDC provider has no session, and GitHub authenticating everyone.

## What to build next

Start the hands-on labs with [[Lab 00 - Environment Setup]]. [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] and [[Lab 12 - Federating GitHub and Keycloak via OIDC]] build the identity half of this pattern, and [[Lab 11 - Protecting an API with Oathkeeper]] the gateway half. The capstone then applies it to a real homelab, starting with [[01 - Capstone Requirements and Inventory]].

**Next:** [[Lab 00 - Environment Setup]]
