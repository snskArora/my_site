# Demos

Runnable code behind every captured example in the book: one folder per module, one subfolder per chapter or lab, named `<chapter number>-<topic>` (`<sub-module>-<chapter>-<topic>` in Modules 03 and 04). Each subfolder holds the source, the run script, its configuration and the output the chapter quotes (`output.txt`, with a second run in `output.2.txt` where the chapter compares runs).

## Running a demo

1. Every demo needs Go 1.27, Python 3.13, curl, openssl and jq. The index below lists anything else in the "Needs" column:
   - **Ory**: Kratos, Hydra, Keto and Oathkeeper v26.2.0 binaries. Run `./build-ory.sh` once. It clones the four projects at `v26.2.0` into `src/`, builds them with SQLite support and the release version stamp into `bin/`, and prints each `version`. Scripts find them through `${ORY_BIN:-../../bin}`, so set `ORY_BIN` to use binaries from elsewhere.
   - **Containers**: Docker, or Podman through its Docker-compatible socket (see [Running with Podman](#running-with-podman)). Used for Keto, Oathkeeper, Polis, PostgreSQL, OpenLDAP, Samba, Keycloak, SPIRE, Jaeger and throwaway k3s API servers.
   - **Chrome**: Google Chrome, driven headless with a throwaway profile.
   - **Java 21**: the SAML harness runs the Keycloak 26.8.2 distribution on OpenJDK 21. Demos that run Keycloak as a container list "containers" instead.
   - **Kubernetes tools**: kubectl and helm (plus the flux CLI for capstone chapters 06 to 09), against a throwaway cluster only (see [Kubernetes caveat](#kubernetes-caveat)).
2. Run the command in the "Run" column from the demo's folder. Scripts `cd` to their own folder, so the path you call them from does not matter. Certificates and keys are generated on first run and never committed.

Random values (tokens, key IDs, timestamps) differ from the captured output; everything else should match. Timing figures depend on the machine.

`bin/`, `src/`, built demo binaries, keys, certificates, logs, databases, `tmp.*` work folders, kubeconfigs and downloaded archives are ignored by git (`.gitignore`).

## Index

### 01 IAM Foundations

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `01-iam-foundations/01-identifiers` | [[01 - What Is Identity]] | When two usernames that look alike are, or are not, equal | | `python3 identifiers.py` |
| `01-iam-foundations/02-aaa` | [[02 - Authentication, Authorization and Auditing]] | Authentication, authorization and audit as separate HTTP middleware | | `go run .` |
| `01-iam-foundations/03-data-model` | [[03 - Users, Identities, Accounts and Sessions]] | Users, identities, accounts and sessions as a data model | | `python3 model.py` |
| `01-iam-foundations/05-hashbench` | [[05 - Passwords Done Right]] | Time per hash: SHA-256, bcrypt costs and Argon2id parameters | | `go run .` |
| `01-iam-foundations/05-pwstore` | [[05 - Passwords Done Right]] | An Argon2id password store with verification and rehash on login | | `go test -v` |
| `01-iam-foundations/06-totp` | [[06 - MFA, TOTP and Recovery]] | TOTP from first principles against the RFC test vectors | | `python3 totp.py` |
| `01-iam-foundations/07-webauthn` | [[07 - Passkeys and WebAuthn]] | A simulated WebAuthn login: authenticator, browser and verifier | | `go run .` |
| `01-iam-foundations/08-crypto` | [[08 - Cryptography Primer for IAM]] | Encoding, hashes, HMAC, AEAD encryption and signatures | | `python3 encoding.py`; `python3 hashes.py`; `go run .` in `aead/` and `sign/` |
| `01-iam-foundations/09-roles` | [[09 - Identity Providers and the Role Map]] | What real identity providers publish in their discovery documents | | `python3 discover.py` |
| `01-iam-foundations/10-sso` | [[10 - SSO Concepts]] | One IdP session, two apps, followed hop by hop | | `./browser.sh` |
| `01-iam-foundations/11-stride` | [[11 - Trust Boundaries and Threat Modeling Basics]] | Trust-boundary crossings in a data flow, with STRIDE questions | | `python3 stride.py` |

### 02 Web Security and Sessions

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `02-web-security/01-redirects` | [[01 - HTTP for Identity Engineers]] | What each redirect status does to the method, body and Referer | Chrome | `./run.sh` |
| `02-web-security/02-sitecheck` | [[02 - Origins, Sites and the Same-Origin Policy]] | Origin, public suffix and site for URL pairs | | `go run .` |
| `02-web-security/02-sop` | [[02 - Origins, Sites and the Same-Origin Policy]] | What the same-origin policy lets a page read | Chrome | `./run.sh` |
| `02-web-security/03-cookies` | [[03 - Cookies in Depth]] | Cookie attributes, prefixes and scoping in a real browser | Chrome | `./run.sh` |
| `02-web-security/04-sessions` | [[04 - Sessions in Depth]] | Server-side and signed-cookie sessions, idle and absolute timeouts | | `go run .` |
| `02-web-security/05-cors` | [[05 - CORS]] | CORS preflights and credentialed requests in Chrome | Chrome | `./run.sh` |
| `02-web-security/05-hydra-cors` | [[05 - CORS]] | Hydra's CORS settings on the token endpoint | Ory | `./run.sh` |
| `02-web-security/06-csrf` | [[06 - CSRF]] | CSRF attacks against six defences in Chrome | Chrome | `./run.sh` |
| `02-web-security/06-kratos-csrf` | [[06 - CSRF]] | Kratos CSRF protection and what it logs on failure | Ory | `./run.sh` |
| `02-web-security/07-xss` | [[07 - XSS, Clickjacking and CSP]] | XSS, clickjacking and CSP in Chrome | Chrome | `./run.sh` |
| `02-web-security/08-redirects` | [[08 - Open Redirects, Fixation, Hijacking and Replay]] | Open-redirect validation and Hydra's redirect URI matching | Ory, Chrome | `./all.sh` |
| `02-web-security/09-thirdparty` | [[09 - Third-Party Cookies and Browser Privacy Changes]] | Third-party cookie blocking and partitioning in Chrome | Chrome | `./run.sh` |
| `02-web-security/10-bff` | [[10 - Tokens vs Sessions]] | A backend for frontend versus tokens in the browser | Chrome | `./run.sh` |
| `02-web-security/11-jwt-anatomy` | [[11 - JWT Anatomy]] | JWS and JWE taken apart, and a real Hydra token | Ory | `python3 anatomy.py`; `./hydra.sh`; `go run .` in `jwe/` |
| `02-web-security/12-jwks-rotation` | [[12 - JWT Algorithms, Keys and JWKS]] | Key rotation through a JWKS and verifier caching | Ory | `./run.sh` |
| `02-web-security/12-jwt-algs` | [[12 - JWT Algorithms, Keys and JWKS]] | JWS algorithms compared: verifier key, signature size and speed | | `go run .` |
| `02-web-security/13-jwt-validation` | [[13 - JWT Validation and Attacks]] | Classic JWT attacks against naive and strict validators | Ory | `./run.sh`; `./hydra.sh` |
| `02-web-security/14-tokens` | [[14 - Access, ID and Refresh Tokens]] | Access, ID and refresh tokens from Hydra side by side | Ory | `./run.sh` |
| `02-web-security/15-apikeys` | [[15 - API Keys and Service Credentials]] | API key format, hashed storage and leak scanning; `private_key_jwt` with Hydra | Ory | `go run .`; `hydra/run.sh` |

### 03 Protocols

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `03-protocols/01-00-fedkit` | shared by 01 Federation and SSO | Hydra OP, login app and RPs used by the federation demos | Ory | sourced by the demos below |
| `03-protocols/01-01-what-sso-means` | [[01 - What SSO Really Means]] | The IdP session versus each app's own session | Ory | `./run.sh` |
| `03-protocols/01-02-logged-in-here` | [[02 - Logged In Here but Not There]] | What a browser carries between sites and why SSO stops | Ory, Chrome | `./run.sh` |
| `03-protocols/01-03-trust-metadata-keys` | [[03 - Trust, Metadata and Keys in Federation]] | Issuer binding, metadata, keys and rotation | Ory | `./run.sh` |
| `03-protocols/01-04-jit-linking` | [[04 - JIT Provisioning, Account Linking and Domain Claiming]] | JIT provisioning and account linking in Kratos | Ory | `./run.sh` |
| `03-protocols/01-05-reauth-step-up` | [[05 - Session Lifetimes, Reauthentication and Step-Up]] | `max_age`, `prompt=login` and `acr_values` with Hydra | Ory | `./run.sh` |
| `03-protocols/01-06-logout` | [[06 - Logout and Why It Is Hard]] | RP-initiated, front-channel and back-channel logout | Ory, Chrome | `./run.sh` |
| `03-protocols/01-07-b2b-hrd` | [[07 - Social, Enterprise and B2B SSO]] | Home-realm discovery for two customer companies | Ory | `./run.sh` |
| `03-protocols/02-00-login-consent` | shared by 02 OAuth 2.0 | Login and consent app plus curl browser helpers | Ory | sourced by the demos below |
| `03-protocols/02-01-delegation` | [[01 - The Problem OAuth Solves]] | Delegated access to a photo API with scoped tokens | Ory | `./run.sh` |
| `03-protocols/02-02-client-auth` | [[02 - Roles, Clients and Client Authentication]] | Client authentication methods and dynamic registration | Ory | `./run.sh` |
| `03-protocols/02-03-auth-code-pkce` | [[03 - Authorization Code Flow with PKCE]] | The code flow with PKCE, and Hydra's PKCE settings | Ory | `./run.sh` |
| `03-protocols/02-04-scopes-consent` | [[04 - Scopes, Consent and Grants]] | Scopes, consent decisions and remembered grants | Ory | `./run.sh` |
| `03-protocols/02-05-refresh-rotation` | [[05 - Refresh Tokens and Rotation]] | Refresh token rotation, reuse detection and grace period | Ory | `./run.sh` |
| `03-protocols/02-06-client-credentials` | [[06 - Client Credentials]] | Client credentials for a reports job calling an API | Ory | `./run.sh` |
| `03-protocols/02-07-device-flow` | [[07 - Device Authorization Flow]] | Device authorization grant (RFC 8628) with Hydra | Ory | `./run.sh` |
| `03-protocols/02-08-token-exchange` | [[08 - Token Exchange]] | Token exchange (RFC 8693) through a toy STS | Ory | `./run.sh` |
| `03-protocols/02-09-introspection-revocation` | [[09 - Introspection and Revocation]] | Introspection (RFC 7662) and revocation (RFC 7009) | Ory | `./run.sh` |
| `03-protocols/02-10-calling-apis` | [[10 - Calling APIs with Access Tokens]] | A resource server accepting opaque and JWT access tokens | Ory | `./run.sh` |
| `03-protocols/02-11-legacy-grants` | [[11 - Legacy Grants - Implicit and Password]] | The implicit and password grants and what leaks | Ory, Chrome | `./run.sh` |
| `03-protocols/02-12-oauth-attacks` | [[12 - OAuth Attacks and the Security BCP]] | RFC 9700 attacks probed against Hydra and a toy client | Ory | `./run.sh` |
| `03-protocols/03-01-what-oidc-adds` | [[01 - What OIDC Adds to OAuth]] | ID token, UserInfo and discovery on top of OAuth | Ory | `./run.sh` |
| `03-protocols/03-02-id-token-validation` | [[02 - ID Tokens and Their Validation]] | Each ID token validation rule, broken on purpose | Ory | `./run.sh` |
| `03-protocols/03-03-discovery-jwks` | [[03 - Discovery, JWKS and Key Rotation]] | Discovery, JWKS caching, rotation and a look-alike issuer | Ory | `./run.sh` |
| `03-protocols/03-04-userinfo-claims` | [[04 - UserInfo, Claims and Scopes]] | Which claims each scope releases, and over-release | Ory | `./run.sh` |
| `03-protocols/03-05-state-nonce-pkce` | [[05 - state, nonce and PKCE - Who Protects Against What]] | Which attack each of state, nonce and PKCE stops | Ory | `./run.sh` |
| `03-protocols/03-06-sso-two-apps` | [[06 - SSO Across Two Applications]] | SSO across two relying parties with one Hydra session | Ory | `./run.sh` |
| `03-protocols/03-07-logout` | [[07 - Session Management and Logout in OIDC]] | OIDC RP-initiated and back-channel logout | Ory | `./run.sh` |
| `03-protocols/04-01-oauth21` | [[01 - OAuth 2.1 and the Consolidated Rules]] | Hydra probed against the OAuth 2.1 rules | Ory | `./run.sh` |
| `03-protocols/04-02-par-jar-rar` | [[02 - PAR, JAR and RAR]] | PAR, request objects and `authorization_details` | Ory | `./run.sh` |
| `03-protocols/04-03-audience` | [[03 - Resource Indicators and Audience]] | Audience and resource indicators in JWT access tokens | Ory | `./run.sh` |
| `03-protocols/04-04-dpop-mtls` | [[04 - Sender-Constrained Tokens - DPoP and mTLS]] | DPoP and mTLS-bound tokens versus a token thief | Ory | `./run.sh` |
| `03-protocols/04-05-step-up` | [[05 - Step-Up Authentication Challenge]] | The step-up challenge (RFC 9470) around Hydra | Ory | `./run.sh` |
| `03-protocols/04-06-fapi2-probe` | [[06 - FAPI 2.0 Overview]] | FAPI 2.0 requirements checked against Hydra | Ory | `./run.sh` |
| `03-protocols/04-07-native-cli` | [[07 - OAuth for Native Apps and CLIs]] | A CLI login with loopback redirect and PKCE | Ory, Chrome | `./run.sh` |
| `03-protocols/05-00-saml-lab` | shared by 05 SAML 2.0 | Keycloak, Go SP and scripted browser for the SAML demos | Java 21 | sourced by the demos below |
| `03-protocols/05-01-saml-in-the-wild` | [[01 - Why Enterprises Still Use SAML]] | Census of the eduGAIN SAML metadata aggregate | | `python3 census.py` |
| `03-protocols/05-02-xml-signatures` | [[02 - XML and XML Signatures for Non-XML People]] | Canonicalization, an enveloped signature and wrapping | | `./run.sh` |
| `03-protocols/05-03-nameid-formats` | [[03 - Assertions, Subjects, NameID and Conditions]] | Four NameID formats across two SPs | Java 21 | `./run.sh` |
| `03-protocols/05-04-metadata-rollover` | [[04 - Metadata and Certificates]] | IdP and SP metadata and a signing key rollover | Java 21 | `./run.sh` |
| `03-protocols/05-05-bindings` | [[05 - Bindings - Redirect, POST and Artifact]] | Redirect, POST and Artifact bindings on the wire | Java 21 | `./run.sh` |
| `03-protocols/05-06-sp-initiated` | [[06 - SP-Initiated SSO Annotated]] | SP-initiated SSO from Keycloak to a Go SP | Java 21 | `./run.sh` |
| `03-protocols/05-07-idp-initiated` | [[07 - IdP-Initiated SSO and RelayState]] | IdP-initiated SSO, RelayState and unsolicited responses | Java 21 | `./run.sh` |
| `03-protocols/05-08-validation` | [[08 - SAML Validation Rules]] | Real Responses tampered and run through SP validation | Java 21 | `./run.sh` |
| `03-protocols/05-09-single-logout` | [[09 - Single Logout and Its Limits]] | SAML single logout across two SPs, and where it breaks | Java 21 | `./run.sh` |
| `03-protocols/05-10-saml-vs-oidc` | [[10 - SAML vs OIDC]] | One Keycloak user over SAML and OIDC | Java 21 | `./run.sh` |
| `03-protocols/06-00-openldap` | shared by 06 LDAP and Directories | The Example Corp OpenLDAP image | containers | built by the demos below |
| `03-protocols/06-01-directory` | [[01 - What a Directory Is]] | One directory, three unrelated clients | containers | `./run.sh` |
| `03-protocols/06-02-data-model` | [[02 - The LDAP Data Model]] | DNs, schema, matching rules and stable identifiers | containers | `./run.sh` |
| `03-protocols/06-03-operations` | [[03 - LDAP Operations and Search Filters]] | Every LDAP operation and filter form with result codes | containers | `./run.sh` |
| `03-protocols/06-04-binds-tls` | [[04 - Binds, LDAPS and StartTLS]] | Bind types and what the network sees with and without TLS | containers | `./run.sh` |
| `03-protocols/06-05-groups` | [[05 - Groups and Membership]] | groupOfNames, memberOf, nested and POSIX groups | containers | `./run.sh` |
| `03-protocols/06-06-active-directory` | [[06 - Active Directory for IAM Engineers]] | A Samba AD domain controller and its AD attributes | containers | `./run.sh` |
| `03-protocols/06-07-kerberos` | [[07 - Kerberos, SPNEGO and NTLM]] | Kerberos login and SPNEGO HTTP authentication | containers | `./run.sh` |
| `03-protocols/06-08-injection` | [[08 - LDAP Injection and Directory Security]] | LDAP filter injection, escaping and least-privilege ACLs | containers | `./run.sh` |
| `03-protocols/06-09-sync-federation` | [[09 - Sync vs Federation vs Authenticating Against LDAP]] | LDAP to Kratos: sync, password migration and live bind | Ory, containers | `./run.sh` |
| `03-protocols/07-01-joiner-mover-leaver` | [[01 - Joiner, Mover, Leaver]] | Joiner, mover and leaver events against Kratos | Ory | `./run.sh` |
| `03-protocols/07-02-scim-server` | [[02 - SCIM Resources, Schemas and Endpoints]] | A toy SCIM server and its discovery endpoints | | `./run.sh` |
| `03-protocols/07-03-scim-operations` | [[03 - SCIM Operations, Filtering and Pagination]] | SCIM create, patch, filter and paginate | | `./run.sh` |
| `03-protocols/07-04-event-driven-provisioning` | [[04 - Provisioning Strategies]] | Event-driven provisioning from Polis SCIM into Kratos | Ory, containers | `./run.sh` |
| `03-protocols/07-05-identity-resolution` | [[05 - Identity Resolution]] | Matching incoming identities to existing ones in Kratos | Ory | `./run.sh` |
| `03-protocols/07-06-offboarding` | [[06 - Offboarding Done Completely]] | Every place a leaver's access survives in Kratos and Hydra | Ory | `./run.sh` |
| `03-protocols/07-07-audit-events` | [[07 - Audit Trails and Identity Events]] | Identity events and traces from Kratos and Hydra in Jaeger | Ory, containers | `./run.sh` |
| `03-protocols/08-01-secret-sprawl` | [[01 - Machine Identity Basics]] | Secrets baked into an image and git history, then found | containers | `./run.sh` |
| `03-protocols/08-02-k8s-sa-tokens` | [[02 - Kubernetes ServiceAccount Tokens]] | Bound ServiceAccount tokens on a throwaway k3s API server | Ory, containers, kubectl | `./run.sh` |
| `03-protocols/08-03-ci-workload-federation` | [[03 - CI and CD Workload Identity Federation]] | CI OIDC tokens trusted by Hydra through the JWT bearer grant | Ory | `./run.sh` |
| `03-protocols/08-04-mtls-spiffe` | [[04 - mTLS and SPIFFE]] | SPIRE-issued SVIDs and mTLS between three workloads | containers | `./run.sh` |
| `03-protocols/08-05-s2s-patterns` | [[05 - Service-to-Service Authentication Patterns]] | Service-to-service patterns with Hydra-issued tokens | Ory | `./run.sh` |

### 04 Ory Stack

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `04-ory/00-01-ecosystem-map` | [[01 - The Ory Ecosystem Map]] | Kratos, Hydra, Keto and Oathkeeper answering one request | Ory | `./run.sh` |
| `04-ory/01-01-what-kratos-is` | [[01 - What Kratos Is]] | Migrations, registration, login and what Kratos stores | Ory | `./run.sh` |
| `04-ory/01-02-identity-schemas` | [[02 - Identity Schemas and Traits]] | What an identity schema accepts and rejects | Ory | `./run.sh` |
| `04-ory/01-03-self-service-flows` | [[03 - Self-Service Flows Explained]] | Browser and API self-service flows | Ory | `./run.sh` |
| `04-ory/01-04-registration-login` | [[04 - Registration and Login]] | Registration and login request by request, login timing, and the account-enumeration setting | Ory | `./run.sh`; `./timing.sh`; `./enumeration.sh` |
| `04-ory/01-05-sessions` | [[05 - Sessions, Cookies and Tokens in Kratos]] | Session cookies, session tokens and their lifetimes | Ory | `./run.sh` |
| `04-ory/01-06-recovery-verification` | [[06 - Recovery and Verification]] | Recovery and verification flows, browser and native | Ory | `./run.sh`; `./native.sh` |
| `04-ory/01-07-social-sign-in` | [[07 - Social Sign-In and Account Linking]] | Social sign-in through a Hydra IdP and account linking | Ory | `./run.sh` |
| `04-ory/01-08-mfa-passkeys` | [[08 - MFA, Passkeys and Step-Up in Kratos]] | TOTP, passkeys and AAL step-up in Kratos | Ory | `./run.sh` |
| `04-ory/01-09-hooks` | [[09 - Hooks, Webhooks and Customization]] | Kratos hooks and web hooks with a receiver | Ory | `./run.sh` |
| `04-ory/01-10-admin-api` | [[10 - Admin APIs and Identity Management]] | Identity management through the admin API | Ory | `./run.sh` |
| `04-ory/01-11-config` | [[11 - Kratos Configuration Walkthrough]] | Configuration, environment overrides and broken configs | Ory, Kratos source (`KRATOS_SRC`, cloned by `build-ory.sh` into `src/kratos`) | `./run.sh` |
| `04-ory/01-12-persistence` | [[12 - Kratos Persistence and Database Model]] | Kratos on PostgreSQL: migrations and tables | Ory, containers | `./run.sh` |
| `04-ory/01-13-frontend` | [[13 - Building a Frontend for Kratos]] | A Go frontend and the Ory reference UI for Kratos | Ory, containers, Chrome | `./run.sh` |
| `04-ory/01-14-running` | [[14 - Running and Debugging Kratos]] | Kratos with Compose, and the Helm chart on a throwaway API server | containers, kubectl, helm | `compose/run.sh`; `helm/run.sh` |
| `04-ory/02-01-what-hydra-is` | [[01 - What Hydra Is]] | Hydra's schema, discovery, ports and the login handoff | Ory | `./run.sh` |
| `04-ory/02-02-clients` | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] | Client defaults, validation, redirect matching and scopes | Ory | `./run.sh` |
| `04-ory/02-03-login-consent` | [[03 - The Login and Consent Challenge Flow]] | Login and consent challenges, skip and remember | Ory | `./run.sh` |
| `04-ory/02-04-auth-code-pkce` | [[04 - Authorization Code with PKCE in Hydra]] | The code flow with PKCE in Hydra, and a CLI client | Ory | `./run.sh` |
| `04-ory/02-05-grants` | [[05 - Client Credentials, Refresh Tokens and Other Grants]] | Client credentials, refresh and the JWT bearer grant | Ory | `./run.sh` |
| `04-ory/02-06-tokens` | [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] | Opaque and JWT tokens, introspection and revocation | Ory | `./run.sh` |
| `04-ory/02-07-jwks-rotation` | [[07 - Hydra JWKS and Key Rotation]] | Key rotation in Hydra and verifiers with different caches | Ory | `./run.sh` |
| `04-ory/02-08-logout` | [[08 - Logout in Hydra]] | Front-channel and back-channel logout in Hydra | Ory | `./run.sh` |
| `04-ory/02-09-hydra-kratos` | [[09 - Hydra and Kratos Together]] | Kratos as Hydra's login and consent provider | Ory | `./run.sh` |
| `04-ory/02-10-config-deploy` | [[10 - Hydra Configuration, Database and Deployment]] | Hydra on PostgreSQL, and the Helm chart rendered | Ory, containers, helm | `./run.sh`; `helm/helm.sh` |
| `04-ory/02-11-mistakes` | [[11 - Common Hydra Mistakes and Debugging]] | Common Hydra mistakes and the errors they produce | Ory | `./run.sh` |
| `04-ory/03-01-authz-models` | [[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]] | RBAC, ABAC, ReBAC and PBAC on one example | containers, opa (install with `../03-07-comparisons/tools.sh`, or pass `OPA=` / `TOOLS=`) | `./run.sh` |
| `04-ory/03-02-zanzibar` | [[02 - Zanzibar in Plain English]] | Tuples, check and expand, and consistency tokens | containers | `./run.sh` |
| `04-ory/03-03-data-model` | [[03 - Namespaces, Relations, Tuples and Subject Sets]] | Namespaces, relations, tuples and subject sets in Keto | containers | `./run.sh` |
| `04-ory/03-04-opl` | [[04 - The Ory Permission Language]] | OPL syntax and type checks and operator precedence | containers | `./run.sh` |
| `04-ory/03-05-check-expand-list` | [[05 - Check, Expand, List and Graph Traversal]] | Check, expand, list and traversal limits | containers | `./run.sh` |
| `04-ory/03-06-cookbook` | [[06 - Keto Modeling Cookbook]] | Keto models for common cases, multi-tenant included | Ory, containers | `./run.sh` |
| `04-ory/03-07-comparisons` | [[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]] | One policy in Keto, OpenFGA, SpiceDB, OPA, Cedar and Casbin | containers | `./run.sh` |
| `04-ory/03-08-deploy-test` | [[08 - Keto APIs, Deployment and Testing]] | Keto migrations, ports, APIs, and the chart rendered | containers, helm | `./run.sh`; `helm/render.sh` |
| `04-ory/03-09-integration` | [[09 - Integrating Keto into Apps and Gateways]] | Keto in an app and behind Oathkeeper | Ory, containers | `./run.sh` |
| `04-ory/04-01-proxy-vs-decision` | [[01 - What Oathkeeper Is]] | Oathkeeper as reverse proxy and as decision API | Ory, containers | `./run.sh` |
| `04-ory/04-02-rules` | [[02 - Oathkeeper Rules]] | Rule matching, authenticators, authorizers and mutators | Ory, containers | `./run.sh` |
| `04-ory/04-03-edge-patterns` | [[03 - Edge Authentication Patterns]] | JWT, introspection and session authenticators at the edge | Ory, containers | `./run.sh` |
| `04-ory/04-04-envoy-ext-authz` | [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] | Envoy ext_authz in front of Oathkeeper | Ory, containers | `./run.sh` |
| `04-ory/05-01-polis-saml-sso` | [[01 - Ory Polis - Enterprise SSO as OAuth]] | SAML SSO from Keycloak through Polis into Kratos | Ory, containers | `./run.sh` |
| `04-ory/05-02-polis-directory-sync` | [[02 - Polis Directory Sync]] | SCIM directory sync into Polis | containers | `./run.sh` |
| `04-ory/05-03-identity-migration` | [[03 - Ory Network vs Self-Hosted vs Enterprise License]] | Exporting and importing Kratos identities with credentials | Ory | `./run.sh` |

### 05 Architecture Patterns

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `05-patterns/01-kratos-only` | [[01 - Single Web App with Kratos Only]] | A web app with Kratos sessions only | Ory | `./run.sh` |
| `05-patterns/02-hydra-tokens` | [[02 - Web App and APIs with Hydra Tokens]] | A web app and APIs with Hydra-issued tokens | Ory | `./run.sh` |
| `05-patterns/03-web-mobile-apis` | [[03 - Web, Mobile and Backend APIs]] | Web, mobile and backend API clients on one stack | Ory | `./run.sh` |
| `05-patterns/04-b2b-saas` | [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] | Two customer SAML IdPs through Polis into Kratos | Ory, containers | `./run.sh` |
| `05-patterns/05-enterprise-sso` | [[05 - Enterprise SSO with SAML and OIDC]] | Enterprise SAML and OIDC IdPs side by side | Ory, containers | `./run.sh` |
| `05-patterns/06-s2s` | [[06 - Internal Microservices and Service-to-Service Auth]] | User sessions and service tokens across microservices | Ory, containers | `./run.sh` |
| `05-patterns/07-keto-permissions` | [[07 - Fine-Grained Permissions with Keto]] | Fine-grained permissions with Keto | containers | `./run.sh` |
| `05-patterns/08-gateway-authz` | [[08 - API Gateway Authorization]] | Envoy, Oathkeeper and Keto at the gateway | Ory, containers | `./run.sh` |
| `05-patterns/09-legacy-migration` | [[09 - Migrating a Legacy Session App to Ory]] | Moving a legacy session app to Kratos | Ory | `./run.sh` |
| `05-patterns/10-vendor-migration` | [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]] | Migrating users and password hashes from Keycloak to Kratos | Ory, containers | `./run.sh` |
| `05-patterns/11-cli-automation` | [[11 - CLI and Automation Access]] | CLI and automation access with Hydra | Ory | `./run.sh` |
| `05-patterns/12-platform-sso` | [[12 - Self-Hosted Platform SSO]] | SSO for self-hosted platform tools | Ory, containers | `./run.sh` |

### 06 Hands-On Labs

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `06-labs/lab-00-environment` | [[Lab 00 - Environment Setup]] | Tool checks and a throwaway k3d cluster for the labs | Ory, containers, kubectl, k3d | `./check-tools.sh`; `./cluster.sh` |
| `06-labs/lab-01-sessions` | [[Lab 01 - Sessions and Cookies from Scratch]] | A session app driven by curl and Chrome | Chrome | `./run.sh` |
| `06-labs/lab-02-csrf` | [[Lab 02 - Break and Fix CSRF]] | CSRF broken and fixed in an app, then in Kratos | Ory, Chrome | `app/run.sh`; `kratos/run.sh` |
| `06-labs/lab-03-naive-jwt` | [[Lab 03 - Naive JWT Validation and How It Fails]] | Forged tokens against a naive API, fixed one by one | Ory | `./run.sh` |
| `06-labs/lab-04-pkce-by-hand` | [[Lab 04 - OAuth Code Flow with PKCE by Hand]] | The code flow with PKCE, step by step | Ory, Chrome | `./run.sh`; `./lab.sh` |
| `06-labs/lab-05-oidc-login` | [[Lab 05 - OIDC Login Against a Local IdP]] | OIDC login against a local Hydra | Ory, Chrome | `./run.sh`; `./lab.sh` |
| `06-labs/lab-06-tokens` | [[Lab 06 - Decoding and Validating Tokens]] | Decoding and validating real Hydra tokens | Ory | `./run.sh` |
| `06-labs/lab-07-kratos` | [[Lab 07 - Kratos End to End]] | Kratos end to end with Mailpit and the reference UI | Ory, containers, Chrome | `./run.sh` |
| `06-labs/lab-08-hydra-pkce` | [[Lab 08 - Hydra Authorization Code with PKCE]] | The code flow with PKCE through Hydra | Ory, Chrome | `./run.sh` |
| `06-labs/lab-09-hydra-kratos` | [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] | Kratos as Hydra's login and consent provider | Ory, containers, Chrome | `./run.sh` |
| `06-labs/lab-10-keto-tenants` | [[Lab 10 - Multi-Tenant Authorization in Keto]] | A multi-tenant documents API on Kratos and Keto with a tenant guard | Ory, containers | `./run.sh` |
| `06-labs/lab-11-oathkeeper-api` | [[Lab 11 - Protecting an API with Oathkeeper]] | Oathkeeper as a reverse proxy and as Envoy's `ext_authz` service in front of an API, with Hydra tokens and Keto | Ory, containers | `./run.sh` |
| `06-labs/lab-12-oidc-federation` | [[Lab 12 - Federating GitHub and Keycloak via OIDC]] | Kratos federating Keycloak, GitHub and a GitHub stand-in | Ory, containers, Java 21 | `./run.sh` |
| `06-labs/lab-13-polis-saml` | [[Lab 13 - SAML SSO Through Polis]] | Keycloak SAML through a hardened Polis into Kratos | Ory, containers | `./run.sh` |
| `06-labs/lab-14-openldap` | [[Lab 14 - LDAP with OpenLDAP]] | OpenLDAP binds and searches, Keycloak federating the directory, and migrating its users into Kratos | Ory, containers, Java 21 | `./run.sh` |
| `06-labs/lab-15-scim` | [[Lab 15 - SCIM Provisioning]] | SCIM provisioning through Polis | Ory, containers | `./run.sh` |
| `06-labs/lab-16-attack` | [[Lab 16 - Attack Lab]] | Eight attacks against local Kratos, Hydra and Oathkeeper, each followed by its fix | Ory, containers | `./run.sh` |
| `06-labs/lab-17-cli-device` | [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] | A Go CLI logging in to Hydra with loopback PKCE and the device grant, storing and revoking tokens | Ory, Chrome | `./run.sh` |
| `06-labs/lab-18-workload-identity` | [[Lab 18 - Workload Identity]] | Workload identity with the JWT bearer grant | Ory, containers, kubectl | `./run.sh` |
| `06-labs/lab-19-dpop` | [[Lab 19 - Sender-Constrained Tokens with DPoP]] | DPoP built from scratch in Go: bound tokens, nonces and the replay cache, next to Hydra | Ory | `./run.sh` |

### 07 Debugging and Operations

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `07-ops/00-tools` | shared by 07 Debugging and Operations | HAR recorder, viewer and sanitiser for Chrome | Chrome | used by the demos below |
| `07-ops/01-devtools` | [[01 - Browser DevTools for Identity]] | A Kratos login as DevTools records it | Ory, Chrome | `./run.sh` |
| `07-ops/02-tokens` | [[02 - Inspecting and Validating Tokens Safely]] | Inspecting and validating Hydra tokens locally | Ory | `./run.sh` |
| `07-ops/03-redirect-chains` | [[03 - Tracing OAuth and OIDC Redirect Chains]] | A Hydra and Kratos login traced hop by hop | Ory, Chrome | `./run.sh` |
| `07-ops/04-saml-messages` | [[04 - Reading SAML Messages]] | SAML logins against Keycloak captured and decoded | Chrome, Java 21 | `./run.sh` |
| `07-ops/05-ldap-binds` | [[05 - Debugging LDAP Binds and Searches]] | An app's LDAP login, step by step, and its failures | containers | `./run.sh` |
| `07-ops/06-ory-logs` | [[06 - Reading Ory Logs and Errors]] | Common Kratos, Hydra and Oathkeeper errors in the logs | Ory | `./run.sh` |
| `07-ops/07-usual-suspects` | [[07 - The Usual Suspects]] | Cookie, CORS, CSRF, redirect, issuer and clock problems | Ory, Chrome | `./browser.sh`; `./tokens.sh` |
| `07-ops/08-session-loss` | [[08 - Session Loss After Deployment and Other Production Surprises]] | Session loss after deploys: secrets, replicas, rotation, TLS and base URL | Ory | `./run.sh`; `./hydra.sh`; `./hydra-tls.sh` |
| `07-ops/09-kubernetes` | [[09 - Running Ory on Kubernetes]] | Helm install and upgrade, and the official images inspected | containers, kubectl, helm | `./helm-lifecycle.sh`; `./image-patch.sh` |
| `07-ops/10-databases` | [[10 - Databases, Migrations and Backups]] | Upgrade and restore drills on PostgreSQL | containers, kubectl | `./upgrade-drill.sh`; `./restore-drill.sh`; `./cnpg-shape.sh` |
| `07-ops/11-observability` | [[11 - Observability for Identity]] | Metrics, logs and identity events from Kratos and Hydra | Ory, containers | `./run.sh` |
| `07-ops/12-incident-response` | [[12 - Incident Response for Identity]] | Three identity incidents and the response steps | Ory | `./run.sh` |

### 08 Security Threat Models

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `08-threat-models/00-how-threat-models-work` | [[00 - How These Threat Models Work]] | Lints the worked threat models | | `./run.sh` |
| `08-threat-models/01-password-authentication` | [[01 - Threat Model - Password Authentication]] | Password login threats checked against Kratos | Ory | `./run.sh` |
| `08-threat-models/02-session-cookies` | [[02 - Threat Model - Session Cookies]] | Session cookie threats checked against Kratos | Ory | `./run.sh` |
| `08-threat-models/03-oauth-clients` | [[03 - Threat Model - OAuth Clients]] | An audit of a fleet of Hydra clients | Ory | `./run.sh` |
| `08-threat-models/04-public-spa` | [[04 - Threat Model - Public Single-Page Apps]] | One XSS in a browser-only OAuth client | Ory, Chrome | `./run.sh` |
| `08-threat-models/05-mobile-apps` | [[05 - Threat Model - Mobile Apps]] | A public native client and its redirect URIs | Ory | `./run.sh` |
| `08-threat-models/06-bff` | [[06 - Threat Model - Backend for Frontend]] | A BFF in front of Hydra | Ory | `./run.sh` |
| `08-threat-models/07-m2m` | [[07 - Threat Model - Machine-to-Machine Services]] | Machine-to-machine calls with JWT access tokens | Ory | `./run.sh` |
| `08-threat-models/08-saml-federation` | [[08 - Threat Model - Enterprise SAML Federation]] | Two customer SAML IdPs through Polis | Ory, containers | `./run.sh` |
| `08-threat-models/09-oidc-federation` | [[09 - Threat Model - OIDC Federation]] | Kratos as a relying party of two OIDC providers | Ory | `./run.sh` |
| `08-threat-models/10-ldap-enterprise` | [[10 - Threat Model - LDAP-Connected Enterprises]] | OpenLDAP with password policy behind a login bridge | Ory, containers | `./run.sh` |
| `08-threat-models/11-multi-tenant-saas` | [[11 - Threat Model - Multi-Tenant SaaS]] | Tenant isolation across Kratos and Keto | Ory, containers | `./run.sh` |
| `08-threat-models/12-admin-users` | [[12 - Threat Model - Privileged and Admin Users]] | What admin access to Kratos and Hydra is worth | Ory | `./run.sh` |
| `08-threat-models/13-service-accounts` | [[13 - Threat Model - API Keys and Service Accounts]] | Service accounts as Hydra OAuth clients | Ory | `./run.sh` |
| `08-threat-models/14-token-storage` | [[14 - Threat Model - Token Storage in Browsers and Mobile]] | Which browser storage an injected script can read | Chrome | `./run.sh` |
| `08-threat-models/15-cli-ci` | [[15 - Threat Model - CLI Tools and CI Pipelines]] | Where a CLI or CI job leaks a token on Linux | Ory | `./run.sh` |

### 10 Capstone - Homelab Identity Platform

| Folder | Chapter | What it shows | Needs | Run |
|---|---|---|---|---|
| `10-capstone/01-inventory` | [[01 - Capstone Requirements and Inventory]] | Read-only inventory of the homelab | | `./inventory.sh` |
| `10-capstone/02-trust-boundaries` | [[02 - Capstone Architecture Options and Trust Boundaries]] | Trust-boundary checks for the candidate architectures | Ory | `./run.sh` |
| `10-capstone/03-identity-schema` | [[03 - Capstone Identity Schema and Data Model]] | Validates the candidate identity schema and data model | Ory | `./run.sh` |
| `10-capstone/04-api-contracts` | [[04 - Capstone API Contracts]] | Contract tests against Hydra and Keto | Ory | `./run.sh` |
| `10-capstone/05-sequences` | [[05 - Capstone Sequence Diagrams]] | Traces every capstone path through the stack | Ory | `./run.sh` |
| `10-capstone/06-flux-deploy` | [[06 - Deploying Kratos and Hydra with Flux]] | Validates the Flux manifests on a throwaway API server | Ory, containers, kubectl | `./validate.sh` |
| `10-capstone/07-github-federation` | [[07 - Federating GitHub]] | Validates the GitHub federation components | Ory, containers, kubectl | `./run.sh` |
| `10-capstone/08-login-wall` | [[08 - Login Wall for vmui and VictoriaLogs]] | Three login walls rendered by Envoy Gateway and run in Envoy in front of VictoriaMetrics and VictoriaLogs | Ory, containers, kubectl, helm, flux | `./run.sh` |
| `10-capstone/09-grafana-airflow-oidc` | [[09 - Grafana and Airflow via OIDC]] | Grafana and Airflow as OIDC clients of Hydra, with the real images | Ory, containers, kubectl, helm, flux | `./run.sh` |
| `10-capstone/10-own-tools` | [[10 - Securing Your Own Tools, APIs and CLIs]] | Go authentication middleware with a CLI, CI and in-cluster callers against Hydra and Keto | Ory | `./run.sh` |
| `10-capstone/11-threat-model` | [[11 - Capstone Security Review and Threat Model]] | Lints the threat model, then runs the test harness by threat (with read-only live checks of the public hostnames) | Ory | `./run.sh` |
| `10-capstone/12-test-plan` | [[12 - Capstone Test Plan]] | The capstone test harness: configuration, local, live and manual checks | Ory | `./run.sh` (options in the chapter) |
| `10-capstone/13-operations` | [[13 - Operating Identity in the Homelab]] | Day-2 drill of the capstone runbooks | Ory, containers | `./run.sh` |
| `10-capstone/14-b2b` | [[14 - Extending to Multi-Tenant B2B]] | Polis with default and hardened settings, tenant-qualified Keto IDs, pool versus silo on PostgreSQL | containers | `./run.sh` |

## Running with Podman

The scripts call the plain `docker` CLI (many through `DOCKER=${DOCKER:-docker}`), so rootless Podman works through its Docker-compatible socket:

```bash
systemctl --user enable --now podman.socket
export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock
docker version   # the Docker CLI now talks to Podman
```

`docker compose` works the same way. Things that differ from Docker:

- Rootless Podman publishes only ports 1024 and above, so every demo binds `127.0.0.1` on a high port.
- Short image names such as `oryd/keto:v26.2.0` must resolve to `docker.io`; set `unqualified-search-registries = ["docker.io"]` in `~/.config/containers/registries.conf` if yours do not.
- Containers reach services on the host with `--network host`, or through `host.containers.internal` (or `--add-host=host.docker.internal:host-gateway`).
- Demos name their containers and remove them on exit. If a run is interrupted, `docker ps -a` shows what is left; remove it with `docker rm -f <name>`.

## Kubernetes caveat

A few demos need a Kubernetes API (`04-ory/01-14-running/helm`, `03-protocols/08-02-k8s-sa-tokens`, `07-ops/09-kubernetes`, `07-ops/10-databases/cnpg-shape.sh`, Lab 00, Lab 18 and the capstone validators). Each starts its own throwaway k3s container (or the k3d cluster from [[Lab 00 - Environment Setup]]), writes its own kubeconfig into a `tmp.*` folder and points `KUBECONFIG` (or `kubectl --kubeconfig`) at it, so it never reads `~/.kube/config`. Do not "simplify" a script by removing that line or by running its `kubectl` or `helm` commands by hand in a shell where your default context points at a real cluster: `helm upgrade --install` and `kubectl apply` would then change that cluster. Check with `kubectl config current-context` before running anything by hand. The capstone chapters describe changes to the real homelab as instructions; no demo applies them.
