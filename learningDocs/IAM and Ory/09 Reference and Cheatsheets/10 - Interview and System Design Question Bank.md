#iam-ory #reference

# Interview and system design question bank

> [!abstract] What you will learn
> - Every "Common interview and system-design question" from the chapters and landings of Modules 01 to 05, 07 and 08 and from the first capstone chapter, in reading order, in one place; the labs, this module's landing and capstone chapters 02 to 14 keep their questions on their own pages.
> - A short model answer for each: the points a strong candidate makes, in the order they make them.
> - New cross-cutting questions that combine several modules, including specification changes and the Indian regulatory context.
> - A repeatable structure for answering any identity design question in an interview or a design review.
> - A link from every answer to the chapter that explains it in depth, so the bank doubles as a revision map.

Each answer below is an outline, not a script. The chapter linked after it has the full reasoning, the captured demo and the failure modes; an interviewer who probes one level deeper will be asking about what is in that chapter. Questions that appear in several chapters (sessions or JWTs, service-to-service authentication, migrating users without password resets) are answered once and cross-linked.

## How to answer any identity design question

Strong answers to identity questions follow the same skeleton. Say it out loud in this order and the interviewer can follow you.

1. **Clients and users.** Who signs in (employees, customers, partners, machines) and through what (browser on your site, single-page app, native app, CLI, service). This decides sessions versus tokens and which OAuth grant applies.
2. **Trust boundaries.** Draw the boxes: browser, your edge, identity service, authorization server, APIs, external IdPs, admin plane. State what each trusts and why ([[11 - Trust Boundaries and Threat Modeling Basics]]).
3. **The flow, message by message.** Redirects, cookies, codes, tokens; what each parameter protects against.
4. **Where each decision lives.** Authentication, session, token issuance, authorization (coarse at the edge, object-level in the service), and the data each needs.
5. **Lifetimes and revocation.** How long each credential lives, how logout, suspension and offboarding take effect, and what stays valid until expiry.
6. **Failure modes and attacks.** The two or three most likely ways the design breaks, and the controls.
7. **Operations.** Keys and secrets, rotation, migrations, logs without credentials, monitoring, incident levers.
8. **Trade-offs and what you would ask.** Name what you assumed and what you would confirm with the product owner.

## Module 01: IAM foundations

**Q1. How would you design user identifiers for a product that supports email login, phone login and three social providers?**
Use an internal, immutable, opaque subject ID (a UUID) as the only key other systems store. Treat email and phone as normalised, verified, changeable login identifiers, and key each social login on issuer plus provider subject, never on email. Linking requires proof of the existing account. → [[01 - What Is Identity]]

**Q2. Where should authorization logic live in a microservices architecture?**
Authentication once at the edge; coarse route rules at the gateway; object-level decisions in each service, because only the service knows the object and action. Centralise policy or relationships in a decision service (OPA, Keto) if many services share them, but enforce in the service and fail closed. Log decisions for audit. → [[02 - Authentication, Authorization and Auditing]]

**Q3. How would you implement "log out of all devices"?**
Sessions must be server-side records keyed by user, so you can delete them all; self-contained tokens need short lifetimes plus refresh token revocation. Revoke the identity's sessions, its OAuth refresh tokens and consent grants, and notify apps that keep their own sessions (back-channel logout). Accept that access tokens live until `exp`. → [[03 - Users, Identities, Accounts and Sessions]]

**Q4. How would you roll out MFA for 500 people, including engineers with production access?**
Phishing-resistant factors first (passkeys or security keys), mandatory for privileged roles, with TOTP as a fallback and backup codes for recovery. Enrol before enforcing, give a deadline, and staff a recovery process that cannot be socially engineered. Step-up for production actions. → [[04 - Authentication Factors]]

**Q5. How would you store passwords for a new service, and migrate one that uses unsalted MD5?**
Argon2id (or bcrypt or scrypt) with per-password salts and OWASP parameters, a breached-password check and no composition rules. For MD5, wrap immediately (Argon2id over the MD5 hash) so no weak hash remains at rest, then re-hash the plaintext at next login. → [[05 - Passwords Done Right]]

**Q6. Design account recovery for a product with optional MFA.**
Recovery is an authentication path, so it must not be weaker than login: a short-lived, single-use, hashed code sent to a verified channel, identical responses for unknown accounts, rate limits. Recovery must not silently remove MFA; require the second factor or a backup code, otherwise a delayed, notified manual process. → [[06 - MFA, TOTP and Recovery]]

**Q7. How would you roll out passkeys to an existing product with password users?**
Offer passkey enrolment after a successful login, then passkey sign-in with conditional UI, keeping passwords as fallback. Set the RP ID to the registrable domain you will keep. Plan for synced versus device-bound passkeys and for account recovery when all passkeys are lost. → [[07 - Passkeys and WebAuthn]]

**Q8. Should internal service-to-service tokens be HMAC-signed or RSA/EC-signed?**
Asymmetric. With HMAC every verifier holds the signing key and can mint tokens; with RSA or EC only the issuer signs and verifiers fetch public keys (JWKS). HMAC fits only when issuer and verifier are the same service. → [[08 - Cryptography Primer for IAM]]

**Q9. Design SSO for a company with twenty internal web apps, some built in-house and some off the shelf.**
One IdP; OIDC for apps that support it, SAML for those that only speak SAML, and an identity-aware proxy for apps with no login. Map each protocol's roles onto the same IdP/RP picture, and keep groups-to-roles mapping explicit per app. → [[09 - Identity Providers and the Role Map]]

**Q10. After adding SSO, logging out "doesn't work". Why, and what is the fix?**
There are several sessions (IdP, each app, tokens); logging out of one leaves the others. Fix: RP-initiated logout to end the IdP session, back-channel logout so apps end theirs, short app sessions, and refresh token revocation. → [[10 - SSO Concepts]]

**Q11. Walk me through threat modelling a new login system.**
Draw a data-flow diagram, mark trust boundaries, list assets (credentials, sessions, keys, admin APIs), apply STRIDE per boundary-crossing flow, rank by impact and likelihood, assign controls and detection, and record residual risk. Revisit on every design change. → [[11 - Trust Boundaries and Threat Modeling Basics]]

**Q12. Design the user and authentication data model for a SaaS product with email/password, social login and passkeys.**
Identity (immutable ID, traits split into user-editable and admin-only), credentials as separate records per method (password hash, OIDC issuer+subject, WebAuthn credential IDs and public keys), sessions with authentication methods and level, and tenant membership as data the user cannot edit. → [[01 IAM Foundations/_landing]]

## Module 02: web security and sessions

**Q13. What happens at the HTTP level when a user clicks "Log in with Google"?**
Your server creates `state` (and PKCE verifier), redirects with 302/303 to Google's authorization endpoint; Google authenticates and redirects back with `code` and `state`; your backend checks `state`, redeems the code at the token endpoint, validates the ID token, creates its own session cookie and redirects with 303. → [[01 - HTTP for Identity Engineers]]

**Q14. Explain the same-origin policy and how it relates to CORS and CSRF.**
Origin is scheme, host and port; SOP stops one origin reading another's responses, not sending requests. CORS relaxes reading for chosen origins. CSRF exploits the fact that requests are still sent with cookies, so CORS does not stop CSRF; `SameSite`, tokens and Fetch Metadata do. → [[02 - Origins, Sites and the Same-Origin Policy]]

**Q15. What attributes would you set on a session cookie, and why?**
`__Host-` prefix (forces `Secure`, `Path=/`, no `Domain`), `Secure`, `HttpOnly`, `SameSite=Lax` (or `Strict`), no `Domain` unless sharing is required, and a lifetime that matches the session policy. Each closes a specific theft or injection path. → [[03 - Cookies in Depth]]

