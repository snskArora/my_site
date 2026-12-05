#iam-ory #labs

# 06 Hands-On Labs

Reading about a redirect, a cookie attribute or a token check is not the same as watching one succeed and then fail on purpose. This module is twenty labs that each take one idea from Modules 01 to 05 and make it run on your machine: a session layer built by hand, CSRF broken and fixed, naive JWT validation exploited, the OAuth code flow typed out with curl, then Kratos, Hydra, Keto, Oathkeeper and Polis end to end, federation with GitHub, Keycloak, SAML, LDAP and SCIM, an attack lab, a CLI login, workload identity and DPoP. Every lab was run on a real machine against Ory v26.2.0, and the requests, responses and refusals in it are the captured output of that run, not illustrations.

> [!abstract] What you will learn
> - Set up one machine on which every lab runs, with a local Kubernetes cluster you can switch off and a habit that keeps lab commands away from any real cluster.
> - Build the browser-side foundations by hand (sessions, CSRF defences, JWT validation, the authorization code flow with PKCE, OIDC login, token validation) so that the Ory components later have nothing magic about them.
> - Run every Ory component end to end: Kratos self-service flows, Hydra as an OAuth 2.0 and OpenID Connect server, the two joined, Keto for permissions, Oathkeeper in front of an API and Polis for enterprise SAML and SCIM.
> - Federate with outside identity providers (GitHub, Keycloak over OIDC and SAML, OpenLDAP) and provision users with SCIM.
> - Attack your own Kratos, Hydra and Oathkeeper (an open redirect, leaked session cookies, a login timing oracle, JWT algorithm confusion, an ID token used as an access token, refresh-token reuse, a gateway bypass and an authorizer payload injection) and apply the fix for each.
> - Log in from a CLI, give workloads identities without stored secrets, and bind tokens to a key with DPoP.

> [!tip] Time and order
> Lab time is counted with the module each lab practises (see the time table on the [[IAM and Ory/_landing|root landing page]]). Do [[Lab 00 - Environment Setup]] first. After that, each lab follows the chapter it practises: do it when you finish that chapter, using the table below. Labs 07 to 12 are the core of the homelab-first path.

## The labs and the chapters they pair with

