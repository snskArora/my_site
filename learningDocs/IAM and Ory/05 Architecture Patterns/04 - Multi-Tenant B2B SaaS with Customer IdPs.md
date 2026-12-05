#iam-ory #patterns #kratos

# Multi-tenant B2B SaaS with customer IdPs

> [!abstract] What you will learn
> - The architecture of a business-to-business (B2B) software-as-a-service (SaaS) product on open-source Ory, where each customer (tenant) signs in with its own identity provider (IdP) through Ory Polis and Kratos, and leavers are removed through SCIM.
> - Its actors and eight trust boundaries, including the two that have no network line: tenant to tenant, and a customer's IdP to the people it is allowed to speak for.
> - The exact request flows: home-realm discovery, login through a per-tenant connection, the tenant check on every request, tenant onboarding, and deprovisioning from the customer's directory.
> - Where each decision lives: which IdP to use (the app), who the person is (the customer's IdP), whether the IdP may vouch for that address (the Kratos mapper), which tenant the identity belongs to (the connection), and what the person may do (the app and Keto).
> - What each store holds and who may write it, and why the tenant must never live in a field the user or another tenant's IdP can set.
> - A captured run with Keycloak 26.8.2 as two customers' SAML IdPs, Polis 26.2.0 and Kratos v26.2.0: a malicious customer administrator is stopped by the per-connection mapper, and a SCIM deactivation ends a live session and blocks the next login.
> - Implementation and security review checklists, and the parts that Kratos organizations (Ory Network and Ory Enterprise License only) would change.

## The problem

PrintShop sells one product to many companies. Acme (`acme.example.com`) and Globex (`globex.example.net`) each insist that their employees sign in with the company IdP, that nobody from another company can see their data, and that a person they remove from their directory loses access the same day. That is three requirements, and each lands on a different component:

1. **Routing.** When Asha opens the login page, the app must send her to Acme's IdP and nobody else's. This is home-realm discovery (HRD), deciding which IdP is the user's "home" ([[07 - Social, Enterprise and B2B SSO]]).
2. **Tenant binding.** When an assertion comes back, the system must decide which tenant the resulting identity belongs to, and that decision must not depend on anything the user or another customer can choose.
3. **Lifecycle.** Single sign-on (SSO) controls new logins only. Removing a leaver needs a signal from the customer's directory, usually SCIM (System for Cross-domain Identity Management, RFC 7643 and RFC 7644), and code that turns that signal into ended sessions ([[01 - Joiner, Mover, Leaver]]).

Open-source Kratos has no tenant concept: organizations, per-customer SAML and OIDC connections and SCIM are Ory Network and Ory Enterprise License (OEL) features ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]). Open-source Kratos also does not accept SAML from browsers. The open-source route is Ory Polis: it turns each customer's SAML (Security Assertion Markup Language) or OIDC (OpenID Connect) IdP into an OAuth 2.0 and OpenID Connect provider that Kratos uses as a `generic` provider, and it runs a SCIM server per customer that calls your webhook ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[02 - Polis Directory Sync]]). This pattern assembles those pieces and adds the parts nobody ships for you: discovery, the per-connection trust rule, the tenant check and the leaver handler.

The SAML leg itself, and how to configure enterprise connections well, is the subject of the next pattern, [[05 - Enterprise SSO with SAML and OIDC]]. This one is about tenants.

## Architecture

```mermaid
flowchart LR
    subgraph Dev["Employees' browsers (untrusted)"]
        B["Asha (Acme), Gita (Globex), Mallory"]
    end
    subgraph Cust["Customers (trusted only for their own people)"]
        AI["Acme IdP: SAML"]
        GI["Globex IdP: SAML or OIDC"]
        AD["Acme directory: SCIM client"]
    end
    subgraph AppZ["Application zone"]
        APP["App app.example.com: HRD, tenant check, authorization, webhook"]
        ADB[("App DB: tenants, verified domains, memberships, data with tenant_id")]
        KT["Keto: tenant-guarded permissions (optional)"]
    end
    subgraph IdZ["Identity zone"]
        KP["Kratos public auth.example.com"]
        KA["Kratos admin, internal only"]
        PO["Polis sso.example.com: one SSO connection and one directory per tenant"]
        PA["Polis admin API, internal only"]
    end
    B -->|"1 identifier-first login, then every request"| APP
    B -->|"2 login flow, provider = tenant's connection"| KP
    B <-->|"3 OAuth to Polis, SAML to the IdP"| PO
    B <-->|"IdP login"| AI
    KP -->|"4 code for tokens (back channel)"| PO
    APP -->|"5 whoami"| KP
    AD -->|"6 SCIM with per-tenant bearer token"| PO
    PO -->|"7 signed webhook"| APP
    APP -->|"8 deactivate identity, delete sessions"| KA
    APP -.->|"onboarding: connections, directories"| PA
    APP --> ADB
    APP --> KT
```

One Kratos, one Polis and one app serve every tenant. Each tenant gets its own Polis SSO connection, its own Kratos provider entry pointing at that connection, its own Jsonnet mapper, and optionally its own Polis directory. The browser carries every login message, as in any redirect-based federation. The SCIM path is server to server.

### Three choices to make first

| Choice | Options | Pros | Cons |
|---|---|---|---|
| How the tenant is discovered | A. Identifier-first: the user types an email, the domain picks the tenant. B. Tenant URL: `acme.app.example.com` or `/login/acme`. C. A tenant picker | A works from one login page and is what users expect; B needs no typing and works for users whose address is outside the domain; C is simple | A needs verified domains and leaks which domains have SSO; B needs per-tenant hostnames or paths and care with cookies ([[11 - Threat Model - Multi-Tenant SaaS]], T13); C shows every customer's name |
| How identities map to tenants | A. One Kratos identity per (connection, subject): `acme:asha@…` and `globex:asha@…` are different identities. B. One identity per person, with memberships in several tenants | A makes the tenant a property of the identity, set by the connection; no cross-tenant session exists; matches Kratos's `<provider>:<subject>` identifiers | A gives a consultant who works for two customers two accounts. B fits that case but needs an "active tenant" in server state and a membership check that is never skipped |
| Where tenant data lives | Pool (shared tables with `tenant_id`), silo (a database per tenant), or a mix | Pool is cheapest and simplest to operate | Pool relies on every query carrying the tenant; silo costs more but makes the database boundary physical ([[11 - Threat Model - Multi-Tenant SaaS]], C1) |