**Q16. Design session management for a web application with millions of users.**
Opaque random session ID in a cookie, server-side record (store a hash of the ID), absolute and idle timeouts, rotation on login and privilege change, per-user session listing and revocation, a fast store with a database of record. → [[04 - Sessions in Depth]]

**Q17. Our SPA on `app.example.com` calls `api.example.com` with cookies. How do you configure CORS securely?**
Exact allow-listed origin (no reflection), `Access-Control-Allow-Credentials: true` only for that origin, explicit methods and headers, `Vary: Origin`, and still CSRF protection for state-changing requests because these two hosts are same-site. → [[05 - CORS]]

**Q18. How would you protect a web application against CSRF?**
`SameSite` cookies as a baseline, a synchroniser or double-submit token bound to the session for every state-changing request, Fetch Metadata checks, no state change on GET, and a login CSRF defence. → [[06 - CSRF]]

**Q19. How do you protect users against XSS, and where should a SPA keep its tokens?**
Contextual output encoding, a strict nonce-based CSP, Trusted Types, framework defaults. Assume XSS anyway: keep tokens out of JavaScript with a backend-for-frontend and an `HttpOnly` cookie; XSS can still act as the user but cannot exfiltrate long-lived credentials. → [[07 - XSS, Clickjacking and CSP]]

**Q20. How do you handle the "return to where the user was" parameter securely?**
Accept only relative paths or exact allow-listed URLs, parse with a real URL parser, reject scheme-relative and backslash tricks, and bind it to the login flow server-side. Ory Kratos v26.2.0 matches allowed `return_to` URLs by string prefix, so `/dashboard` also admits `/dashboard-evil` and `/dashboard/../admin`; allow-list with a trailing slash (it stops the first, not the second) and normalise `return_to` in your login UI. → [[08 - Open Redirects, Fixation, Hijacking and Replay]]

**Q21. How do browser privacy changes affect SSO, and how would you design it today?**
Iframe-based flows (silent renew, front-channel logout, session iframes) break when third-party cookies are blocked. Use top-level redirects, server-side back-channel logout, refresh tokens or BFF sessions instead of silent iframes, FedCM as an enhancement, and keep the IdP same-site where you can. → [[09 - Third-Party Cookies and Browser Privacy Changes]]

**Q22. Sessions or JWTs?**
Refuse the false choice. A browser app with its own backend: server-side session in a hardened cookie (RFC 10017 says the same for single-domain apps). Short-lived access tokens for APIs called by other services, mobile apps and CLIs. Compare revocation, logout, XSS exposure and leakage for each. → [[10 - Tokens vs Sessions]], [[02 Web Security and Sessions/_landing]]

**Q23. What is inside a JWT and what does it guarantee?**
Header, payload, signature, each base64url. A JWS guarantees integrity and origin (whoever holds the key signed it), not confidentiality or freshness; the claims (`iss`, `aud`, `exp`) only mean something after the verifier checks them. → [[11 - JWT Anatomy]]

**Q24. How do you manage and rotate token signing keys for an identity provider?**
Asymmetric keys with `kid`; publish the new key, wait longer than verifiers' cache, switch signing, keep the old key published until all tokens it signed expire, then retire. Verifiers refetch on unknown `kid` with rate limits. Hydra signs with a new key immediately, so publish-ahead needs care. → [[12 - JWT Algorithms, Keys and JWKS]]

**Q25. How do you validate a JWT access token at a resource server?**
Allow-listed algorithms, key from the issuer's JWKS by `kid`, signature, exact `iss`, your `aud`, `exp`/`nbf` with small leeway, `typ` (`at+jwt` per RFC 9068) so ID tokens are not accepted as access tokens, then scopes. Hydra v26.2.0 issues `typ: JWT` with `scp`, so a strict RFC 9068 check must be relaxed knowingly. → [[13 - JWT Validation and Attacks]]

**Q26. Access token, ID token, refresh token: differences and handling?**
Access token: for the API, short-lived, audience-restricted. ID token: for the client, proves the login, never sent to APIs. Refresh token: for the token endpoint, long-lived, rotated, sender-constrained or kept server-side, revoked on logout. → [[14 - Access, ID and Refresh Tokens]]

**Q27. Design API key authentication for a public API.**
High-entropy keys with a recognisable prefix and checksum (for secret scanning), stored hashed, shown once, scoped, expiring, revocable per key, tied to an owner and logged by key ID. Prefer OAuth client credentials when callers can do it. → [[15 - API Keys and Service Credentials]]

## Module 03: protocols

### Federation and SSO

**Q28. Explain SSO between two web apps, and what happens at logout.**
Each app redirects to the IdP; the second login is silent because the IdP's session cookie exists; each app then creates its own session. Logout must end the app session, the IdP session and notify the other app; otherwise the user stays logged in elsewhere. → [[01 - What SSO Really Means]]

**Q29. We have apps on two domains. How do we give users one login?**
Cookies cannot be shared across registrable domains, so use a central IdP with redirects (OIDC or SAML) and a session per app. Do not try to sync cookies through iframes or third-party cookies. → [[02 - Logged In Here but Not There]]

**Q30. How does an OIDC relying party know an ID token is genuine, and what happens when the IdP rotates keys?**
It validates the signature with a key from the IdP's JWKS (found through discovery) and checks `iss`, `aud`, `exp`, `nonce`. On rotation the new `kid` is unknown; the RP refetches the JWKS (rate-limited) and caches the result. → [[03 - Trust, Metadata and Keys in Federation]]

**Q31. How would you implement "Sign in with Google" for an app that already has email and password accounts?**
Key the federated login on issuer plus `sub`. Link to an existing account only after the user proves the existing account (password or email code), or automatically only for providers whose verified email you trust for that domain, with the risk written down. → [[04 - JIT Provisioning, Account Linking and Domain Claiming]]

**Q32. Design session lifetimes and step-up for a banking web app that uses SSO.**
Short app idle timeout, absolute limit, and step-up for transfers using `max_age` or `acr_values` with a check of `auth_time` and `acr` in the returned ID token. The IdP session lifetime is a separate policy. → [[05 - Session Lifetimes, Reauthentication and Step-Up]]

**Q33. Design logout for a suite of SSO apps, some legacy.**
RP-initiated logout to the IdP, back-channel logout to apps that support it, short sessions for those that do not, a gateway that checks the IdP session for legacy apps, and token revocation. Treat delivery as best effort and monitor it. → [[06 - Logout and Why It Is Hard]]

**Q34. How would you add enterprise SSO to a multi-tenant SaaS?**
Per-tenant connections (SAML or OIDC), home-realm discovery by email domain or tenant URL, verified domain claims, tenant derived from the connection and stored where users cannot edit it, plus SCIM for deprovisioning. → [[07 - Social, Enterprise and B2B SSO]]

### OAuth 2.0

**Q35. What problem does OAuth solve, and is it an authentication protocol?**
Delegated authorization: a user lets an app call an API on their behalf without sharing a password. It is not authentication; an access token says nothing reliable to the client about who logged in. OIDC adds that. → [[01 - The Problem OAuth Solves]]

**Q36. Design client registration and authentication for a public API platform.**
One client per app and environment, client type from where the code runs, exact redirect URIs, minimum scopes, generated credentials, asymmetric client authentication (`private_key_jwt`) for servers, PKCE for public clients, review for risky settings. → [[02 - Roles, Clients and Client Authentication]]

**Q37. Walk through the authorization code flow with PKCE and what each parameter protects against.**
`state` stops CSRF on the callback, PKCE's verifier stops code interception and injection, exact `redirect_uri` stops code leakage, `nonce` binds the ID token to the session, the back-channel code redemption keeps tokens out of the browser. Hydra v26.2.0 does not enforce PKCE by default; turn enforcement on. → [[03 - Authorization Code Flow with PKCE]]