| Lab | What you do | Do it after | Also pairs with |
|---|---|---|---|
| [[Lab 00 - Environment Setup]] | Container engine, a k3d cluster with its own kubeconfig, Helm, Compose, Go, Python, Mailpit, Ory binaries, headless Chrome | Nothing; do it first | [[00 - How to Use This Book]], [[09 - Running Ory on Kubernetes]] |
| [[Lab 01 - Sessions and Cookies from Scratch]] | A standard-library Go app with password login, hashed passwords and server-side sessions, watched request by request | [[04 - Sessions in Depth]] | [[03 - Cookies in Depth]], [[05 - Passwords Done Right]] |
| [[Lab 02 - Break and Fix CSRF]] | Six CSRF attacks in a real browser against a ladder of six defences, then how Kratos protects its login flow | [[06 - CSRF]] | [[03 - Cookies in Depth]], [[05 - CORS]] |
| [[Lab 03 - Naive JWT Validation and How It Fails]] | Forge tokens (`alg: none`, key confusion, `kid`, `jku`, `jwk`) against a naive validator, then close each hole | [[13 - JWT Validation and Attacks]] | [[11 - JWT Anatomy]], [[12 - JWT Algorithms, Keys and JWKS]] |
| [[Lab 04 - OAuth Code Flow with PKCE by Hand]] | The authorization code flow with curl and DevTools against a local Hydra | [[03 - Authorization Code Flow with PKCE]] | [[01 - Browser DevTools for Identity]] |
| [[Lab 05 - OIDC Login Against a Local IdP]] | A Go relying party on go-oidc logging in through a local Hydra | [[01 - What OIDC Adds to OAuth]] | [[02 - ID Tokens and Their Validation]] |
| [[Lab 06 - Decoding and Validating Tokens]] | A Python tool that validates ID and access tokens properly | [[02 - ID Tokens and Their Validation]] | [[13 - JWT Validation and Attacks]], [[02 - Inspecting and Validating Tokens Safely]] |
| [[Lab 07 - Kratos End to End]] | Registration, verification, TOTP, login, recovery and the admin API, in a real browser | [[08 - MFA, Passkeys and Step-Up in Kratos]] (Kratos chapters 1 to 6 are the minimum) | [[03 - Self-Service Flows Explained]], [[06 - Recovery and Verification]] |
| [[Lab 08 - Hydra Authorization Code with PKCE]] | A web app logging in through Hydra with PKCE enforced, and what Hydra enforces by default | [[04 - Authorization Code with PKCE in Hydra]] | [[03 - The Login and Consent Challenge Flow]], [[05 - state, nonce and PKCE - Who Protects Against What]] |
| [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] | Kratos's login becomes the login for every OAuth client | [[09 - Hydra and Kratos Together]] | [[02 - Web App and APIs with Hydra Tokens]] |
| [[Lab 10 - Multi-Tenant Authorization in Keto]] | A multi-tenant documents API on Kratos and Keto where tenants cannot see each other's data | [[06 - Keto Modeling Cookbook]] | [[07 - Fine-Grained Permissions with Keto]] |
| [[Lab 11 - Protecting an API with Oathkeeper]] | Oathkeeper in front of an API as a reverse proxy and as Envoy's `ext_authz` decision service: a `jwt` authenticator pinned to issuer, audience and scope, Keto asked through `remote_json`, and an API that accepts only Oathkeeper's signed JWT | [[03 - Edge Authentication Patterns]] | [[08 - API Gateway Authorization]] |
| [[Lab 12 - Federating GitHub and Keycloak via OIDC]] | Kratos federating Keycloak over OIDC and GitHub over OAuth 2.0, with careful mappers and account linking | [[07 - Social Sign-In and Account Linking]] | [[04 - JIT Provisioning, Account Linking and Domain Claiming]], [[07 - Federating GitHub]] |
| [[Lab 13 - SAML SSO Through Polis]] | Keycloak as a SAML IdP, Polis as the bridge, Kratos as the app's identity layer: the captured AuthnRequest and SAMLResponse, the persistent NameID as the account key, a domain-checking mapper and a hardened Polis | [[01 - Ory Polis - Enterprise SSO as OAuth]] | [[08 - SAML Validation Rules]], [[04 - Reading SAML Messages]] |
| [[Lab 14 - LDAP with OpenLDAP]] | Binds, searches and nested groups against OpenLDAP, Keycloak federating the directory read-only, and moving users into Kratos with the password migration hook keyed on `entryUUID` (and the account takeover that keying on the typed email allows) | [[05 - Groups and Membership]] | [[05 - Debugging LDAP Binds and Searches]] |
| [[Lab 15 - SCIM Provisioning]] | A scripted SCIM client playing the customer IdP, Polis Directory Sync receiving it, and complete offboarding in Kratos and Hydra | [[02 - Polis Directory Sync]] | [[03 - SCIM Operations, Filtering and Pagination]], [[06 - Offboarding Done Completely]] |
| [[Lab 16 - Attack Lab]] | Eight attacks against your own Kratos, Hydra and Oathkeeper (open redirect through `return_to`, session cookie in CSRF-failure logs, login timing oracle, JWT algorithm confusion, ID token as access token, refresh-token reuse, `X-Forwarded-Uri` gateway bypass, `remote_json` payload injection), each followed by its fix | [[12 - OAuth Attacks and the Security BCP]] | [[08 - Open Redirects, Fixation, Hijacking and Replay]], [[13 - JWT Validation and Attacks]], [[02 - Oathkeeper Rules]], [[01 - Threat Model - Password Authentication]] |
| [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] | A Go CLI that logs in like `gh auth login`: loopback redirect with PKCE, device flow, token storage and revocation | [[07 - OAuth for Native Apps and CLIs]] | [[07 - Device Authorization Flow]], [[11 - CLI and Automation Access]] |
| [[Lab 18 - Workload Identity]] | Kubernetes ServiceAccount tokens and CI job tokens exchanged at Hydra with the JWT bearer grant, trust pinned to one subject | [[03 - CI and CD Workload Identity Federation]] | [[02 - Kubernetes ServiceAccount Tokens]], [[06 - Internal Microservices and Service-to-Service Auth]] |
| [[Lab 19 - Sender-Constrained Tokens with DPoP]] | DPoP built from scratch: stolen tokens, replays, nonces, the replay cache, and Hydra ignoring the header | [[04 - Sender-Constrained Tokens - DPoP and mTLS]] | [[05 - Refresh Tokens and Rotation]], [[14 - Threat Model - Token Storage in Browsers and Mobile]] |

