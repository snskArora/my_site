#iam-ory #threat-models #kratos

# Threat model: enterprise SAML federation

> [!abstract] What you will learn
> - What is worth protecting when business customers sign in to your product with their own SAML identity providers through Ory Polis and Kratos: the customers' signing keys as you hold them, the SAML responses in flight, the connection records, and which tenant an identity belongs to.
> - Where the trust boundaries are in a multi-tenant SAML setup, including the one teams forget: between one customer's identity provider and another customer's users.
> - Fourteen attack vectors, from assertion replay and assertions meant for another service provider to a malicious customer administrator, onboarding fraud, trace leakage, leavers and certificate rollover.
> - The controls for each vector, on which side of which boundary they run, and the detection signals Polis and Kratos actually produce.
> - A captured run against Polis 26.2.0, Keycloak 26.8.2 and Kratos v26.2.0 showing that a copied SAML response can be replayed into another browser's login by editing one unsigned attribute, that an assertion addressed to `https://auth.example.com/saml-staging` is accepted by an SP whose audience is `https://auth.example.com/saml`, and that Polis stores full SAML responses in its traces.
> - The residual risks you have to own until those Polis behaviours change, and the compensating controls that exist today.

## The system under review

PrintShop sells its product to businesses. Two customers sign in with their own corporate identity provider (IdP, the system that authenticates their employees): Acme (`acme.example.com`) and Globex (`globex.example.net`). Both IdPs speak SAML 2.0 (Security Assertion Markup Language, the XML-based single sign-on protocol most enterprises still run, [[01 - Why Enterprises Still Use SAML]]). PrintShop runs open-source Ory: Kratos at `auth.example.com` keeps user sessions, and Ory Polis at `sso.example.com` is the SAML service provider (SP, the party that consumes SAML assertions) for every customer. Polis turns each customer's SAML IdP into an OAuth 2.0 and OpenID Connect (OIDC) provider, and Kratos uses each Polis connection as a `generic` OIDC provider ([[01 - Ory Polis - Enterprise SSO as OAuth]]). So the customer's IdP speaks SAML to Polis, Polis speaks OIDC to Kratos, and the app sees only Kratos sessions.

Asha works at Acme and uses PrintShop every day. Ravi is PrintShop's administrator who onboards customers. Acme's IT team runs Acme's IdP. Mallory appears in several positions, listed in part 2; one of them is Globex's IdP administrator, because in B2B (business-to-business) the customer who controls an IdP is not automatically trustworthy towards other customers.

**In scope:** the SAML leg (Polis as SP for many tenants), the OIDC leg from Polis to Kratos as far as it is specific to Polis, onboarding of connections, tenant binding of identities, and Polis's own storage and admin API. **Out of scope, with the model that covers it:** customer IdPs that speak OIDC directly to Kratos and social login ([[09 - Threat Model - OIDC Federation]]); tenant isolation inside the application and its data ([[11 - Threat Model - Multi-Tenant SaaS]]); PrintShop's operators and the Kratos admin API ([[12 - Threat Model - Privileged and Admin Users]]); session cookies after login ([[02 - Threat Model - Session Cookies]]); SCIM directory sync (System for Cross-domain Identity Management, the provisioning API Polis also offers, [[02 - Polis Directory Sync]]).