**Q38. Design scopes and consent for a public API with third-party apps.**
Coarse, resource-oriented scopes named by what they allow, minimal defaults, consent screens that explain them, remembered consent with revocation, first-party skip only by explicit flag, and RAR for one-off fine-grained approvals. → [[04 - Scopes, Consent and Grants]]

**Q39. How do refresh tokens work, and how do you stop a stolen one being used?**
Exchanged at the token endpoint for new access tokens. Rotate on every use and detect reuse (revoke the family), bind to the client (confidential client auth or DPoP), set absolute lifetimes, revoke on logout. Hydra revokes the whole chain on reuse. → [[05 - Refresh Tokens and Rotation]]

**Q40. How should microservices authenticate to each other?**
Client credentials with asymmetric client authentication or platform workload identity, audience-restricted short-lived tokens, mTLS where available, and per-service clients. Pass user context separately (token exchange). → [[06 - Client Credentials]], [[06 - Internal Microservices and Service-to-Service Auth]]

**Q41. Design login for a smart-TV app.**
Device authorization grant: TV shows a user code and URL (or QR), polls the token endpoint; the user approves on a phone. Short code lifetime, rate-limited polling, and awareness of device-code phishing. → [[07 - Device Authorization Flow]]

**Q42. How should microservices pass user identity to each other?**
Do not forward the user's original token everywhere. Use token exchange (RFC 8693) to get a downscoped, audience-specific token, or a gateway-minted signed context; each callee checks both caller and user. → [[08 - Token Exchange]]

**Q43. How do you make logout and suspension take effect immediately across APIs?**
Opaque tokens with introspection (cached briefly), or short-lived JWTs plus refresh revocation, or push events. Immediate everywhere means introspection or very short JWT lifetimes; state the window. Protect the introspection endpoint; Hydra's admin API is unauthenticated. → [[09 - Introspection and Revocation]]

**Q44. What does your API do with an incoming bearer token?**
Extract from `Authorization: Bearer`, validate (signature or introspection, issuer, audience, expiry, type), check scopes for the operation, then object-level authorization, and answer errors with `WWW-Authenticate` per RFC 6750. → [[10 - Calling APIs with Access Tokens]]

**Q45. Why is the implicit flow deprecated, and what should a SPA use?**
Tokens in the URL fragment leak and cannot be sender-constrained or refreshed safely. RFC 9700 says do not use it; a SPA uses code flow with PKCE, ideally behind a BFF (RFC 10017). → [[11 - Legacy Grants - Implicit and Password]]

**Q46. How would you review the security of an OAuth 2.0 integration?**
Walk RFC 9700: exact redirect matching, PKCE, `state`, no implicit or password grant, mix-up defences (`iss`), short tokens, refresh rotation, audience restriction, client authentication strength, and how tokens are stored and logged. → [[12 - OAuth Attacks and the Security BCP]]

### OpenID Connect

**Q47. Difference between OAuth 2.0 and OpenID Connect?**
OIDC adds authentication on top of OAuth: the ID token (who logged in, when, how), the `openid` scope, UserInfo, discovery and standard claims. OAuth alone grants API access. → [[01 - What OIDC Adds to OAuth]]

**Q48. How do you validate an ID token?**
Signature with the IdP's JWKS, `iss` exact, `aud` contains your client ID (and `azp` when multiple audiences), `exp`, `iat`, `nonce` equals the one you sent, and `auth_time`/`acr` when you asked for them. → [[02 - ID Tokens and Their Validation]]

**Q49. How do clients find an IdP's keys and how do you rotate without downtime?**
Discovery document gives `jwks_uri`; clients cache keys and refetch on unknown `kid`. Rotate by publishing first, signing later, retiring last. → [[03 - Discovery, JWKS and Key Rotation]]

**Q50. How do you get user profile data in OIDC and control what each app sees?**
Scopes map to claims (`profile`, `email`), returned in the ID token or UserInfo; the provider releases only consented, per-client claims. Keep the subject stable and pairwise if apps must not correlate users. → [[04 - UserInfo, Claims and Scopes]]

**Q51. What are `state`, `nonce` and PKCE for? Can I use only one?**
`state` protects the client's callback from CSRF, `nonce` binds the ID token to the browser session, PKCE binds the code to the client instance. RFC 9700 §2.1 lets clients rely on PKCE for CSRF protection only after they "have ensured that the authorization server supports" PKCE; with Hydra, which does not enforce PKCE by default, keep all three. → [[05 - state, nonce and PKCE - Who Protects Against What]]

**Q52. How does SSO work between two web apps using OIDC?**
Same as Q28 with OIDC messages: second app's authorization request finds the provider session, the provider skips the login prompt (and consent if remembered), issues a new code. → [[06 - SSO Across Two Applications]]

**Q53. How would you implement "log out everywhere" with OIDC?**
RP-initiated logout ends the provider session; back-channel logout tokens (keyed by `sid` or `sub`) tell each RP to end its session; revoke refresh tokens. Front-channel logout breaks with third-party cookie blocking. → [[07 - Session Management and Logout in OIDC]]

### Modern OAuth

**Q54. What is OAuth 2.1 and should we adopt it?**
A consolidation of OAuth 2.0 with the security BCP (PKCE required, no implicit or password grant, exact redirects). Still an Internet-Draft (`-17`, October 2026); adopt its rules now, cite RFC 9700 for them. → [[01 - OAuth 2.1 and the Consolidated Rules]]

**Q55. How would you secure an OAuth flow where the user approves a specific payment?**
RAR (`authorization_details`) to describe the payment, PAR so the request is sent server-to-server and cannot be tampered with in the browser, signed request objects if needed, and sender-constrained tokens. Hydra v26.2.0 has no PAR or RAR. → [[02 - PAR, JAR and RAR]]

**Q56. How do you stop a token meant for one microservice being used at another?**
Audience restriction: request with `resource` (RFC 8707) or `audience`, issue tokens with a single `aud`, and make every API check `aud`. Hydra uses its own `audience` parameter, not RFC 8707. → [[03 - Resource Indicators and Audience]]

**Q57. How do you make a stolen access token useless?**
Sender-constrain it: DPoP (proof signed with a client key per request) or mTLS-bound tokens (`cnf` with certificate thumbprint). Hydra v26.2.0 supports neither; mitigate with short lifetimes and audience restriction. → [[04 - Sender-Constrained Tokens - DPoP and mTLS]]

**Q58. Require MFA for money transfers but not for reading balances in an OAuth-protected API?**
The transfer endpoint checks `acr`/`amr` and token age; if insufficient it returns `insufficient_user_authentication` with the required `acr_values` (RFC 9470); the client re-runs authorization with them. → [[05 - Step-Up Authentication Challenge]]

**Q59. Design the OAuth setup for an open-banking API.**
FAPI 2.0 Security Profile: confidential clients only, PAR, PKCE, sender-constrained tokens (DPoP or mTLS), `iss` in responses, strict algorithms, short codes. Choose an authorization server that certifies against FAPI. → [[06 - FAPI 2.0 Overview]]

**Q60. How does `gh auth login` log you in without seeing your password?**
It uses the device flow (or a browser with loopback redirect): the CLI gets a code, you approve in your browser where you are already logged in, the CLI polls and receives a token, stored in the OS keychain. → [[07 - OAuth for Native Apps and CLIs]]

### SAML 2.0

**Q61. A large customer requires SAML SSO; your identity layer is OIDC-based. How do you add it?**
Terminate SAML in one hardened bridge (Polis in open-source Ory) that presents itself to your stack as an OIDC/OAuth provider, with per-tenant connections and persistent NameID. → [[01 - Why Enterprises Still Use SAML]]