Labs 01 to 06 need no containers; some of them use the Hydra or Kratos binary. Labs 07 to 19 run the Ory components, and [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] joins what Labs 07 and 08 set up separately, so do those two first. Each lab lists its own prerequisites.

## Environment prerequisites

[[Lab 00 - Environment Setup]] installs and checks all of this. In short:

- **Languages and tools.** Go 1.27 for services, apps and CLIs; Python 3.13 (with `uv` or `python3-venv`) for scripts and token tools; curl, openssl and jq; Google Chrome for browser labs, driven headless by a small Node script where a lab captures browser behaviour (Node is only the driver, never the example language).
- **Ory.** `demos/build-ory.sh` builds Kratos, Hydra, Keto and Oathkeeper v26.2.0 with SQLite support into `demos/bin/`; every script finds the Kratos and Hydra binaries through `${ORY_BIN:-../../bin}`. The labs run Keto, Oathkeeper and the reference UI from the `oryd/*:v26.2.0` images; Polis is `boxyhq/jackson:26.2.0`.
- **Containers.** Docker, or rootless Podman with its Docker-compatible socket: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` so the plain `docker` and `docker compose` commands in the scripts reach Podman. Containers are named per lab and removed by each lab's cleanup.
- **Kubernetes.** k3d v5.9.0 with a cluster called `iam-lab` that you stop when you are not studying. Every Kubernetes command in every lab passes its own kubeconfig file and refuses to run against anything else; never let a lab use your default context.
- **Ports.** Each lab binds only `127.0.0.1` and states its own port range, so labs do not collide with each other or with services you run.

> [!warning] Rootless containers and k3s: the `cpuset` cgroup controller
> k3s (and so k3d) needs the `cpuset` cgroup controller. A rootless engine (rootless Podman, which is Podman's default, or Docker's rootless mode) can use only the cgroup controllers that systemd delegates to your user session, and by default that is typically `cpu`, `memory` and `pids`. Without `cpuset`, the k3d cluster does not start and pods cannot run. [[Lab 00 - Environment Setup]] (step 2) shows how to check, and two fixes: use rootful Docker, or delegate `cpu cpuset io memory pids` to user sessions with a systemd drop-in and log in again. Until then, labs that only need the Kubernetes API (for example [[Lab 18 - Workload Identity]]) run a k3s API server without a kubelet and mark the pod-level steps that could not run. The labs in this book were captured on a machine in exactly that state.

## What the labs found in Ory v26.2.0

Several labs found behaviour that the documentation does not mention. The lab named after each finding has the captured evidence and the source reference:

- Kratos's admin API returns password hashes and TOTP secrets to anyone who reaches it; it has no authentication of its own ([[Lab 07 - Kratos End to End]]).
- Hydra does not enforce PKCE unless `oauth2.pkce.enforced` (every client) or `oauth2.pkce.enforced_for_public_clients` (public clients only) is set ([[Lab 08 - Hydra Authorization Code with PKCE]]).
- Hydra's JWT bearer grant does not enforce a trust record's `expires_at` when the assertion carries a `kid`, which Kubernetes and CI tokens always do; only `hydra janitor --grants` ends such trust. A token bound to a deleted pod still exchanges, Hydra's trust records are not tied to a client, and its discovery document does not list the grant ([[Lab 18 - Workload Identity]]).
- Hydra ignores a DPoP header and issues a plain bearer token ([[Lab 19 - Sender-Constrained Tokens with DPoP]]).

## You are ready to move on when…

- Your machine passes Lab 00's checks, and you can explain why every lab carries its own kubeconfig.
- You can build a password login with server-side sessions and CSRF protection without a framework, and say which cookie attribute stops which attack.
- You can run the authorization code flow with PKCE by hand and point to the request where each parameter is checked.
- You can validate an ID token and an access token from first principles and explain each refusal your validator produces.
- You can stand up Kratos and Hydra together, register a client, log in through Kratos, and read every redirect and cookie in DevTools.
- You can model a multi-tenant permission in Keto and enforce it at an API, with or without Oathkeeper in front.
- You can federate an outside IdP over OIDC or SAML into Kratos, and provision and deprovision users with SCIM.
- You can reproduce at least three attacks from the attack lab and show the setting or code that stops each.
- You can give a workload or a CI job an identity without a stored secret, and say exactly which subject your authorization server trusts.
- You can explain what DPoP protects, what it does not, and why Hydra v26.2.0 tokens remain bearer tokens.

## Module wrap-up

### What changed in your mental model?

Before: identity is a set of protocols you read about, with libraries that "handle" the details. After: every property you rely on (a session that ends, a token that cannot be replayed, a code that only its client can redeem, a workload that is who it says it is) is one specific check in one specific place, and you have watched each check pass and fail. The defaults of the real components, Ory included, do not always make the safe choice for you: some protections are off until configured, some fields do less than their names suggest, and the only way to know is to run it and look.

### Can you explain this to a teammate?

A teammate asks: "We use Kratos and Hydra; which of their defaults would you change before going live, and how would you prove each change works?" In five minutes, using at least three labs from this module, name the setting, the attack it stops and the captured output that proves it.

### Red-team this design

> A team copies the labs' run scripts into production: Kratos and Hydra run with `--dev`, the admin APIs listen on the same address as the public APIs, PKCE is left at Hydra's default, Kratos's settings flow uses `required_aal: aal1` "so users who lose their phone can recover", workloads exchange tokens through a Hydra trust record with `allow_any_subject: true`, and access tokens last 24 hours because "DPoP will be added later". The k3d cluster from Lab 00 became the staging cluster, and engineers use their default kube context for it.

Find at least six problems, say which lab demonstrates each, and rank them by impact.

### Common interview and system-design question

*"You are joining a team that runs its own identity stack. How do you find out whether it is secure?"* A strong answer does what these labs do: build a disposable copy, run each user journey (registration, login, MFA, recovery, logout, OAuth clients, federation, provisioning) while capturing every request, then attack it deliberately (CSRF, token theft and replay, open redirects, fixation, code injection, over-broad trust), and check each defence against the configuration and the source of the version actually deployed rather than against the documentation. It covers admin API exposure, secrets handling, token lifetimes and binding, and keeping test tooling away from production clusters.

### What to build next

Do the labs you skipped, then repeat [[Lab 07 - Kratos End to End]], [[Lab 08 - Hydra Authorization Code with PKCE]] and [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] on the Lab 00 cluster instead of native binaries. Module 07 starts with the debugging skills the labs relied on; the capstone ([[01 - Capstone Requirements and Inventory]]) then puts the same components in front of the homelab's real tools.

Runnable code for this module: `demos/06-labs/` (one folder per lab, see `demos/README.md`).

**Next:** [[01 - Browser DevTools for Identity]] (Module 07, Debugging and Operations)
