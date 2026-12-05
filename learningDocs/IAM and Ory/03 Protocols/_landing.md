#iam-ory #protocols

# Module 03: Protocols

> [!abstract] What you will learn
> - How federation and single sign-on (SSO) work mechanically: the identity provider's (IdP's) session versus each app's session, trust and keys, account linking, session lifetimes, logout and multi-tenant SSO.
> - OAuth 2.0, the delegated-authorization framework, flow by flow, and the attacks its Security Best Current Practice (BCP) defends against.
> - OpenID Connect (OIDC), the login layer on top of OAuth: ID tokens, discovery, keys, claims and logout.
> - Modern OAuth: OAuth 2.1, pushed and signed requests, audience, sender-constrained tokens, step-up challenges, the Financial-grade API (FAPI) profile, native apps and command-line tools (CLIs).
> - SAML 2.0 (Security Assertion Markup Language), the XML-based enterprise SSO protocol, and why its validation rules matter.
> - LDAP (Lightweight Directory Access Protocol) and directories, user lifecycle with SCIM (System for Cross-domain Identity Management), and identity for machines and workloads.

Module 02 showed the HTTP, cookie and token mechanics. This module is about the protocols built on them: how one party proves to another who a user (or a workload) is, and how one party lets another act on its behalf. Every chapter has a runnable example against real servers, mostly Ory Hydra and Ory Kratos v26.2.0, so the specifications are seen as requests, responses and logs rather than only as text.

> [!tip] Time
> About 30 hours of reading and 16 hours of hands-on work. You need Go, Python, curl, openssl and Google Chrome or Chromium. Some demos and most labs linked from this module also use Docker.

## Reading order

### 01 Federation and SSO

1. [[01 - What SSO Really Means]]
2. [[02 - Logged In Here but Not There]]
3. [[03 - Trust, Metadata and Keys in Federation]]
4. [[04 - JIT Provisioning, Account Linking and Domain Claiming]]
5. [[05 - Session Lifetimes, Reauthentication and Step-Up]]
6. [[06 - Logout and Why It Is Hard]]
7. [[07 - Social, Enterprise and B2B SSO]]

### 02 OAuth 2.0

1. [[01 - The Problem OAuth Solves]]
2. [[02 - Roles, Clients and Client Authentication]]
3. [[03 - Authorization Code Flow with PKCE]]
4. [[04 - Scopes, Consent and Grants]]
5. [[05 - Refresh Tokens and Rotation]]
6. [[06 - Client Credentials]]
7. [[07 - Device Authorization Flow]]
8. [[08 - Token Exchange]]
9. [[09 - Introspection and Revocation]]
10. [[10 - Calling APIs with Access Tokens]]
11. [[11 - Legacy Grants - Implicit and Password]]
12. [[12 - OAuth Attacks and the Security BCP]]

### 03 OpenID Connect

1. [[01 - What OIDC Adds to OAuth]]
2. [[02 - ID Tokens and Their Validation]]
3. [[03 - Discovery, JWKS and Key Rotation]]
4. [[04 - UserInfo, Claims and Scopes]]
5. [[05 - state, nonce and PKCE - Who Protects Against What]]
6. [[06 - SSO Across Two Applications]]
7. [[07 - Session Management and Logout in OIDC]]

### 04 Modern OAuth

1. [[01 - OAuth 2.1 and the Consolidated Rules]]
2. [[02 - PAR, JAR and RAR]]
3. [[03 - Resource Indicators and Audience]]
4. [[04 - Sender-Constrained Tokens - DPoP and mTLS]]
5. [[05 - Step-Up Authentication Challenge]]
6. [[06 - FAPI 2.0 Overview]]
7. [[07 - OAuth for Native Apps and CLIs]]

### 05 SAML 2.0

1. [[01 - Why Enterprises Still Use SAML]]
2. [[02 - XML and XML Signatures for Non-XML People]]
3. [[03 - Assertions, Subjects, NameID and Conditions]]
4. [[04 - Metadata and Certificates]]
5. [[05 - Bindings - Redirect, POST and Artifact]]
6. [[06 - SP-Initiated SSO Annotated]]
7. [[07 - IdP-Initiated SSO and RelayState]]
8. [[08 - SAML Validation Rules]]
9. [[09 - Single Logout and Its Limits]]
10. [[10 - SAML vs OIDC]]

### 06 LDAP and Directories

1. [[01 - What a Directory Is]]
2. [[02 - The LDAP Data Model]]
3. [[03 - LDAP Operations and Search Filters]]
4. [[04 - Binds, LDAPS and StartTLS]]
5. [[05 - Groups and Membership]]
6. [[06 - Active Directory for IAM Engineers]]
7. [[07 - Kerberos, SPNEGO and NTLM]]
8. [[08 - LDAP Injection and Directory Security]]
9. [[09 - Sync vs Federation vs Authenticating Against LDAP]]

### 07 User Lifecycle and SCIM

1. [[01 - Joiner, Mover, Leaver]]
2. [[02 - SCIM Resources, Schemas and Endpoints]]
3. [[03 - SCIM Operations, Filtering and Pagination]]
4. [[04 - Provisioning Strategies]]
5. [[05 - Identity Resolution]]
6. [[06 - Offboarding Done Completely]]
7. [[07 - Audit Trails and Identity Events]]

### 08 Workload and Machine Identity

