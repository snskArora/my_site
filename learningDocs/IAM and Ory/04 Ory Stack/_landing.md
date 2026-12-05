#iam-ory #ory-stack

# 04 Ory Stack

This module turns the protocols of Module 03 into running software. It covers the open-source Ory stack one component at a time, at v26.2.0: Kratos for identities, self-service flows and sessions; Hydra for OAuth 2.0 and OpenID Connect tokens; Keto for relationship-based permissions; Oathkeeper for decisions at the edge; and Polis for enterprise SAML and OIDC single sign-on and SCIM directory sync. Every chapter checks its claims against the source code at the v26.2.0 tag and shows output captured from real Ory processes.

> [!abstract] What you will learn
> - Know which component owns identities, sessions, OAuth tokens, permissions and edge decisions, and what each deliberately does not do.
> - Run, configure and debug each component on its own, and wire them together.
> - Recognise the security-critical defaults and traps of each component (unauthenticated admin APIs, user-editable traits, session device data, open-source patch cadence).
> - Know which features need the Ory Enterprise License or Ory Network, and the open-source route for each.

> [!tip] Time
> About 22 hours of reading and 14 hours of hands-on work. You need Go, Python, curl, a browser with DevTools, and the Kratos and Hydra binaries built by `demos/build-ory.sh` (the script can also build Keto and Oathkeeper). The Keto, Oathkeeper and Polis demos run the official container images (`oryd/keto:v26.2.0`, `oryd/oathkeeper:v26.2.0`, `boxyhq/jackson:26.2.0`) with Docker or Podman. [[Lab 00 - Environment Setup]] installs all of it; the labs for this module run on the host and do not need the k3d cluster.

## Reading order

Start with the map, then read the sub-modules in order. Kratos and Hydra are the core; Keto, Oathkeeper and Polis can be read in any order after them.

1. [[01 - The Ory Ecosystem Map]]

### 01 Kratos: identities, flows and sessions

1. [[01 - What Kratos Is]]
2. [[02 - Identity Schemas and Traits]]
3. [[03 - Self-Service Flows Explained]]
4. [[04 - Registration and Login]]
5. [[05 - Sessions, Cookies and Tokens in Kratos]]
6. [[06 - Recovery and Verification]]
7. [[07 - Social Sign-In and Account Linking]]
8. [[08 - MFA, Passkeys and Step-Up in Kratos]]
9. [[09 - Hooks, Webhooks and Customization]]
10. [[10 - Admin APIs and Identity Management]]
11. [[11 - Kratos Configuration Walkthrough]]
12. [[12 - Kratos Persistence and Database Model]]
13. [[13 - Building a Frontend for Kratos]]
14. [[14 - Running and Debugging Kratos]]

Chapters 1 to 5 are the foundation for everything else in the module. Chapters 11 and 12 work as reference and can be read when you deploy.

### 02 Hydra: OAuth 2.0 and OpenID Connect

1. [[01 - What Hydra Is]]
2. [[02 - Clients, Redirect URIs, Scopes and Lifetimes]]
3. [[03 - The Login and Consent Challenge Flow]]
4. [[04 - Authorization Code with PKCE in Hydra]]
5. [[05 - Client Credentials, Refresh Tokens and Other Grants]]
6. [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]
7. [[07 - Hydra JWKS and Key Rotation]]
8. [[08 - Logout in Hydra]]
9. [[09 - Hydra and Kratos Together]]
10. [[10 - Hydra Configuration, Database and Deployment]]
11. [[11 - Common Hydra Mistakes and Debugging]]

Read the OAuth 2.0 and OpenID Connect sub-modules of Module 03 first; this sub-module assumes them.

### 03 Keto: permissions