**Q62. What is XML signature wrapping and how do you prevent it?**
The attacker moves the signed element and inserts an unsigned one the application reads. Use a library that returns only the signed content, check the signature covers the exact assertion you process, use strict schema and a single assertion. → [[02 - XML and XML Signatures for Non-XML People]]

**Q63. How do you map SAML users to local accounts in a multi-tenant SaaS?**
Key on tenant connection plus persistent NameID (not email), with attribute mapping configured per connection and the tenant taken from the connection, never from an attribute the IdP admin can set freely. → [[03 - Assertions, Subjects, NameID and Conditions]]

**Q64. How do you rotate a SAML IdP signing certificate used by hundreds of SPs without an outage?**
Publish both certificates in metadata, give SPs time to refresh (or tell them), switch signing, then remove the old one. SAML has no `kid`-style automatic refetch, so communication and metadata refresh are the plan. → [[04 - Metadata and Certificates]]

**Q65. Explain the HTTP-Redirect and HTTP-POST bindings, and when to use Artifact.**
Redirect: DEFLATE+base64 in a URL, for small requests. POST: base64 in an auto-submitted form, for signed responses. Artifact: a reference resolved back-channel, when the response must not pass through the browser. → [[05 - Bindings - Redirect, POST and Artifact]]

**Q66. Walk through SP-initiated SAML login and what the SP checks.**
SP sends `AuthnRequest` with an ID; IdP posts a response to the ACS; SP checks signature, issuer, `InResponseTo`, `Destination`, audience, `NotBefore`/`NotOnOrAfter`, recipient, replay of the assertion ID, then maps NameID. → [[06 - SP-Initiated SSO Annotated]]

**Q67. Security difference between SP-initiated and IdP-initiated SSO?**
IdP-initiated has no request to tie the response to, so `InResponseTo` cannot be checked and login CSRF and replay are easier; `RelayState` can become an open redirect. Prefer SP-initiated; if you must accept IdP-initiated, restrict and bounce through an SP-initiated round trip. → [[07 - IdP-Initiated SSO and RelayState]]

**Q68. What must a SAML SP validate on an incoming response?**
Status, signature (on response or assertion, with the expected certificate), issuer, destination, audience, time conditions, `InResponseTo`, subject confirmation data, one-time use of the assertion ID, and only the signed assertion. → [[08 - SAML Validation Rules]]

**Q69. How does SAML single logout work, and would you rely on it?**
A chain of `LogoutRequest`/`LogoutResponse` messages through the browser or back channel to every SP; one failure breaks the chain. Do not rely on it: short sessions, local logout, and deprovisioning do the real work. → [[09 - Single Logout and Its Limits]]

**Q70. Compare SAML and OIDC, and design SSO for a B2B SaaS.**
SAML: XML, browser-only, mature in enterprises. OIDC: JSON/JWT, works for apps and APIs. Speak OIDC internally, accept both from customers through one bridge, per-tenant connections and SCIM. → [[10 - SAML vs OIDC]]

### LDAP and directories

**Q71. What is LDAP and how would you integrate a new internal web app with the directory?**
A protocol for a hierarchical directory of entries. Prefer federating through an IdP that reads the directory; if the app must use LDAP, use LDAPS, a least-privilege service account, search then bind as the user, and group lookup. → [[01 - What a Directory Is]]

**Q72. Design the directory tree for a 2,000-person company with three offices.**
Flat `ou=people` and `ou=groups` (location is an attribute, not a branch, because people move), separate OUs for service accounts, stable `uid` or `entryUUID` as the join key. → [[02 - The LDAP Data Model]]

**Q73. Write a nightly job syncing 50,000 users and groups from Active Directory.**
Paged searches, only needed attributes, `objectGUID` as the key, range retrieval for large groups, change detection with `uSNChanged` or `whenChanged`, idempotent upserts, and deletion handling with a safety threshold. → [[03 - LDAP Operations and Search Filters]]

**Q74. How do you securely authenticate users against LDAP from an application?**
TLS (LDAPS or StartTLS with certificate validation), escape the username in the search filter, search with a service account, bind as the found DN with the password, reject empty passwords (unauthenticated bind). → [[04 - Binds, LDAPS and StartTLS]]

**Q75. "Only members of the admins group" for an app using Active Directory?**
Check membership by stable group identifier, include nested groups (`memberOf` with the matching-rule-in-chain OID or `tokenGroups`), cache with a short TTL, and fail closed. → [[05 - Groups and Membership]]

**Q76. A customer wants their on-prem AD to log in to your SaaS. Design it.**
Federate: they put AD FS or Entra ID (or any SAML/OIDC IdP) in front of AD; you accept SAML or OIDC per tenant. Do not open LDAP from your SaaS to their network. → [[06 - Active Directory for IAM Engineers]]

**Q77. How does Kerberos SSO to an intranet site work, and what makes it fail?**
Browser gets `WWW-Authenticate: Negotiate`, obtains a service ticket for `HTTP/host` from the KDC using the TGT, sends it in SPNEGO. Fails on wrong SPN, DNS/CNAME mismatches, clock skew, browser intranet zone settings, fallback to NTLM. → [[07 - Kerberos, SPNEGO and NTLM]]

**Q78. How do you prevent LDAP injection and secure the directory?**
Escape filter values (RFC 4515) and DN values (RFC 4514), use parameterised helpers, least-privilege service accounts, ACLs that hide sensitive attributes, TLS, and monitoring of binds. → [[08 - LDAP Injection and Directory Security]]

**Q79. Move from an on-prem directory to a modern IdP without password resets?**
Run the IdP with LDAP pass-through or just-in-time password capture at login, migrate users with stable IDs, keep group sync during transition, then switch apps to federation one by one. → [[09 - Sync vs Federation vs Authenticating Against LDAP]]

### SCIM and provisioning

**Q80. Design provisioning and deprovisioning for a 2,000-person company with 60 apps.**
HR as source of truth, IdP as hub, SCIM to apps that support it, connectors or tickets for the rest, role-based birthright access, timed reviews, and leaver automation that ends sessions. → [[01 - Joiner, Mover, Leaver]]

**Q81. How would you add SCIM provisioning to a multi-tenant SaaS?**
Per-tenant SCIM base URL and bearer token, `/Users` and `/Groups` with `externalId`, PATCH support, soft deactivation that ends sessions, tenant isolation on every query. → [[02 - SCIM Resources, Schemas and Endpoints]]

**Q82. Attributes keep disappearing after SCIM syncs. How do you investigate?**
Log the exact requests: PUT replacing the whole resource versus PATCH, attribute paths and case, multi-valued attribute replacement, and conflicting writers (UI edits overwritten by sync). → [[03 - SCIM Operations, Filtering and Pagination]]

**Q83. Design provisioning for a B2B product whose customers use different IdPs.**
SCIM where available, JIT provisioning from SSO otherwise, with deprovisioning via SCIM or periodic reconciliation, and a join key agreed per connection. → [[04 - Provisioning Strategies]]

**Q84. Merge two companies' user databases into one identity per person.**
Match on strong keys (employee ID, verified email), review fuzzy matches by humans, keep both old IDs as aliases, never merge on unverified email, and plan for credentials per source until users re-enrol. → [[05 - Identity Resolution]]

**Q85. Design offboarding that removes all access within five minutes.**
One trigger (HR or IdP disable) fans out: disable identity, revoke sessions, refresh tokens and consent, SCIM deactivate downstream, rotate shared secrets the person knew, and verify with an access check report. → [[06 - Offboarding Done Completely]]

**Q86. Design the audit and security-event architecture for an identity platform.**
Append-only identity events (who, what, when, from where, result) separate from debug logs, no credentials in them, durable delivery, retention by policy, and outbound security events (SSF/CAEP) for partners. → [[07 - Audit Trails and Identity Events]]

### Workload and machine identity