1. [[01 - Machine Identity Basics]]
2. [[02 - Kubernetes ServiceAccount Tokens]]
3. [[03 - CI and CD Workload Identity Federation]]
4. [[04 - mTLS and SPIFFE]]
5. [[05 - Service-to-Service Authentication Patterns]]

Read sub-modules 01 to 03 in order: federation gives the vocabulary, OAuth gives the flows, and OIDC builds login on top of both. Sub-module 04 needs 02 and 03. SAML (05) needs only 01 and can be read before OAuth if your work is enterprise SSO. LDAP (06), SCIM (07) and workload identity (08) each need 01 and the token chapters of Module 02; 08 also uses OAuth client credentials and token exchange from 02.

## Labs for this module

| Lab | Do it after |
|---|---|
| [[Lab 04 - OAuth Code Flow with PKCE by Hand]] | 02 OAuth 2.0, chapter 3 |
| [[Lab 05 - OIDC Login Against a Local IdP]] | 03 OpenID Connect, chapter 1 |
| [[Lab 06 - Decoding and Validating Tokens]] | 03 OpenID Connect, chapter 2 |
| [[Lab 12 - Federating GitHub and Keycloak via OIDC]] | 01 Federation and SSO, chapter 4, and 03 OpenID Connect |
| [[Lab 13 - SAML SSO Through Polis]] | 05 SAML 2.0, chapter 8 |
| [[Lab 14 - LDAP with OpenLDAP]] | 06 LDAP and Directories, chapter 5 |
| [[Lab 15 - SCIM Provisioning]] | 07 User Lifecycle and SCIM, chapter 3 |
| [[Lab 16 - Attack Lab]] | 02 OAuth 2.0, chapter 12 |
| [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] | 04 Modern OAuth, chapter 7 |
| [[Lab 18 - Workload Identity]] | 08 Workload and Machine Identity, chapter 3 |
| [[Lab 19 - Sender-Constrained Tokens with DPoP]] | 04 Modern OAuth, chapter 4 |

## You are ready to move on when…

- You can explain, with `sid` and `auth_time`, why two apps' sessions came from one login, and why logging out of one app does not log you out of the others.
- You can draw the Authorization Code with PKCE (Proof Key for Code Exchange) flow from memory, with every parameter, and say what `state`, `nonce` and `code_verifier` each defend against.
- You can explain why OAuth alone is not authentication, and exactly what OIDC adds.
- You can list every check an RP (relying party) must make on an ID token and every check a SAML service provider must make on an assertion.
- You can explain why an unverified email must never link accounts, and why a B2B customer's IdP may only vouch for its own domains.
- You can write an LDAP filter that finds every member of a nested group, and escape user input in it.
- You can design offboarding that leaves no live sessions, tokens or keys behind.
- You can explain how a CLI logs in without ever seeing your password, and how a CI job proves its identity without a stored secret.

## Module wrap-up

### What changed in your mental model?

Before: "log in with SSO" and "OAuth" are features you switch on. After: they are conversations between parties that trust each other only as far as keys, metadata and validation rules allow. The IdP's session, each app's session and each token have separate lifetimes; logout and offboarding are best effort unless designed; OAuth delegates access while OIDC and SAML assert identity; and directories and SCIM decide who exists in the first place.

### Can you explain this to a teammate?

Explain, in five minutes and with one sequence diagram, how Asha signs in to `app.example.com` through `auth.example.com` using OIDC, how `app.example.com` then calls `api.example.com` on her behalf, and what each of the ID token, access token and refresh token is for. Use *authorization code*, *PKCE*, *audience*, `auth_time` and *back-channel logout* correctly.

### Red-team this design

> A SaaS product offers "Sign in with Google" and enterprise SSO. Enterprise customers connect SAML IdPs; the product accepts IdP-initiated responses and links accounts by email. The SPA uses the implicit flow and keeps access tokens in `localStorage`; they last 24 hours and are accepted by every internal API regardless of audience. Logout clears `localStorage`. Offboarding happens when a customer emails support. Internal services call each other with one shared client secret stored in every repository's CI variables.

Find at least eight problems, say which sub-module covers each, and rank them by impact.

### Common interview and system-design question

*"Design authentication and authorization for a multi-tenant SaaS with a web app, a mobile app, a public API and enterprise customers."* A strong answer uses OIDC Authorization Code with PKCE for the web and mobile apps (a backend-for-frontend for the web app), per-customer SSO connections (OIDC or SAML through a broker) bound to verified domains, short-lived audience-restricted access tokens with refresh token rotation, client credentials or workload identity for services, SCIM or JIT provisioning with complete offboarding, back-channel logout where possible, and step-up for sensitive actions. It names the security BCP's main attacks and the defence for each.

### What to build next

Do the labs above that you have not done, especially [[Lab 04 - OAuth Code Flow with PKCE by Hand]], [[Lab 12 - Federating GitHub and Keycloak via OIDC]] and [[Lab 13 - SAML SSO Through Polis]]. Then list, for each app in your homelab, which protocol it can use for login (OIDC, SAML, header-based or none), whether it supports back-channel logout, and how its sessions end. Keep the notes for [[01 - Capstone Requirements and Inventory]].

Runnable code for this module: `demos/03-protocols/` (see `demos/README.md`).

**Next:** [[01 - The Ory Ecosystem Map]] (Module 04, Ory Stack)
