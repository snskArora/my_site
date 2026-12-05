#iam-ory #patterns

# 05 Architecture Patterns

This module assembles the protocols of Module 03 and the Ory components of Module 04 into complete designs. Each of its twelve patterns is a system you could be asked to build: a single web app, a web app with APIs, web plus mobile plus workers, a multi-tenant B2B product, enterprise SSO (single sign-on), internal microservices, fine-grained permissions, gateway authorization, two kinds of migration, CLI and automation access, and SSO for a platform of self-hosted tools. Every pattern has the same parts (architecture diagram, actors and trust boundaries, exact request flow, where identity, session, token and authorization decisions live, storage, failure modes and fallbacks, an implementation checklist and a security review checklist) and a verification program that runs the design against real Ory v26.2.0 components and pastes the output.

> [!abstract] What you will learn
> - Choose a pattern from the clients you have (browsers, mobile apps, CLIs, CI (continuous integration) jobs, services, other companies' identity providers) instead of from a product feature list.
> - For any pattern, draw the trust boundaries and say where each decision lives: who the caller is, whether the session or token is alive, and what the caller may do.
> - Recognise the joints where designs break in practice: cookie and token forwarding, failing closed, cache lifetime versus revocation, sessions that outlive logout, headers that can be forged, tools reachable around a gateway.
> - Know which open-source Ory v26.2.0 behaviours each design depends on, and the compensating control for each gap (unauthenticated admin APIs, no idle timeout in Kratos, logout that revokes no tokens in Hydra, opt-in checks in Oathkeeper, no session import).
> - Review an identity architecture with the security checklists and find real problems, and present design choices as options with their trade-offs.

> [!tip] Time
> About 10 hours of reading and 5 hours running and modifying the verification programs. You need Go, Python 3, curl, the Kratos and Hydra binaries built by `demos/build-ory.sh`, and Docker or Podman for the patterns that use Keto, Oathkeeper, Envoy, Polis, Keycloak or Grafana. Read Modules 03 and 04 first; each pattern links back to the chapters it builds on.

## Reading order

Patterns 01 to 03 build on each other and are best read in order: each adds one kind of client to the previous one. After that, read the patterns that match what you build; each stands on its own.

1. [[01 - Single Web App with Kratos Only]]: one web app, a Kratos session cookie, no OAuth; the app owns authorization, CSRF (cross-site request forgery) for its own forms and the idle timeout.
2. [[02 - Web App and APIs with Hydra Tokens]]: Hydra added for separate APIs and apps that speak OpenID Connect; three sessions, three token types, local validation versus introspection.
3. [[03 - Web, Mobile and Backend APIs]]: one API serving a confidential web client, a public mobile client and workers with client credentials; per-device revocation.
4. [[04 - Multi-Tenant B2B SaaS with Customer IdPs]]: each customer signs in through its own IdP via Polis, the tenant decided by the connection, leavers removed through SCIM (System for Cross-domain Identity Management).
5. [[05 - Enterprise SSO with SAML and OIDC]]: SAML (Security Assertion Markup Language) terminated at Polis, OIDC straight into Kratos, onboarding agreements, key rollover.
6. [[06 - Internal Microservices and Service-to-Service Auth]]: service identity, user context and their combination behind a gateway; confused deputies and stolen service tokens.
7. [[07 - Fine-Grained Permissions with Keto]]: the app enforces and writes relationships, Keto answers; consistency between the app's data and Keto.
8. [[08 - API Gateway Authorization]]: what the gateway decides and what it must leave to services; Envoy Gateway with or without Oathkeeper.
9. [[09 - Migrating a Legacy Session App to Ory]]: an app that is its own identity system moves to Kratos in phases, with `external_id`, imported hashes and the password migration hook.
10. [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]]: leaving an identity provider; what each vendor lets you export, what Kratos can import, and the trust relationships that are not a data copy.
11. [[11 - CLI and Automation Access]]: device flow and loopback PKCE (Proof Key for Code Exchange) for people at a terminal, personal access tokens for scripts, workload identity federation for CI.
12. [[12 - Self-Hosted Platform SSO]]: many internal tools behind one login federated to GitHub; OIDC clients, forward-auth and trusted headers; the generic version of the capstone.

### Which pattern fits

| Your clients | Start with |
|---|---|
| One web app of your own, people only | 01 |
| A web app plus APIs, or off-the-shelf apps that speak OpenID Connect | 02 |
| Web, mobile and background workers against the same APIs | 03 |
| Business customers who bring their own IdP, per-tenant isolation | 04, then 05 for the protocol details |
| Services calling services | 06 |
| Sharing, folders, per-object permissions | 07 (with any of the above) |
| A gateway in front of several APIs or tools | 08 |
| An existing app with its own users table | 09 |
| Users and clients in Auth0, Keycloak, Firebase Auth, Cognito or an in-house login service | 10 |
| CLIs, scripts and CI pipelines | 11 |
| A team's self-hosted tools, people signing in with GitHub | 12 |