**Q87. How do services authenticate to each other without long-lived secrets?**
Use the platform's identity (Kubernetes projected tokens, cloud instance identity, SPIFFE SVIDs) exchanged for short-lived tokens, or mTLS from an automated CA. → [[01 - Machine Identity Basics]]

**Q88. How should a Kubernetes service authenticate to an internal API, and how is it validated?**
Projected ServiceAccount token with a specific audience and short expiry; the API validates via the cluster's OIDC discovery/JWKS or TokenReview, checking `aud`, `iss` and namespace/service account. → [[02 - Kubernetes ServiceAccount Tokens]]

**Q89. Remove long-lived cloud credentials from CI.**
CI's OIDC token (e.g. GitHub Actions) exchanged for short-lived cloud credentials through workload identity federation, with trust conditions on repository, branch or environment, not just the organisation. → [[03 - CI and CD Workload Identity Federation]]

**Q90. Zero-trust service-to-service auth across Kubernetes and VMs?**
SPIFFE IDs issued by SPIRE (or a mesh) as X.509 SVIDs for mTLS, authorization on the peer's SPIFFE ID, JWT-SVIDs only where TLS cannot be end to end, single-audience JWTs. → [[04 - mTLS and SPIFFE]]

**Q91. Authentication and authorization between 30 microservices, some acting for users.**
Caller identity via workload identity or client credentials, user identity via token exchange, callee authorizes both (prevent confused deputy), per-service audiences, central policy where shared. → [[05 - Service-to-Service Authentication Patterns]]

**Q92. Design authentication and authorization for a multi-tenant SaaS with a web app, mobile app, public API and enterprise customers.**
Identity service with sessions for web and tokens for mobile, an authorization server for partner API access, enterprise SSO through a bridge with SCIM, tenant-aware authorization in services, and per-client token policies. → [[03 Protocols/_landing]]

## Module 04: the Ory stack

**Q93. Design authentication and authorization for a SaaS with web, mobile, partner API and enterprise SSO.**
Kratos for identities and sessions (cookies for web, session tokens for mobile), Hydra for partner OAuth with Kratos as login provider, Keto for object permissions, Polis for customer SAML/OIDC and SCIM, Oathkeeper or the gateway at the edge. Admin APIs internal. → [[01 - The Ory Ecosystem Map]], [[04 Ory Stack/_landing]]

**Q94. Build our own user management or use an identity server?**
List what user management really includes (hashing, breach checks, recovery, MFA, social login, sessions, CSRF, enumeration resistance); most is security-critical and undifferentiated. The cost of a server: another service to run, a UI to build, data in two databases. → [[01 - What Kratos Is]]

**Q95. How would you model user profiles with an external identity provider?**
Identity data (identifiers, verified contacts) in the identity system, application data in the app keyed by the immutable subject ID; separate user-editable from admin-only fields; never authorize on user-editable traits. → [[02 - Identity Schemas and Traits]]

**Q96. A login API that serves both a web app and a mobile app securely?**
Browser flows with cookies and CSRF; API flows with session tokens; a server-side flow object per attempt; non-enumerating errors; and API flows must refuse browser requests (Kratos rejects `Origin` and cookies on them). → [[03 - Self-Service Flows Explained]]

**Q97. What happens at the HTTP level when a user signs up and logs in with email and password?**
Flow creation sets a CSRF cookie and redirects to the UI; the UI fetches the flow with forwarded cookies; the form posts to Kratos; Kratos validates, creates identity and session, sets the session cookie and answers 303 to an allow-listed return URL. Watch for the unknown-identifier timing leak in v26.2.0. → [[04 - Registration and Login]]

**Q98. Session management for web and mobile with "sign out everywhere".**
Server-side sessions, cookie for web and opaque token for mobile, revocation per session and per identity (`DELETE /admin/identities/{id}/sessions`). Kratos has no idle timeout, only lifespan; add idle handling yourself if needed. → [[05 - Sessions, Cookies and Tokens in Kratos]]

**Q99. Design a secure password-reset flow.**
Identical responses for known and unknown accounts, single-use hashed code with short expiry sent to a verified channel, bound to the browser flow, links built from configured URLs, rate limits, session revocation after reset. → [[06 - Recovery and Verification]]

**Q100. Add "Sign in with Google and GitHub" to an existing email-and-password product.**
Code flow with PKCE, key on provider plus subject (Kratos uses the GitHub numeric ID), treat `email_verified` per provider, link only with proof, prevent unlinking the last login method. → [[07 - Social Sign-In and Account Linking]]

**Q101. Add MFA and step-up to a web app.**
Passkeys and TOTP as factors, backup codes, AAL in the session, `required_aal: highest_available` for normal access, privileged session age for sensitive settings, and app-side checks of AAL and authentication time. → [[08 - MFA, Passkeys and Step-Up in Kratos]]

**Q102. Extend a managed identity system with business rules?**
Synchronous hooks only for decisions that must block (and they become login dependencies), asynchronous events for the rest, idempotent handlers, authenticated hook channels, minimal payloads without cookies or tokens. → [[09 - Hooks, Webhooks and Customization]]

**Q103. Migrate users from a legacy system without forcing password resets?**
Import hashes the new system can verify (Kratos supports several formats) and re-hash on login; just-in-time verification against the old system for the rest, with a sunset; keep old IDs as external IDs; batch imports with per-item errors. → [[10 - Admin APIs and Identity Management]], [[09 - Migrating a Legacy Session App to Ory]], [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]]

**Q104. Manage configuration and secrets for an identity service across environments?**
Non-secret config in Git, secrets from a secret store as environment variables, overlays per environment, validation in CI by running flows, and key rotation with a decrypt-only previous key and a waiting period tied to session lifetime. → [[11 - Kratos Configuration Walkthrough]]

**Q105. What do you check before putting an identity database into production?**
TLS and a dedicated role, encrypted and restore-tested backups, migrations tied to upgrades, cleanup of transient data, and the realisation that session tokens in the database are credentials (Kratos stores session tokens verbatim). → [[12 - Kratos Persistence and Database Model]]

**Q106. Design the login UI for an app using a separate identity service.**
Browser posts directly to the identity service, the UI renders the server-provided form description, the session cookie is set by the identity service for the shared site, CSRF and cookie forwarding handled, CSP with `form-action`. → [[13 - Building a Frontend for Kratos]]

**Q107. Deploy and operate a self-hosted identity service on Kubernetes.**
Separate server and courier, migrations as gated jobs after backups, cleanup jobs, secrets from a store with rotation, private admin API, structured logs with redaction, traces. → [[14 - Running and Debugging Kratos]]

**Q108. OAuth for a company with its own user database that wants third-party developers.**
An authorization server (Hydra) for clients and tokens, the existing login system as the login and consent app, admin API private, consent for third parties, skip for first-party clients. → [[01 - What Hydra Is]]

**Q109. Onboard a new application onto your OAuth server safely.**
One client per app and environment, right client type, exact `https` redirects (loopback IP for native), minimal scopes and audiences, per-grant lifetimes, generated credentials, review step. → [[02 - Clients, Redirect URIs, Scopes and Lifetimes]]

**Q110. Add a consent screen and SSO to an OAuth server that delegates login.**
Login and consent challenges accepted or rejected through the admin API, `remember` for SSO and remembered consent, `prompt` and `max_age` overriding them, consent as a policy engine granting only requested scopes. Hydra's `remember_for: 0` gives a 720-hour cookie, not a browser session. → [[03 - The Login and Consent Challenge Flow]]

**Q111. Secure OAuth login for a command-line tool.**
Public client with loopback redirect and PKCE on developer machines, device flow without a browser, S256 only, server-side PKCE enforcement (Hydra: turn it on), refresh token in the keychain with rotation. → [[04 - Authorization Code with PKCE in Hydra]]