1. [[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]
2. [[02 - Zanzibar in Plain English]]
3. [[03 - Namespaces, Relations, Tuples and Subject Sets]]
4. [[04 - The Ory Permission Language]]
5. [[05 - Check, Expand, List and Graph Traversal]]
6. [[06 - Keto Modeling Cookbook]]
7. [[07 - Keto vs OPA, Cedar, OpenFGA, SpiceDB and Casbin]]
8. [[08 - Keto APIs, Deployment and Testing]]
9. [[09 - Integrating Keto into Apps and Gateways]]

### 04 Oathkeeper: edge authentication and authorization

1. [[01 - What Oathkeeper Is]]
2. [[02 - Oathkeeper Rules]]
3. [[03 - Edge Authentication Patterns]]
4. [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]

### 05 Polis and Ory Network

1. [[01 - Ory Polis - Enterprise SSO as OAuth]]
2. [[02 - Polis Directory Sync]]
3. [[03 - Ory Network vs Self-Hosted vs Enterprise License]]

## Labs for this module

| Lab | Do it after |
|---|---|
| [[Lab 07 - Kratos End to End]]: registration, login, logout, recovery, verification, MFA | Kratos chapter 8 (chapters 1 to 6 are the minimum) |
| [[Lab 08 - Hydra Authorization Code with PKCE]] | Hydra chapter 4 |
| [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] | Hydra chapter 9 |
| [[Lab 10 - Multi-Tenant Authorization in Keto]] | Keto chapter 6 |
| [[Lab 11 - Protecting an API with Oathkeeper]] | Oathkeeper chapter 3 |
| [[Lab 12 - Federating GitHub and Keycloak via OIDC]] (GitHub needs an OAuth app you register) | Kratos chapter 7 |
| [[Lab 13 - SAML SSO Through Polis]] | Polis chapter 1 |
| [[Lab 15 - SCIM Provisioning]] | Polis chapter 2 |

## You are ready to move on when…

- You can say which Ory component owns identities, sessions, OAuth tokens, permissions and edge authentication, and draw how they call each other.
- You can design a Kratos identity schema and say, for every field, whether it is a trait, public metadata or admin metadata, and why.
- You can trace a Kratos browser login request by request, including the CSRF cookie and token, and explain why native flows refuse requests with an `Origin` header.
- You can list every way a Kratos session ends and what each one does to the session row.
- You can trace a Hydra login and consent challenge through Kratos, request by request.
- You can model a GitHub-like repository permission system in the Ory Permission Language.
- You can decide, for a given gateway setup, whether Oathkeeper adds anything.
- You can say which features you are giving up by running open source instead of the Enterprise License or Ory Network, and the open-source route for each.

## Module wrap-up

### What changed in your mental model?

Before: Ory was an identity product. After: it is five servers with sharp boundaries. Kratos knows people and sessions, Hydra knows applications and tokens, Keto knows relationships, Oathkeeper asks the others at the edge, and Polis translates enterprise SSO into OAuth. Each trusts the others only through explicit HTTP calls, each has an admin side that must stay private, and most of the security of the whole depends on the integration code you write around them.

### Can you explain this to a teammate?

In five minutes and with one diagram, explain how a request from Asha's browser to `api.example.com` is authenticated and authorized when Kratos, Hydra, Keto and Oathkeeper are all deployed: which credential travels on each hop, which component validates it, and where the permission decision is made. Name the two admin APIs that must never be public.

### Red-team this design

> A team deploys Kratos, Hydra, Keto and Oathkeeper v26.2.0 for a multi-tenant SaaS. Tenant membership and roles are Kratos traits. Kratos and Hydra admin ports share the public ingress under `/admin`. Oathkeeper forwards the Kratos session cookie to every upstream. Hydra's consent screen accepts every scope automatically for all clients, "since they are all ours", including a partner integration. Keto tuples are written by a nightly batch job from the app database. Session device data feeds a fraud alert. Images are the open-source builds, pulled by tag and never rebuilt.

Find at least seven problems, say which chapter of this module covers each, and rank them by impact.

### Common interview and system-design question

*"Design the identity platform for a SaaS product with a web app, a mobile app, a partner API and enterprise SSO, using open-source components."* A strong answer assigns Kratos to users and sessions (cookies for the browser, tokens for mobile), Hydra to partner OAuth access with consent and to OIDC for internal tools, Keto to per-object permissions written by the application at write time, Polis to customer SAML and OIDC connections and SCIM, and an edge proxy only where it adds something the gateway lacks. It marks the trust boundaries (public versus admin APIs), says where each decision lives, and is explicit about what open source lacks (organizations, SCIM into Kratos, patch builds) and how the design compensates.

### What to build next

Do the labs in the table above, in order. Then read [[05 Architecture Patterns/_landing]], which combines these components into twelve reference architectures, and start the capstone inventory in [[01 - Capstone Requirements and Inventory]] with the component map from this module.

Runnable code for this module: `demos/04-ory/` (see `demos/README.md`). Kratos and Hydra demos use the binaries built by `demos/build-ory.sh`; the Keto, Oathkeeper and Polis demos use the container images named above.

**Next:** [[01 - Single Web App with Kratos Only]] (Module 05, Architecture Patterns)