**Assumptions.** Polis 26.2.0 runs with its defaults apart from the settings it cannot start without (database, external URL, keys, `SAML_AUDIENCE`). Every customer connection has its own Kratos provider entry (`acme`, `globex`), as [[01 - Ory Polis - Enterprise SSO as OAuth]] recommends for open-source Kratos. Customer IdPs sign both the SAML `Response` and the `Assertion` (Keycloak's default). Production traffic uses HTTPS end to end; the demo uses plain HTTP on 127.0.0.1.

The data flow diagram. Zones are trust boundaries; flows F1 to F10 are numbered in the order of a login.

```mermaid
flowchart LR
    subgraph BZ["Zone: Asha's browser (untrusted)"]
        BR(["Browser"])
    end
    subgraph CZ["Zone: customer IdPs (one per tenant)"]
        AI["Acme IdP"]
        GI["Globex IdP (Mallory is its admin)"]
    end
    subgraph PZ["Zone: Polis (sso.example.com)"]
        ACS["ACS endpoint /api/oauth/saml"]
        OA["OAuth endpoints: authorize, token, userinfo"]
        ADM["Admin API /api/v1"]
        PDB[("Polis DB: connections, sessions, codes, traces")]
    end
    subgraph KZ["Zone: Kratos (auth.example.com)"]
        KR["Kratos public API"]
        KDB[("Identities and sessions")]
    end
    subgraph OZ["Zone: operators"]
        RAVI(["Ravi, onboarding automation"])
        CIT(["Customer IT admins"])
    end
    BR -->|"F1 start login, provider acme"| KR
    KR -.->|"F2 303 to Polis authorize: client_id, state, PKCE"| BR
    OA -.->|"F3 302 to IdP: AuthnRequest, RelayState"| BR
    BR -->|"F4 POST signed SAMLResponse and RelayState"| ACS
    OA -.->|"F5 302 to Kratos callback: code, state"| BR
    KR -->|"F6 token request: code, client secret, verifier"| OA
    KR -.->|"F7 session cookie"| BR
    RAVI -->|"F8 connections, redirect URLs, traces"| ADM
    CIT -->|"F9 IdP metadata and certificates"| RAVI
    ACS --- PDB
    ADM -->|"F10 reads and writes"| PDB
    BR <-->|"login at the IdP"| AI
    BR <-->|"login at the IdP"| GI
```

The browser carries every message between the IdP and Polis and between Polis and Kratos. That is the defining property of the SAML POST binding and of the OAuth code flow: the browser is both the postman and potentially Mallory's.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Each customer IdP's signing key, and the certificate copy Polis keeps in the connection | The trust anchor: whatever a key in a connection signs, Polis turns into a login for that tenant |
| A2 | SAML responses and assertions while they exist: in the browser, in proxies, in logs, in Polis traces | A signed assertion is a bearer credential for its subject until the SP stops accepting it |
| A3 | Polis connection records: tenant, product, IdP metadata, redirect URLs, client ID and secret | Changing one changes which IdP speaks for a tenant and where codes go |
| A4 | Polis's own secrets: the OIDC signing key, `JACKSON_API_KEYS`, `CLIENT_SECRET_VERIFIER`, `DB_ENCRYPTION_KEY` | With the signing key anyone can mint ID tokens that Kratos accepts for every tenant |
| A5 | Kratos identities of enterprise users and their sessions, keyed `provider:NameID` | Account takeover target; the identifier decides who is who |
| A6 | Tenant membership: which customer an identity and its data belong to | Cross-tenant access is the B2B failure customers sue over |
| A7 | Polis SSO traces and logs | They contain full SAML responses (verified below), so they are a second copy of A2 |
| A8 | The ability of a tenant's employees to log in at all | A certificate rollover or clock problem locks out a whole customer |

## 2. Actors

| ID | Actor | Position and capability |
|---|---|---|
| P1 | Asha, an Acme employee | Signs in through Acme's IdP; her browser carries every message |
| P2 | Ravi, PrintShop's administrator | Creates and edits Polis connections through the admin API |
| P3 | Acme's IT administrator | Runs Acme's IdP, configures PrintShop as an SP there, sends metadata |
| M1 | Mallory with a copy of a SAML response | Obtained from a browser extension, a TLS-terminating proxy, a log line, a Polis trace, or a shared kiosk. Cannot forge signatures |
| M2 | Mallory as a malicious customer administrator | Controls Globex's IdP completely: chooses NameIDs and attributes, including email addresses in other companies' domains |
| M3 | Mallory operating another SP that Acme's IdP trusts | A staging copy, another vendor, or anything else Acme's IdP sends Asha's assertions to |
| M4 | Mallory on the network | Sees plaintext traffic; cannot break TLS |
| M5 | An insider or a compromised workload | Reaches Polis's admin API, its database or its logs |
| M6 | A former employee | Was disabled at the customer's IdP but still holds a PrintShop session |

## 3. Trust boundaries

| ID | Boundary | Flows that cross it | What the receiving side must not assume |
|---|---|---|---|
| B1 | Browser to Polis's ACS (assertion consumer service, the URL where IdPs post responses) | F4 | That the POST came from the IdP, belongs to this browser's login, is fresh, or was addressed to Polis |
| B2 | Customer IdP to Polis, through the connection's metadata | F3, F4 (message content), F9 | That a signature from the connection's key means the claims are true for every domain, or that metadata sent by email came from the customer |
| B3 | Polis to Kratos | F5, F6 | That a code arriving at the callback came from a login this browser started; that the ID token's claims describe someone in the right tenant |
| B4 | Browser to Kratos | F1, F2, F7 | That a callback carries this browser's `state` |
| B5 | Operators and onboarding to Polis's admin API | F8, F9 | That a caller holding an API key is Ravi, or that a connection change was reviewed |
| B6 | Polis to its storage | F10 | That traces and sessions are only read by Polis |
| B7 | Tenant to tenant | All flows, logically | That one customer's IdP speaks only about its own employees |

B7 has no box on the diagram because it is not a network line. It runs through Polis and Kratos: both serve every tenant, and every decision that maps a login to a tenant is a crossing of B7.

## 4. Attack vectors

| ID | Boundary, STRIDE | Attack vector | Assets |
|---|---|---|---|
| T1 | B1; S | **Assertion replay into another browser's login.** Mallory (M1) has a copy of Asha's SAML response. She starts her own login at Kratos, lets Polis send her browser towards Acme's IdP, and stops there, keeping the `RelayState` and the `AuthnRequest` ID Polis just created. She edits the unsigned `InResponseTo` attribute on the outer `Response` to that ID (or deletes it) and posts the response to the ACS with her `RelayState`. Verified below: Polis issues a code and Kratos gives Mallory a session as Asha | A2, A5 |
| T2 | B1, B2; S | **An assertion addressed to another SP.** Acme's IdP issues Asha an assertion for another SP (M3) whose entity ID begins with Polis's audience, for example `https://auth.example.com/saml-staging`. Its operator posts it to Polis in a fresh login. Polis's audience check is a string prefix match, so it passes (verified). Polis deployments that keep the default `SAML_AUDIENCE`, `https://saml.boxyhq.com`, share one audience, so an assertion for one vendor's Polis also matches another's | A2, A5 |
| T3 | B1; S, T | **Unsolicited response injection and login CSRF.** An IdP-initiated response (no `InResponseTo`) is posted to the ACS from Mallory's page, logging Asha into Mallory's account, or a captured unsolicited response is replayed. Polis rejects unsolicited responses unless `IDP_ENABLED=true` (verified) | A5 |
| T4 | B1, B2; T, S | **Forged or altered assertions.** Mallory edits attributes, strips signatures, or wraps a genuine signed assertion around a forged one (XML signature wrapping, XSW, [[02 - XML and XML Signatures for Non-XML People]]). Edits and stripped signatures are rejected (verified); wrapping was not tested here | A1, A5 |
| T5 | B7, B2; S, E | **A customer IdP speaks for another customer's people.** Mallory (M2) sets her Globex users' email attributes to `ravi@acme.example.com`. Polis signs whatever Globex's IdP asserted into an ID token; Kratos creates `globex:ravi@acme.example.com` with Acme's address (verified). An app that derives the tenant or the account from the email domain now treats Mallory as Acme's Ravi | A5, A6 |
| T6 | B7, B1; S | **Cross-tenant session confusion.** Mallory posts a response signed by Globex's IdP into a login that started for Acme, hoping Polis picks the connection by issuer and the tenant by session. Polis rejects it (verified) | A6 |
| T7 | B2; S, T | **Onboarding fraud or a stolen customer signing key.** During onboarding, Mallory emails "updated metadata" with her own certificate, or a customer's IdP key is stolen. Every assertion she signs is then a login for any user of that tenant | A1, A3 |
| T8 | B5; T, E | **Polis admin API abuse.** With a leaked `JACKSON_API_KEYS` value or network reach to `/api/v1`, Mallory (M5) adds a second connection for an existing tenant pointing at her IdP, changes redirect URLs, or reads traces | A3, A7 |
| T9 | B6, B5; I, then S | **Responses harvested from traces.** Polis saves the full SAML response of every failed login in its SSO traces for seven days by default, readable through the admin API (verified). A failed response is often still valid; with T1 it becomes a login | A7, A2 |
| T10 | B3; S | **Weak OAuth leg between Polis and Kratos.** Origin-only redirect URI matching, the client secret skipped on PKCE flows (Proof Key for Code Exchange), and the default `CLIENT_SECRET_VERIFIER` of `dummy`, all verified in [[01 - Ory Polis - Enterprise SSO as OAuth]] | A3, A4, A5 |
| T11 | B2, B7; S | **Unstable identifiers.** The customer sends email as NameID. Asha's address is renamed, or a departed employee's address is reassigned to a new hire, who then inherits the old Kratos identity `acme:<address>` ([[03 - Assertions, Subjects, NameID and Conditions]], [[05 - Identity Resolution]]) | A5 |
| T12 | B3, B4; E | **Leavers keep access.** Acme disables Asha's account at its IdP. Her PrintShop session lives on, because Kratos sessions are independent of the IdP session and nothing tells Kratos ([[09 - Single Logout and Its Limits]]) | A5, A6 |
| T13 | B2; D | **Lockout by rollover or clocks.** Acme rotates its signing certificate without telling PrintShop, or clocks drift. Every Acme login fails until someone updates the connection | A8 |
| T14 | B1, B3; R | **Unattributable logins.** Polis records failures but not successful assertion IDs, and Kratos records a session without the assertion behind it. After T1 or T2, nobody can tell which session came from which assertion, or that one assertion produced two sessions | A2, A5 |

## 5. Impact

Ratings follow [[00 - How These Threat Models Work#Conventions]]: a first deployment with Polis 26.2.0 and Kratos v26.2.0 defaults.

| ID | If the attack succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Mallory is Asha in PrintShop for the life of the Kratos session (24 hours by default), from one copied response. The copy stays usable for at least 60 seconds after the assertion's `Conditions` window closed (verified); the library allows 10 minutes of skew on that window (source, below) | Medium: needs a copy, but traces, proxies and extensions provide them | High |
| T2 | Every SP at the customer's IdP whose entity ID extends Polis's audience can log its users into PrintShop | Medium: needs a prefix-matching SP, or two Polis deployments with the default audience | High |
| T3 | Asha works inside Mallory's account, or a captured unsolicited response is reused | Low by default (`IDP_ENABLED` off, verified) | Medium |
| T4 | Arbitrary identities for a tenant | Low: edits and stripped signatures failed; wrapping untested | Critical |
| T5 | Mallory is treated as an Acme employee wherever email domain implies tenant; with a careless Kratos mapper her address is also "verified" | High: any customer admin can do it, by design of federation | High |
| T6 | Cross-tenant login | Low (rejected, verified) | High |
| T7 | Any user of the affected tenant, until the connection is fixed | Medium | Critical for that tenant |
| T8 | Any tenant's logins routed through Mallory's IdP; traces read | Medium: one shared key, no network restriction by default | Critical |
| T9 | Replayable responses for every user who had a failed login in the last week | High for anyone with admin API or database read access | High |
| T10 | Codes delivered to unregistered paths; secrets that do not protect the token endpoint | Medium | Medium to High |
| T11 | A new hire inherits a predecessor's account and data, or one person gets two identities | Medium | High |
| T12 | A leaver keeps working in PrintShop until the session expires or someone deletes it | High | Medium |
| T13 | A whole customer cannot log in | Medium | Medium |
| T14 | Slow, uncertain incident response after a replay | High | Medium |

## 6. Controls

| ID | Vectors | Control | Enforced at | How to test it |
|---|---|---|---|---|
| C1 | T1, T9 | **Close the replay gap.** Polis 26.2.0 has no setting for it. The fix belongs in Polis: read `InResponseTo` from the signed assertion's bearer `SubjectConfirmationData`, require it on SP-initiated logins, and keep a cache of used assertion IDs until the bearer `NotOnOrAfter`, as the Web SSO profile requires ("The service provider MUST ensure that bearer assertions are not replayed, by maintaining the set of used ID values for the length of time for which the assertion would be considered valid", [saml-profiles-2.0-os §4.1.4.5](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)). Until then, a compensating filter in front of the ACS can reject any assertion ID it has seen within 15 minutes and any response whose assertion-level `InResponseTo` is absent or differs from the outer one. That filter is a recommendation, not tested here; it must parse exactly the assertion Polis verifies (the first one) or it reopens wrapping attacks | Polis (B1); a reverse proxy in front of the ACS | Section 2 of the verification: the rewritten and removed `InResponseTo` rows must say REJECT |
| C2 | T2 | **A unique audience.** Never keep `SAML_AUDIENCE=https://saml.boxyhq.com`. Choose a value no other SP will extend, such as a random URN (Uniform Resource Name) `urn:uuid:<random>`, and ask customer IdP admins never to register another SP whose entity ID starts with it. The prefix comparison itself stays until the library changes | Polis configuration (B1, B2); onboarding | Section 4: an assertion for `<audience>-staging` must be rejected; it is accepted today |
| C3 | T3 | Keep `IDP_ENABLED` unset (Polis's default). If a customer insists on IdP-initiated login, apply the safeguards in [[07 - IdP-Initiated SSO and RelayState]] and treat T1 as more likely | Polis (B1) | Section 2: the unsolicited row is rejected with "IdP (Identity Provider) flow has been disabled" in the log |
| C4 | T4 | Keep Polis and its XML libraries current; require signed assertions from every IdP; rerun the tamper, strip and wrapping cases of [[08 - SAML Validation Rules]] against Polis at each upgrade | Polis (B1); release process | Section 3, plus a wrapping case you add |
| C5 | T5, T6 | **Bind identity to tenant by connection, never by email.** One Kratos provider per connection, so identifiers are `acme:…` and `globex:…` (verified); the app takes the tenant from the provider, never from the email domain. Verify each customer's domains (a DNS TXT record) and have the Kratos mapper reject email addresses outside them, as the domain-check mapper in [[07 - Social, Enterprise and B2B SSO]] does; mark addresses verified only for verified domains. Keep Kratos's refusal to link on a colliding email (verified, message 1010016, [[04 - JIT Provisioning, Account Linking and Domain Claiming]]) | Kratos mapper (B3); application (B7) | Section 5: the Globex user asserting `ravi@acme.example.com` must fail at the mapper |
| C6 | T7 | Out-of-band confirmation of metadata at onboarding and on every certificate change: fetch metadata from the customer's HTTPS metadata URL, or confirm the certificate fingerprint over a second channel. Prefer Polis setup links, which let the customer's admin enter metadata themselves, over metadata received by email | Onboarding process (B2, B5) | A drill: an emailed "new certificate" is rejected without a phone confirmation |
| C7 | T8 | Polis admin API reachable only from the onboarding automation and operators (network policy, no public route); long random `JACKSON_API_KEYS`, one per purpose, rotated; connection changes made by reviewed automation, not by hand | Network and Polis (B5) | From an application pod, `GET /api/v1/sso` cannot connect |
| C8 | T9 | Set `SSO_TRACES_REDACT=true`, which removes `samlResponse`, `profile` and `oidcTokenSet` from traces (`SSO_TRACES_REDACT_KEYS` in `npm/src/sso-traces/index.ts`), or `SSO_TRACES_DISABLE=true`; shorten `SSO_TRACES_TTL` (hours; default seven days); encrypt the database with `DB_ENCRYPTION_KEY` | Polis (B6) | Section 6 shows `samlResponse=0 chars` |
| C9 | T10 | `OPENID_REDIRECT_EXACT_MATCH=true`, exact Kratos callback URLs, a long random `CLIENT_SECRET_VERIFIER`, and Kratos's default PKCE (`auto`) | Polis and Kratos (B3) | Part B of the demo in [[01 - Ory Polis - Enterprise SSO as OAuth]] |
| C10 | T11 | A persistent, opaque NameID (or an immutable attribute) per connection, agreed at onboarding; a rename procedure that moves the identifier rather than creating a new identity | Customer IdP (B2); Kratos mapper | A test user renamed at the IdP keeps the same Kratos identity |
| C11 | T12 | Deprovisioning that reaches Kratos: SCIM through Polis directory sync triggers deletion of the identity's sessions (`DELETE /admin/identities/{id}/sessions`); shorter session lifespans for enterprise users; re-authentication for sensitive actions ([[06 - Offboarding Done Completely]], [[02 - Polis Directory Sync]]) | Your provisioning service (B3, B4) | Disable a test user at the IdP; their session dies within the agreed minutes |
| C12 | T13 | Ask customers to publish the next certificate in metadata before switching; Polis keeps every certificate found in the metadata and tries each (`publicKey` is the comma-joined list in `@boxyhq/saml20`'s `metadata.js`); monitor certificate expiry per connection; NTP (Network Time Protocol) on all hosts | Onboarding (B2); operations | A connection with two certificates accepts responses signed by either |
| C13 | T14 | Log, for every successful login, the assertion ID, issuer, NameID, tenant and the resulting Kratos session ID. Polis does not, so the ACS filter from C1 or the app's post-login hook has to | Reverse proxy or application (B1, B3) | One login produces one correlated log line |

> [!danger] Production-critical
> In Polis 26.2.0, the only thing that binds a SAML response to the browser that asked for it is the outer `Response` element's `InResponseTo`, which the IdP's assertion signature does not cover. Anyone with a copy of a response can log in as its subject from their own browser for several minutes (section 2 and 7 of the verification). Treat every SAML response as a password: keep it out of logs, traces and third-party scripts, and put C1, C2 and C8 in place before onboarding customers.

## 7. Detection signals

| ID | Vectors | Signal | Where it comes from |
|---|---|---|---|
| D1 | T1, T6 | "Invalid InResponseTo." and "SAML connection not found." for a tenant: someone posted a response into a login it did not belong to. The successful replay produces no error at all, so these are the clumsy attempts | Polis logs (`SAMLResponse error: …`, `internalError`) and SSO traces (both verified below) |
| D2 | T1, T14 | One IdP authentication followed by two or more Kratos sessions for the same identity, minutes apart, from different addresses | Correlate the customer's IdP sign-in log (if shared) or C13's log with Kratos session creation events |
| D3 | T2 | Successful logins whose assertion audience is not exactly `SAML_AUDIENCE`; "Invalid audience." errors, which show assertions for other SPs arriving | C13's log; Polis traces (the error is verified below) |
| D4 | T3 | `internalError` "IdP (Identity Provider) flow has been disabled" | Polis log (verified below) |
| D5 | T4 | "Invalid assertion signature." and "Invalid assertion." for a tenant whose certificate did not change | Polis logs and traces (verified below) |
| D6 | T5 | New Kratos identities whose email domain is not one of the provider's verified domains; Kratos 1010016 conflicts on SSO logins | Kratos registration events; a periodic query over identities grouped by provider |
| D7 | T7, T8 | Any connection created, changed or deleted outside the onboarding automation; a second connection for an existing tenant | Daily diff of `GET /api/v1/sso` per tenant against the reviewed inventory; admin API access logs at the proxy |
| D8 | T9 | Reads of `/api/v1/sso-traces` by anyone but on-call operators; trace volume per tenant | Proxy access logs in front of the admin API |
| D9 | T10 | Polis authorize requests whose `redirect_uri` path differs from the registered callback | Proxy access logs |
| D10 | T11 | A new identity for a person whose old identity stopped logging in the same week; 1010016 conflicts after a rename | Kratos events; identity reports by name |
| D11 | T12 | Active Kratos sessions for identities that SCIM deprovisioned | Join of directory-sync events and Kratos sessions |
| D12 | T13 | A burst of signature failures for one tenant; certificate expiry within 30 days | Polis traces; an expiry check over connection metadata |
| D13 | T14 | Sessions with no correlated assertion record | C13's log |

## 8. Residual risks

| ID | Risk | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | Replay of a copied SAML response (T1) | Polis 26.2.0 and its `@boxyhq/saml20` 1.13.2 library have no replay cache and take `InResponseTo` from unsigned XML; only an upstream fix closes it, and the C1 filter is untested | The platform owner, with a dated plan; disclosure to the Polis maintainers is your decision |
| R2 | Prefix audience matching (T2) | Library behaviour; a unique URN audience reduces it to deliberate collisions | The platform owner |
| R3 | A customer IdP is trusted completely for its own tenant (T5, T7) | That is what federation means: PrintShop cannot verify Acme's MFA (multi-factor authentication) or joiner-leaver process | Each customer, by contract; PrintShop's product owner for the domain-verification process |
| R4 | Kratos sessions outlive IdP disablement (T12) | Sessions are independent by design; SCIM deprovisioning narrows the gap to its delivery time | The product owner, by choosing session lifespans |
| R5 | Polis is one SP for every tenant (A4) | A Polis compromise, or its signing key, is a compromise of every tenant at once | The platform owner; reviewed with [[12 - Threat Model - Privileged and Admin Users]] |
| R6 | TLS-terminating infrastructure sees responses | A CDN (content delivery network) or tunnel in front of Polis sees every SAML response in clear, which feeds T1 | The platform owner, when choosing the edge |

## Verifying the model: replaying assertions through Polis and Kratos

The script runs the complete chain twice over: Keycloak 26.8.2 plays both customers' IdPs (realms `acme` and `globex`), Polis 26.2.0 is the SP with its defaults, and Kratos v26.2.0 has one `generic` provider per Polis connection. A scripted browser (the Python standard-library one from [[01 - Ory Polis - Enterprise SSO as OAuth]]) drives the logins. Files are in `demos/08-threat-models/08-saml-federation/`: `run.sh` (containers, keys, Kratos), `setup.py` (realms, users, SAML clients, Polis connections), `probe.py` (the checks), `kratos.yml`, `identity.schema.json` and `polis.jsonnet`.

```bash
cd "demos/08-threat-models/08-saml-federation"
./run.sh   # Docker or Podman (export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock); ORY_BIN=/dir/with/kratos
```

The edit at the centre of T1 changes one attribute on the root element and nothing inside the signed assertion (condensed from `probe.py`):

```python
def edit_root(xml, fn):
    tag = root_tag(xml)               # the <samlp:Response ...> start tag
    return xml.replace(tag, fn(tag), 1)

_, m_relay, m_req = start_login(m, "acme")   # Mallory's own login; stop before the IdP
forged = edit_root(captured, lambda t: re.sub(r'InResponseTo="[^"]+"', f'InResponseTo="{m_req}"', t))
post_acs(m, b64(forged), m_relay)
```

Why it works is visible in the library Polis ships (`/app/node_modules/@boxyhq/saml20` in `boxyhq/jackson:26.2.0`, version 1.13.2, matching `npm/package.json` at the `v26.2.0` tag). `_hasValidSignature` in `dist/validateSignature.js` looks for a signature at `/*/*/*` (inside the assertion) before `/*/*` (on the response), verifies the first it finds and returns that signed element. `dist/saml20.js` then reads `InResponseTo` from the unsigned outer document, and `dist/response.js` compares it only when it is present:

```js
const getInResponseTo = (xml) => {
    return getProp(xml, 'Response.@.InResponseTo');
};
// ...
if (options.inResponseTo && assertion.inResponseTo && assertion.inResponseTo !== options.inResponseTo) {
```

The same files contain the audience comparison, `return audience.startsWith(realm);`, and the time check, which applies 10 minutes of skew to both ends of the `Conditions` window (`// 10 minutes clock skew`). I found no check of `Destination`, `Recipient` or the bearer `SubjectConfirmationData` in either file, and Polis's `samlResponse()` in `npm/src/controller/oauth.ts` adds none.

Output (Polis 26.2.0, Keycloak 26.8.2, Kratos v26.2.0 built from the tag, Python 3.13, containers under Podman 5.4.2, captured 2026-11-29):

```text
Polis 26.2.0, Keycloak 26.8.2, Version: master (Kratos built from the v26.2.0 tag)
== Setup
  realm acme -> 201
  realm acme: SAML client https://auth.example.com/saml -> 201
  realm globex -> 201
  realm globex: SAML client https://auth.example.com/saml -> 201
  realm acme: user asha <asha@acme.example.com> -> 201
  realm acme: user ravi <ravi@acme.example.com> -> 201
  realm globex: user mallory1 <ravi@acme.example.com> -> 201
  realm globex: user mallory2 <asha@acme.example.com> -> 201
  realm acme: SAML client https://auth.example.com/saml-staging -> 201
  realm acme: SAML client https://partner.example.net/saml -> 201
  Polis connection: tenant=acme.example.com product=app idp=http://127.0.0.1:23001/realms/acme
  Polis connection: tenant=globex.example.net product=app idp=http://127.0.0.1:23001/realms/globex

== 1. Asha signs in through Kratos -> Polis -> Acme's IdP; the script keeps a copy of the SAML response
  Issuer: http://127.0.0.1:23001/realms/acme
  Response InResponseTo: _a38d8552003...
  SubjectConfirmationData InResponseTo: _a38d8552003...
  Response Destination: http://127.0.0.1:23000/api/oauth/saml
  Audience: https://auth.example.com/saml
  NameID: asha@acme.example.com
  Conditions: NotBefore="2026-11-29T14:58:40.088Z" NotOnOrAfter="2026-11-29T14:59:40.088Z"
  signed: ['Response', 'Signature', 'Assertion', 'Signature']
  AuthnRequest ID Polis sent: _a38d8552003... (matches Response InResponseTo: True)
  Asha's browser posts it (legitimate)                       ACCEPT  code issued; Kratos session for identity b23dc584 email=asha@acme.example.com oidc=['acme:asha@acme.example.com']

== 2. Mallory holds a copy of Asha's response (from a log, a proxy, a trace, a shared machine)
  same response, same RelayState again                       REJECT  Unable to validate state from the origin request.
  same response, no RelayState (unsolicited)                 REJECT  Something wrong happened. Please contact your administrator.
  into Mallory's own login, unchanged                        REJECT  Invalid InResponseTo.
  into Mallory's own login, Response InResponseTo rewritten  ACCEPT  code issued; Kratos session for identity b23dc584 email=asha@acme.example.com oidc=['acme:asha@acme.example.com']
  into Mallory's own login, Response InResponseTo removed    ACCEPT  code issued; Kratos session for identity b23dc584 email=asha@acme.example.com oidc=['acme:asha@acme.example.com']
  as above, and Destination changed to evil.example          ACCEPT  code issued; Kratos session for identity b23dc584 email=asha@acme.example.com oidc=['acme:asha@acme.example.com']

== 3. Integrity of the assertion itself
  email attribute edited inside the signed assertion         REJECT  Invalid assertion signature.
  every Signature element removed                            REJECT  Invalid assertion. Cannot read properties of undefined (reading 'toString')

== 4. Assertions Acme's IdP issued for other SPs (IdP-initiated, so no InResponseTo at all)
  Audience https://auth.example.com/saml-staging             ACCEPT  code issued; Kratos session for identity b23dc584 email=asha@acme.example.com oidc=['acme:asha@acme.example.com']
  Audience https://partner.example.net/saml                  REJECT  Invalid audience.

== 5. Mallory administers Globex's IdP and sets her users' email attributes to Acme addresses
  Globex user mallory1 asserting ravi@acme.example.com       ACCEPT  code issued; Kratos session for identity 1682aa0f email=ravi@acme.example.com oidc=['globex:ravi@acme.example.com']
  Globex user mallory2 asserting asha@acme.example.com       ACCEPT  code issued; no Kratos session; login UI says 1010016: You tried to sign in with "asha@acme.example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "asha@acme.example.com" at "Globex SSO" as another way to sign in.
  Globex-signed response posted into an Acme login           REJECT  Something wrong happened. Please contact your administrator.

== 6. What Polis kept: SSO traces (admin API, Api-Key)
  5 traces; with a full SAMLResponse stored: 5
  - 'Invalid InResponseTo.'                                      tenant=acme.example.com samlResponse=8584 chars
  - 'Invalid assertion signature.'                               tenant=acme.example.com samlResponse=8547 chars
  - "Invalid assertion. Cannot read properties of undefined (rea tenant=acme.example.com samlResponse=4266 chars
  - 'Invalid audience.'                                          tenant=acme.example.com samlResponse=8491 chars
  - 'SAML connection not found.'                                 tenant=acme.example.com samlResponse=8601 chars

== 7. How long the copy stays useful: Keycloak's Conditions window is 60 s; wait until 60 s after it closed
  60 s after NotOnOrAfter, InResponseTo rewritten            ACCEPT  code issued; Kratos session for identity b23dc584 email=asha@acme.example.com oidc=['acme:asha@acme.example.com']

== 8. Reasons Polis logged (internalError) behind its generic rejections
  "internalError":"IdP (Identity Provider) flow has been disabled. Please head to your Service Provider to login."
  "internalError":"SAML connection not found."
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Section 1** is the honest login. Keycloak signed both the `Response` and the `Assertion`, and both carry the same `InResponseTo`, the ID of the `AuthnRequest` Polis sent. Asha ended with a Kratos identity `acme:asha@acme.example.com`.
- **Section 2 (T1, T3).** Replaying the exact POST failed, because Polis deletes its login session after one use, and so did posting it as an unsolicited response (`IDP_ENABLED` is off). Posting it unchanged into Mallory's own login failed on `InResponseTo`. Then the decisive rows: with the outer `InResponseTo` rewritten to Mallory's request ID, or deleted, Polis issued a code and Kratos created a session in Mallory's browser for identity `b23dc584`, Asha's. The assertion's own `SubjectConfirmationData` still named Asha's request; nobody checked it. The Web SSO profile says the SP "MUST" "Verify that the InResponseTo attribute in the bearer `<SubjectConfirmationData>` equals the ID of its original `<AuthnRequest>` message" ([saml-profiles-2.0-os §4.1.4.3](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)). Changing `Destination` to `https://evil.example/acs` made no difference either, although for a signed message the bindings specification requires the receiver to check it (saml-bindings-2.0-os §3.5.5.2).
- **Section 3 (T4).** The assertion's integrity holds: one edited attribute broke its signature, and a response with no signature at all was refused (with an internal JavaScript error as the reason, which is worth knowing when reading traces).
- **Section 4 (T2).** Both assertions came from Acme's IdP, for Asha, for other SPs, with no `InResponseTo`. The one for `https://partner.example.net/saml` failed the audience check. The one for `https://auth.example.com/saml-staging` passed, because `"https://auth.example.com/saml-staging".startsWith("https://auth.example.com/saml")` is true, and Mallory's browser got Asha's session. SAML core says the audience condition "evaluates to Valid if and only if the SAML relying party is a member of one or more of the audiences specified" ([saml-core-2.0-os §2.5.1.4](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)).
- **Section 5 (T5, T6).** Globex's IdP asserted an Acme address and Polis passed it on: Kratos created `globex:ravi@acme.example.com` with `email=ravi@acme.example.com`. The provider prefix keeps it apart from a real Acme login, which is exactly why the tenant must come from the provider and never from the address. For Asha's address, which already belonged to an identity, Kratos refused to log in or link and asked for proof of the existing account. A Globex-signed response posted into an Acme login was rejected: Polis found the Globex connection by issuer, then found that it did not match the session's tenant.
- **Section 6 (T9).** All five failed logins left a trace containing the complete SAML response, about 8,500 characters each, readable with the admin API key. The first one ("Invalid InResponseTo") is Asha's genuine response: anyone reading traces in time can use it as in section 2.
- **Section 7.** One minute after Keycloak's `Conditions` window closed, the copied response still worked. The library adds 10 minutes of skew to `NotOnOrAfter`; the waiting time was kept short so that the run stays under five minutes, so the 10-minute bound itself is read from source, not measured.
- **Section 8.** Polis shows browsers a generic message for some failures; the real reason is in its log as `internalError`, which is what D1 and D4 query.

Two runs gave the same verdicts. Random values: request IDs, timestamps and Kratos identity IDs.

> [!info] Disclosure
> T1 and T2 are behaviours of Polis 26.2.0 as shipped, verified against local servers only. Before publishing details outside this private vault, report them through the Polis project's security policy.

## How it looks in Ory

| Setting or behaviour | Polis 26.2.0 / Kratos v26.2.0 default | Recommendation | Vector |
|---|---|---|---|
| `SAML_AUDIENCE` | `https://saml.boxyhq.com` (`npm/src/index.ts`) | A unique random URN | T2 |
| Audience comparison | String prefix (`@boxyhq/saml20` 1.13.2) | Unique audience until the library changes | T2 |
| `InResponseTo` | Read from the outer `Response`, compared only if present | Upstream fix; ACS filter meanwhile | T1 |
| Replay cache | None; the Polis login session is single-use | Upstream fix; ACS filter meanwhile | T1 |
| Clock skew | 10 minutes on both ends of `Conditions` | Accept, with NTP; bearer window not checked | T1, T13 |
| `IDP_ENABLED` | Off | Keep off | T3 |
| `SSO_TRACES_DISABLE`, `SSO_TRACES_REDACT`, `SSO_TRACES_TTL` | Off, off, 7 days | Redact on, TTL in hours | T9 |
| `OPENID_REDIRECT_EXACT_MATCH`, `CLIENT_SECRET_VERIFIER` | Off, `dummy` | On, random | T10 |
| Multiple IdP certificates | All certificates in the metadata are kept and tried | Ask for the next certificate in metadata before rollover | T13 |
| Kratos identifier | `<provider id>:<subject>`, subject = Polis `id` = NameID | One provider per connection; persistent NameID | T5, T11 |
| Kratos email collision | Refuses and starts the linking flow (1010016); `account_linking_mode: automatic` has no effect in open source ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]) | Keep | T5 |
| Kratos session lifespan | 24 hours, independent of the IdP | Shorter for enterprise users, plus SCIM-driven revocation | T12 |

Kratos organizations, which route by email domain and manage per-customer SAML and OIDC connections through an API, exist only in Ory Network and the Ory Enterprise License ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]). On those, the SAML leg is Ory's code rather than Polis's, so T1 and T2 must be re-measured there rather than assumed either way. In open source, [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] and [[14 - Extending to Multi-Tenant B2B]] describe the tenant routing you build around Kratos and Polis, and [[Lab 13 - SAML SSO Through Polis]] runs the same chain in a real browser.

> [!question] Verify against current documentation
> Every Polis behaviour in this model was measured on 26.2.0 or read from its source and bundled libraries. Rerun `run.sh` against the release you deploy.

## In the homelab

A read-only search of the homelab repository (2026-11-29) found no SAML or OIDC configuration: Grafana and Airflow use their own logins, and no customer IdPs exist. This model therefore applies to the homelab only through the capstone's optional last chapter, [[14 - Extending to Multi-Tenant B2B]], which adds Polis. If you build it, three decisions from this model are yours: the `SAML_AUDIENCE` value, whether to run Polis behind the Cloudflare tunnel (R6: Cloudflare would see every SAML response) or LAN-only, and whether to build the C1 filter or wait for an upstream fix.

## Security review checklist

- [ ] `SAML_AUDIENCE` is a unique value, not `https://saml.boxyhq.com`, and no other SP at any customer IdP has an entity ID that starts with it.
- [ ] A copied response cannot be replayed into another login (rerun section 2), or the residual risk R1 is accepted in writing with a date.
- [ ] `IDP_ENABLED` is unset, or each IdP-initiated connection has the safeguards from [[07 - IdP-Initiated SSO and RelayState]].
- [ ] Every connection has exactly one Kratos provider; the app derives tenants from the provider, never from the email domain.
- [ ] The Kratos mapper rejects email addresses outside each tenant's verified domains and marks addresses verified only for those domains.
- [ ] Each connection uses a persistent, opaque NameID.
- [ ] Metadata and certificate changes are confirmed out of band; connection changes come from reviewed automation; a daily diff alerts on others.
- [ ] Polis's admin API has no public route; API keys are per purpose, long, random and rotated.
- [ ] `SSO_TRACES_REDACT=true` (or traces disabled), short `SSO_TRACES_TTL`, `DB_ENCRYPTION_KEY` set.
- [ ] `OPENID_REDIRECT_EXACT_MATCH=true` and a random `CLIENT_SECRET_VERIFIER`.
- [ ] Deprovisioning (SCIM or a manual runbook) deletes Kratos sessions; enterprise session lifespans are agreed with customers.
- [ ] Certificate expiry is monitored per connection; all hosts run NTP.
- [ ] Each successful login is logged with assertion ID, issuer, NameID, tenant and Kratos session ID.

## Key takeaways

- In SAML federation through Polis, the browser carries the signed assertion, and only the parts the signature covers are evidence. In Polis 26.2.0 the binding between a response and the browser's login lives in an unsigned attribute, so a copied response is a reusable login for several minutes (verified).
- The audience check is a prefix match, so an assertion for `…/saml-staging` passes an SP whose audience is `…/saml` (verified). A unique audience value is the control available today.
- Assertion integrity held: edited attributes and missing signatures were rejected.
- A customer's IdP can assert any email address. Bind identities to tenants by connection, never by email domain, and verify domains before trusting addresses.
- Polis traces keep full SAML responses for a week by default; redact them.
- Leavers, certificate rollovers and unstable NameIDs are operational threats with process controls, not protocol fixes.

## Common misconceptions

- **"The assertion is signed, so the whole response is trustworthy."** Only the signed element is. In the run, the outer `InResponseTo` and `Destination` were rewritten without breaking anything.
- **"SAML responses are single-use."** Only if the SP keeps a replay cache. Polis's single-use login session stops the identical POST, not the same assertion in a new session.
- **"A short `Conditions` window limits replay."** The SP's skew allowance adds to it; here the response worked a minute after the window closed.
- **"Each customer's IdP only vouches for its own people."** It vouches for whatever it is configured to say. Domain ownership is something you verify.
- **"Disabling the user at the IdP logs them out of every app."** It stops new logins. Existing SP sessions continue until something revokes them.

## Self-check questions

1. Which element did the edit in section 2 change, and why did the signature still verify?
2. Which spec rule does section 2 show being skipped, and which section states it?
3. Why was the identical replay (same `RelayState`) rejected while the rewritten one was accepted?
4. Why did the assertion for `https://auth.example.com/saml-staging` pass the audience check, and what control reduces that risk?
5. In section 5, why is `globex:ravi@acme.example.com` not a takeover of Ravi's Acme account in Kratos, and when would it become one in the application?
6. Which Polis setting removes stored SAML responses from traces, and which vector does that weaken?

> [!success]- Answers
> 1. The `InResponseTo` attribute of the outer `samlp:Response`. Polis's library verified the assertion's signature, which covers only the `Assertion` element, so a change outside it is invisible to that check.
> 2. The bearer `SubjectConfirmationData` `InResponseTo` must equal the original `AuthnRequest` ID, saml-profiles-2.0-os §4.1.4.3; the replay cache rule in §4.1.4.5 is skipped too.
> 3. Polis deletes its login session after a successful response, so the old `RelayState` points to nothing. Mallory's fresh login has a live session, and the only comparison left is against an attribute she can edit.
> 4. The library compares with `startsWith`, and the staging entity ID begins with Polis's audience string. A unique, random audience value (for example a `urn:uuid:` URN) that no other SP extends.
> 5. Kratos prefixes the identifier with the provider (`globex:`), and the email collision handling refuses to merge with an existing identity. It becomes a takeover, or a cross-tenant access, if the application decides tenant or account by email address or domain.
> 6. `SSO_TRACES_REDACT=true` (or `SSO_TRACES_DISABLE=true`). It weakens T9 and therefore the supply of responses for T1.

## Exercises

1. Add a wrapping case to `probe.py`: insert a forged, unsigned assertion before the signed one and record what Polis does. Then move it after the signed one.
2. Write the C1 filter as a small Go reverse proxy in front of the ACS: reject a reused assertion ID within 15 minutes, and reject responses whose assertion-level `InResponseTo` is absent or differs from the outer one. Rerun section 2 and section 4 through it.
3. Restart Polis with `SSO_TRACES_REDACT=true` and `SAML_AUDIENCE=urn:uuid:<random>` (change the Keycloak clients to match), rerun, and record which rows change.
4. Write a Kratos Jsonnet mapper that receives the allowed domains per provider and rejects anything else, and make section 5's first row fail.
5. Measure the real replay window: change section 7 to wait 9 and then 11 minutes after `NotOnOrAfter`.

## What changed in your mental model?

Before: SAML is old but solid, the IdP signs everything, and the SP library takes care of validation. After: the signature covers one element, and every check on anything else is a choice the SP library made or skipped. In this stack the binding to the browser's login, the destination and replay protection were all outside the signature or missing, and a customer's IdP can say anything about anyone. The SAML leg needs the same skeptical testing as any other parser of attacker-supplied input, rerun at every upgrade.

## Can you explain this to a teammate?

A teammate says: "Our enterprise SSO is fine, the assertions are signed and Polis validates them." In two minutes, use the section 2 rows of the output to explain what "signed" covered, what Mallory changed, why the login still worked, and the three controls you would put in place before the next customer is onboarded.

## Red-team this design

> PrintShop's B2B login: Polis 26.2.0 with its defaults on `sso.example.com`, behind a CDN that logs request bodies for debugging. `SAML_AUDIENCE` was left at its default. One Kratos provider, `enterprise`, serves all customers, with `OPENID_SUBJECT_PREFIX` off; the app assigns the tenant from the email domain. Customers onboard by emailing their metadata to support. NameID is the email address. Kratos sessions last 30 days "because enterprise users hate logging in". Traces are kept to help support debug failed logins.

What can go wrong?

> [!success]- Discussion
> - **CDN body logs and traces** are two stores of replayable responses (T1, T9). Anyone with log access can be any user who logged in in the last few minutes, and any user whose login failed within the trace retention, if the response is still within its window.
> - **Default audience** is shared with every other Polis deployment that kept it, and prefix matching widens it further (T2).
> - **One provider for all tenants without a subject prefix** means Kratos identifiers are bare NameIDs: two customers' `asha@…` addresses can collide, and tenant comes only from the email domain, which any customer IdP can assert (T5). One provider per connection, tenant from the provider.
> - **Metadata by email** invites onboarding fraud (T7). Use setup links or a metadata URL plus fingerprint confirmation.
> - **Email NameID** makes renames and reassigned addresses inherit accounts (T11).
> - **30-day sessions without deprovisioning** keep leavers in for a month (T12).
> - **Fix order:** stop body logging and redact traces, set a unique audience, split providers per connection, build the replay filter or accept R1 in writing, then onboarding and lifecycle.

## Common interview and system-design question

*"Threat model enterprise SAML SSO for a multi-tenant SaaS product."* A strong answer draws the browser-mediated flow (IdP, browser, SP, session service) and the tenant-to-tenant boundary, then lists the attacks: replay and response injection (and how the SP binds a response to the browser's request), assertions meant for other SPs (audience), signature wrapping, unsolicited responses and login CSRF, a malicious or compromised customer IdP asserting other tenants' users, onboarding fraud with metadata, unstable NameIDs, leavers, certificate rollover and admin-plane abuse. For each it gives the enforcement point, notably that tenant binding comes from the connection and never from an email domain. It mentions that SAML libraries differ from the specification on replay and audience, and that the only way to know is to replay captured responses against the deployed SP.

## What to build next

Do exercise 2 and rerun the verification through your filter, then read [[09 - Threat Model - OIDC Federation]], which models the other half of federation: Kratos as the relying party of OIDC providers, where the same questions (who is this, which tenant, is this response mine) get different answers.

**Next:** [[09 - Threat Model - OIDC Federation]]