**Q112. Machine-to-machine authentication for 50 internal services.**
Client credentials with `private_key_jwt` per service, or JWT bearer from platform identity; explicit audience; short-lived cached tokens; no refresh tokens; rotation and revocation story. → [[05 - Client Credentials, Refresh Tokens and Other Grants]]

**Q113. Opaque or JWT access tokens?**
Depends on number of APIs, call volume, revocation speed and claim privacy. JWT: local validation, revocation by short lifetime. Opaque: introspection with caching, immediate revocation. Hydra can mix per client. → [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]

**Q114. Rotate signing keys for an OAuth server without downtime.**
Publish, wait, switch, retire; verifiers refetch on unknown `kid`; everything inside the server that verifies its own tokens must accept all published keys; keep `RS256` for OIDC compatibility. → [[07 - Hydra JWKS and Key Rotation]]

**Q115. Logout for ten web apps behind one OIDC provider.**
RP-initiated logout with `id_token_hint`, back-channel logout by `sid`, idempotent handlers, refresh token revocation, short access tokens. Hydra's logout does not revoke tokens and its logout token lacks `exp`; RPs must check `iat` freshness and `jti`. → [[08 - Logout in Hydra]]

**Q116. Add OIDC SSO for off-the-shelf tools to a product using Kratos.**
Hydra in front as the OIDC provider, Kratos as its login layer (`oauth2_provider` integration), consent skipped only for first-party clients, logout through Hydra, both admin APIs private. → [[09 - Hydra and Kratos Together]]

**Q117. Run Hydra on Kubernetes in production.**
Replicated Postgres with backups, gated migrations, identical stable secrets across replicas, two or more replicas with a disruption budget, admin API behind a NetworkPolicy, explicit trusted proxies, synthetic checks. → [[10 - Hydra Configuration, Database and Deployment]]

**Q118. "Login through your OAuth server fails." Debug it.**
Find the failing hop in the browser trace; client and redirect URI errors stay on the authorization server's page by design; read `error` and description; compare the client registration; check flow-binding cookies; reproduce with a script; never paste tokens online. → [[11 - Common Hydra Mistakes and Debugging]]

**Q119. Design authorization for a Google-Drive-like product.**
ReBAC: documents in folders, inheritance computed from relations, groups as subject sets, attribute conditions (link expiry) as a separate check, list views via candidates plus batch checks or an index, consistency on revocation. → [[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]], [[07 - Fine-Grained Permissions with Keto]]

**Q120. How does Zanzibar keep authorization consistent, and what would you do without it?**
Tuples plus zookies giving "at least as fresh" reads on an externally consistent store, solving the new-enemy problem. Without zookies: read from the primary, avoid caching decisions or invalidate on deletes. → [[02 - Zanzibar in Plain English]]

**Q121. Represent users, groups and folder inheritance in a Zanzibar-style store.**
`User:<id>` subjects, `Team:<id>#members` subject sets, `Doc:<id>#parents@Folder:<id>` links, inheritance by rules not copies, opaque IDs without personal data, cascade rules on delete. → [[03 - Namespaces, Relations, Tuples and Subject Sets]]

**Q122. Review a permission model written in a policy or relationship language.**
It compiles and type-checks, a table of expected decisions covers every operand, operator precedence and negation checked against the engine's real semantics, grants only via relations, model and tests in CI. → [[04 - The Ory Permission Language]]

**Q123. Show a user all documents they can access with a Zanzibar-style service.**
Reverse lookup is expensive. Filter app-side candidates with batch checks, scope by structure, or maintain a denormalised index from relationship writes; re-check on open; paginate. → [[05 - Check, Expand, List and Graph Traversal]]

**Q124. Model GitHub's organization, team and repository permissions.**
Org admins and members, nested teams as members of parent teams, repository roles as permissions that include each other, org base permission per repository; public repos and network conditions handled elsewhere. → [[06 - Keto Modeling Cookbook]]

**Q125. Compare OPA and a Zanzibar-style system for application authorization.**
OPA evaluates policies over facts you deliver; Zanzibar stores and traverses relationships. OPA for context and infrastructure rules, Zanzibar for sharing and hierarchy; combine at one enforcement point. → [[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]]

**Q126. Run an internal authorization service in production.**
Network isolation (it trusts its callers), separate read and write paths, gated migrations, model as code with tests, readiness that checks the model loaded, decision logs, capacity limits. → [[08 - Keto APIs, Deployment and Testing]]

**Q127. Where should authorization be enforced with an API gateway?**
Object-level checks in services; gateway for authentication and coarse rules; services unreachable except through the gateway; fail closed; relationship writes in the same transaction as object creation. → [[09 - Integrating Keto into Apps and Gateways]]

**Q128. Add SSO and access control to a dozen internal tools without changing them.**
Identity-aware proxy (Oathkeeper or gateway forward-auth) with per-route rules that authenticate, authorize and inject identity; tools reachable only via the proxy; headers overwritten, not appended. → [[01 - What Oathkeeper Is]]

**Q129. Keep edge authorization rules correct as services grow.**
Rules as code with owners and reviews, tests through the decision API, default deny, no catch-all, exact-one matching, identity to services as a signed token. → [[02 - Oathkeeper Rules]]

**Q130. Gateway accepts browser sessions, mobile tokens and service tokens. How do backends learn who is calling?**
Authenticate each type at the edge, then mint a short-lived, audience-restricted token signed by the gateway that services verify. Oathkeeper's JWT authenticator checks `iss`/`aud` only when configured and never `typ`; configure them. → [[03 - Edge Authentication Patterns]]

**Q131. You run Envoy Gateway. How do you add login and authorization for internal tools?**
Use its native OIDC and JWT features first; add an external authorizer (Oathkeeper) only for Kratos sessions, introspection or relationship checks; tools reachable only via the gateway. → [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]

**Q132. Customer SAML SSO with open-source Ory. Design it.**
Polis between customer IdPs and Kratos as an OIDC provider per tenant, persistent NameID, metadata onboarding, exact redirects, internal admin API. Kratos organizations are OEL/Ory Network only. → [[01 - Ory Polis - Enterprise SSO as OAuth]]

**Q133. Removing an employee from Okta must remove access to your product within minutes.**
SCIM directory sync (Polis) with per-customer endpoints, deactivation turned into session and token revocation and account disable, verified webhooks, idempotency, reconciliation. → [[02 - Polis Directory Sync]]

**Q134. Self-host the identity system or buy managed?**
Compare duties (patching, upgrades, backups, key rotation, admin API isolation, on-call) against vendor dependence, residency and price; name commercial-only features; plan the exit path. → [[03 - Ory Network vs Self-Hosted vs Enterprise License]]

## Module 05: architecture patterns

**Q135. Design authentication for a new web app. Do you use OAuth?**
One first-party web app on one site: no OAuth needed; a server-side session in an `HttpOnly` cookie from an identity service like Kratos (RFC 10017 §7.1 reasoning), CSRF protection, authorization in the app. → [[01 - Single Web App with Kratos Only]]

**Q136. A web app and three internal APIs. Design authentication and authorization.**
Kratos for login, Hydra for tokens, the web app as a confidential client with tokens server-side, APIs validating signature, issuer, audience, expiry, type and scopes; logout across all sessions. → [[02 - Web App and APIs with Hydra Tokens]]

**Q137. Web, iOS, Android and background jobs calling the same APIs.**
Separate clients per app and platform; web as confidential client or BFF; mobile as public clients with system browser, PKCE and claimed `https` redirects; jobs on client credentials; per-client lifetimes. → [[03 - Web, Mobile and Backend APIs]]

**Q138. B2B SaaS where every customer brings its own IdP.**
Discovery (identifier-first or tenant URL), federation through a bridge, tenant binding from the connection, per-request tenant checks, SCIM lifecycle with an agreed join key. → [[04 - Multi-Tenant B2B SaaS with Customer IdPs]]