## Labs for this module

The patterns reuse the labs in Module 06; do each lab when you reach the pattern that uses it:

- [[Lab 07 - Kratos End to End]] with pattern 01 and 09.
- [[Lab 08 - Hydra Authorization Code with PKCE]] and [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] with patterns 02, 03 and 12.
- [[Lab 10 - Multi-Tenant Authorization in Keto]] with patterns 04 and 07.
- [[Lab 11 - Protecting an API with Oathkeeper]] with patterns 06, 08 and 12.
- [[Lab 12 - Federating GitHub and Keycloak via OIDC]] with patterns 05 and 12.
- [[Lab 13 - SAML SSO Through Polis]] and [[Lab 15 - SCIM Provisioning]] with patterns 04 and 05.
- [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] and [[Lab 18 - Workload Identity]] with patterns 06 and 11.

## You are ready to move on when…

- For any of the twelve patterns, you can draw the trust boundaries and say where each decision lives.
- You can review an identity architecture with the security checklist and find real problems.
- Given a set of clients, you can pick a pattern and defend it against the simpler and the more complex alternative.
- You can explain, for a design you know, which sessions exist after one login, what logout ends, and how long access lingers after offboarding.
- You can name the open-source Ory v26.2.0 behaviours a design depends on and the control you add for each.
- You can lay out a migration with phases, rollback points and the decisions that belong to the product owner.

## Module wrap-up

### What changed in your mental model?

Before: an identity architecture is a choice of products, and once login works the design is done. After: an architecture is a set of decisions with owners. Identity, credentials and sessions live in Kratos; tokens for other clients come from Hydra; permissions are answered by the app or Keto; the edge enforces only what it can see. Most failures happen at the joints between those owners: a cookie forwarded to the wrong place, a cache that outlives a revocation, a header that can be forged, a session that logout does not reach, a migration that copies data but not trust. Each pattern's verification run turned one of those joints into something you can measure.

### Can you explain this to a teammate?

In five minutes, take the system your team runs and place it in one or two of these patterns. Draw its trust boundaries, point to where each decision lives, and name the three joints you think are weakest. For each, say which pattern's run demonstrated the failure and which checklist item would catch it.

### Red-team this design

> A company runs one Kratos and one Hydra v26.2.0 for everything. Its customer web app caches `whoami` for 15 minutes. Its mobile app uses Kratos API flows and stores the session token in shared preferences. Partners call the APIs with client credentials whose secrets never rotate. Internal services forward the user's access token to each other. Permissions live in a Kratos trait `roles`. Envoy Gateway forwards all request headers to a metrics UI that trusts `X-User`, and the UI is also exposed on a NodePort. The CLI uses only the device grant, and CI deploys with an API key stored in the CI system. The team migrated from Auth0 by importing bcrypt hashes and recreating every OAuth client with new IDs on one evening. Kratos and Hydra admin APIs share the public ingress.

Find at least ten problems, say which pattern in this module covers each, and rank them by impact.

### Common interview and system-design question

*"Design the identity architecture for a product with a web app, a mobile app, public APIs for partners, internal microservices, an admin console and a CI pipeline."* A strong answer starts from the clients and their trust (first-party browser, public mobile client, confidential partner servers, internal services, CI jobs, administrators), picks a session for the browser and tokens for everything else, and draws the boundaries before naming products. It then places each decision: authentication and sessions in the identity service, token issuance in an OAuth server, coarse checks at the gateway, object-level authorization in services or a permission system, and workload identity for CI and services. It covers failure modes (identity service down, revocation latency, key rotation, logout reach), the admin plane, migration from whatever exists today, and the review checklist it would run before launch. Strong candidates say which choices belong to the product owner and present them as options.

### What to build next

Run every pattern's verification program at least once and change one thing in each: a cache lifetime, a policy, a timeout, a trust record. Then start the labs with [[Lab 00 - Environment Setup]]. Before the capstone, pick the pattern that matches your own platform (for a homelab, usually 12 with parts of 08 and 11) and write down its decisions as open questions for [[02 - Capstone Architecture Options and Trust Boundaries]].

Runnable code for this module: `demos/05-patterns/` (see `demos/README.md`). Each pattern's verification program lives in its own subfolder.

**Next:** [[Lab 00 - Environment Setup]] (Module 06, Hands-On Labs)
