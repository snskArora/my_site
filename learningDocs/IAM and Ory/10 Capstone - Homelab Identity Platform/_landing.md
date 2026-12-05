#iam-ory #capstone

# 10 Capstone - Homelab Identity Platform

The capstone is the real build: every user-facing tool and API in the homelab behind one Ory login, on the existing Flux, MicroK8s, Envoy Gateway and CloudNativePG stack, with the real hostnames under `sanskararora.in`. It starts from an inventory of what runs today and how each tool logs people in, compares architectures, designs the identity data, API contracts and every login and logout path, deploys Kratos and Hydra with Flux, federates GitHub, puts a login wall in front of the tools that have none, connects Grafana and Airflow through OpenID Connect (OIDC), secures your own tools, APIs and CLIs, reviews and tests the result, and ends with operating it day to day. An optional last chapter extends it to multi-tenant business-to-business (B2B) use with Ory Polis. Every design choice in this module is yours: each chapter ends with options, trade-offs and a "Decisions for you" list instead of a recommendation, and every chapter's claims rest on captured runs against Ory v26.2.0 or read-only checks of the lab repository and the live hostnames.

> [!abstract] What you will learn
> - Turn a real platform into requirements and an inventory with evidence, and find the gaps that block an identity deployment (no HTTP Strict Transport Security (HSTS), plain-HTTP logins, open logs, no NetworkPolicy, no backups) before they become incidents.
> - Compare gateway OIDC, external authorization through Oathkeeper or your own service, app-native OIDC and Cloudflare Access for a homelab with two entry paths, one of which bypasses the gateway.
> - Design the Kratos schema, Keto model, Hydra clients, API contracts and every login, API, CLI and logout path, and verify each design against real Kratos, Hydra and Keto before choosing.
> - Deploy Kratos and Hydra with Flux and CloudNativePG without chart-generated secrets, with admin APIs isolated, and validate the manifests without touching the real cluster.
> - Operate the platform: upgrades, rotation, backups and restore drills that account for resurrected credentials, monitoring and log hygiene, incident and offboarding runbooks, break-glass access.
> - Know which decisions are yours, in what order to take them, and which earlier findings each one closes.

> [!tip] Time
> About 8 hours of reading and 35 hours or more of hands-on work, most of it spent applying your decisions to the homelab. You need everything from the earlier modules (Go, Python, Docker or Podman, Helm, kubectl, Flux), read access to the lab repository, and a throwaway Kubernetes API server or the [[Lab 00 - Environment Setup]] cluster for validation. Nothing in this module runs against the real cluster for you: applying is always your step.

## Reading order

Design (decide as you read; later chapters show every option until you do):

1. [[01 - Capstone Requirements and Inventory]]
2. [[02 - Capstone Architecture Options and Trust Boundaries]]
3. [[03 - Capstone Identity Schema and Data Model]]
4. [[04 - Capstone API Contracts]]
5. [[05 - Capstone Sequence Diagrams]]

Build:

6. [[06 - Deploying Kratos and Hydra with Flux]]
7. [[07 - Federating GitHub]]
8. [[08 - Login Wall for vmui and VictoriaLogs]]
9. [[09 - Grafana and Airflow via OIDC]]
10. [[10 - Securing Your Own Tools, APIs and CLIs]]

Verify:

11. [[11 - Capstone Security Review and Threat Model]]
12. [[12 - Capstone Test Plan]]

Operate:

13. [[13 - Operating Identity in the Homelab]]

Optional:

14. [[14 - Extending to Multi-Tenant B2B]]

Chapters 1 to 5 are best read in order: each one's options depend on the decisions before it, and the requirement IDs (R1 to R12, N1 to N8) and gap IDs (G1 to G12) of chapter 1 are used throughout. Chapter 6 needs at least the component decisions (auth host, schema, database layout, migration style). Chapters 7 to 10 can be done in any order once Kratos and Hydra run. Read chapter 13 before the first real user, not after the first incident: its post-restore runbook and log filters must exist before the platform holds anything worth restoring. Chapter 14 only applies if you choose to build the B2B extension (chapter 1, decision D7).