**Q139. Enterprises: some use SAML, some OIDC. Integrate.**
Terminate SAML in one hardened component and speak OIDC behind it; agree entity IDs, NameID, attributes, domains and rollover per customer; logout is local. → [[05 - Enterprise SSO with SAML and OIDC]]

**Q140. Microservices: authenticate each other and know the user.**
Caller identity by client credentials or workload identity plus mTLS; user identity by token exchange or gateway-minted context; callee authorizes both. → [[06 - Internal Microservices and Service-to-Service Auth]]

**Q141. Secure microservices behind an API gateway.**
Gateway terminates TLS, authenticates all credential types, applies coarse rules, mints audience-specific tokens; services do object-level checks and are reachable only from the gateway; fail closed. → [[08 - API Gateway Authorization]]

**Q142. Move 2 million users off a hosted IdP without password resets.**
Inventory hash formats and export policy; import what is importable, JIT-verify the rest against the old provider, email recovery for leftovers; re-link social logins by provider subject; second factors may need re-enrolment. → [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]]

**Q143. Authentication for a developer CLI, scripts and CI against one API.**
CLI: public client, loopback PKCE with device flow fallback, keychain. Scripts: personal access tokens with prefix, hashing, scopes, expiry. CI: platform OIDC token exchanged for short-lived access, no stored secrets. → [[11 - CLI and Automation Access]]

**Q144. SSO for self-hosted Grafana, Airflow, a metrics UI with no auth, and internal APIs, with GitHub as login.**
Kratos federated to GitHub, Hydra as OIDC provider for Grafana and Airflow, gateway forward-auth for the metrics UI, access policy enforced at consent and gateway, groups claim mapped strictly. → [[12 - Self-Hosted Platform SSO]]

**Q145. Identity architecture for a product with web, mobile, partner APIs, internal microservices, admin console and CI.**
Combine patterns: sessions for web, PKCE public clients for mobile, OAuth with consent for partners, workload identity between services, phishing-resistant MFA and separate admin plane for the console, OIDC federation for CI. → [[05 Architecture Patterns/_landing]]

## Module 07: debugging and operations

**Q146. "Login loops forever." Debug it.**
DevTools with Preserve log on a clean profile; follow the cookie: was `Set-Cookie` blocked (Secure over HTTP, domain, prefix, SameSite), was it sent next time, which hop changed host or scheme. → [[01 - Browser DevTools for Identity]]

**Q147. API returns 401 for a token that "looks valid". Debug it safely.**
Never paste it online; fingerprint it. Opaque: introspect. JWT: decode locally, then check algorithm, `kid`, signature, `iss`, `aud`, `exp` with leeway, `typ`; usual culprits are issuer string, audience, stale JWKS, clock skew, ID token used as access token. → [[02 - Inspecting and Validating Tokens Safely]]

**Q148. OAuth login sometimes fails at the last step. Debug it.**
Capture the chain and locate where it stops: IdP error page (client or redirect URI), `error=` at the client (a decision), or after a good callback (state handling, cookies, back-channel token request). → [[03 - Tracing OAuth and OIDC Redirect Chains]]

**Q149. A customer's SAML SSO broke this morning. Debug it.**
Capture from a test account, decode locally, read status codes, `InResponseTo`, signing certificate against metadata (rotation is the usual cause), audience, destination, clock. → [[04 - Reading SAML Messages]]

**Q150. LDAP login "sometimes" fails with invalid credentials. Debug it.**
Split into service bind, search, user bind, group lookup; read the server log for the same connection; 49 does not distinguish wrong password from missing DN; check replicas, lockouts and AD `data` codes. → [[05 - Debugging LDAP Binds and Searches]]

**Q151. Login is broken in a Kratos and Hydra system. Walk through debugging.**
Browser first: failing request, status, Kratos `error.id` or OAuth `error`, request ID; then the matching log lines with `reason` and `debug`; beware that Kratos logs cookies on CSRF failure. → [[06 - Reading Ory Logs and Errors]]

**Q152. Logged in at the IdP but not in one app; intermittent 401s at another. Approach?**
First: cookie scope and CORS. Second: correlate 401s with key rotation (JWKS cache), specific hosts (clock skew) or clients (issuer/audience config). → [[07 - The Usual Suspects]]

**Q153. Random logouts after moving to Kubernetes with several replicas.**
Per-replica pattern: secrets generated per pod or different across replicas, or no shared store. Fix with one secret source and one database; rotate with encode-with-first, decode-with-any over three deploys. → [[08 - Session Loss After Deployment and Other Production Surprises]]

**Q154. Operate a self-hosted IdP on Kubernetes so deploys are invisible.**
Stateless processes, supplied secrets, migrations gated before rollout with backup, two or more replicas with disruption budget and spread, readiness on dependencies, internal admin APIs, a patching plan. → [[09 - Running Ory on Kubernetes]]

**Q155. Upgrade and back up a self-hosted IdP without losing users or reopening revoked access.**
Backup then migrate per service with one migrator, expand-and-contract awareness, WAL archiving for point-in-time recovery, back up secrets with data, restore drills; restoring an old backup can resurrect revoked sessions, so revoke again after restore. → [[10 - Databases, Migrations and Backups]]

**Q156. Monitor an IdP for credential stuffing.**
Failed-login rate with baseline, per-account failure counts from identity events, per-source counts only from trusted proxy IPs (Kratos trusts client IP headers), complete unsampled events, pipeline heartbeat alert. → [[11 - Observability for Identity]]

**Q157. A user's session was hijacked. Walk through your response.**
Scope (which sessions, tokens, clients, since when), preserve records, revoke every session and OAuth grant (not just the password), remove persistence (new factors, linked logins, OAuth authorizations), recover through an uncompromised channel, find the root cause. → [[12 - Incident Response for Identity]]

**Q158. Login is failing for some users in production: find out why and make it happen less.**
Safe capture, stable error IDs, first broken hop, server-side reason; usual suspects and production surprises; then supplied secrets, migration order, backups with secrets, restore drills, observability, scripted incident levers. → [[07 Debugging and Operations/_landing]]

## Module 08: security threat models

**Q159. How do you keep threat models useful over time?**
Store them next to the code, tie them to design changes and incidents, keep the eight parts short, list residual risks with owners, and re-run the verification scripts. → [[00 - How These Threat Models Work]]

**Q160. Protect a password login against credential stuffing.**
Breached-password checks, per-account and per-IP rate limits with trusted IPs, MFA or passkeys, bot signals, uniform responses and timing, monitoring and alerts. → [[01 - Threat Model - Password Authentication]]

**Q161. Protect user sessions in a web application.**
Hardened cookies, rotation on login, absolute and idle timeouts, revocation, re-authentication for sensitive actions, CSRF and XSS controls, no session IDs in logs. → [[02 - Threat Model - Session Cookies]]

**Q162. Review a new OAuth integration from the client side.**
Code flow with PKCE, `state` and `nonce`, exact redirect, ID token validation, token storage, refresh rotation, logout, mix-up defence, no tokens in logs or URLs. → [[03 - Threat Model - OAuth Clients]]

**Q163. Secure OAuth tokens in a single-page app.**
Best: BFF so tokens never reach JavaScript. Otherwise: in-memory access tokens, short lifetimes, refresh rotation, strict CSP, Trusted Types, SRI. → [[04 - Threat Model - Public Single-Page Apps]]

**Q164. Design login for a mobile app with OAuth.**
System browser (not embedded web view), code flow with PKCE, claimed `https` redirect (App Links / Universal Links), tokens in Keychain/Keystore, refresh rotation. → [[05 - Threat Model - Mobile Apps]]