The verification below uses A for discovery (with B available), A for identity mapping and leaves storage to the app. Pool, silo and bridge are common industry terms, not a standard.

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Asha (Acme), Gita (Globex) | Customer employees | Nothing by default | The tenant hint they type or click |
| Ravi | Acme's IT administrator: runs Acme's IdP and SCIM client | Acme's own users | Any address outside Acme's verified domains |
| Mallory | Globex's IdP administrator, or any user | Nothing | Everything she controls: her IdP's assertions, her form fields |
| Browser | Carries every login message | Cookie attributes | Anything Mallory can edit, including the hidden `provider` field |
| Customer IdP | Authenticates its employees | Who they are, for its own verified domains | Speaking for another tenant's people ([[08 - Threat Model - Enterprise SAML Federation]], T5) |
| Polis | SAML service provider (SP) and SCIM server for every tenant | Validating assertions and SCIM tokens per connection | Tenant binding inside your app; it knows tenant and product, your app knows memberships |
| Kratos | Identities and sessions for everyone | Session validity; `metadata_public` is not user-writable | Tenants: it has none in open source |
| App | Discovery, tenant check, authorization, leaver handling | All tenant decisions | |
| PrintShop operators | Onboard tenants through the Polis and Kratos admin APIs | Their reviewed automation | Ad-hoc connection changes ([[12 - Threat Model - Privileged and Admin Users]]) |

Eight boundaries ([[11 - Trust Boundaries and Threat Modeling Basics]]):

1. **Browser to app.** The tenant in a URL, a header or a typed address is a hint, never a fact.
2. **Browser to Kratos and Polis.** The provider a login uses is whatever the browser posts; the run below shows Mallory changing it.
3. **Customer IdP to Polis.** Polis trusts the certificate in the connection's metadata. Everything that key signs becomes a login for that tenant.
4. **Polis to Kratos.** Kratos trusts Polis's ID token signature, issuer and audience, per provider entry.
5. **Kratos to the app, through the mapper.** Upstream claims become identity data here. This is where "this IdP may only vouch for these domains" must be enforced.
6. **Customer directory to Polis to the app.** A per-tenant SCIM bearer token, then a webhook signed with HMAC (a keyed hash). The app must not let one tenant's directory touch another tenant's identities.
7. **App to the admin APIs.** Kratos's admin API has no authentication; Polis's admin API has a static key. Both are internal only ([[10 - Admin APIs and Identity Management]]).
8. **Tenant to tenant.** Not a line on the diagram: it runs through every query, every mapper, every Keto rule and every webhook handler ([[11 - Threat Model - Multi-Tenant SaaS]], B4).

## Request flow

### Login with home-realm discovery

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as App
    participant K as Kratos
    participant P as Polis
    participant I as Acme IdP
    B->>A: GET /login?email=asha@acme.example.com
    Note over A: domain acme.example.com is verified for tenant acme
    A-->>B: 303 to Kratos login flow, return_to /t/acme/docs (cookie hrd=acme)
    B->>K: GET /self-service/login/browser
    K-->>B: 303 to app /login?flow=ID plus CSRF cookie
    B->>A: GET /login?flow=ID
    A->>K: GET flow (forwarding cookies)
    A-->>B: form: csrf_token, provider=acme, upstream_parameters.login_hint
    B->>K: POST /self-service/login?flow=ID
    K-->>B: 303 to Polis authorize (connection acme, PKCE, login_hint)
    B->>P: GET /api/oauth/authorize
    P-->>B: SAMLRequest to Acme IdP
    B->>I: authenticate
    I-->>B: signed SAMLResponse (auto-post)
    B->>P: POST /api/oauth/saml
    P-->>B: 302 to Kratos callback with code
    B->>K: GET /self-service/methods/oidc/callback/acme
    K->>P: POST /api/oauth/token
    Note over K: acme mapper: domain must be acme.example.com, metadata_public.tenant = acme
    K-->>B: 303 to /t/acme/docs plus session cookie
```

Two facts carry the security of this flow. First, discovery only chooses where to send the browser; Mallory can post any provider she likes, so discovery is not a control. Second, the identity's tenant is written by the mapper of the connection the assertion arrived on, as a constant, into `metadata_public`, which the user cannot change through self-service ([[02 - Identity Schemas and Traits]]). The mapper is also where the domain rule lives:

```jsonnet
// Mapper for the acme connection: tenant from the connection, and the IdP may only vouch for its verified domains.
local claims = std.extVar('claims');
local tenant = 'acme';
local verified = { 'acme.example.com': true };
local email = std.asciiLower(claims.email);
local domain = std.split(email, '@')[1];
local raw = std.get(claims, 'raw_claims', {});
if !std.objectHas(verified, domain) then
  error 'connection ' + tenant + ' may not assert ' + email + ': domain outside its verified domains'
