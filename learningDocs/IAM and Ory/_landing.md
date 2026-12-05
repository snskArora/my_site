A book-length, hands-on course on identity and access management (IAM): how login, sessions, tokens, federation and permissions actually work, the protocols behind them (OAuth 2.0, OpenID Connect, SAML 2.0, LDAP, SCIM), and how to build and run all of it with the open-source Ory stack (Kratos, Hydra, Keto, Oathkeeper, Polis) on Kubernetes. It is written for a software engineer who knows HTTP, APIs, Docker and Kubernetes but has never worked on identity, and it ends with a capstone that puts every user-facing tool and API in a real homelab behind one Ory login.

> [!info] Status: complete
> The plan was approved on 2026-11-28. As of 2026-12-03 the book is complete: every chapter, lab, threat model, cheatsheet and capstone chapter listed below exists, and their runnable code is under `demos/`.

## Versions this book targets

| Component | Version | How it was checked |
|---|---|---|
| Ory Kratos, Hydra, Keto, Oathkeeper, Polis (open source) | v26.2.0, released 2026-03-20 | GitHub releases: [Kratos](https://github.com/ory/kratos/releases/tag/v26.2.0), [Hydra](https://github.com/ory/hydra/releases/tag/v26.2.0), [Keto](https://github.com/ory/keto/releases/tag/v26.2.0), [Oathkeeper](https://github.com/ory/oathkeeper/releases/tag/v26.2.0), [Polis](https://github.com/ory/polis/releases/tag/v26.2.0). It is the latest open-source release; the previous one for Kratos, Hydra, Keto and Oathkeeper was v25.4.0 (2025-11-07), the first release with one shared version number. Polis joined the shared numbering at v26.2.0, directly after its own v1.52.1 (2025-07-14). |
| Ory Helm charts `kratos`, `hydra`, `keto`, `oathkeeper` | 0.65.0, `appVersion: v26.2.0` | [Ory Helm repository index](https://k8s.ory.sh/helm/charts/index.yaml). There is no Polis chart in that repository. |
| Container images | `oryd/kratos`, `oryd/hydra`, `oryd/keto`, `oryd/oathkeeper` at `v26.2.0`; Polis at `boxyhq/jackson:26.2.0` (no `v`) | Docker Hub tag lookups. Polis is the former BoxyHQ Jackson and still ships under the old image name ([Polis introduction](https://www.ory.com/docs/polis)). |
| Envoy Gateway (homelab chapters) | v1.9.1 | The version running in the homelab's GitOps repo. |
| k3d (local Kubernetes for labs: k3s in Docker, stops and starts on demand) | Pinned in Lab 00 | Chosen for a low footprint and `k3d cluster stop` / `k3d cluster start`. |
| Keycloak, OpenLDAP and other test tools | Pinned when each lab is written | Every lab states the exact image tags it was run with. |

> [!danger] Open source versus Enterprise License: patch cadence
> Ory sells an Ory Enterprise License (OEL) with its own builds. The OEL builds already have later releases (26.3.0 to 26.3.4 between 2026-07-01 and 2026-07-28 in the OEL image-tag lists of Ory's documentation source), while the open-source line has had no release since v26.2.0. Ory's [OEL introduction](https://www.ory.com/docs/self-hosted/oel) described open-source builds as suited to "deployments where occasional downtime for upgrades is acceptable and CVE patching is not required" (documentation source, July 2026). Read again on 2026-12-04, the page says "deployments where occasional upgrade downtime is acceptable" and offers guaranteed CVE patching for open source through a separately sold Ory Continuous Security License. This book uses the open-source builds only (your choice), and the operations module covers how to live with that: image scanning, rebuilding with patched dependencies, and network exposure that limits the blast radius.

### What the open-source edition does not include

These features are documented by Ory but are **not** in the open-source builds. The book explains them, marks them clearly, and shows the open-source way to get the same outcome:

| Feature | Where it lives | Open-source route in this book |
|---|---|---|
| Kratos organizations: B2B single sign-on (SSO) where each customer company has its own SAML or OIDC connection and email domains ([docs](https://www.ory.com/docs/kratos/organizations)) | Ory Network, OEL | Ory Polis in front of Kratos, plus a tenant model in your app and Keto |
| SCIM provisioning into Kratos ([docs](https://www.ory.com/docs/kratos/manage-identities/scim)) | Ory Network, OEL | Polis Directory Sync, which receives SCIM and emits events to your app |
| Hydra Resource Owner Password Credentials grant | OEL ([OEL introduction](https://www.ory.com/docs/self-hosted/oel)) | Not needed; the book explains why this grant is deprecated |
| Zero-downtime migrations, multi-region, data domiciling | OEL | Maintenance windows and single-region designs, with the trade-offs spelled out |

The exact feature boundary of each component is re-checked against the docs and source at the v26.2.0 tag as each chapter is written, and anything uncertain is flagged "verify against current documentation".

## Learning outcomes

By the end you can:

1. Explain identity, authentication, authorization, sessions, federation and SSO from first principles, and keep them separate in your head and in your designs.
2. Trace exactly what the browser, the network, the servers and the database do during login, logout, redirects, cookie handling and API calls.
3. Read, draw and debug OAuth 2.0, OpenID Connect (OIDC) and SAML 2.0 flows, message by message.
4. Tell apart an identity provider (IdP), service provider (SP), relying party (RP), authorization server (AS), resource server (RS) and directory, and say which one a given product is playing.
5. Work with LDAP directories and Active Directory: data model, binds, searches, filters, groups, TLS, and when not to use LDAP.
6. Handle JSON Web Tokens (JWTs) correctly: structure, signing, validation, key rotation, revocation limits and the classic attacks.
7. Choose the right OAuth grant, client type and token-binding technique for browsers, mobile apps, command-line tools (CLIs), services and CI pipelines.
8. Automate the user lifecycle with SCIM and design complete offboarding.
9. Run, configure, integrate and debug Ory Kratos, Hydra, Keto, Oathkeeper and Polis, individually and together, on Kubernetes.
10. Design identity architectures for a web app, mobile app, API platform, CLI tooling, internal services, a B2B SaaS product and an enterprise customer, and defend the design in a review.
11. Make and justify security decisions about cookies, CSRF, CORS, token storage, PKCE, MFA, passkeys, session revocation, API keys and authorization.
12. Debug real failures from browser DevTools, logs, traces and protocol messages, and respond to identity incidents.

## Prerequisites

- Comfortable with HTTP (methods, headers, status codes), JSON, REST APIs and a relational database.
- Can read Go and Python. Services, APIs and CLIs in the labs are Go (standard library `net/http` plus the official Ory Go SDK); scripts, token tooling and SCIM clients are Python (FastAPI where a server is needed).
- Docker, Docker Compose, `kubectl` and Helm on the command line. Most labs run the Ory binaries and containers directly on your machine; a Kubernetes cluster appears where the topic is Kubernetes itself (workload identity, running Ory on Kubernetes, the capstone).
- No prior knowledge of security, cryptography, OAuth, OIDC, SAML, LDAP, JWT or Ory is assumed. Module 01 includes a cryptography primer.

## How to read this book

```mermaid
flowchart LR
    M00["00 How to use this book"] --> M01["01 IAM foundations"]
    M01 --> M02["02 Web security and sessions"]
    M02 --> M03["03 Protocols"]
    M03 --> M04["04 Ory stack"]
    M04 --> M05["05 Architecture patterns"]
    M05 --> M10["10 Capstone: homelab identity platform"]
    M06["06 Hands-on labs"] -.-|"each lab follows the chapter it practises"| M02
    M06 -.- M03
    M06 -.- M04
    M07["07 Debugging and operations"] -.-|"read alongside 04 to 11"| M04
    M08["08 Threat models"] -.-|"read after 05"| M05
    M09["09 Reference and cheatsheets"] -.-|"look things up any time"| M03
```

Three ways through:

- **Full path (recommended the first time).** Modules 00 to 05 in order, doing each lab right after the chapter it practises (every chapter links its lab). Then 07 and 08, then the capstone (10). Module 09 is for lookups.
- **Homelab-first path.** For getting Ory in front of your own tools quickly without skipping the parts that keep it safe: 01 (chapters 1 to 3 and 8 to 10), 02 (cookies, sessions, CSRF, JWT chapters), 03 OAuth 2.0 and OpenID Connect sub-modules, 04 Kratos, Hydra and Oathkeeper, 05 patterns 1, 2, 8 and 12, labs 07 to 12, then the capstone (Module 10). Come back for the rest.
- **Reference path.** Module 09 cheatsheets plus the debugging playbooks in Module 07.

### Estimated time per module

Estimates for a working engineer reading carefully and doing every lab. Treat them as rough.

| Module | Reading | Labs | Total |
|---|---|---|---|
| 00 How to use this book | 0.5 h | 1 h (environment setup) | 1.5 h |
| 01 IAM foundations | 8 h | 2 h | 10 h |
| 02 Web security and sessions | 12 h | 6 h | 18 h |
| 03 Protocols | 30 h | 16 h | 46 h |
| 04 Ory stack | 22 h | 14 h | 36 h |
| 05 Architecture patterns | 10 h | none | 10 h |
| 06 Hands-on labs | counted with the modules above | | |
| 07 Debugging and operations | 8 h | 3 h | 11 h |
| 08 Security threat models | 8 h | 2 h | 10 h |
| 09 Reference and cheatsheets | lookup only | | |
| 10 Capstone: homelab identity platform | 8 h | 35 h+ | 43 h+ |
| **Total** | | | **about 185 h** |

## Topic dependency map

Arrows read "is needed before". This is finer-grained than the module order and shows which chapters you can safely jump to.

```mermaid
flowchart TD
    ID["Identity, principals, accounts"] --> AA["Authentication vs authorization"]
    AA --> FAC["Factors, passwords, MFA, passkeys"]
    CRY["Crypto primer: hashes, HMAC, signatures, certificates"] --> FAC
    CRY --> JWT["JWT and JOSE"]
    CRY --> SAMLX["XML signatures"]
    HTTP["HTTP, redirects, TLS"] --> ORIG["Origins and sites"]
    ORIG --> COOK["Cookies"]
    COOK --> SESS["Sessions"]
    ORIG --> CORS["CORS"]
    SESS --> CSRF["CSRF, XSS, fixation"]
    SESS --> TVS["Tokens vs sessions"]
    JWT --> TVS
    AA --> ROLES["IdP, SP, RP, AS, RS roles"]
    ROLES --> FED["Federation and SSO"]
    SESS --> FED
    FED --> OAUTH["OAuth 2.0"]
    TVS --> OAUTH
    OAUTH --> OIDC["OpenID Connect"]
    JWT --> OIDC
    OAUTH --> MOD["Modern OAuth: PAR, DPoP, step-up, native/CLI"]
    FED --> SAML["SAML 2.0"]
    SAMLX --> SAML
    ROLES --> LDAP["LDAP and directories"]
    LDAP --> KRB["Kerberos and AD"]
    FED --> SCIM["Lifecycle and SCIM"]
    OAUTH --> WL["Workload identity"]
    FAC --> KRATOS["Ory Kratos"]
    SESS --> KRATOS
    OIDC --> KRATOS
    OIDC --> HYDRA["Ory Hydra"]
    KRATOS --> HYDRA
    AA --> AUTHZ["RBAC, ABAC, ReBAC"]
    AUTHZ --> KETO["Ory Keto"]
    TVS --> OATH["Ory Oathkeeper"]
    KRATOS --> OATH
    SAML --> POLIS["Ory Polis"]
    SCIM --> POLIS
    HYDRA --> ARCH["Architecture patterns"]
    KETO --> ARCH
    OATH --> ARCH
    POLIS --> ARCH
    WL --> ARCH
    ARCH --> TM["Threat models"]
    ARCH --> CAP["Capstone: homelab identity platform"]
    TM --> CAP
```

## Table of contents and file list

Every entry below is one Markdown file. Each module folder also gets its own `_landing.md` with the module's goals and reading order (not listed). Each chapter follows the same skeleton: what you will learn, concepts, diagrams, protocol and flow details, how it looks in Ory, hands-on examples, security notes, debugging, then key takeaways, common misconceptions, self-check questions, exercises, the five module-end sections (see [[#How every chapter ends]]) and a link to the next chapter.

### Front matter

- [[00 - How to Use This Book]]: reading paths, conventions (example domains, callout legend, version and source policy), what you need installed (the full setup is Lab 00), how chapters and labs fit together.
- [[::restricted::]]: every term and acronym, each with a one-line definition and a link to the chapter that teaches it.

### 01 IAM Foundations

- [[01 - What Is Identity]]: identity, digital identity, principals, subjects, actors, identifiers, attributes, identity proofing, assurance levels (NIST SP 800-63's identity, authenticator and federation assurance levels).
- [[02 - Authentication, Authorization and Auditing]]: the three questions (who are you, what may you do, what did you do), why mixing them causes most IAM bugs, where each decision lives.
- [[03 - Users, Identities, Accounts and Sessions]]: the data model behind "a user": one person, many identities, many accounts, many credentials, many sessions; why login and session are different things.
- [[04 - Authentication Factors]]: knowledge, possession, inherence; what makes a factor independent; phishing resistance as the property that matters most today.
- [[05 - Passwords Done Right]]: hashing (Argon2id, bcrypt, scrypt, PBKDF2), salt, pepper, rate limiting, credential stuffing, breached-password checks, secure reset flows.
- [[06 - MFA, TOTP and Recovery]]: one-time codes (HOTP, TOTP), why SMS is weak, push fatigue, recovery codes, risk-based authentication.
- [[07 - Passkeys and WebAuthn]]: public-key login in the browser: registration and authentication ceremonies, relying party ID, attestation, synced versus device-bound passkeys.
- [[08 - Cryptography Primer for IAM]]: hashes, HMAC, symmetric and asymmetric keys, digital signatures, X.509 certificates, certificate chains, TLS, secure randomness; only what IAM needs, with runnable examples.
- [[09 - Identity Providers and the Role Map]]: IdP, SP, RP, authorization server, resource server, directory; one table mapping every protocol's vocabulary onto the same roles.
- [[10 - SSO Concepts]]: what single sign-on actually means and the four different things people mean by it.
- [[11 - Trust Boundaries and Threat Modeling Basics]]: assets, actors, trust boundaries, STRIDE; how to read the threat models in Module 08.

### 02 Web Security and Sessions

- [[::restricted::]]: requests, headers, status codes, redirects (302, 303, 307), `Location`, form posts, TLS, HSTS.
- [[::restricted::]]: origin versus site, registrable domains and the Public Suffix List, why `app.example.com` and `auth.example.com` are same-site but cross-origin.
- [[::restricted::]]: every attribute (`Domain`, `Path`, `Secure`, `HttpOnly`, `SameSite`, `Expires`/`Max-Age`, `Partitioned`), `__Host-` and `__Secure-` prefixes, scoping pitfalls.
- [[::restricted::]]: server-side versus client-side sessions, session ID entropy, storage, idle and absolute timeouts, rotation on privilege change.
- [[::restricted::]]: what cross-origin resource sharing (CORS) relaxes and what it does not protect, preflights, credentials, dangerous configurations.
- [[::restricted::]]: cross-site request forgery (CSRF) from first principles; synchronizer tokens, double-submit cookies, `SameSite`, origin checks, Fetch Metadata headers.
- [[::restricted::]]: why cross-site scripting (XSS) defeats every token-storage strategy, Content Security Policy (CSP), `frame-ancestors`.
- [[::restricted::]]: four attack families that keep reappearing in identity flows, and the controls for each.
- [[::restricted::]]: tracking prevention, storage partitioning, the current state of third-party cookies (version-sensitive, verified at writing time), Federated Credential Management (FedCM).
- [[::restricted::]]: trade-offs in revocation, storage, leakage, expiry and refresh; where tokens belong in browsers, mobile apps and CLIs; the backend-for-frontend (BFF) pattern.
- [[::restricted::]]: header, payload, signature, base64url; the JOSE family (JWS signed, JWE encrypted, JWK keys, JWA algorithms).
- [[::restricted::]]: HS256, RS256, PS256, ES256, EdDSA; key IDs, JSON Web Key Sets (JWKS), rotation without downtime.
- [[::restricted::]]: the full validation checklist (`iss`, `sub`, `aud`, `exp`, `iat`, `nbf`, `jti`), `alg: none`, key confusion, `kid` injection, `jku`/`x5u` abuse, why JWTs cannot be revoked by themselves.
- [[::restricted::]]: what each token is for, who may read it, opaque versus JWT access tokens, the JWT access token profile (RFC 9068).
- [[::restricted::]]: designing API keys properly: prefixes, hashing at rest, scoping, rotation, leak detection by secret scanners; where Ory Talos (alpha) fits.

### 03 Protocols

#### 01 Federation and SSO

- [[::restricted::]]: one login many apps, mechanically: the IdP session versus each app's session.
- [[::restricted::]]: same-origin versus cross-domain authentication, first-party versus federated login, why the browser carries state between sites only through redirects.
- [[::restricted::]]: how two parties come to trust each other, metadata documents, certificates and keys, trust-on-first-use risks.
- [[::restricted::]]: creating users on first login, matching and linking accounts safely, why an unverified email must never link accounts, domain verification.
- [[::restricted::]]: idle and absolute timeouts, remember-me, forcing reauthentication, step-up for sensitive actions, `acr` and `amr`.
- [[::restricted::]]: local logout, single logout, front-channel and back-channel logout, and what can never be guaranteed.
- [[::restricted::]]: social login, workforce SSO, multi-tenant SaaS, home-realm discovery (routing a user to their company's IdP by email domain), per-organization IdP configuration.

#### 02 OAuth 2.0

- [[::restricted::]]: delegated authorization, the password-sharing anti-pattern, and why OAuth alone is not a login protocol.
- [[::restricted::]]: resource owner, client, authorization server, resource server; public versus confidential clients; `client_secret_basic`, `private_key_jwt`, mutual-TLS (mTLS) client authentication; registration.
- [[::restricted::]]: every browser request, redirect, parameter and response, with a full annotated sequence diagram; why Proof Key for Code Exchange (PKCE) exists.
- [[::restricted::]]: what scopes mean and do not mean, consent screens, remembered grants, incremental authorization.
- [[::restricted::]]: refresh flow, rotation, reuse detection, lifetimes; annotated sequence diagram.
- [[::restricted::]]: machine-to-machine tokens, and why they are not user tokens.
- [[::restricted::]]: logging in on a TV or a CLI by visiting a URL on another device (RFC 8628).
- [[::restricted::]]: trading one token for another for delegation and impersonation (RFC 8693).
- [[::restricted::]]: asking the authorization server whether a token is live (RFC 7662), and killing it (RFC 7009).
- [[::restricted::]]: bearer tokens (RFC 6750), audience checks, scope enforcement at the API; annotated sequence diagram.
- [[::restricted::]]: why the implicit flow and the password grant are deprecated, and what replaced them.
- [[::restricted::]]: code interception, CSRF, open redirectors, mix-up attacks, token substitution, replay, key confusion, `aud`/`iss` failures, redirect URI manipulation; the IETF OAuth Security Best Current Practice.

#### 03 OpenID Connect

- [[::restricted::]]: the ID token, a standard user identity, and the line between "the user logged in" and "the app may call an API".
- [[::restricted::]]: every claim and every validation step, with code.
- [[::restricted::]]: `/.well-known/openid-configuration`, the JWKS endpoint, caching and rotation behaviour.
- [[::restricted::]]: standard scopes and claims, the UserInfo endpoint, ID token claims versus UserInfo claims.
- [[::restricted::]]: three similar-looking values, three different attacks.
- [[::restricted::]]: a second app logging in silently through the IdP session; annotated sequence diagram.
- [[::restricted::]]: RP-initiated logout, front-channel and back-channel logout, logout tokens; annotated sequence diagram of logout across applications.

#### 04 Modern OAuth

- [[::restricted::]]: what the OAuth 2.1 draft folds together (PKCE everywhere, no implicit, exact redirect matching); standardisation status checked at writing time.
- [[::restricted::]]: pushing authorization requests over a back channel (PAR, RFC 9126), signing them (JAR, RFC 9101), and asking for fine-grained permissions such as "pay ₹500 to this account" (RAR, RFC 9396).
- [[::restricted::]]: telling the authorization server which API a token is for (RFC 8707), and why audience matters.
- [[::restricted::]]: making a stolen token useless by binding it to a key the client holds (DPoP, RFC 9449) or to its TLS certificate (RFC 8705).
- [[::restricted::]]: how an API tells a client "this needs a stronger login" (RFC 9470), `acr_values`, `max_age`.
- [[::restricted::]]: the Financial-grade API profile, a hardened OAuth/OIDC configuration used by banks and open-banking schemes, and what to borrow from it.
- [[::restricted::]]: loopback redirects and claimed URLs (RFC 8252), device flow for terminals, storing tokens in the OS keychain, how `gh auth login`-style tools work.

#### 05 SAML 2.0

- [[::restricted::]]: history, where it is entrenched, what it does well.
- [[::restricted::]]: elements, namespaces, canonicalization, enveloped signatures, signature wrapping attacks.
- [[::restricted::]]: anatomy of an assertion, `AuthnStatement`, `AttributeStatement`, NameID formats.
- [[::restricted::]]: SP and IdP metadata, signing and encryption certificates, rollover.
- [[::restricted::]]: how SAML messages travel through the browser.
- [[::restricted::]]: a complete SP-initiated flow, every message decoded.
- [[::restricted::]]: the unsolicited response, its risks, and RelayState.
- [[::restricted::]]: `InResponseTo`, audience restriction, `NotBefore`/`NotOnOrAfter`, clock skew, replay caches, signature placement.
- [[::restricted::]]: SAML single logout (SLO) and why it rarely works end to end.
- [[::restricted::]]: compatibility, adoption, implementation complexity, security model, migration.

#### 06 LDAP and Directories

- [[::restricted::]]: why directories exist and how they differ from databases.
- [[::restricted::]]: entries, object classes, attributes, schema, DN, RDN, CN, OU, DC; example trees for a company with users, groups and service accounts.
- [[::restricted::]]: bind, search, add, modify, delete, compare; base DN, scope, filters, paging, referrals.
- [[::restricted::]]: anonymous, simple and SASL binds, service accounts, TLS options and their failure modes.
- [[::restricted::]]: `groupOfNames`, `memberOf`, nested groups, POSIX groups, Active Directory groups.
- [[::restricted::]]: domains, forests, `sAMAccountName` versus UPN, global catalog, the attributes integrations actually use.
- [[::restricted::]]: the ticket-based login behind Windows domain SSO, how browsers do it (SPNEGO), and the legacy NTLM protocol you should retire.
- [[::restricted::]]: filter injection, escaping, least-privilege service accounts, password policies and lockout.
- [[::restricted::]]: three integration models, their limits, and when OIDC, SAML or SCIM is the better tool.

#### 07 User Lifecycle and SCIM

- [[::restricted::]]: the lifecycle every identity system must handle.
- [[::restricted::]]: SCIM 2.0's `User` and `Group` resources, schema extensions, endpoints (RFC 7643, RFC 7644).
- [[::restricted::]]: create, replace, patch, delete, filters, pagination, bulk, errors.
- [[::restricted::]]: just-in-time versus scheduled sync versus event-driven; SCIM versus LDAP sync.
- [[::restricted::]]: account linking, duplicates, orphaned accounts, merge strategies.
- [[::restricted::]]: sessions, refresh tokens, API keys, OAuth grants, MFA devices, downstream systems.
- [[::restricted::]]: what to log, event schemas, retention, compliance-oriented reporting.

#### 08 Workload and Machine Identity

- [[::restricted::]]: service accounts, static versus short-lived credentials, secret sprawl.
- [[::restricted::]]: projected and bound tokens, audiences, TokenReview, the cluster as an OIDC issuer.
- [[::restricted::]]: GitHub Actions OIDC tokens, `sub` claim design, trusting them from a cloud or from your own services without stored secrets.
- [[::restricted::]]: mutual TLS, and SPIFFE/SPIRE, a standard for giving every workload a cryptographic identity.
- [[::restricted::]]: client credentials versus mTLS versus token exchange versus a service mesh.

### 04 Ory Stack

- [[::restricted::]]: what each component does and does not do, editions (open source, OEL, Ory Network), the shared versioning since v25.4.0, how the pieces talk to each other.

#### 01 Kratos

- [[::restricted::]]: identity management and authentication flows, and how it differs from a users table.
- [[::restricted::]]: JSON Schema identities, identifiers, verifiable addresses, metadata.
- [[::restricted::]]: the flow object, browser versus native (API) flows, UI nodes, built-in CSRF protection.
- [[::restricted::]]: both flows, request by request.
- [[::restricted::]]: session cookies, session tokens, `whoami`, lifespan, revocation, device sessions.
- [[::restricted::]]: links versus codes, the courier, email templates.
- [[::restricted::]]: OIDC providers (GitHub, Google, generic), Jsonnet claim mappers, linking and unlinking in settings.
- [[::restricted::]]: TOTP, WebAuthn and passkeys, lookup secrets, authentication assurance levels (AAL).
- [[::restricted::]]: before and after hooks, web hooks, what you can and cannot change.
- [[::restricted::]]: creating, importing and batch-managing identities, password import.
- [[::restricted::]]: the configuration file section by section, checked against the v26.2.0 config schema.
- [[::restricted::]]: tables, migrations, what grows, cleanup.
- [[::restricted::]]: the reference UI, then a server-rendered Go UI, done correctly.
- [[::restricted::]]: Helm and Compose deployment, logs, tracing a flow end to end.

#### 02 Hydra

- [[::restricted::]]: an OAuth 2.0 and OIDC server with no user database, and why that is a feature.
- [[::restricted::]]: client registration and every setting that matters.
- [[::restricted::]]: why Hydra delegates login and consent to your app, in full detail.
- [[::restricted::]]: the flow from the previous module, now on Hydra.
- [[::restricted::]]: what Hydra v26.2.0 supports, checked against its source.
- [[::restricted::]]: token formats, introspection, revocation.
- [[::restricted::]]: signing keys, rotation, what clients cache.
- [[::restricted::]]: RP-initiated, front-channel and back-channel logout.
- [[::restricted::]]: Kratos as Hydra's login and identity layer.
- [[::restricted::]]: configuration, migrations, Helm.
- [[::restricted::]]: the errors people hit and how to read them.

#### 03 Keto

- [[::restricted::]]: role-based, attribute-based, relationship-based and policy-based access control, with the same example modelled four ways.
- [[::restricted::]]: Google's global authorization system and the ideas Keto borrows.
- [[::restricted::]]: Keto's data model.
- [[::restricted::]]: writing permission models as code.
- [[::restricted::]]: the API operations and their cost.
- [[::restricted::]]: documents and folders, teams and organizations, multi-tenant SaaS, GitHub-like repositories, role inheritance, group membership, and how to avoid policy sprawl.
- [[::restricted::]]: when each fits; OPA's Rego and AWS's Cedar are policy languages, the others are relationship stores.
- [[::restricted::]]: APIs, configuration, storage, testing models.
- [[::restricted::]]: calling Keto from Go middleware and from the gateway.

#### 04 Oathkeeper

- [[::restricted::]]: an identity and access proxy; proxy mode versus decision mode.
- [[::restricted::]]: authenticators, authorizers, mutators, error handlers.
- [[::restricted::]]: cookie sessions, JWT verification, introspection, header and token injection, zero-trust API access.
- [[::restricted::]]: Envoy Gateway's built-in OIDC and external authorization, and when Oathkeeper is unnecessary complexity.

#### 05 Polis and Ory Network

- [[::restricted::]]: SAML and OIDC enterprise connections exposed as a plain OAuth 2.0 flow, and how Kratos consumes it.
- [[::restricted::]]: receiving SCIM from customer IdPs and turning it into events.
- [[::restricted::]]: operations, data ownership, data residency, compliance, pricing considerations (dated), migration in both directions.

### 05 Architecture Patterns

Each pattern has: architecture diagram, actors and trust boundaries, exact request flow, where identity, session, token and authorization decisions live, storage, failure modes and fallbacks, an implementation checklist and a security review checklist.

- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]: Oathkeeper and Envoy Gateway.
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]: device flow, personal access tokens, workload identity federation for CI.
- [[::restricted::]]: many internal tools and APIs behind one IdP, federated to GitHub; the generic version of the capstone.

### 06 Hands-On Labs

Every lab has: objective, prerequisites, architecture diagram, step-by-step instructions, full configuration files, example requests and responses captured from a real run, expected browser behaviour, how to verify success, common errors and fixes, cleanup and extension exercises.

- [[::restricted::]]: a k3d cluster (with the commands to stop it and free resources), Helm, Compose, Go, Python, `step`, token tooling, Mailpit for email.
- [[::restricted::]]: a Go username and password app with server-side sessions.
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]: curl and browser DevTools against a local authorization server.
- [[::restricted::]]: a local Hydra as the OpenID Provider, with a relying party built on go-oidc (Keycloak appears in Lab 12).
- [[::restricted::]]: a Python tool that validates ID and access tokens properly.
- [[::restricted::]]: registration, login, logout, recovery, verification, MFA.
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]: Oathkeeper as a reverse proxy and as Envoy's `ext_authz` decision service, a `jwt` authenticator pinned to issuer, audience and scope, Keto through `remote_json`.
- [[::restricted::]]: GitHub needs an OAuth app you register; Keycloak is local.
- [[::restricted::]]: Keycloak as the SAML IdP, Polis as the bridge, Kratos as the app's identity layer.
- [[::restricted::]]: binds, searches, groups, Keycloak federating an LDAP directory, and moving its users into Kratos with the password migration hook.
- [[::restricted::]]: a scripted SCIM client playing the customer IdP, Polis Directory Sync receiving it, and complete offboarding in Kratos and Hydra.
- [[::restricted::]]: eight attacks against your own Kratos, Hydra and Oathkeeper (open redirect, session cookie in logs, login timing oracle, JWT algorithm confusion, ID token as access token, refresh-token reuse, gateway header bypass, authorizer payload injection), each followed by its fix.
- [[::restricted::]]: a Go CLI that logs in like `gh auth login` against Hydra, keeps tokens in the OS keyring or a `0600` file, and revokes them.
- [[::restricted::]]: Kubernetes ServiceAccount tokens and CI job tokens exchanged at Hydra with the JWT bearer grant (RFC 7523), trust pinned to one subject.
- [[::restricted::]]: Hydra v26.2.0 ignores DPoP, so the lab implements both sides in Go: bound tokens, nonces, the replay cache and every way a stolen token fails.
- The capstone build lives in Module 10.

### 07 Debugging and Operations

- [[::restricted::]]: Network, Application, cookies, storage, redirects, CORS and headers, with a guided tour.
- [[::restricted::]]: why pasting production tokens into websites is a leak, local tools, signature and claim checks.
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]: cookie domain and path, clock skew, redirect URI mismatch, JWKS caching, CORS, CSRF, token validation failures.
- [[::restricted::]]: secrets rotation, cookie secrets, replicas, proxies and TLS termination.
- [[::restricted::]]: Helm charts, secrets, migration jobs, high availability, upgrades, image patching for open-source builds.
- [[::restricted::]]: PostgreSQL (CloudNativePG in the homelab), migration order, backup and restore drills.
- [[::restricted::]]: logs, metrics, traces and audit events; wiring Ory into VictoriaMetrics, VictoriaLogs and Fluent Bit (see the companion notes [[victoriametrics]], [[victorialogs]] and [[fluentbit]]).
- [[::restricted::]]: leaked credentials, stolen sessions, a compromised IdP, revoking a user everywhere.

### 08 Security Threat Models

Each model has assets, actors, trust boundaries, attack vectors, impact, controls, detection signals and residual risks.

- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]

### 09 Reference and Cheatsheets

- [[::restricted::]]: endpoints, parameters, error codes.
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]
- [[::restricted::]]: every standard cited in the book, with what it is for.
- [[::restricted::]]: the Digital Personal Data Protection Act 2023 and its 2025 Rules, the CERT-In directions of April 2022 (incident reporting, log retention), Aadhaar authentication, DigiLocker and the RBI's 2025 authentication directions, and what they mean for an identity platform and a B2B SaaS vendor; primary sources only, no invented legal claims.
- [[::restricted::]]: every module's interview questions in one place, with answer outlines.

### 10 Capstone - Homelab Identity Platform

The capstone is the real build: putting every user-facing tool and API in the homelab behind Ory, on the existing Flux, Envoy Gateway and CloudNativePG stack, with real hostnames under `sanskararora.in`. It covers the capstone requirements of the original plan that apply to a self-hosted platform: email and password login, email verification, password recovery, MFA with TOTP and passkeys, social login (GitHub), role-based and relationship-based permissions with Keto, API access with OAuth 2.0 and OIDC, refresh token handling, gateway protection, session management and logout, audit logging, a production deployment checklist, a threat model, a test plan, and load, failure and recovery considerations. The plan's B2B-only requirements (customer organizations, per-customer SAML and OIDC connections, SCIM, a tenant admin dashboard) are the optional last chapter, built on the same stack. Design decisions in this module are yours: each chapter ends with options, trade-offs and a "Decisions for you" list instead of a recommendation.

- [[::restricted::]]: today's apps and how each logs in (Grafana, Airflow, vmui, VictoriaLogs UI, GoatCounter, your own tools and APIs), who the users are, LAN versus public through the Cloudflare tunnel, and the requirement list.
- [[::restricted::]]: gateway-level OIDC in Envoy Gateway versus external authorization through Oathkeeper versus each app speaking OIDC itself; Cloudflare Access as an outside alternative; trade-offs for you to choose from.
- [[::restricted::]]: the Kratos identity schema, Keto namespaces and relations, Hydra clients, database layout.
- [[::restricted::]]: scopes, token formats and the API surface of your own tools.
- [[::restricted::]]: every login, API, CLI and logout path in the finished system.
- [[::restricted::]]: Helm releases, CloudNativePG databases, secrets, migrations.
- [[::restricted::]]: GitHub as a social sign-in provider for Kratos.
- [[::restricted::]]: the login wall from the homelab todo list, in three designs (Envoy Gateway as Hydra's OIDC client, external authorization to Oathkeeper or to your own authorizer), each run in Envoy in front of the real tools.
- [[::restricted::]]: both tools as OIDC clients of Hydra, written as patches to the lab's HelmReleases, with group-to-role mapping and logout.
- [[::restricted::]]: Go middleware, device-flow login for CLIs, API tokens for automation, Keto where permissions get fine-grained.
- [[::restricted::]]: the eight-part threat model applied to the whole platform, with every open decision, and the go-live blockers.
- [[::restricted::]]: every requirement, gap and attack vector mapped to a check, and a runnable harness with configuration, local, live and manual checks.
- [[::restricted::]]: backups, monitoring, upgrades, patching open-source images, break-glass access when the IdP is down, load, failure and recovery, the production checklist.
- [[::restricted::]]: organizations and workspaces in your app and Keto, customer SAML and OIDC connections through Polis, SCIM directory sync, a tenant admin dashboard. Organizations and SCIM are not in open-source Kratos, so this is how to build them around it.

### Size

About 218 files (chapters, labs, threat models, cheatsheets, front matter) plus a landing page for each of the 10 modules. At the depth of the existing notes in this vault, that is many working sessions.

## Ready to move on when…

### 01 IAM Foundations
- You can explain the difference between an identity, an account, a credential and a session using your own GitHub login as the example.
- You can say which of authentication, authorization and auditing a given bug report is about.
- You can explain why Argon2id with a per-user salt beats SHA-256, and what a pepper adds.
- You can explain why a passkey resists phishing and a TOTP code does not.
- You can explain what a digital signature proves and what it does not.

### 02 Web Security and Sessions
- Given two URLs, you can say whether they are same-origin and whether they are same-site.
- You can pick every attribute for a session cookie and justify each one.
- You can explain why CORS does not stop CSRF.
- You can list the JWT validation steps from memory and name the attack each step prevents.
- You can argue for or against storing tokens in `localStorage` for a given app.

### 03 Protocols
- You can draw the Authorization Code with PKCE flow from memory, with every parameter, and say what `state`, `nonce` and `code_verifier` each defend against.
- You can explain why OAuth alone is not authentication, and exactly what OIDC adds.
- You can decode a SAML response and list every check an SP must make before trusting it.
- You can write an LDAP filter that finds every member of a nested group, and escape user input in it.
- You can design offboarding that leaves no live sessions, tokens or keys behind.
- You can explain how a CLI logs in without ever seeing your password, and how a CI job proves its identity without a stored secret.

### 04 Ory Stack
- You can say which Ory component owns identities, sessions, OAuth tokens, permissions and edge authentication.
- You can trace a Hydra login and consent challenge through Kratos, request by request.
- You can model a GitHub-like repository permission system in the Ory Permission Language.
- You can say which features you are giving up by running open source instead of the Enterprise License or Ory Network.

### 05 Architecture Patterns
- For any of the twelve patterns, you can draw the trust boundaries and say where each decision lives.
- You can review an identity architecture with the security checklist and find real problems.

### 07 Debugging and Operations
- From a HAR file or DevTools capture, you can find why a login loop happens.
- You can rotate Hydra's signing keys and Kratos's cookie secrets without logging everyone out.

### 08 Security Threat Models
- You can write a threat model in this format for a system you own.

### 10 Capstone
- Every user-facing tool and API in the homelab requires an Ory login, GitHub sign-in works, and you can explain how each request is authenticated and authorized.
- The capstone passes its own test plan and security review, and you have done one restore drill and one key rotation on it.

## How every chapter ends

Every chapter ends with these sections, in this order:

1. **Key takeaways.**
2. **Common misconceptions**, each stated and then corrected.
3. **Self-check questions**, with answers collapsed below them.
4. **Exercises.**
5. **What changed in your mental model?** The before and after, in a few lines.
6. **Can you explain this to a teammate?** A prompt to explain the chapter's core idea in two minutes, with the points a good explanation must hit.
7. **Red-team this design.** A short design with planted flaws to find.
8. **Common interview and system-design question**, with an answer outline.
9. **What to build next.**
10. **Next:** a link to the following chapter.

## How the book avoids common IAM misconceptions

Most IAM confusion comes from a handful of mix-ups. The book is built to prevent them, not only to correct them afterwards:

- **Strict vocabulary from page one.** Authentication, authorization and auditing; identity, account, credential and session; login and consent; ID token and access token. Each pair is defined in Module 01 and used the same way everywhere. Every chapter that touches one of these pairs says out loud which side it is on.
- **Mechanism before name.** Each protocol is first shown as the problem plus the actual HTTP messages, and only then named. OAuth is introduced as "how an app gets permission to call an API on your behalf", so "OAuth is a login protocol" never takes root.
- **Standard versus product, always marked.** A callout marks whether a behaviour comes from a standard (with the RFC or specification section) or is specific to Ory, Keycloak, a browser or a library. Version-sensitive behaviour is pinned to a version.
- **A misconception register.** Each chapter's "Common misconceptions" section collects the errors relevant to it. The big recurring ones are traced through the whole book, among them: "OAuth handles authentication", "JWTs are secure because they are signed", "JWTs are encrypted", "logout logs you out everywhere", "SameSite makes CSRF tokens unnecessary", "CORS is a security feature that protects my API", "an email claim from any IdP proves the user owns that address", "scopes are permissions", "SAML is obsolete", "an API gateway removes the need for authorization in the service", "a refresh token is just a long-lived access token", "hashing passwords with SHA-256 is fine".
- **Real output, not imagined output.** Every lab is run before it is written up, and the requests, responses, logs and screenshots descriptions come from that run.
- **Sources for every non-trivial claim.** RFCs, OpenID Foundation and OASIS specifications, OWASP cheat sheets, Ory's documentation and Ory's source code at the v26.2.0 tag. Anything that could not be verified is labelled as such.

## Conventions

- Example domains: `app.example.com` (the web app), `auth.example.com` (Ory, the identity layer), `api.example.com` (the API), `idp.example.com` (an external identity provider). The capstone uses the homelab's real hostnames under `sanskararora.in`.
- Callouts: `[!danger]` for production-critical warnings, `[!warning]` for traps, `[!info]` for "standard versus implementation", `[!question]` for "verify against current documentation", `[!example]` for worked examples, `[!tip]` for shortcuts.
- Sample secrets, keys and tokens are generated for the book and are not real.
