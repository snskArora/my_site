#iam-ory #patterns #kratos

# Enterprise SSO with SAML and OIDC

> [!abstract] What you will learn
> - The architecture for accepting enterprise single sign-on (SSO) from customer or partner identity providers (IdPs) that speak either SAML 2.0 or OpenID Connect (OIDC), with open-source Ory: SAML terminated at Ory Polis, OIDC straight into Kratos, one session model behind both.
> - The actors and trust boundaries of each leg, and the exact request flows for SP-initiated SAML, OIDC, re-login, logout and a signing-key rollover.
> - Where each validation and decision lives: assertion checks in Polis, ID token checks and the claims mapper in Kratos, subject choice at onboarding, session policy in Kratos and the app.
> - What to agree with each customer at onboarding (entity IDs, ACS and redirect URLs, NameID format, attributes, certificates) and what Polis and Kratos store as a result.
> - A captured run with Keycloak 26.8.2 playing a SAML customer and an OIDC customer, Polis 26.2.0 hardened, and Kratos v26.2.0: persistent NameIDs, exact redirect matching, redacted traces, local-only logout, and a key rollover that breaks SAML but not OIDC.
> - Failure modes with safe fallbacks, plus implementation and security review checklists.

## The problem

Ravi runs identity for PrintShop. Two customers connect this quarter. Acme's IT team runs an IdP configured for SAML (Security Assertion Markup Language) and sends an XML metadata file. Globex's runs one that speaks OIDC and sends an issuer URL, a client ID and a secret. Both expect their employees to click "Sign in with company SSO" and land in PrintShop with nothing else to remember. Both will rotate keys, rename people and occasionally break their own IdP, and both will ask "when Asha logs out, is she logged out?".

[[10 - SAML vs OIDC]] explains why you will have to accept both protocols and recommends terminating SAML in one component and using OIDC everywhere behind it. In open-source Ory, that component is Ory Polis: it is the SAML service provider (SP, the party that consumes assertions) for each SAML customer and presents each connection to Kratos as an OAuth 2.0 and OIDC provider ([[01 - Ory Polis - Enterprise SSO as OAuth]]). OIDC customers can connect to Kratos directly as `generic` providers ([[07 - Social Sign-In and Account Linking]]). This pattern is about running those connections well: what to configure, what to agree, what to validate and what fails.

[[04 - Multi-Tenant B2B SaaS with Customer IdPs]] adds the tenant layer on top (discovery, tenant binding, deprovisioning through SCIM, the System for Cross-domain Identity Management). The same design also serves a single company federating with a few partners.

## Architecture

```mermaid
flowchart LR
    subgraph Br["Employee browsers (untrusted carrier)"]
        B["Asha (Acme), Gita (Globex)"]
    end
    subgraph SAMLC["SAML customer"]
        AI["Acme IdP: metadata, signing certificate, persistent NameID"]
    end
    subgraph OIDCC["OIDC customer"]
        GI["Globex IdP: discovery, JWKS, client kratos"]
    end
    subgraph Edge["SAML edge"]
        PO["Polis sso.example.com: ACS, OAuth endpoints, per-connection metadata"]
        PDB[("Polis DB: connections, sessions, codes, redacted traces")]
    end
    subgraph Core["Identity core"]
        KP["Kratos public auth.example.com: providers acme (Polis) and globex (direct), mappers"]
        KDB[("Kratos DB: identities provider:subject, sessions")]
    end
    APP["App app.example.com: sessions only"]
    B <-->|"SAML: AuthnRequest, signed Response (POST binding)"| AI
    B <-->|"OAuth to Polis, then SAML to IdP"| PO
    B <-->|"OIDC authorization code"| GI
    B <-->|"login flow, session cookie"| KP
    KP -->|"code to tokens, Polis JWKS"| PO
    KP -->|"code to tokens, IdP JWKS"| GI
    PO --- PDB
    KP --- KDB
    APP -->|"whoami"| KP
```

Only Polis parses XML or holds SAML certificates. Kratos sees two OIDC providers that look the same from its side; the app sees Kratos sessions and never a SAML or OIDC message.

### Options for OIDC customers

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Direct to Kratos | `generic` provider with the customer's issuer URL | One hop fewer; Kratos uses discovery, JWKS (JSON Web Key Set) refresh and PKCE automatically; the customer's stable `sub` is the subject | Each provider is Kratos configuration; mapper per customer |
| B. Through Polis | A Polis OIDC connection (Polis creates OIDC connections as well as SAML ones, `npm/src/controller/connection/oidc.ts`) | Every customer looks the same to Kratos and to onboarding tooling; Polis setup links work for both | Polis's OAuth leg weaknesses apply to every customer ([[01 - Ory Polis - Enterprise SSO as OAuth]]); one more component in the path |

