#iam-ory #ops

# 07 Debugging and Operations

Identity systems fail in ways that look alike from the outside ("I can't log in") and have completely different causes on the inside: a cookie the browser refused, a redirect URI with one extra slash, a clock that drifted, a secret that changed in a rolling update, a migration the old pods cannot read, or an attacker holding a session token. This module teaches you to find the cause quickly and to run the stack so that it fails less. The first half is debugging: browser DevTools, tokens, OAuth and OIDC redirect chains, SAML messages, LDAP binds, Ory's logs and error formats, and the usual suspects. The second half is operations: production surprises after a deploy, Ory on Kubernetes, databases, migrations and backups, observability, and incident response. Every chapter is built on captured runs against real Ory v26.2.0, Keycloak, OpenLDAP and Chrome, and several of them found behaviour you will not see in the documentation.

> [!abstract] What you will learn
> - Debug a failing login from the evidence outward: the browser's decisions in DevTools, the token itself, the redirect chain hop by hop, SAML messages and LDAP operations, and Ory's two error formats and JSON logs.
> - Recognise the usual suspects (cookie scope, CORS, CSRF, redirect URI, issuer and audience, clock skew, JWKS caching) and the production surprises (secrets per replica, rotation, TLS termination) from one line of evidence.
> - Run Kratos and Hydra on Kubernetes with Helm without generated secrets, migrate and upgrade them in an order the old version survives, and back up and restore their databases knowing what a restore resurrects.
> - Wire Ory's metrics, logs, traces and identity events into a monitoring stack without leaking credentials into it.
> - Respond to identity incidents: contain stolen sessions, leaked passwords, compromised identity providers and leaked keys, and verify that every old credential fails.

> [!tip] Time
> About 8 hours of reading and 3 hours of hands-on work. You need Go, Python, curl, a Chromium-based browser and Docker or Podman. Chapters 9 and 10 use a throwaway Kubernetes API server and PostgreSQL in containers; their exercises use the [[Lab 00 - Environment Setup]] cluster.

## Reading order

Debugging:

1. [[01 - Browser DevTools for Identity]]
2. [[02 - Inspecting and Validating Tokens Safely]]
3. [[03 - Tracing OAuth and OIDC Redirect Chains]]
4. [[04 - Reading SAML Messages]]
5. [[05 - Debugging LDAP Binds and Searches]]
6. [[06 - Reading Ory Logs and Errors]]
7. [[07 - The Usual Suspects]]

Operations:

8. [[08 - Session Loss After Deployment and Other Production Surprises]]
9. [[09 - Running Ory on Kubernetes]]
10. [[10 - Databases, Migrations and Backups]]
11. [[11 - Observability for Identity]]
12. [[12 - Incident Response for Identity]]

The module is meant to be read alongside Modules 04 to 06, not only after them: read chapter 1 as soon as you start the browser labs, chapter 2 next to [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]], and chapters 3 and 6 the first time a Kratos and Hydra login fails. Chapters 4 and 5 can wait until you work with SAML or LDAP. Chapters 8 to 12 assume you have run Kratos and Hydra at least once ([[Lab 07 - Kratos End to End]], [[Lab 08 - Hydra Authorization Code with PKCE]]) and are best read before the capstone.

Labs that go with this module: [[Lab 06 - Decoding and Validating Tokens]] after chapter 2, [[Lab 13 - SAML SSO Through Polis]] with chapter 4, [[Lab 14 - LDAP with OpenLDAP]] with chapter 5, and [[Lab 00 - Environment Setup]] for the exercises of chapters 9, 10 and 12.

## What this module found in Ory v26.2.0

These findings come from the captured runs and the source at the `v26.2.0` tag, and they shape the capstone's operating decisions:

- Chrome's "sanitized" HAR export keeps passwords, CSRF tokens, authorization codes and Hydra's login and consent challenges and verifiers ([[01 - Browser DevTools for Identity]], [[03 - Tracing OAuth and OIDC Redirect Chains]]).
- Hydra's JWT access tokens and ID tokens both carry `typ: JWT`, so only the audience check stops an ID token from being accepted as an access token ([[02 - Inspecting and Validating Tokens Safely]]).
- Hydra answers `invalid_client` without the `WWW-Authenticate` header RFC 6749 requires; the real reason is in `error.debug` in its log ([[06 - Reading Ory Logs and Errors]]).
- Credentials reach the logs in three known places: Oathkeeper's startup configuration dump, Kratos's CSRF-failure `received_cookies`, and Kratos's courier `message_subject` with one-time codes ([[06 - Reading Ory Logs and Errors]], [[11 - Observability for Identity]]).
- With Helm v4.2.3 and the 0.65.0 charts, every upgrade without supplied secrets generates new random secrets and logs everyone out ([[09 - Running Ory on Kubernetes]]).
- Kratos v25.4.0 cannot log anyone in on the v26.2.0 schema, while its pods still report ready, so a rolling upgrade breaks login during the rollout ([[10 - Databases, Migrations and Backups]]).
- Identity events exist only as OpenTelemetry span events, so trace sampling decides whether they are recorded, and a client's `traceparent` header can switch its own failed logins in or out ([[11 - Observability for Identity]]).
- Kratos records a session's device only when the session is activated, removing an upstream IdP does not end the sessions it created, and `revoke_active_sessions` keeps the session that changed the password, which may be the attacker's ([[12 - Incident Response for Identity]]).