**Q165. Auth architecture for a SPA that calls third-party APIs, threat-modelled.**
BFF as a confidential client holding tokens server-side, cookie session to the SPA with CSRF protection, per-API audiences, and threats: XSS acting through the BFF, CSRF, token leakage at the BFF. → [[06 - Threat Model - Backend for Frontend]]

**Q166. Microservices authentication and its threat model.**
Workload identity or `private_key_jwt`, audience restriction, mTLS; threats: stolen client secrets, token replay across services, confused deputy, admin API exposure. → [[07 - Threat Model - Machine-to-Machine Services]]

**Q167. Threat model enterprise SAML SSO for a multi-tenant SaaS.**
Signature wrapping, cross-tenant assertion acceptance, IdP admin asserting another tenant's domain, replay, IdP-initiated login CSRF, certificate rollover outages; controls per item. → [[08 - Threat Model - Enterprise SAML Federation]]

**Q168. You add three social and enterprise OIDC providers. What must be right?**
Issuer plus subject as key, per-provider `email_verified` trust, mix-up defence, nonce and state, discovery pinning, account linking with proof, per-provider claim mapping. → [[09 - Threat Model - OIDC Federation]]

**Q169. Connect Active Directory to a modern identity service; risks?**
Federation over LDAP pass-through where possible; risks: service account compromise, LDAP injection, unencrypted binds, stale group sync, password spraying through the new front door. → [[10 - Threat Model - LDAP-Connected Enterprises]]

**Q170. Design tenant isolation for a B2B SaaS.**
Tenant ID from trusted sources only (connection, session), enforced in every query, per-tenant keys where needed, separate admin roles, tests that try cross-tenant access. → [[11 - Threat Model - Multi-Tenant SaaS]]

**Q171. Protect administrator access in an identity platform.**
Separate admin plane, phishing-resistant MFA, just-in-time elevation, admin APIs unreachable from user networks (Kratos and Hydra admin APIs are unauthenticated), full audit, break-glass accounts monitored. → [[12 - Threat Model - Privileged and Admin Users]]

**Q172. Manage API keys and service accounts at scale.**
Inventory with owners, expiry, scoping, hashed storage, secret scanning, rotation, and replacing keys with workload identity where possible. → [[13 - Threat Model - API Keys and Service Accounts]]

**Q173. Where should a SPA store its tokens?**
Ideally nowhere (BFF). If it must: memory, not `localStorage`; short lifetimes; refresh tokens rotated or sender-constrained. → [[14 - Threat Model - Token Storage in Browsers and Mobile]]

**Q174. How should a CI pipeline authenticate to production?**
Platform OIDC token with strict trust conditions (repository, branch, environment), short-lived credentials, no stored secrets, protected environments for deploys. → [[15 - Threat Model - CLI Tools and CI Pipelines]]

**Q175. Threat model the identity layer of a SaaS product.**
DFD across browser, edge, Kratos, Hydra, Keto, IdPs, admin plane; STRIDE per flow; prioritise admin API exposure, session theft, token misuse, federation trust, recovery abuse. → [[08 Security Threat Models/_landing]]

## Module 10: capstone

**Q176. You are asked to add SSO to existing self-hosted tools. What do you do in the first week?**
Discovery, not product choice: list every tool, version, hostname and network path, and how each authenticates today, from re-checkable sources; write testable requirements; record gaps with evidence; find bypass paths (a tunnel around the gateway); leave design choices to the owner with options. → [[01 - Capstone Requirements and Inventory]]

## Cross-cutting questions (new)

**Q177. A partner's `private_key_jwt` client sets `aud` to your issuer URL and your Hydra v26.2.0 rejects it. Why, and what do you do?**
RFC 10070 (November 2026) requires the issuer identifier as the sole audience for client authentication JWTs and forbids the token endpoint URL. Hydra v26.2.0 accepts an assertion only if `aud` contains the token endpoint URL. Short term: ask the partner to send the token URL (or both values, which Hydra accepts as an array but RFC 10070 servers reject). Long term: track Hydra for RFC 10070 support. → [[08 - Specification and RFC Index]]

**Q178. What is the difference between a Proposed Standard, a BCP and an Internet-Draft, and why does it matter when you say "we follow OAuth 2.1"?**
Proposed Standard is a full standard in practice; a BCP is agreed operational guidance (RFC 9700); an Internet-Draft is work in progress and can change. OAuth 2.1 is still a draft, so cite RFC 9700 and RFC 10017 for the rules you actually enforce. → [[08 - Specification and RFC Index]]

**Q179. Hydra's discovery document lists `plain` as a PKCE method but the server rejects it. What does that teach you?**
Metadata describes intent, not behaviour; test the server you run. For PKCE, use `S256` only and enforce PKCE server-side, because Hydra v26.2.0 does not enforce it by default. → [[03 - Authorization Code Flow with PKCE]]

**Q180. You inherit a self-hosted Ory v26.2.0 deployment. What do you check in the first hour?**
Admin APIs (Kratos, Hydra, Keto) unreachable from outside (they have no authentication); PKCE enforcement on; Kratos `return_to` allow-list entries end with `/` (prefix matching; dot segments still pass); trusted proxy handling for client IP headers; log redaction (Kratos logs cookies on CSRF failure); session lifespan given no idle timeout; secrets supplied and identical across replicas; backups that include secrets. → [[12 - Threat Model - Privileged and Admin Users]], [[08 - Open Redirects, Fixation, Hijacking and Replay]], [[06 - CSRF]]

**Q181. Your SaaS will sell to enterprises in India. What identity-related capabilities should you design for?**
Per-tenant authentication logs with successful and failed events retained 180 days and exportable quickly (CERT-In directions), incident notification well under six hours, erasure across all systems and processors (DPDP Act section 8(7)), breach scoping per identity (section 8(6)), clock synchronisation, optional Indian-region hosting. Legal applicability is for counsel. → [[09 - India Context for Identity Systems]]

**Q182. A user asks to delete their account. What has to happen across an Ory stack?**
Kratos identity and sessions deleted, Hydra consent and login sessions revoked (which invalidates tokens Hydra tracks; JWT access tokens live until `exp`), Keto tuples naming the user removed, downstream apps deprovisioned (SCIM or events), logs and backups handled by a written retention policy, and an audit record that the deletion happened. → [[06 - Offboarding Done Completely]], [[09 - India Context for Identity Systems]]

**Q183. Should you use an Aadhaar number (or any government ID) as a user identifier?**
No. Use an internal opaque subject ID. Aadhaar regulations forbid storing the Virtual ID and restrict the Aadhaar number; any identifier in a JWT or log spreads everywhere. Store verification outcomes as admin-only metadata. → [[09 - India Context for Identity Systems]], [[01 - What Is Identity]]

**Q184. What does "at least one dynamic factor" mean in the RBI's 2025 authentication directions, and does a passkey satisfy it?**
The proof sent with the transaction must be unique to that transaction. A passkey assertion over a server challenge is unique per ceremony; binding the challenge to the transaction details (amount, payee) meets the intent. A long-lived session alone does not. → [[09 - India Context for Identity Systems]], [[07 - Passkeys and WebAuthn]]

**Q185. Explain, in two minutes, how a request from a SPA reaches an API in a Kratos + Hydra + Oathkeeper design.**
The SPA talks only to its BFF with a cookie session; the BFF is a Hydra confidential client whose login was delegated to Kratos; the BFF calls the API with an access token; Oathkeeper or the gateway validates it (configured `iss`, `aud`, algorithms) and forwards a short-lived signed identity token; the service checks object permissions in Keto. → [[06 - Threat Model - Backend for Frontend]], [[03 - Edge Authentication Patterns]], [[09 - Integrating Keto into Apps and Gateways]]

**Next:** [[01 - Capstone Requirements and Inventory]]