The verification uses A. Either way, the mapper rules are the same.

## Actors and trust boundaries

| Actor | Trusted for | Not trusted for |
|---|---|---|
| Acme's and Globex's IdPs | Authenticating their own employees; their MFA (multi-factor authentication) and joiner-leaver processes are theirs ([[08 - Threat Model - Enterprise SAML Federation]], R3) | Addresses outside their verified domains; uptime |
| Customer IT administrators | Sending correct metadata and client details | Metadata sent by unauthenticated email without out-of-band confirmation |
| Polis | Validating SAML signatures, audience and time window per connection; issuing short-lived ID tokens | Replay protection and exact audience matching in 26.2.0 ([[08 - Threat Model - Enterprise SAML Federation]], T1 and T2) |
| Kratos | Validating ID tokens (issuer, audience, signature, expiry; verified in [[09 - Threat Model - OIDC Federation]]), running the mapper, keeping sessions | Knowing anything the mapper did not write |
| Browser | Carrying messages | Content: SAML responses and codes pass through it and through anything installed in it |
| Ravi and the onboarding automation | Creating connections through admin APIs | Changing connections without review ([[12 - Threat Model - Privileged and Admin Users]]) |

The boundaries:

1. **Browser to Polis's ACS** (assertion consumer service, `EXTERNAL_URL/api/oauth/saml`). The response may be replayed, edited, addressed to another SP, or unsolicited.
2. **Customer IdP to Polis, through metadata.** Polis trusts every signing certificate in the connection's metadata.
3. **Polis to Kratos.** Kratos trusts Polis's ID token signature, issuer and audience (the connection's client ID).
4. **Customer OIDC IdP to Kratos.** Kratos trusts the IdP's discovery document and JWKS for that provider entry.
5. **Upstream claims to local identity** (the mapper). The point where "the IdP said" becomes "we believe".
6. **Operators to the Polis and Kratos admin APIs.** Changing a connection changes who can log in.

## Request flow

### SP-initiated SAML through Polis

```mermaid
sequenceDiagram
    participant B as Browser
    participant K as Kratos
    participant P as Polis
    participant I as Acme IdP (SAML)
    B->>K: POST login flow, provider=acme
    K-->>B: 303 Polis /api/oauth/authorize (client_id, state, PKCE S256)
    B->>P: GET authorize
    Note over P: exact redirect_uri check (OPENID_REDIRECT_EXACT_MATCH)
    P-->>B: 302 IdP with SAMLRequest (Issuer = SAML_AUDIENCE) and RelayState
    B->>I: GET SSO endpoint, login
    I-->>B: auto-post form: SAMLResponse signed, NameID persistent
    B->>P: POST /api/oauth/saml
    Note over P: signature, audience, time window, InResponseTo, then single-use session
    P-->>B: 302 Kratos callback with code
    B->>K: GET /self-service/methods/oidc/callback/acme
    K->>P: POST /api/oauth/token (code, client secret, verifier)
    P-->>K: ID token iss=Polis aud=clientID sub=NameID, lifetime 300 s
    Note over K: acme mapper: domain rule, traits, metadata_public
    K-->>B: session cookie
```

### OIDC straight to Kratos

The same shape with one protocol: Kratos redirects to the customer's authorization endpoint with `state`, `nonce` and PKCE (Proof Key for Code Exchange), the customer's IdP returns a code to Kratos's callback, and Kratos redeems it at the customer's token endpoint and validates the ID token against the customer's JWKS ([[02 - ID Tokens and Their Validation]], [[05 - state, nonce and PKCE - Who Protects Against What]]). The subject is the IdP's `sub`.

### IdP-initiated SAML

Users clicking a PrintShop tile in their company portal produce an unsolicited response, with no request to bind it to. Polis refuses these unless `IDP_ENABLED=true` (`oauth.ts`: `if (!this.opts.idpEnabled && isIdPFlow)`), and the run shows the refusal. The safer way to support portal tiles is a tile that points at an app URL which starts an SP-initiated login ([[07 - IdP-Initiated SSO and RelayState]]).

### Logout