else {
  identity: {
    traits: { email: email, name: std.get(raw, 'firstName', '') + ' ' + std.get(raw, 'lastName', '') },
    verified_addresses: [{ via: 'email', value: email }],
    metadata_public: { tenant: tenant },
  },
}
```

Kratos passes the typed address on as `login_hint` because the form posted `upstream_parameters.login_hint`; Kratos forwards only `login_hint`, `hd`, `prompt`, `auth_type` and `acr_values` (`UpstreamParameters` in `selfservice/strategy/oidc/provider.go`). Whether the customer's IdP sees the hint depends on Polis and the IdP; the run shows only that Kratos sent it to Polis.

### Every request

The app's middleware for `/t/{tenant}/…`:

1. No session cookie: redirect to the login page.
2. `whoami` at Kratos with the browser's cookies; `401` means log in again, an outage means `503` ([[01 - Single Web App with Kratos Only]]).
3. Read the tenant from `identity.metadata_public.tenant`. If it differs from the tenant in the URL, answer `403`. Never read it from traits (users edit traits, verified in [[11 - Threat Model - Multi-Tenant SaaS]] section 1), from the email domain, or from the URL alone.
4. Scope every query, cache key and Keto check to that tenant ([[06 - Keto Modeling Cookbook]] has the tenant-guarded model).

### Onboarding a tenant

1. Acme proves it controls `acme.example.com` (a DNS TXT record you issue), and you record the domain against tenant `acme` ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]).
2. Your onboarding automation creates a Polis SSO connection (`POST /api/v1/sso`, tenant, product, Acme's metadata, the exact Kratos callback as the only redirect URL) and, if Acme wants provisioning, a Polis directory (`POST /api/v1/dsync`) whose SCIM endpoint and token go to Acme's IT team over a secure channel.
3. It adds a Kratos provider entry `acme` with the connection's client ID and secret and Acme's mapper, then reloads Kratos. Kratos's provider list is static configuration: this step is per tenant, and it is what Kratos organizations automate on Ory Network and OEL.
4. A test user from Acme signs in; a negative test confirms that a Globex user cannot.

### Deprovisioning

```mermaid
sequenceDiagram
    participant D as Acme directory
    participant P as Polis
    participant A as App webhook
    participant K as Kratos admin
    D->>P: PATCH /Users/{id} active=false (Bearer SCIM token)
    P->>A: POST user.updated (Ory-Polis-Signature)
    A->>A: verify HMAC, age, duplicate
    A->>K: GET /admin/identities?credentials_identifier=acme:asha@acme.example.com
    A->>K: PATCH /admin/identities/{id} state=inactive
    A->>K: DELETE /admin/identities/{id}/sessions
    A-->>P: 200
    P-->>D: 200
```

The join key between SCIM and SSO is an agreement, not a protocol feature. Here the SAML NameID equals the SCIM `userName`, so the Kratos OIDC identifier is `<provider>:<NameID>`, and Kratos's `credentials_identifier` filter matches OIDC identifiers exactly (`ListIdentities` in `persistence/sql/identity/persister_identity.go`). The provider comes from the directory's tenant, never from the address in the event.

## Where each decision lives

| Decision | Lives in | Mechanism | Notes |
|---|---|---|---|
| Which IdP to try (discovery) | App | Verified domain table, tenant URL | A routing convenience; not a control |
| Who the person is (authentication) | Customer IdP | SAML assertion, validated by Polis | PrintShop cannot see or enforce Acme's MFA (multi-factor authentication) policy ([[08 - Threat Model - Enterprise SAML Federation]], R3) |
| Is the assertion genuine and for us | Polis | Signature, audience, time window, `InResponseTo`, per connection | Polis 26.2.0 has replay and audience-prefix weaknesses; see [[08 - Threat Model - Enterprise SAML Federation]] |
| May this IdP vouch for this address | **Kratos mapper** of that connection | Verified-domain check; `error` aborts the login | Without it, Globex's IdP can assert Acme addresses |
| Which tenant the identity belongs to | **The connection** | Mapper writes a constant into `metadata_public` | Users cannot write metadata; traits are user data |
| Is the session valid | Kratos | `whoami`, identity `state` | An inactive identity has no valid session (`Session.IsActive` in `session/session.go`) |
| May this request touch this tenant | **App** | Session tenant equals URL tenant, on every request | One forgotten check is a cross-tenant breach |
| May this person do this to this object | App or Keto | Tenant-guarded rules ([[07 - Fine-Grained Permissions with Keto]]) | Opaque object IDs ([[11 - Threat Model - Multi-Tenant SaaS]], T5) |
| Has this person left | Customer directory, via Polis | SCIM `active=false` or `DELETE` | Most IdPs deactivate rather than delete ([[02 - Polis Directory Sync]]) |
| End their access | **App webhook**, executed by Kratos | Identity `inactive`, sessions deleted; also Hydra tokens and API keys if they exist | [[06 - Offboarding Done Completely]] |

> [!info] Standard versus implementation
> SAML (OASIS), OIDC (OpenID Foundation) and SCIM (RFC 7643, RFC 7644) are standards. Tenants, connections, directories and webhook signatures are Polis's design; HRD, domain claiming and the tenant check are product behaviour with no standard behind them. NIST SP 800-63C-4 gives the principle: a relying party's (RP's) allowlist entry identifies one IdP, and "An allowlist entry for an IdP SHALL NOT use a wildcard domain identifier" ([§4.6.2.1](https://pages.nist.gov/800-63-4/sp800-63c.html#rp-allowlists-of-idps)).

## Storage

| Store | Contents | Who may write it | Value to an attacker |
|---|---|---|---|
| App database | Tenants, verified domains, memberships, business data with `tenant_id` | The app; tenant admins through a narrow admin plane | A wrong row in the domain table routes a tenant's people to another IdP |
| Kratos | One identity per (connection, subject), `metadata_public.tenant`, sessions, the initial upstream tokens in the OIDC credential (encrypted with `secrets.cipher`) | Kratos; the app through the admin API | Sessions and identities of every tenant |
| Polis database | Connections (IdP metadata and certificates, redirect URLs, client secrets), directories (SCIM tokens, webhook secrets), a copy of every provisioned user and group, codes, SSO traces | Polis; operators through the admin API | Changing a connection changes which IdP speaks for a tenant |
| Keto | Relationships with a `tenant` relation | One relationship service ([[11 - Threat Model - Multi-Tenant SaaS]], C6) | Whoever writes `Tenant:acme#members` decides membership |
| Secrets | Polis OIDC signing key, `JACKSON_API_KEYS`, `CLIENT_SECRET_VERIFIER`, `DB_ENCRYPTION_KEY`, webhook secrets, Kratos secrets | Secret store | Polis's signing key mints ID tokens Kratos accepts for every tenant |