Labs that pair with this module: [[Lab 00 - Environment Setup]] for validating manifests and running pods before applying anything; [[Lab 07 - Kratos End to End]] with chapters 3 and 6; [[Lab 08 - Hydra Authorization Code with PKCE]] and [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] with chapters 4 and 5; [[Lab 11 - Protecting an API with Oathkeeper]] with chapters 2 and 8; [[Lab 12 - Federating GitHub and Keycloak via OIDC]] with chapter 7; [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] and [[Lab 18 - Workload Identity]] with chapter 10; [[Lab 16 - Attack Lab]] with chapter 11; and [[Lab 10 - Multi-Tenant Authorization in Keto]], [[Lab 13 - SAML SSO Through Polis]] and [[Lab 15 - SCIM Provisioning]] with chapter 14.

## Go-live blockers

These come from chapter 1's gap list and were verified as technical blockers against Kratos and Hydra v26.2.0. Whether you close them before the first deploy is chapter 1 decision D5; the production checklist in chapter 13 tracks them.

- [ ] **G1, G2: HSTS and HTTP-to-HTTPS redirects on every login hostname.** No hostname sends HSTS today and the public hostnames answer `200` over plain HTTP; a host-less `return_to` such as `https:evil.example` becomes an open redirect if an allow-list entry is an `https` root URL on the default return host (chapter 06's variants have none, but keep it that way), and its `Secure` cookies turn plain-HTTP logins into loops.
- [ ] **G6, N7: VictoriaLogs protected or filtered before Kratos logs land there.** Kratos logs session cookies on cross-site request forgery (CSRF) failures and one-time codes when mail fails; chapter 13 shows one scanner request putting a cookie value into the log.
- [ ] **G7, N4: NetworkPolicy for the admin ports.** Kratos's and Hydra's admin APIs gave out a password hash and created an OAuth client for an unauthenticated caller (chapter 2, step C).
- [ ] **G8: PostgreSQL backups, with the secrets and a post-restore runbook.** The homelab has none; chapter 13 shows a restore resurrecting revoked sessions, tokens and an offboarded person.
- [ ] **Secrets supplied, never chart-generated**, with all seven keys present (chapter 6).

## Decisions for you

Every decision in this module is yours. The index below points to each chapter's "Decisions for you" section; each decision there lists options, pros, cons and the open items from earlier modules that it closes.

| Chapter | Decisions | About |
|---|---|---|
| [[01 - Capstone Requirements and Inventory]] | D1 to D7 | Tools in scope and order, who the users are, which hostnames stay public, login methods, which gaps are fixed before go-live, existing tool accounts, whether the B2B chapter is built |
| [[02 - Capstone Architecture Options and Trust Boundaries]] | D1 to D7 | Architecture for tools without a login, coverage of the public path, auth hostname and cookie domain, OIDC tool integration, admin API isolation, internal service trust, `metrics.sunny` |
| [[03 - Capstone Identity Schema and Data Model]] | D1 to D8 | Identity schema, where groups live, GitHub linking, passkey relying-party ID, session lifetimes, Keto now or later, Hydra client policy, database layout and `pg-lan` exposure |
| [[04 - Capstone API Contracts]] | D1 to D8 | Scope names, opaque or JWT (JSON Web Token) access tokens, where tokens are validated, machine authentication, CLI login, lifetimes and an absolute cap, API exposure, personal access tokens |
| [[05 - Capstone Sequence Diagrams]] | D1 to D5 | Logout design, offboarding sequence, first-party consent, fresh authentication for device confirmation, login on public hostnames |
| [[06 - Deploying Kratos and Hydra with Flux]] | Components, D1 to D6 | Component choices (auth host, schema, database, migration), secret source, migration style, `pg-lan` exposure, admin-port metrics, availability, images |
| [[07 - Federating GitHub]] | D1 to D7 | Who may sign in with GitHub, which email to accept, scopes, PKCE towards GitHub, OAuth App or GitHub App, who owns the app, a second way in when GitHub is down |
| [[08 - Login Wall for vmui and VictoriaLogs]] | D1 to D6 | Which wall (Envoy `oidc`, Oathkeeper, your own authorizer, basic auth), who may open which tool, `metrics.sunny`, NetworkPolicy tightness, scripts and API clients, logout behaviour of the wall |
| [[09 - Grafana and Airflow via OIDC]] | D1 to D6 | How tool accounts are created and matched, who may log in with which role, break-glass access when Ory is down, logout, which hostnames keep a login, client authentication at Hydra |
| [[10 - Securing Your Own Tools, APIs and CLIs]] | D1 to D3 | Where the CLI keeps its tokens, how the absolute cap on CLI sessions is enforced, where the inventory of machine credentials lives |
| [[11 - Capstone Security Review and Threat Model]] | D1 to D3 | Where accepted residual risks are recorded, what the go-live gate is, what happens to the undisclosed upstream findings |
| [[12 - Capstone Test Plan]] | D1 to D3 | Where the test harness runs, which manual checks become automated, which test statuses block a deployment |
| [[13 - Operating Identity in the Homelab]] | D1 to D10 | Update tracking, the next Kratos upgrade, rotation schedule, backup destination and drill cadence, post-restore policy, identity-event pipeline and retention, log protection, alerting, break-glass, the responder's path to the admin APIs |
| [[14 - Extending to Multi-Tenant B2B]] | D1 to D10 | Where the extension runs, Polis exposure, SAML (Security Assertion Markup Language) audience and the replay finding, tenant discovery, identity-to-tenant mapping, where the tenant is recorded, Keto object IDs, pool or silo, cookie scope, the tenant admin dashboard |

A workable order, because later options depend on earlier ones: chapter 1 D1, D3 and D5 (scope, public hostnames, gaps first); chapter 2 D2 and D3 (public path, auth host and cookie domain), which decide together whether public tool hostnames can log in at all (chapter 5's path P9); chapter 3 D1 and D8 (schema, database); chapter 6's components; then the rest per chapter as you reach it. Chapter 13's D4 and D5 (backups and the post-restore policy) belong before go-live if chapter 1 D5 puts backups first.

## What the capstone found

These findings come from the captured runs in this module. Each is explained, with its evidence, in the chapter named.

- The Cloudflare tunnel routes public hostnames straight to the Grafana and Airflow Services, so anything enforced only at Envoy Gateway leaves the public path untouched; no hostname sends HSTS, though a comment in the gateway configuration says it does ([[01 - Capstone Requirements and Inventory]]).
- Forward-auth needs the Kratos cookie on the tool's host: host-only breaks it, `lab.sanskararora.in` reaches only the `*.lab` tools, and `sanskararora.in` also hands the session to the CI-built public sites ([[02 - Capstone Architecture Options and Trust Boundaries]]).
- Kratos accepts a password import that can never be used when the schema gives it no identifier ([[03 - Capstone Identity Schema and Data Model]]).
- Hydra issues tokens with an empty audience unless the client asks for one, and an ID token for a client whose `client_id` equals the API's audience passes signature, issuer, audience and expiry checks ([[04 - Capstone API Contracts]]).
- Hydra's `skip_consent` does not skip consent by itself; revoking login sessions by subject sends no back-channel logout, while revoking by `sid` does; no logout revokes tokens except consent revocation; tools' own sessions survive every Ory-side mechanism without back-channel support ([[05 - Capstone Sequence Diagrams]]).
- The Kratos chart marks three of its secret references `optional`, so a missing key starts Kratos with a random key per pod; Hydra needs no TLS settings behind a TLS-terminating gateway ([[06 - Deploying Kratos and Hydra with Flux]]).
- A restore of the Kratos and Hydra databases brings back revoked sessions and tokens and offboarded people, and revoking everything afterwards does not undo the restored identity state; a Hydra signing-key rotation on v26.2.0 leaves refreshed tokens naming the deleted key (ory/hydra#3573) until consents are revoked ([[13 - Operating Identity in the Homelab]]).
- Polis 26.2.0 with default settings sends one customer's authorization towards another customer's callback path on the same host; exact redirect matching stops it ([[14 - Extending to Multi-Tenant B2B]]).

## You are ready to finish when…

- Every user-facing tool and API in the homelab requires an Ory-backed login on every hostname that reaches it, and GitHub sign-in works (requirements R1, R2).
- You can show, with a test, what "sign out" and offboarding end in each tool, and how long the rest survives (R7, R10).
- The admin APIs are unreachable from a pod in another namespace, and the log store holds no session cookies or one-time codes.
- The platform passes its own [[12 - Capstone Test Plan]] and [[11 - Capstone Security Review and Threat Model]].
- You have done one restore drill, including the post-restore runbook, and one key rotation, including the forced re-login.
- You can reach the tools needed to repair the platform while Ory is down.

## Module wrap-up

### What changed in your mental model?

Before: putting tools behind a login means choosing an identity provider, installing it and configuring each app. After: it starts with an inventory that finds the paths and gaps nobody remembered, continues with choices about where each check happens and which sessions exist, and every choice is verified against the real software before it is made. Deploying is the smaller part. Running it means treating restores, rotations, upgrades and log stores as security events, and having the revocation levers scripted and drilled before they are needed.

### Can you explain this to a teammate?

In ten minutes and with the two-entry-path diagram from chapter 1, explain to a teammate how a login to the public Grafana hostname works in the design you chose: which hostnames the browser visits, which sessions are created, what the admin APIs are protected by, what signing out ends, and what happens to all of it when the database is restored from last night's backup.

### Red-team this design

> The homelab gets Ory in a weekend: Kratos and Hydra from the Helm charts with their defaults, an Envoy `SecurityPolicy` with OIDC on every route, the Kratos cookie on `sanskararora.in`, Grafana with `auth.proxy` trusting an identity header, admin APIs on ClusterIP Services, Kratos logs into VictoriaLogs as they are, backups "later", and offboarding by deleting the person's Kratos identity.

Find at least eight problems, say which chapter of this module covers each, and rank them by impact.

### Common interview and system-design question

*"You have a dozen self-hosted tools, some public through a tunnel, some LAN-only, some without any login. Design single sign-on for them with an open-source identity stack, and tell me how you would run it."* A strong answer starts with discovery (every tool, hostname and entry path, with evidence), states testable requirements, and fixes the prerequisites (HTTPS everywhere with HSTS, admin API isolation, log hygiene, backups) before deploying anything. It chooses the enforcement point per tool (app-native OIDC for tools that support it, a gateway check for tools without a login, and a plan for paths that bypass the gateway), treats the session cookie's domain as an architecture decision, and designs the identity data, API tokens and logout paths explicitly. For operations it covers supplied secrets, upgrade drills, rotation side effects, restores that rewind security decisions, identity events, and scripted incident and offboarding runbooks with a break-glass path. Strong candidates leave design choices to the owner with options and trade-offs, and verify each assumption with a test.

### What to build next

Make the chapter 1 decisions, then work through the build chapters on the [[Lab 00 - Environment Setup]] cluster before applying anything to the homelab. When the platform runs, do the restore drill and the key rotation from [[13 - Operating Identity in the Homelab]], and keep the outputs with the test plan's results.

Runnable code for this module: `demos/10-capstone/` (see `demos/README.md`).

**Next:** [[Glossary]]