Kratos's logout ends the Kratos session. It does not tell Polis or the customer's IdP, and the customer's IdP session survives: the next login goes through without a password (section 3 of the run). The Polis build contains SAML single logout endpoints (`api/logout` and `api/logout/callback`, with `createRequest` in `npm/src/controller/logout.ts`), but nothing in Kratos's `generic` provider calls them. Treat logout as local, keep Kratos sessions reasonably short for enterprise users, and do not promise global logout ([[09 - Single Logout and Its Limits]], [[06 - Logout and Why It Is Hard]]).

### Signing-key rollover

SAML and OIDC rotate keys differently, and the difference is operationally decisive:

| | SAML customer via Polis | OIDC customer via Kratos |
|---|---|---|
| Where the trusted key lives | A copy of the IdP's metadata in the Polis connection | The IdP's JWKS URL, fetched by Kratos |
| What happens when the IdP signs with a new key | Polis rejects every login until the connection's metadata is updated (section 5) | Kratos's verifier fetches the IdP's JWKS (go-oidc remote key set, `provider_generic_oidc.go`) and picks up the new key; nothing to do (section 5) |
| Safe procedure | Customer publishes the new certificate as passive first; you update the connection; then they activate it ([[04 - Metadata and Certificates]]) | Customer publishes the new key in JWKS before signing with it |
| Automation | A connection created or updated with `metadataUrl` fetches metadata at that moment (`saml.ts`); I found no periodic refresh in Polis's source, so schedule a `PATCH /api/v1/sso` yourself | Built in |

## What to agree at onboarding

| Item | SAML customer | OIDC customer |
|---|---|---|
| Your identity towards them | SP entity ID: Polis's `SAML_AUDIENCE`, a unique value such as `urn:uuid:…` (never the default `https://saml.boxyhq.com`) | Client ID they issue to Kratos |
| Where responses go | ACS: `EXTERNAL_URL/api/oauth/saml`, HTTP-POST binding | Redirect URI: `https://auth.example.com/self-service/methods/oidc/callback/<provider id>`, exact |
| Their identity towards you | IdP metadata (entity ID, SSO URL, signing certificates), preferably from an HTTPS metadata URL | Issuer URL (discovery) |
| Subject | Persistent, opaque NameID | `sub` (stable by definition, [OIDC Core §5.7](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability)) |
| Attributes | `email`, `firstName`, `lastName` (names Polis maps in `npm/src/saml/claims.ts`), optionally groups | `email`, `email_verified`, `name` via scopes `openid email profile` |
| Signing | Response and assertion signed | ID token signed with an asymmetric algorithm |
| Key rollover | Next certificate in metadata before switching; notify you | New key in JWKS before signing |
| Verified domains | DNS proof for each email domain the IdP may assert | Same |
| Contacts | Who confirms metadata changes out of band | Who rotates the client secret |

Polis's build contains `api/well-known/sp-metadata` and `api/well-known/saml.cer` routes for handing your SP details to customers, and setup links (`/api/v1/sso/setuplinks`) let a customer's admin enter their own metadata. Prefer setup links or a metadata URL over files sent by email.

> [!question] Verify against current documentation
> The public paths of Polis's well-known routes and setup links come from the 26.2.0 build's route list; check them in the release you deploy before giving URLs to customers.

## Where each decision lives

| Decision | Lives in | Mechanism | Notes |
|---|---|---|---|
| Is the SAML response genuine and fresh | Polis | Signature against connection certificates, audience, `Conditions` with 10 minutes of skew, `InResponseTo` if present, single-use login session | Known gaps in 26.2.0: replay into another login and prefix audience matching ([[08 - Threat Model - Enterprise SAML Federation]]) |
| May this redirect URI receive codes | Polis | Exact match with `OPENID_REDIRECT_EXACT_MATCH=true`; origin only by default | Verified both ways ([[01 - Ory Polis - Enterprise SSO as OAuth]] and section 4 here) |
| Is the ID token genuine | Kratos | Issuer, audience, signature from JWKS, expiry, `nonce` | Same code for Polis and direct providers |
| Who is this person, stably | **Onboarding agreement** | Persistent NameID or `sub` becomes `<provider>:<subject>` | Email as subject breaks on renames and reuse ([[05 - Identity Resolution]]) |
| May the IdP assert this address | Kratos mapper | Verified-domain check; `email_verified` for OIDC | Polis passes no `email_verified`; the domain rule decides |
| How long the session lasts | Kratos, the app | `session.lifespan`, app idle timeout, re-authentication | Independent of the IdP session ([[05 - Session Lifetimes, Reauthentication and Step-Up]]) |
| Force a fresh IdP login | Polis connection `forceAuthn`, or the `forceAuthn` authorize parameter (`oauth.ts`) | SAML `ForceAuthn` in the AuthnRequest | Kratos forwards only `login_hint`, `hd`, `prompt`, `auth_type`, `acr_values` upstream |
| What the person may do | App or Keto | Groups or roles from attributes, mapped to app roles | Map deliberately; never take a customer's "admin" group as your admin |