Kratos stores no tenant other than what the mapper wrote. If you choose identity mapping B (one identity, many tenants), the membership table in the app becomes the source of truth, and `metadata_public` holds at most a default.

## Verifying the pattern

The verification runs the whole pattern: Keycloak 26.8.2 plays Acme's and Globex's SAML IdPs (one realm each); Polis 26.2.0 has one SSO connection per tenant and a directory for Acme, with the hardened settings from the SAML threat model (a fresh `urn:uuid:` audience, `OPENID_REDIRECT_EXACT_MATCH=true`, a random `CLIENT_SECRET_VERIFIER`, `SSO_TRACES_REDACT=true`); Kratos v26.2.0 has providers `acme` and `globex` with the mappers above; and a Go app (standard library) does discovery, the tenant check and the webhook. A Python standard-library driver plays the browsers (the scripted browser from [[01 - Ory Polis - Enterprise SSO as OAuth]]) and Acme's SCIM client, and sits between Polis and the webhook to keep a copy of each event. Lines starting with `[app]` are the app's log. Files: `demos/05-patterns/04-b2b-saas/` (`run.sh`, `setup.py`, `drive.py`, `app/main.go`, `acme.jsonnet`, `globex.jsonnet`, `kratos.yml`, `identity.schema.json`).

```bash
cd "demos/05-patterns/04-b2b-saas"
./run.sh   # Docker or Podman (export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock); ORY_BIN=/dir/with/kratos
```

> [!warning] Toy code
> The app keeps memberships in memory, runs over plain HTTP on 127.0.0.1, uses Kratos `--dev`, and its error page logs Kratos's error JSON. Mallory's attack runs only against these local servers.

Captured on 2026-11-29 with Polis 26.2.0, Keycloak 26.8.2, Kratos v26.2.0 built from the tag, Go 1.27.4, Python 3.13, containers under Podman 5.4.2:

```text
run on 2026-11-29: Polis 26.2.0, Keycloak 26.8.2, Kratos master (built from the v26.2.0 tag), go1.27.4
== 0. Setup (SAML_AUDIENCE is a fresh urn:uuid; OPENID_REDIRECT_EXACT_MATCH, CLIENT_SECRET_VERIFIER, SSO_TRACES_REDACT set)
  Keycloak realm acme -> 201, SAML client for Polis -> 201
  Keycloak realm globex -> 201, SAML client for Polis -> 201
  Keycloak realm acme: user asha <asha@acme.example.com> -> 201
  Keycloak realm globex: user gita <gita@globex.example.net> -> 201
  Keycloak realm globex: user mallory <ravi@acme.example.com> -> 201
  Polis SSO connection: tenant=acme.example.com product=app redirect=<kratos>/self-service/methods/oidc/callback/acme
  Polis SSO connection: tenant=globex.example.net product=app redirect=<kratos>/self-service/methods/oidc/callback/globex
  Polis directory: tenant=acme.example.com type=generic-scim-v2 webhook=http://127.0.0.1:23306/polis-events

== 1. Asha types asha@acme.example.com on the app's identifier-first login page
      [app] HRD: asha@acme.example.com -> tenant acme, Kratos provider "acme"
    GET  app    /login?email                                               -> 303
    GET  kratos /self-service/login/browser?return_to                      -> 303
    GET  app    /login?flow                                                -> 200
    POST kratos /self-service/login?flow                                   -> 303
      (Kratos -> Polis: client_id=<f364ba98...> login_hint=asha@acme.example.com code_challenge_method=S256)
    GET  polis  /api/oauth/authorize?client_id&code_challenge&code_challen... -> 302
    GET  idp    /acme/protocol/saml?RelayState&SAMLRequest                 -> 200
      (asha types the password at the IdP)
    POST idp    /acme/login-actions/authenticate?session_code&execution&client_id&tab_... -> 200
    POST polis  /api/oauth/saml                                            -> 302
    GET  kratos /self-service/methods/oidc/callback/acme?code&state        -> 303
      [app] first request by d033dc17 in tenant acme: membership recorded from the SSO connection
      [app] GET /t/acme/docs: asha@acme.example.com, tenant acme (session 3290f089...)
    GET  app    /t/acme/docs                                               -> 200
  final: 200 documents of tenant acme for asha@acme.example.com
  Kratos: identity d033dc17... oidc=['acme:asha@acme.example.com'] metadata_public={'tenant': 'acme'} verified=[('asha@acme.example.com', True)]
      [app] GET /t/acme/docs: asha@acme.example.com, tenant acme (session 3290f089...)
    GET  app    /t/acme/docs                                                     -> 200 documents of tenant acme for asha@acme.example.com
      [app] GET /t/globex/docs: asha@acme.example.com belongs to tenant "acme", not "globex" -> 403
    GET  app    /t/globex/docs                                                   -> 403 not a member of this tenant

== 2. Gita types gita@globex.example.net
      [app] HRD: gita@globex.example.net -> tenant globex, Kratos provider "globex"
    GET  app    /login?email                                               -> 303
    GET  kratos /self-service/login/browser?return_to                      -> 303
    GET  app    /login?flow                                                -> 200
    POST kratos /self-service/login?flow                                   -> 303
      (Kratos -> Polis: client_id=<7ea6bf0f...> login_hint=gita@globex.example.net code_challenge_method=S256)
    GET  polis  /api/oauth/authorize?client_id&code_challenge&code_challen... -> 302
    GET  idp    /globex/protocol/saml?RelayState&SAMLRequest               -> 200
      (gita types the password at the IdP)
    POST idp    /globex/login-actions/authenticate?session_code&execution&client_id&tab_... -> 200
    POST polis  /api/oauth/saml                                            -> 302
    GET  kratos /self-service/methods/oidc/callback/globex?code&state      -> 303
      [app] first request by a8d2a3d6 in tenant globex: membership recorded from the SSO connection
      [app] GET /t/globex/docs: gita@globex.example.net, tenant globex (session a543df63...)
    GET  app    /t/globex/docs                                             -> 200
  final: 200 documents of tenant globex for gita@globex.example.net
  Kratos: identity a8d2a3d6... oidc=['globex:gita@globex.example.net'] metadata_public={'tenant': 'globex'} verified=[('gita@globex.example.net', True)]
      [app] GET /t/globex/docs: gita@globex.example.net, tenant globex (session a543df63...)
    GET  app    /t/globex/docs                                                   -> 200 documents of tenant globex for gita@globex.example.net
      [app] GET /t/acme/docs: gita@globex.example.net belongs to tenant "globex", not "acme" -> 403
    GET  app    /t/acme/docs                                                     -> 403 not a member of this tenant

== 3. A domain with no SSO connection
      [app] HRD: lee@initech.example -> no SSO connection for "initech.example"; offering password and passkey login
    GET  app    /login?email=lee%40initech.example                               -> 200 <p>No SSO for this domain. Sign in with a password or passkey.</p>

== 4. Mallory administers Globex's IdP; her Globex user's email attribute says ravi@acme.example.com
  a) she types ravi@acme.example.com: discovery sends her to Acme's IdP
      [app] HRD: ravi@acme.example.com -> tenant acme, Kratos provider "acme"
    GET  app    /login?email                                               -> 303
    GET  kratos /self-service/login/browser?return_to                      -> 303
    GET  app    /login?flow                                                -> 200
    POST kratos /self-service/login?flow                                   -> 303
      (Kratos -> Polis: client_id=<f364ba98...> login_hint=ravi@acme.example.com code_challenge_method=S256)
    GET  polis  /api/oauth/authorize?client_id&code_challenge&code_challen... -> 302
    GET  idp    /acme/protocol/saml?RelayState&SAMLRequest                 -> 200
  stopped at: IdP login form of acme (she has no Acme password)
  b) she starts again and swaps the provider to globex, where she can log in
      [app] HRD: ravi@acme.example.com -> tenant acme, Kratos provider "acme"
    GET  app    /login?email                                               -> 303
    GET  kratos /self-service/login/browser?return_to                      -> 303
    GET  app    /login?flow                                                -> 200
      (the browser edits the hidden field: provider=acme -> globex)
    POST kratos /self-service/login?flow                                   -> 303
      (Kratos -> Polis: client_id=<7ea6bf0f...> login_hint=ravi@acme.example.com code_challenge_method=S256)
    GET  polis  /api/oauth/authorize?client_id&code_challenge&code_challen... -> 302
    GET  idp    /globex/protocol/saml?RelayState&SAMLRequest               -> 200
      (mallory types the password at the IdP)
    POST idp    /globex/login-actions/authenticate?session_code&execution&client_id&tab_... -> 200
    POST polis  /api/oauth/saml                                            -> 302
    GET  kratos /self-service/methods/oidc/callback/globex?code&state      -> 303
      [app] Kratos error 500: RUNTIME ERROR: connection globex may not assert ravi@acme.example.com: domain outside its verified domains 
    GET  app    /error?id                                                  -> 400
  final: 400 login error
  Kratos: no session (401)

== 5. Asha leaves Acme: Acme's IdP deactivates her through SCIM (Polis directory sync -> webhook -> app -> Kratos)
      [app] webhook user.created tenant=acme.example.com email=asha@acme.example.com active=true
    POST   polis  /api/scim/v2.0/<directory>/Users                         -> 201 asha@acme.example.com
      [app] webhook user.created tenant=acme.example.com email=ravi@acme.example.com active=true
    POST   polis  /api/scim/v2.0/<directory>/Users                         -> 201 ravi@acme.example.com
      [app] webhook user.updated tenant=acme.example.com email=asha@acme.example.com active=false
      [app]   Kratos identity d033dc17... (acme:asha@acme.example.com): PATCH state=inactive -> 200, DELETE sessions -> 204
    PATCH  polis  /api/scim/v2.0/<directory>/Users/{id}                    -> 200 deactivate asha
      [app] webhook user.updated tenant=acme.example.com email=ravi@acme.example.com active=false
      [app]   no Kratos identity acme:ravi@acme.example.com (never signed in): nothing to revoke
    PATCH  polis  /api/scim/v2.0/<directory>/Users/{id}                    -> 200 deactivate ravi
  Asha's browser, same cookie:
      [app] GET /t/acme/docs: no valid session -> login
    GET  app    /t/acme/docs                                                     -> 303 -> /login
  Kratos: no session (401)
  Asha signs in again; Acme's IdP still has her SSO session (the IdP was not told in this demo):
      [app] HRD: asha@acme.example.com -> tenant acme, Kratos provider "acme"
    GET  app    /login?email                                               -> 303
    GET  kratos /self-service/login/browser?return_to                      -> 303
    GET  app    /login?flow                                                -> 200
    POST kratos /self-service/login?flow                                   -> 303
      (Kratos -> Polis: client_id=<f364ba98...> login_hint=asha@acme.example.com code_challenge_method=S256)
    GET  polis  /api/oauth/authorize?client_id&code_challenge&code_challen... -> 302
    GET  idp    /acme/protocol/saml?RelayState&SAMLRequest                 -> 200
    POST polis  /api/oauth/saml                                            -> 302
    GET  kratos /self-service/methods/oidc/callback/acme?code&state        -> 303
      [app] Kratos error 401: identity is disabled This account was disabled.
    GET  app    /error?id                                                  -> 400
  final: 400 login error
  Kratos: no session (401)

== 6. Webhook delivery: a duplicate and a tampered copy of the deactivation event
      [app] webhook REJECTED: duplicate (already processed)
  duplicate delivery (same signature, inside the 5-minute window) -> HTTP 200
      [app] webhook REJECTED: bad signature
  tampered body (email changed)                                  -> HTTP 401
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Sections 1 and 2, the happy path.** Discovery mapped each address to its tenant, the app offered only that tenant's provider, and Kratos forwarded the typed address to Polis as `login_hint`, with PKCE (Proof Key for Code Exchange, `S256`). Each person ended with an identity whose OIDC identifier carries the connection (`acme:…`, `globex:…`) and whose `metadata_public.tenant` was written by that connection's mapper. The app then let Asha into `/t/acme/docs` and refused `/t/globex/docs` with `403`, although Kratos accepts her session cookie on every path: Kratos says who she is, the app decides which tenant she may enter.
- **Section 3.** A domain without a connection falls back to other login methods. Unknown domains must not error out in a way that tells an attacker which domains have SSO.
- **Section 4, a malicious customer administrator.** Typing an Acme address sent Mallory to Acme's IdP, where she has no account (4a). So she edited the hidden `provider` field and logged in at Globex's IdP, which she controls and where her user's email attribute says `ravi@acme.example.com` (4b). Polis validated Globex's assertion correctly and issued a code; Kratos redeemed it; then the `globex` mapper refused the address and the login ended without a session. Compare section 5 of [[08 - Threat Model - Enterprise SAML Federation]], where the same assertion produced `globex:ravi@acme.example.com` because that run's mapper had no domain rule. Note how Kratos surfaces a mapper `error`: as an error page with code `500`. That is safe but noisy; alert on it as a signal (a customer IdP asserting addresses outside its domains) rather than as an outage.
- **Section 5, the leaver.** Acme's SCIM client created Asha and Ravi, then deactivated both. Each webhook line appears before the SCIM response it belongs to, because Polis calls the webhook synchronously inside the SCIM request ([[02 - Polis Directory Sync]]). For Asha, the app found `acme:asha@acme.example.com`, set the identity `inactive` (`200`) and deleted its sessions (`204`); her next request with the same cookie went to the login page. For Ravi, who had never signed in, there was nothing in Kratos to revoke; a JIT (just-in-time) design simply never creates his identity, and the `inactive` state is what stops a later SSO login.
- **Section 5, the second login.** Acme's IdP still had Asha's SSO session (the demo did not disable her there), so she was not even asked for a password, and Polis produced a valid code. Kratos refused at session activation with "This account was disabled." (`ErrIdentityDisabled`, checked in `ActivateSession` in `session/manager_http.go`). Deprovisioning therefore holds even when the customer's IdP is slow to disable the account.
- **Section 6, delivery hygiene.** A second delivery of the same signed event inside the five-minute freshness window was acknowledged with `200` and ignored, and a copy with the address changed failed the HMAC. Polis enforces neither freshness nor uniqueness; the receiver must.

The second run gave the same verdicts and lines. Kratos identity IDs and session IDs differ between runs; the Polis client IDs were the same in both runs, because Polis derives a SAML connection's client ID as a digest of tenant, product and the IdP's entity ID (`record.clientID = dbutils.keyDigest(dbutils.keyFromParts(tenant, product, idpMetadata.entityID))` in `npm/src/controller/connection/saml.ts`) rather than generating it randomly.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| A tenant's IdP is down or misconfigured | That tenant's people cannot log in; others are unaffected | Status page per tenant; break-glass accounts for the tenant's admins only, with MFA and audit | Letting affected users "log in with email instead", which bypasses the customer's policy |
| Customer rotates its signing certificate without notice | Every login for that tenant fails at Polis | Ask for the next certificate in metadata before switching; monitor expiry ([[05 - Enterprise SSO with SAML and OIDC]]) | Disabling signature checks for the tenant |
| Mapper rejects an address (section 4) | Error page `500` | Alert, contact the customer, check their domain list | Relaxing the domain rule for one tenant without DNS proof |
| User types an address in an unknown domain | Password, passkey or tenant-URL login | Same page and timing whether or not the domain has SSO | Error messages that reveal which companies are customers |
| Webhook down during a SCIM call | The IdP sees success; the app misses the event | Nightly reconciliation against Polis's `GET /api/v1/dsync/users` ([[02 - Polis Directory Sync]]) | Assuming the IdP will retry |
| Leaver's address renamed or reused | A new identity, or a new hire inheriting an old one | Persistent NameID agreed at onboarding; a rename runbook | Email as NameID without a plan ([[05 - Identity Resolution]]) |
| Kratos down | Every tenant down | `503`, fail closed | Serving tenant pages from a cached tenant decision without a session |
| A person needs access to two tenants | Two accounts under mapping A | Accept two identities, or move to mapping B with an explicit active tenant | Letting one tenant's connection grant membership in another |

## Implementation checklist

- [ ] One Polis SSO connection, one Kratos provider entry and one mapper per tenant; the provider ID equals your tenant ID.
- [ ] Each mapper rejects addresses outside that tenant's DNS-verified domains, writes the tenant into `metadata_public` as a constant, and marks addresses verified only within those domains.
- [ ] Discovery uses the verified-domain table (and tenant URLs where useful); the login page offers only the discovered tenant's provider.
- [ ] Middleware on every tenant route compares the session's tenant with the requested tenant and answers `403` on mismatch; all data access is tenant-scoped by the data layer.
- [ ] Tenant and role never in traits; Keto objects use opaque IDs; relationship writes go through one service.
- [ ] Polis hardened: unique `SAML_AUDIENCE`, `OPENID_REDIRECT_EXACT_MATCH=true`, random `CLIENT_SECRET_VERIFIER`, `SSO_TRACES_REDACT=true`, `DB_ENCRYPTION_KEY` set, admin API internal ([[08 - Threat Model - Enterprise SAML Federation]], controls C2, C7 to C9).
- [ ] The join key between SSO and SCIM (persistent NameID equals SCIM `userName`, or an immutable ID in both) agreed per tenant and written down.
- [ ] Webhook verifies the HMAC over raw bytes, rejects old timestamps, ignores duplicates, and maps the directory's tenant to exactly one provider.
- [ ] Deactivation sets the Kratos identity `inactive` and deletes its sessions; also revokes Hydra consents and tokens and any API keys the person created.
- [ ] Nightly reconciliation of Polis's directory copy against Kratos identities per tenant.
- [ ] Onboarding and offboarding of tenants run as reviewed automation, including the Kratos provider entry and the tenant deletion runbook ([[11 - Threat Model - Multi-Tenant SaaS]], C15).

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| A customer IdP cannot speak for another tenant's domain | Rerun section 4 with each tenant's mapper | [[08 - Threat Model - Enterprise SAML Federation]] T5 |
| The tenant comes from the connection | Read every mapper and the middleware; grep for `traits.tenant` and email-domain parsing outside discovery | [[11 - Threat Model - Multi-Tenant SaaS]] T2 to T4 |
| Editing the `provider` field gains nothing | Section 4b | Discovery is not a control |
| Cross-tenant requests fail | A Globex session against every Acme route and object ID expects `403` or `404` | One forgotten check |
| Deprovisioning ends access within minutes | Deactivate a test user via SCIM; replay the old cookie; attempt a new SSO login | Section 5 |
| Webhook rejects tampered, stale and duplicate events | Section 6, plus an old timestamp | Polis does not prevent replays |
| Polis replay and audience weaknesses handled | The residual risks R1 and R2 accepted in writing, or the compensating ACS (assertion consumer service) filter in place | [[08 - Threat Model - Enterprise SAML Federation]] |
| Admin APIs unreachable from outside | `curl` from a workstation and from an app pod | Both can change who signs in to every tenant |
| SCIM tokens are per tenant and rotated | Polis directory list; a token of one tenant against another's directory | [[11 - Threat Model - Multi-Tenant SaaS]] T14 |
| Session cookie is host-only and no tenant content shares its scope | DevTools on a tenant subdomain | [[11 - Threat Model - Multi-Tenant SaaS]] T13 |
| Mapper errors are monitored | Look for `500` errors from the OIDC callback in Kratos logs | Section 4: a rejected assertion is a security signal |

## In the homelab

The homelab has one person and no tenants, so this pattern applies only to the optional capstone chapter [[14 - Extending to Multi-Tenant B2B]]. If you build it, the decisions are yours and are listed there: identity mapping A or B, how tenants are discovered, pool or silo storage, and whether Polis runs behind the Cloudflare tunnel (which would see every SAML response) or on the LAN only.

## When to use this pattern

| Situation | Use |
|---|---|
| B2B product, open-source Ory, customers bring SAML or OIDC IdPs | This pattern |
| A few customers, all with OIDC IdPs | This pattern without Polis for SSO: Kratos `generic` providers per customer with the same mappers ([[07 - Social, Enterprise and B2B SSO]]); Polis still useful for SCIM |
| Many tenants, self-service onboarding through an API | Kratos organizations on Ory Network or OEL, or this pattern with onboarding automation that writes Kratos configuration |
| One company's own staff (workforce SSO) | [[05 - Enterprise SSO with SAML and OIDC]] or [[12 - Self-Hosted Platform SSO]] |
| Consumer product with social login | [[01 - Single Web App with Kratos Only]] plus social providers |
| Fine-grained sharing inside each tenant | This pattern plus [[07 - Fine-Grained Permissions with Keto]] |

## Key takeaways

- Three requirements, three components: discovery in the app, tenant binding in the per-connection mapper, lifecycle in a webhook that drives Kratos's admin API.
- Discovery chooses where to send the browser and nothing more. Mallory can post any provider; the decision that matters happens when the assertion comes back.
- Each connection's mapper must reject addresses outside that tenant's verified domains and must write the tenant as a constant into `metadata_public`. The run showed a malicious customer administrator stopped at exactly that point.
- The app checks the session's tenant against the requested tenant on every request; Kratos accepts the session everywhere.
- SCIM deactivation can end access at once: identity `inactive`, sessions deleted. An inactive identity cannot get a new session even when the customer's IdP still authenticates the person.
- Polis carries tenants and products, verifies SAML and SCIM tokens, and signs webhooks, but it does not prevent webhook replays and has the SAML weaknesses documented in the threat model; the app owns the rest.

## Common misconceptions

- **"Home-realm discovery keeps tenants apart."** It is routing. Section 4 showed a user switching to another tenant's connection with one edited field.
- **"Polis validated the assertion, so the email is trustworthy."** Polis validated that Globex's IdP signed it. Whether Globex may speak for `acme.example.com` is your rule.
- **"Disabling the user at the IdP logs them out of our product."** Only if something tells your product. SCIM plus a webhook did; the IdP's SSO session alone did not.
- **"Kratos is multi-tenant because it has many identities."** Open-source Kratos has no tenant concept; the tenant is a value your mapper wrote and your app checks.
- **"A `500` from the OIDC callback is an outage."** Here it was a mapper refusing an out-of-domain address: a security event.
- **"The webhook signature stops replays."** Only with a freshness check and duplicate detection, both in your receiver.

## Self-check questions

1. Why did Mallory's attempt in section 4a fail, and why is that not the control that protects Acme?
2. Where exactly was Mallory stopped in 4b, and what would have happened without that check?
3. Why is `metadata_public` a safe place for the tenant while traits are not?
4. In section 5, Acme's IdP still authenticated Asha. What stopped her, and in which function?
5. How did the webhook find the right Kratos identity, and which assumption made that possible?
6. Give one advantage and one disadvantage of mapping identities as one per (connection, subject).

> [!success]- Answers
> 1. Discovery sent her to Acme's IdP, where she has no account. It is not a control because the provider is a form field she can edit, as 4b shows.
> 2. At the `globex` connection's Jsonnet mapper in Kratos, after Polis had validated the assertion and Kratos had redeemed the code. Without the domain rule, Kratos would have created `globex:ravi@acme.example.com` with an Acme address, and any app logic that keys on the address or its domain would treat Mallory as Acme's Ravi (as in [[08 - Threat Model - Enterprise SAML Federation]] section 5).
> 3. The user can change traits through the settings flow; there is no self-service write path to metadata, so only the mapper (at registration) and the admin API can set it.
> 4. The identity's `inactive` state: Kratos refused to activate a session (`ErrIdentityDisabled` in `ActivateSession`), and the earlier `DELETE …/sessions` had already ended the existing one.
> 5. It built `<provider>:<email>` from the directory's tenant and the event's address and searched with `credentials_identifier`. That works only because the SAML NameID and the SCIM `userName` are the same value; this join key must be agreed per tenant.
> 6. Advantage: the tenant is fixed by the connection and no session can span tenants. Disadvantage: a person who works for two customers has two accounts.

## Exercises

1. Add a tenant-URL discovery path (`/login/acme`) to the demo app and make sure it leads to exactly the same mapper checks.
2. Change mapping to B: one identity per person with a membership table. Write the middleware that keeps an active tenant in server state and rerun sections 1 and 2.
3. Disable Asha in Keycloak instead of via SCIM and observe that her PrintShop session survives. Then add a 15-minute re-validation policy and discuss what it costs.
4. Stop the capture proxy during section 5 and write the reconciliation job that finds the missed deactivation.
5. Add a third tenant whose IdP speaks OIDC directly to Kratos (no Polis) and confirm the same mapper rules apply ([[05 - Enterprise SSO with SAML and OIDC]] runs such a connection).
6. Do [[Lab 13 - SAML SSO Through Polis]], [[Lab 15 - SCIM Provisioning]] and [[Lab 10 - Multi-Tenant Authorization in Keto]].

## What changed in your mental model?

Before: multi-tenant SSO means "support many IdPs". After: it means binding each identity to a tenant at the one place nobody else can influence, the connection its assertion arrived on, then checking that binding on every request and tearing it down when the customer's directory says so. The IdPs authenticate people; your mappers decide what they are allowed to claim; your app decides which tenant each request touches.

## Can you explain this to a teammate?

A teammate wants to simplify by using one Polis connection list and one shared Kratos provider for all customers, "because Polis already knows the tenant". Using section 4 of the run and the "Where each decision lives" table, explain in two minutes what would be lost and where the tenant would then have to come from.

## Red-team this design

> PrintShop shows a login page with one button per customer. The app assigns new users to the tenant whose domain matches their email, stores it in a `tenant` trait, and reads it on each request. All customers share one Kratos provider pointing at Polis with `client_id: dummy` and the tenant passed by a proxy. The SCIM webhook checks the HMAC only and deletes the Kratos identity whose email matches the event, in any tenant. Polis runs with defaults. Leavers are handled when a customer emails support.

What can go wrong?

> [!success]- Discussion
> - **Button wall:** every customer's name is public, and users pick the wrong IdP. Use identifier-first discovery or tenant URLs.
> - **Tenant from email domain, stored in a trait:** Mallory registers or asserts an `@acme.example.com` address and lands in Acme; any user can edit the trait to another tenant ([[11 - Threat Model - Multi-Tenant SaaS]] T3, T4).
> - **One shared provider:** identifiers no longer carry the tenant, and a customer IdP's assertion is mapped by one mapper that cannot know which domains that IdP may speak for. Use one provider and mapper per connection.
> - **`client_id: dummy` with Polis defaults:** the default verifier secret, origin-only redirects and the documented SAML weaknesses ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[08 - Threat Model - Enterprise SAML Federation]]).
> - **Webhook by email across tenants:** Globex's directory can delete an Acme person who shares an address string, and an HMAC-only check accepts replays forever. Map the directory's tenant to its provider and check freshness and duplicates.
> - **Leavers by email:** days of access after termination; the session outlives the IdP account (section 5 shows the automatic alternative).

## Common interview and system-design question

*"Design login for a B2B SaaS where every customer brings its own IdP."* A strong answer separates discovery (identifier-first or tenant URL), federation (a protocol bridge such as Polis for SAML, direct OIDC where possible), tenant binding (per-connection rules on which domains an IdP may vouch for, tenant derived from the connection and stored where users cannot edit it), per-request tenant checks in the app with tenant-scoped data access, and lifecycle (SCIM deprovisioning that ends sessions, reconciliation, a join key agreed at onboarding). Strong candidates name the malicious-customer-admin threat explicitly, explain why email is a poor subject, compare one-identity-per-tenant with memberships, and know which parts a managed product (Kratos organizations, Ory Network or OEL) would take over and which stay in the app regardless.

## What to build next

Read [[05 - Enterprise SSO with SAML and OIDC]] for the connection side of this pattern: onboarding a SAML and an OIDC customer, hardening Polis, certificate rollover and logout. Then [[11 - Threat Model - Multi-Tenant SaaS]] and [[08 - Threat Model - Enterprise SAML Federation]] for the attacks this design must survive.

**Next:** [[05 - Enterprise SSO with SAML and OIDC]]