## You are ready to move on when…

- From a HAR file or DevTools capture, you can find why a login loop happens, and you can share a capture without sharing a working session.
- Given a rejected token, you can say whether decoding, validation or introspection answers the question, and run the checks in order without pasting the token anywhere.
- You can walk an OAuth and OIDC login through Hydra and Kratos hop by hop and point to the first hop that did not do its job.
- You can read a SAML response and an OpenLDAP log well enough to name which side must fix a failure.
- You can find the real reason for an Ory error in the logs, join a browser response to its log lines by request ID, and name the three places where Ory writes secrets into logs.
- You can rotate Hydra's signing keys and Kratos's cookie secrets without logging everyone out, and explain when you would choose to log everyone out instead.
- You can deploy Kratos and Hydra with Helm without generated secrets, upgrade them in the right order, and run a restore drill that accounts for resurrected sessions.
- You can say which signal (metrics, logs, traces, identity events) answers a given incident question, and why sampling and trace headers matter for identity events.
- You can contain a stolen session, a compromised upstream IdP and a leaked signing key, and verify that every old credential fails.

## Module wrap-up

### What changed in your mental model?

Before: when login breaks, you read the error message and search for it; operating an identity system is running a container with a database. After: the evidence is spread across the browser's decisions, two error formats, logs that deliberately say less to clients than to operators, and events that exist only in traces. Most failures are one of a handful of suspects with recognisable fingerprints. Operating identity means protecting the secrets and the database together, upgrading in an order the old version survives, treating every restore and every log store as a security matter, and having the revocation levers scripted before the incident that needs them.

### Can you explain this to a teammate?

A teammate reports: "After last night's deploy, some users are logged out at random and one user says their password changed by itself." In five minutes, explain how you would tell a secret mismatch between replicas from a session hijack, which evidence you would collect first (browser, Kratos and Hydra logs, metrics, identity events), and the first containment step for each case. Use the words *replica*, *secret rotation*, *session token*, *revocation* and *span event* correctly.

### Red-team this design

> The team runs Kratos and Hydra v26.2.0 with the official Helm charts, no supplied secrets, and an init-container migration. Upgrades are `helm upgrade` straight to the new version with a rolling update. Logs go at `debug` level to a shared log store every engineer can read; tracing is sampled at 5%. Support engineers debug login problems by asking users for a HAR export from Chrome, which they attach to tickets. JWT access tokens last 24 hours. Backups are nightly `pg_dump` without the secrets. The incident runbook says "ask the user to reset their password, then restore from backup if needed".

Find at least eight problems, say which chapter of this module covers each, and rank them by impact.

### Common interview and system-design question

*"Login is failing for some users in production. Walk me through how you would find out why, and how you would run this system so it happens less."* A strong answer starts in the browser with a capture taken safely, reads the stable error IDs and the request ID, follows the redirect chain to the first broken hop, and then reads the server-side reason in the logs. It names the usual suspects (cookie scope, CORS, CSRF, redirect URI, issuer and audience, clock, JWKS caching) and the production surprises (secrets per replica, rotation without the three-deploy procedure, TLS termination, schema changes the old version cannot read). For operations it covers supplied secrets, migration order, backups that include the secrets, restore drills, the four observability signals, and incident levers that are scripted and verified. Strong candidates mention that identity logs and captures contain credentials and must be handled like them.

### What to build next

Do the exercises of chapters 9, 10 and 12 on the [[Lab 00 - Environment Setup]] cluster: a Helm deployment with your own secrets, a restore drill, and the three containment scripts from [[12 - Incident Response for Identity]]. Keep the results; [[13 - Operating Identity in the Homelab]] builds on them.

Runnable code for this module: `demos/07-ops/` (see `demos/README.md`). The shared HAR tools are in `demos/07-ops/00-tools/`.

**Next:** [[00 - How These Threat Models Work]] (Module 08, Security Threat Models)