> [!info] Standard versus implementation
> NameID formats, `Conditions`, `InResponseTo` and metadata are SAML (OASIS saml-core-2.0-os, saml-profiles-2.0-os); `sub`, `nonce` and discovery are OpenID Connect. Connections, setup links, `SAML_AUDIENCE` and the trace store are Polis's design; mappers and `<provider>:<subject>` identifiers are Kratos's.

## Storage

| Store | Contents | Sensitivity | Protection |
|---|---|---|---|
| Polis connections | IdP metadata and certificates, redirect URLs, client ID and secret, `forceAuthn` | Changing one changes who can sign in | Admin API internal, `DB_ENCRYPTION_KEY`, reviewed automation |
| Polis sessions and codes | Login state between authorize and ACS, codes, tokens | Short-lived (`DB_TTL`, 300 s default) | Database access control |
| Polis SSO traces | Failed logins; with `SSO_TRACES_REDACT=true` without `samlResponse`, `profile` or token sets | Unredacted traces hold replayable responses ([[08 - Threat Model - Enterprise SAML Federation]], T9) | Redact, short `SSO_TRACES_TTL` |
| Polis signing key | `OPENID_RSA_PRIVATE_KEY` | Mints ID tokens Kratos accepts for every SAML connection | Secret store, rotation plan |
| Kratos | Identities keyed `<provider>:<subject>`, traits, `metadata_public`, sessions, the ID token from registration (encrypted with `secrets.cipher`) | Every enterprise user | As in [[12 - Kratos Persistence and Database Model]] |
| Kratos configuration | Provider entries with client secrets and mappers | Who may log in, with which rules | Secret store; changes reviewed |

## Verifying the pattern

The verification runs Keycloak 26.8.2 as both customers: realm `acme` with a SAML client for Polis whose NameID format is `persistent`, and realm `globex` with a confidential OIDC client for Kratos. Polis 26.2.0 runs hardened: `SAML_AUDIENCE` a fresh `urn:uuid:`, `OPENID_REDIRECT_EXACT_MATCH=true`, a random `CLIENT_SECRET_VERIFIER`, `SSO_TRACES_REDACT=true`, `IDP_ENABLED` unset. Kratos v26.2.0 has provider `acme` (Polis) and provider `globex` (Keycloak directly), each with its own mapper. A Python standard-library script drives the browsers with the scripted browser from [[01 - Ory Polis - Enterprise SSO as OAuth]], and in section 5 changes Keycloak's keys through its admin API. Files: `demos/05-patterns/05-enterprise-sso/` (`run.sh`, `setup.py`, `probe.py`, `acme.jsonnet`, `globex.jsonnet`, `kratos.yml`, `identity.schema.json`).

```bash
cd "demos/05-patterns/05-enterprise-sso"
./run.sh   # Docker or Podman (export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock); ORY_BIN=/dir/with/kratos
```

Captured on 2026-11-29 with Polis 26.2.0, Keycloak 26.8.2, Kratos v26.2.0 built from the tag, Python 3.13, containers under Podman 5.4.2:

```text
run on 2026-11-29: Polis 26.2.0, Keycloak 26.8.2, Kratos master (built from the v26.2.0 tag)
== 0. Setup
  Keycloak realm acme -> 201
  Keycloak realm globex -> 201
  realm acme: SAML client for Polis (NameID format persistent) -> 201
  realm globex: OIDC client kratos (confidential, exact redirect URI) -> 201
  Keycloak realm acme: user asha <asha@acme.example.com> -> 201
  Keycloak realm globex: user gita <gita@globex.example.net> -> 201
  Polis SSO connection: tenant=acme.example.com product=app redirect=<kratos>/self-service/methods/oidc/callback/acme

== 1. Acme employee, SAML IdP through Polis (persistent NameID)
  SAMLResponse: NameID format=persistent value=G-c846d47c-025... Audience=urn:uuid:79d3... signing cert ...sTV6sclD1A==
  posted by Asha's browser: ACCEPT
  Asha: password asked=True; Kratos identity feaa1813... identifiers=['acme:G-c846d47c-0253-4c1a-a3cc-20996f2d5591'] metadata_public={'tenant': 'acme'}
      ID token Kratos got: iss=http://127.0.0.1:23320 aud=8ed042eb556c9c9f4d1b30b4782cab4df9cdddbf sub=G-c846d47c-0253-4c1a-a3cc-20996f2d5591 email=asha@acme.example.com kid=R7eAoHdPhjfM

== 2. Globex employee, OIDC IdP connected to Kratos directly (no Polis)
  Gita: password asked=True; Kratos identity 56df3ff6... identifiers=['globex:113cbf04-49a7-4b92-b2b6-5acb02d93099'] metadata_public={'tenant': 'globex'}
      ID token Kratos got: iss=http://127.0.0.1:23321/realms/globex aud=kratos sub=113cbf04-49a7-4b92-b2b6-5acb02d93099 email=gita@globex.example.net kid=DA7JcSaEIOOc

== 3. Logout is local: Asha signs out of Kratos, then signs in again
  Kratos logout -> 303; whoami afterwards -> 401
  login again: Acme's IdP asked for a password: False (its own SSO session survived); ACCEPT
  same Kratos identity as before: True

== 4. Polis hardening (OPENID_REDIRECT_EXACT_MATCH, IDP_ENABLED unset, SSO_TRACES_REDACT)
  authorize, redirect_uri = registered Kratos callback       -> 302 http://127.0.0.1:23321 (IdP)
  authorize, redirect_uri = another path on the Kratos host  -> 302 /error
  email attribute edited inside the signed assertion: REJECT  Invalid assertion signature.
  the untouched response posted unsolicited (no RelayState): REJECT  Something wrong happened. Please contact your administrator.
  trace: 'Invalid assertion signature.'     samlResponse=0 chars, profile=False
  trace: 'Redirect URL is not allowed.'     samlResponse=0 chars, profile=False

== 5. Signing key rollover, done the wrong way: each IdP activates a new key at once
  Keycloak acme: new RS256 key, active, priority 200 -> 201
  Asha's login, signed by cert ...daBzQoHxxA==: REJECT  Invalid assertion. invalid signature: the signature value ... is incorrect
  IdP metadata now lists 2 signing certificates; operator updates the Polis connection:
  PATCH /api/v1/sso (new metadata) -> 204
  Asha's login again, signed by cert ...daBzQoHxxA==: ACCEPT; same identity: True
  Keycloak globex: new RS256 key, active, priority 200 -> 201
  Keycloak signs with kid NvzBA-BBS4ew now (was DA7JcSaEIOOc); its JWKS lists 2 signing keys
  Gita, no change on the Kratos side: password asked=True; Kratos identity 56df3ff6... identifiers=['globex:113cbf04-49a7-4b92-b2b6-5acb02d93099'] metadata_public={'tenant': 'globex'}
      ID token Kratos got: iss=http://127.0.0.1:23321/realms/globex aud=kratos sub=113cbf04-49a7-4b92-b2b6-5acb02d93099 email=gita@globex.example.net kid=DA7JcSaEIOOc
  same identity: True (Kratos keeps the ID token from registration, so the kid shown above is the old one)
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Section 1, SAML through Polis.** Keycloak sent a persistent NameID (`G-…`, an opaque per-client identifier), addressed to the `urn:uuid:` audience. Polis turned it into an ID token whose `sub` is that NameID and whose `aud` is the connection's client ID, and Kratos stored the identity as `acme:G-…`. The email still arrived as an attribute and became a trait, but it is no longer the key: a rename at Acme changes the trait, not the identity.
- **Section 2, OIDC directly.** Kratos validated Keycloak's ID token itself; the identifier is `globex:<sub>`. Two protocols, one identity shape, one `metadata_public.tenant` written by each mapper.
- **Section 3, logout is local.** Kratos ended its session (`whoami` → `401`). The next login reached Acme's IdP, which did not ask for a password because its own session was alive, and Asha was back in the same Kratos identity. That is correct behaviour for federation, and it is why "log out" on a shared computer must also mean logging out at the company IdP.
- **Section 4, hardening.** With exact matching on, an authorize request for a path that is not the registered callback went to Polis's error page instead of to the IdP; the trace records "Redirect URL is not allowed.". An attribute edited inside the signed assertion failed the signature check; the untouched response posted without `RelayState` (an unsolicited, IdP-initiated post) was refused. Both traces show `samlResponse=0 chars`: redaction removed the stored copy that the threat model found replayable. Hardening narrows the attack surface but does not fix the replay or audience-prefix behaviour; those remain residual risks R1 and R2 in [[08 - Threat Model - Enterprise SAML Federation]].
- **Section 5, rollover.** Acme's IdP activated a new key immediately (the wrong way) and Polis rejected the next login with an invalid signature: for a real customer, an outage for every employee. After the operator updated the connection with the IdP's current metadata (two certificates), the same login succeeded with the new key and the same Kratos identity. Globex's IdP did the same thing with its OIDC key and nothing broke: Kratos validated the ID token from the new key without any change. Kratos keeps the ID token from registration in the credential, so the `kid` printed on that line is the original one; Keycloak's own key list shows the switch.

The second run gave the same verdicts. Random values: the audience URN, NameIDs, `sub` values, Kratos identity IDs, key IDs and certificates. The Polis client ID was the same in both runs because Polis derives it from tenant, product and the IdP's entity ID.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Customer rotates a SAML key without notice | All of that customer's logins fail (section 5) | Update the connection from their metadata URL after confirming the fingerprint out of band; monitor certificate expiry per connection | Accepting any certificate, or disabling signature checks for "just this customer" |
| Customer IdP down | That customer cannot log in; existing Kratos sessions keep working | Status page; break-glass accounts only for the customer's admins, with MFA | Offering password login for SSO users |
| Clock skew between IdP and Polis | Intermittent "Invalid assertion" | NTP everywhere; Polis already allows 10 minutes of skew | Widening skew further |
| NameID changes (email NameID, rename) | A second identity for the same person | Persistent NameID; a documented rename procedure | Linking by email automatically |
| Polis down | All SAML customers fail; OIDC customers unaffected | Run Polis with more than one replica and a shared database | Routing SAML around Polis |
| Customer sends unsolicited (IdP-initiated) responses | Refused | Portal tile that starts SP-initiated login | `IDP_ENABLED=true` without the safeguards in [[07 - IdP-Initiated SSO and RelayState]] |
| Mapper rejects an address | Kratos error page with code `500` | Alert and contact the customer | Removing the domain rule |
| Employee logs out, walks away from a shared PC | Re-login without password (section 3) | Short sessions; tell users to sign out of the company IdP; `forceAuthn` on the connection where the customer requires it | Promising global logout |

## Implementation checklist

- [ ] SAML customers go through Polis; OIDC customers go direct to Kratos (or through Polis, chosen deliberately); one Kratos provider entry and mapper per connection.
- [ ] Polis: unique `SAML_AUDIENCE`, `OPENID_REDIRECT_EXACT_MATCH=true` with the exact Kratos callback registered first (or only), random `CLIENT_SECRET_VERIFIER`, `SSO_TRACES_REDACT=true` and a short `SSO_TRACES_TTL`, `DB_ENCRYPTION_KEY`, `IDP_ENABLED` unset, admin API internal.
- [ ] Onboarding sheet per customer with the items in "What to agree at onboarding", including persistent NameID and verified domains.
- [ ] Mappers enforce the verified-domain rule, use `email_verified` where the protocol carries it, and write the tenant or customer into `metadata_public`.
- [ ] Metadata obtained from a metadata URL or a setup link; fingerprints confirmed out of band; a scheduled job re-reads metadata and alerts on change.
- [ ] Certificate expiry monitored per SAML connection; NTP on every host.
- [ ] Session lifespan and re-authentication policy for enterprise users written down and agreed with customers.
- [ ] Logout UI explains that it signs out of PrintShop only.
- [ ] Group or role attributes mapped to app roles through an explicit table per customer.
- [ ] For leavers, SCIM or a manual runbook that deletes Kratos sessions ([[04 - Multi-Tenant B2B SaaS with Customer IdPs]]).

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Unique SP entity ID | Polis environment; Keycloak or customer SP list has no entity ID that starts with it | Prefix audience matching ([[08 - Threat Model - Enterprise SAML Federation]], T2) |
| Replay risk handled | Rerun section 2 of [[08 - Threat Model - Enterprise SAML Federation]], or written acceptance of R1 with a date | Polis 26.2.0 has no replay cache |
| Exact redirect matching | Section 4 | Codes to unregistered paths |
| Traces redacted | Section 4: `samlResponse=0 chars` | Stored responses are replayable |
| Subjects are persistent | Each connection's NameID format or `sub` | Renames and address reuse |
| Domain rule in every mapper | Read the mappers; assert an out-of-domain address from a test IdP | A customer IdP speaking for another's people |
| Signatures required on assertions | Each customer's IdP settings; tamper test from section 4 | Integrity |
| IdP-initiated off | Section 4 | Login CSRF (cross-site request forgery) and replay |
| Rollover procedure tested | Section 5 against staging, using publish-then-activate | Outages |
| Admin APIs internal | `curl` from outside and from an app pod | Connection tampering |
| Logout expectations documented | Product copy, support runbook | Section 3 |

## In the homelab

The homelab has no SAML IdP, and its OIDC upstream will be GitHub (an OAuth 2.0 provider with an API rather than a full OpenID Provider, [[09 - Threat Model - OIDC Federation]]). The OIDC half of this pattern is the capstone's federation design; the SAML half applies only if you add Polis in [[14 - Extending to Multi-Tenant B2B]]. Whether to run Polis at all, and whether behind the Cloudflare tunnel or on the LAN only, are your decisions there.

## When to use this pattern

| Situation | Use |
|---|---|
| Customers or partners bring SAML and OIDC IdPs, open-source Ory | This pattern |
| Only OIDC IdPs | Kratos `generic` providers alone; no Polis |
| Many tenants with discovery and provisioning | This pattern inside [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] |
| Your own staff, one IdP | One provider in Kratos, or Hydra in front of your apps ([[12 - Self-Hosted Platform SSO]]) |
| An app that must itself be a SAML SP for many IdPs | Polis alone in front of that app |
| Ory Network or OEL | Kratos organizations instead of Polis ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]) |

## Key takeaways

- Terminate SAML in Polis and give Kratos OIDC; connect OIDC IdPs to Kratos directly unless you want one uniform path through Polis.
- The subject is decided at onboarding: persistent NameID for SAML, `sub` for OIDC. The run kept Asha's identity across logins, logouts and a key rollover because the subject never changed.
- Polis must be hardened explicitly: unique audience, exact redirect matching, redacted traces, real client-secret verifier, IdP-initiated off. Even then, the replay and audience-prefix behaviour of 26.2.0 remain residual risks.
- SAML key rollover needs coordination: the run showed a new SAML key breaking logins until the connection was updated, while the same change on the OIDC side broke nothing.
- Logout is local. The customer's IdP session survives Kratos's logout, so the next login needs no password.
- Kratos validates both kinds of ID token the same way; the mapper is where you decide what an IdP is allowed to claim.

## Common misconceptions

- **"Once Polis is up, SAML is solved."** Defaults matter: audience, redirect matching, traces and the client-secret verifier all need settings, and two behaviours have no setting at all.
- **"Email is the natural NameID."** It changes and gets reused. Section 1 used a persistent NameID and the identity no longer depends on the address.
- **"Logging out of our app logs the user out of their company."** Section 3 shows the opposite.
- **"Key rotation is the customer's problem."** For SAML it becomes your outage (section 5).
- **"An OIDC customer needs Polis too."** Kratos is already an OIDC client; Polis is optional for them.
- **"`ForceAuthn` can be requested per login by Kratos."** Kratos forwards only a short list of upstream parameters; use the connection's `forceAuthn` setting in Polis.

## Self-check questions

1. Why is the identity in section 1 keyed on `G-…` rather than the email, and what does that buy?
2. In section 4, what exactly did exact redirect matching change, compared with Polis's default?
3. Why did the SAML login fail after the key change while the OIDC login did not?
4. Why did Asha not have to type a password in section 3, and is that a bug?
5. What two values must an OIDC customer and a SAML customer each receive from you?
6. Which behaviours of Polis 26.2.0 remain even with every hardening setting on?

> [!success]- Answers
> 1. Keycloak sent a persistent NameID, Polis used it as `sub`, and Kratos built `acme:<sub>`. Renames at Acme change only the email trait; address reuse cannot hand one person's identity to another.
> 2. Polis compared the whole redirect URI with the registered one and sent the request to its error page; by default it compares only scheme, host and port, so another path on the same host would have received a code.
> 3. Polis trusts a stored copy of the IdP's metadata, which did not contain the new key until the operator updated it. Kratos's `generic` provider builds its verifier from the issuer's discovery document with the go-oidc library (`provider_generic_oidc.go`), whose remote key set fetches the JWKS again when a token carries a key ID it does not have.
> 4. Acme's IdP still had its own session; Kratos's logout does not reach it. It is how federation works, not a bug, but it must be reflected in session policy and user expectations.
> 5. OIDC: the exact redirect URI (Kratos callback) and the scopes and claims you need, in exchange for a client ID and secret. SAML: the SP entity ID (`SAML_AUDIENCE`) and the ACS URL, plus the NameID format and attributes you expect.
> 6. Replay of a copied response into another login (outer `InResponseTo` unsigned, no replay cache) and audience prefix matching; also the skipped client-secret check on PKCE token requests.

## Exercises

1. Redo section 5 the right way: add the new Acme key as passive, update Polis, then activate it, and confirm there is no failed login at any step ([[04 - Metadata and Certificates]] has the procedure).
2. Move Globex behind a Polis OIDC connection (option B) and compare the Kratos identifiers and what changes in onboarding.
3. Set `forceAuthn` on the Acme connection and rerun section 3. What does Asha see now?
4. Write a scheduled job that downloads each customer's metadata, compares certificate fingerprints with the Polis connection, and alerts on a difference.
5. Do [[Lab 13 - SAML SSO Through Polis]] and [[Lab 12 - Federating GitHub and Keycloak via OIDC]].

## What changed in your mental model?

Before: "supporting SAML and OIDC" sounded like two integrations. After: it is one identity model with two kinds of connection, and the work is in the agreements around each connection: which subject, which domains, which keys and how they rotate, what logout means. Polis isolates the XML; the subject choice, the mapper rules and the rollover procedure decide whether the design survives a year of customers.

## Can you explain this to a teammate?

A customer's IT team asks why their login broke at 09:00 on Monday "although we only rotated our certificate". Using section 5 of the run, explain in two minutes why the OIDC customer was unaffected, what you will change in the onboarding sheet, and what the customer should do next time.

## Red-team this design

> Polis runs with defaults behind the company CDN (content delivery network). Each SAML customer is onboarded by emailing metadata to support, who uploads it by hand. NameID is email. `IDP_ENABLED=true` so portal tiles work. Kratos uses one shared mapper for all customers that copies `email` and marks it verified. The OIDC customers are also routed through Polis "for consistency", using Polis's generic `dummy` client ID. Sessions last 30 days. Logout shows "You have been signed out of all systems."

What can go wrong?

> [!success]- Discussion
> - **Defaults behind a CDN:** the default audience is shared with every other Polis deployment, traces store full responses, redirect matching is origin-only, and the CDN sees every SAML response in clear ([[08 - Threat Model - Enterprise SAML Federation]], R6).
> - **Metadata by email:** a forged "updated metadata" mail gives Mallory a trusted signing key for that customer. Use metadata URLs or setup links and confirm fingerprints out of band.
> - **Email NameID:** renames create duplicates; reused addresses hand old accounts to new hires.
> - **`IDP_ENABLED=true`:** unsolicited responses, login CSRF, and an easier path for replayed responses.
> - **One mapper for everyone:** any customer IdP can assert any domain, and every address is marked verified.
> - **`dummy` client ID:** Polis's default verifier secret applies ([[01 - Ory Polis - Enterprise SSO as OAuth]]).
> - **30-day sessions and a false logout message:** leavers and shared computers keep access; section 3 shows the IdP session survives anyway.

## Common interview and system-design question

*"We sell to enterprises; some use SAML, some OIDC. How do you integrate?"* A strong answer terminates SAML in one hardened component (Polis in open-source Ory) and speaks OIDC behind it, connects OIDC IdPs directly or through the same component, and walks through what is agreed per customer: SP entity ID and ACS URL, persistent NameID or `sub`, attributes, verified domains, signing and rollover. It names where each validation happens, explains why logout is local, how SAML key rollover differs from JWKS rotation, and what the known residual risks of the chosen SAML component are. Strong candidates add monitoring (certificate expiry, metadata drift, mapper rejections) and a provisioning path for leavers.

## What to build next

Read [[06 - Internal Microservices and Service-to-Service Auth]] for what happens after login, when your services call each other on the user's behalf. For the attacks on this design, read [[08 - Threat Model - Enterprise SAML Federation]] and [[09 - Threat Model - OIDC Federation]].

**Next:** [[06 - Internal Microservices and Service-to-Service Auth]]
