#iam-ory #capstone

# Capstone security review and threat model

> [!abstract] What you will learn
> - How to apply the eight-part threat model of [[00 - How These Threat Models Work]] to a whole platform rather than one protocol: the homelab identity platform of chapters 01 to 10, with every option that is still open.
> - The platform's 12 assets, 10 kinds of attacker, 16 trust boundaries and 38 attack vectors, and which option of which open decision makes each vector apply, grow or disappear.
> - The controls, detection signals and residual risks for each vector, each tied to a decision ID or to an item already collected in earlier chapters.
> - The go-live blockers, reconciled with the production checklist of [[13 - Operating Identity in the Homelab]], and the findings of the whole book that land on this design.
> - A captured run in which the model is linted and the test harness of [[12 - Capstone Test Plan]] runs Kratos, Hydra and Keto v26.2.0 with chapter 06's configuration, then lists the checks behind every attack vector, including four gaps on the live public hostnames that are still open on 2026-12-03.

## The problem

Every chapter of this capstone made one part of the platform safer and left choices open. Chapter 02 drew trust boundaries for the architecture, chapter 03 for the data, chapter 04 for the APIs, chapter 07 for GitHub, chapter 10 for your own tools, and Module 08 wrote fifteen threat models for patterns this platform uses. What none of them did is look at the assembled platform: the same Kratos session cookie that chapter 03 scoped is the one [[06 - CSRF]] in Module 02 showed being logged, and the admin API that chapter 06 put behind a NetworkPolicy is the one chapter 10 of Module 04 showed exporting password hashes. Risks compose. A gap that is harmless alone (Kratos records any `X-Forwarded-For` it is sent) becomes an incident when another one lands next to it (an edge that does not reset that header, and an audit trail that is the only evidence of a takeover).

This chapter is that assembled review. It treats the platform as one system, keeps every open option visible instead of assuming the answers, and ends in three lists you can act on: controls, residual risks to accept or reject, and go-live blockers.

## How to read this model

- **Vectors are tagged with the option that makes them apply.** "All" means every variant; "ch02 D3 B, C" means only if you choose option B or C of decision D3 in [[02 - Capstone Architecture Options and Trust Boundaries]]. Decision IDs are always chapter-qualified, because every chapter numbers its decisions from D1.
- **Chapter 01's IDs** are used as they were defined in [[01 - Capstone Requirements and Inventory]]: requirements R1 to R12, constraints N1 to N8, and gaps G1 to G12 found in the homelab. Residual risks in part 8 use the prefix RR to keep them apart from those requirements.
- **Boundaries B1 to B10 are chapter 02's TB1 to TB10** in the same order; B11 to B16 are added here for parts chapter 02 did not cover (CLIs and CI, logs, the operator's own machine, GitOps, outbound calls and B2B).
- **Controls C1 to C32** are numbered once and referenced from parts 6 and 7, from the go-live list and from the test plan.
- **Statuses** in part 6 say where a control stands: *base* (already in chapter 06's base manifests), *decision* (depends on an open decision; the ID is given), *blocker* (must exist before the first deploy) or *runbook* (an operating procedure from chapter 13).

## The system under review

The platform in [[02 - Capstone Architecture Options and Trust Boundaries]] option terms, with the decisions that are still yours:

| Part | What it is | Variants still open |
|---|---|---|
| Edge | Cloudflare tunnel for public hostnames (straight to Services today), Envoy Gateway v1.9.1 for LAN hostnames | ch02 D2 A (tunnel direct, app-native OIDC), B (tunnel through Envoy), C (Cloudflare Access), D (no public tools) |
| Login wall for tools without a login | vmui, VictoriaLogs, your own UIs | ch02 D1 A (Envoy `oidc` with Hydra), B (Envoy `extAuth` to Oathkeeper), C (`extAuth` to your own service), closed by ch08 D1 with the same letters plus D (Envoy `basicAuth`); ch08 D2 (who opens which tool), D4 (NetworkPolicy), D5 (scripts), D6 (logout) |
| Kratos | Identities, sessions, login UI flows; base URL and cookie per chapter 06's auth-host component | ch02 D3 A (`auth.lab`, host-only cookie), B (cookie domain `lab.sanskararora.in`), C (public auth host, cookie domain `sanskararora.in`), D (two deployments); ch03 D1 schema S1 (email and password), S2 (GitHub and passkeys), S3 (username); ch03 D5 lifetimes |
| Hydra | OAuth 2.0 and OIDC for Grafana, Airflow, the gateway, your CLI, CI and jobs | ch02 D4 (how tools integrate), ch09 D1 to D6 (Grafana and Airflow: accounts, groups, break-glass, logout, hostnames, client authentication), ch04 D2 (opaque or JWT), D4 (machine auth), D5 (CLI login), D6 (lifetimes and cap), ch05 D3 (consent), D4 (re-auth for device confirmation) |
| Keto | Relationship-based permissions with the model of chapter 03 | ch03 D6 (now or later) |
| GitHub | Upstream sign-in through Kratos | ch07 D1 (gate), D2 (email), D3 (scopes), D7 (second way in) |
| Your APIs and CLI | `api.lab.sanskararora.in`, `homelabctl`, CI and in-cluster jobs from chapter 10 | ch04 D7, D8; ch10 D1 to D3 |
| Data | CloudNativePG (shared or separate cluster), `pg-lan` LoadBalancer | ch03 D8, ch06 D3, ch13 D4 and D5 |
| Operations | Secrets, images, migrations, logs, alerting, break-glass | ch06 D1, D2, D5, D6; ch13 D1 to D10 |
| B2B (optional) | Ory Polis for customer IdPs | ch01 D7, ch14 D1 to D10 |

Out of scope: the security of Cloudflare's and GitHub's own infrastructure (treated as trusted third parties with residual risks), the host operating systems of `sun` and `msi`, and Jellyfin and GoatCounter beyond their place behind the login wall.

## 1. Assets

| ID | Asset | Where it lives | Why it matters |
|---|---|---|---|
| A1 | Identities and credentials: traits, `metadata_admin`, password hashes, TOTP seeds, passkeys, GitHub links | Kratos database | Whoever can change these can become anyone; whoever can read them can attack them offline |
| A2 | Sessions: `ory_kratos_session` cookies, `ory_st_` session tokens, Hydra login sessions | Browsers, CLIs, Kratos and Hydra databases | A session is a login; no password or second factor is needed again while it lives |
| A3 | Hydra signing keys and `secrets.system` | Hydra database (encrypted with `secrets.system`), Kubernetes Secret | Forge ID tokens and JWT access tokens for any subject |
| A4 | OAuth clients, JWT-bearer trust records, consent grants, access and refresh tokens | Hydra database, clients, CLIs, CI | Each is standing access to some API or tool |
| A5 | The Ory admin APIs (Kratos 4434, Hydra 4445, Keto write 4467) | ClusterIP Services | No authentication in open source: reachability is the whole access control |
| A6 | Tool data and tool admin rights: Grafana, Airflow, vmui, VictoriaLogs, your APIs | Tools, their databases | What the platform exists to protect |
| A7 | Keto relation tuples and the namespace model | Keto database, ConfigMap | They decide who may do what inside a tool |
| A8 | Kubernetes Secrets: Ory secrets, DSNs, GitHub client secret, SMTP credentials | etcd or dqlite, the operator's workstation, the nightly dqlite backup | Each unlocks an asset above |
| A9 | Identity events and logs | VictoriaLogs (14 days), Kratos and Hydra stdout, traces if chosen | Evidence for incidents; also a place where credentials leak |
| A10 | Backups of the Ory databases and of the cluster | CNPG object store (planned), `/var/backups/microk8s` on `msi` | A full copy of A1 to A4 and A8, outside the cluster's controls |
| A11 | The GitOps repository, chart versions and images | GitHub `lab` repository, registries, Flux | Whoever changes them changes the platform |
| A12 | Tool-local sessions: Grafana and Airflow session cookies, the Envoy OIDC filter's cookies | Browsers, tool databases | Survive Kratos logout unless ended separately |

## 2. Actors

| Actor | Position | Capability |
|---|---|---|
| M1 Internet attacker | Anywhere; reaches the public hostnames through Cloudflare | HTTP requests, phishing pages, password lists, automated scanning |
| M2 LAN device | Any device on your LAN or Wi-Fi (a guest phone, an IoT device, a compromised laptop) | Reaches Envoy, `pg-lan` and every LoadBalancer address; can sniff or spoof plain HTTP |
| M3 Compromised pod | Code running in any namespace (a vulnerable tool, a malicious image) | Reaches every Service that NetworkPolicy does not forbid |
| M4 Stranger with a GitHub account | Internet | Completes GitHub sign-in at your Kratos |
| M5 Phisher | Internet | Sends a person to a lookalike page or a device code she started |
| M6 Thief of a laptop, phone or token | Has a person's device or a copied token | Uses whatever sessions, refresh tokens and PATs are on it |
| M7 Malicious CI change or dependency | A pull request, a compromised action, a dependency's install script | Runs inside your CI jobs with their credentials |
| M8 Reader of backups or logs | Anyone who can read VictoriaLogs, the dqlite backup or the bucket | Reads what was stored there |
| M9 Cloudflare, GitHub | Trusted third parties | See plaintext (Cloudflare) or vouch for identities (GitHub); a compromise or outage on their side reaches you |
| M10 Supply chain | Image publishers, Helm chart maintainers, upstream code | Ship code that runs with the platform's privileges |

## 3. Trust boundaries

```mermaid
flowchart LR
    subgraph Internet["Internet"]
        BR["Browser"]
        CLI["CLI, CI, scripts"]
        GH["GitHub"]
        CUST["Customer IdPs (B2B only)"]
    end
    CF["Cloudflare edge and tunnel"]
    subgraph LAN["LAN"]
        DEV["LAN devices"]
        ENV["Envoy Gateway"]
        PGLAN["pg-lan LoadBalancer"]
    end
    subgraph Cluster["Cluster"]
        GATE["Login wall: Envoy oidc, Oathkeeper or own extAuth"]
        TOOLS["Grafana, Airflow, vmui, logs, your APIs"]
        subgraph Identity["Namespace identity"]
            KR["Kratos"]
            HY["Hydra"]
            KE["Keto"]
            UI["Login and consent UI"]
            POL["Polis (B2B only)"]
        end
        PG[("Postgres")]
        LOGS[("VictoriaLogs")]
    end
    OPS["Operator workstation, Git, Flux, backups"]
    BR -->|"B1"| CF
    BR -->|"B1, B4"| ENV
    CF -->|"B2, B3"| TOOLS
    ENV -->|"B5"| GATE
    GATE -->|"B5"| TOOLS
    TOOLS -->|"B6"| HY
    CLI -->|"B11"| HY
    CLI -->|"B11"| TOOLS
    TOOLS -->|"B7"| KR
    KR -->|"B8"| PG
    HY -->|"B8"| PG
    DEV -->|"B8"| PGLAN
    PGLAN --> PG
    KR -->|"B9"| GH
    KR -->|"B12"| LOGS
    KR -->|"B15"| OUT["Web hooks, SMTP, back-channel URIs"]
    OPS -->|"B13, B14"| Cluster
    CUST -->|"B16"| POL
```

| Boundary | Between | Crossed by | Same as |
|---|---|---|---|
| B1 | Browser and the edge (Cloudflare or Envoy) | Every cookie of Kratos, Hydra and the tools | ch02 TB1 |
| B2 | Cloudflare and `cloudflared` | Every public request, decrypted at Cloudflare | ch02 TB2 |
| B3 | `cloudflared` and tool Services | Public requests as plain HTTP inside the cluster, bypassing Envoy today | ch02 TB3 |
| B4 | LAN devices and Envoy Gateway | LAN requests, from devices you do not control | ch02 TB4 |
| B5 | Gateway and tool | Identity headers such as `X-Auth-User` | ch02 TB5 |
| B6 | Tool and Hydra | Authorization codes, tokens, client secrets, logout tokens | ch02 TB6 |
| B7 | Anything and the Ory admin APIs | Identity export, session revocation, client and key management, tuple writes | ch02 TB7 |
| B8 | Ory and Postgres (and LAN devices and `pg-lan`) | Every identity, session, client and key | ch02 TB8 |
| B9 | Kratos and GitHub | The claim that a person controls a GitHub account | ch02 TB9 |
| B10 | Static sites and browsers on the same registrable domain | Parent-domain cookies; cookies those sites can set | ch02 TB10 |
| B11 | CLIs, CI, scripts and jobs, and Hydra and your APIs | Device codes, loopback redirects, refresh tokens, client assertions, ServiceAccount tokens, PATs | New ([[10 - Securing Your Own Tools, APIs and CLIs]]) |
| B12 | Ory and its logs and telemetry | Log lines, traces, trace headers | New ([[06 - Reading Ory Logs and Errors]]) |
| B13 | Operator workstation and the cluster's secrets and backups | Kubeconfig, `passwords.json`, the dqlite backup, the object store | New ([[12 - Threat Model - Privileged and Admin Users]]) |
| B14 | Git and Flux and the running cluster | Manifests, chart versions, image digests | New |
| B15 | The identity namespace and outbound targets | Web hook bodies, mail, back-channel logout tokens | New ([[09 - Hooks, Webhooks and Customization]]) |
| B16 | Customer IdPs and Polis | SAML responses and OIDC tokens from other organisations | New, only with ch01 D7 A ([[14 - Extending to Multi-Tenant B2B]]) |

B7 is the boundary that decides most of the platform's fate: on the far side are APIs with no authentication at all. B3 is the one most often forgotten: on the public path, today, nothing at Envoy runs.

## 4. Attack vectors

| ID | Boundary, STRIDE | Assets | Applies to | Attack vector |
|---|---|---|---|---|
| T1 | B1, B4; S, I | A2, A12 | All, until G1 and G2 are fixed | **Plain HTTP and no HSTS.** A network attacker strips TLS on the first request; Airflow's cookie travels over HTTP (G3); any Kratos endpoint reachable over HTTP would turn `return_to=https:evil.example` into an open redirect as soon as `allowed_return_urls` gains an `https` root entry for the default return host (refused in all chapter 06 variants, H06) ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) |
| T2 | B1, B4; S | A1 | ch03 D1 S1, S3 (passwords) | **Credential stuffing and guessing.** Open-source Kratos has no rate limit or lockout; every attempt is a full hash |
| T3 | B1; I | A1 | Passwords | **Account enumeration by timing.** Kratos's random delay is centred on zero, so unknown identifiers often answer fast ([[01 - Threat Model - Password Authentication]]) |
| T4 | B11; S | A2, A4 | ch04 D5 with device flow | **Device-code phishing.** M5 starts a device flow and sends the code; a browser with a remembered Hydra login confirms it without a password (ch05 D4) |
| T5 | B10, B5; S, E | A2 | ch02 D3 B, C | **Cookie reach and tossing.** With a parent-domain cookie, every host under it receives the Kratos session; under C that includes the CI-built static sites. A compromised sibling host can also set cookies for the parent domain ([RFC 6265 §8.6](https://www.rfc-editor.org/rfc/rfc6265#section-8.6), "Weak Integrity": "Cookies do not provide integrity guarantees for sibling domains (and their subdomains)") |
| T6 | B5; S, E | A6 | ch02 D1 B, C; ch02 D4 B | **Header forgery around the gateway.** A tool that believes `X-Auth-User` is reached from a pod or through the tunnel with a forged header |
| T7 | B2, B3; E | A6 | ch02 D2 A, C | **Tunnel bypass.** Public hostnames go to Services without Envoy, so a LAN-only login wall does not exist on the public path (G4, G5) |
| T8 | B7; E, I, T | A1, A3, A4, A5 | All | **Admin API abuse.** From any pod or device that reaches them: export password hashes and decrypted provider tokens, read Hydra's private signing keys, create clients, add keys to clients, revoke or create sessions |
| T9 | B8; I, T | A1, A2 | ch03 D8, ch06 D3 (Ory roles on `pg-lan`) | **Direct database access.** A LAN device with an Ory role's password reads the sessions table, which is a login, or edits identities |
| T10 | B12; I | A2, A9 | All | **Credentials in logs.** Kratos logs session cookies on CSRF failures, the courier logs one-time codes during an SMTP outage, Oathkeeper logs its whole configuration; VictoriaLogs has no login (G6) |
| T11 | B1, B12; R, T | A9 | All | **Spoofed client address and suppressed events.** Kratos records `X-Forwarded-For` and similar headers as sent; a `traceparent` ending `-00` unsamples the trace that carries identity events |
| T12 | B9; E | A1, A6 | ch07 D1 B, C, D | **A stranger signs in with GitHub**, or a removed person keeps sessions because removing them from the allowlist ends nothing |
| T13 | B9; S | A1 | ch07 D2, ch03 D3 | **Takeover through an unverified GitHub email** that the mapper marks verified or that links to an existing identity |
| T14 | B9; S, D | A1, A6 | ch03 D1 S2, ch01 D4 | **GitHub account compromise or outage.** The GitHub account is the credential; a GitHub outage is a platform outage without a second way in |
| T15 | B6, B11; S, E | A4, A6 | Your APIs, gateway variants | **Token misuse at an API.** An ID token, a refresh token, a token for another audience or from another client accepted as an access token |
| T16 | B11; E | A4 | ch04 D2 JWT, ch10 introspection cache | **Revocation delay.** A revoked JWT access token or a cached introspection answer keeps working until it expires |
| T17 | B6; E | A2, A4, A12 | All | **Logout and offboarding gaps.** Kratos logout does not end tool sessions; Hydra logout revokes no tokens; back-channel logout tokens lack `exp` and strict receivers drop them; a grant whose consent was skipped is invisible to a cap job; PATs outlive the person |
| T18 | B6, B11; S | A4 | Public clients | **Code interception and redirect tricks.** Without enforced PKCE a public client's code is redeemable by whoever catches it (and v26.2.0 has a PKCE bypass when PKCE is not enforced); `localhost` instead of the loopback IP |
| T19 | B11; I, E | A4 | ch04 D5, ch10 D1, D2 | **CLI refresh token theft.** A refresh token in a file is copied; Hydra's refresh lifetime slides, so it lives as long as it is used |
| T20 | B11, B14; E | A4, A11 | CI | **CI credential abuse.** A pull-request workflow reads deploy credentials, a JWT-bearer trust uses `allow_any_subject`, or a client registration is broader than its job |
| T21 | B11; S | A4 | ch04 D4 B | **ServiceAccount assertion reuse.** Hydra checks only the trust record's scopes, so any client can present another workload's assertion; an expired trust record still works when the assertion carries a `kid` |
| T22 | B1, B6; S, I | A1, A6 | All (UI built per Kratos ch13 options) | **Login and consent UI flaws.** Clickjacking without `frame-ancestors`, a consent handler that releases claims for scopes not granted, `skip_consent` on a client that should not have it |
| T23 | B1; S | A2 | All | **`return_to` prefix matching.** Kratos accepts any URL that starts with an allowed entry, including dot segments under an allowed path |
| T24 | B13, B8; I, S | A3, A8 | All | **Secrets and keys lost or stolen.** A chart-generated secret rotates on upgrade; `secrets.system` lost with the database; the Cloudflare token in plain text; a Hydra key rotation leaves refreshed tokens naming a deleted key (ory/hydra#3573) |
| T25 | B13; I, T | A8, A10 | All | **Backups.** The dqlite backup holds every Secret in clear text; a restore brings back revoked sessions, tokens and offboarded identities |
| T26 | B14; T, E | A11 | All | **Supply chain and configuration drift.** Images with known advisories, a mistyped key that silently falls back to a default, a chart upgrade that changes behaviour |
| T27 | B1, B8; D | A6 | All | **Denial of service.** Two nodes where "msi down = everything down", a Kratos migration window, introspection or Keto down |
| T28 | B5, B7; E | A7 | ch03 D6 | **Keto abuse.** Writes without authentication, tuples with undeclared relations accepted, traversal limits that fail open under `!` |
| T29 | B4; E | A12 | ch02 D1 A | **Envoy OIDC's third session** survives Kratos logout and offboarding until the filter's own cookie expires |
| T30 | B4, B5; S, E | A6 | ch02 D1 B | **Oathkeeper traps.** `X-Forwarded-Uri` in `headersToExtAuth` bypasses rules; a `jwt` authenticator without `trusted_issuers` and `target_audience` accepts ID tokens; `remote_json` templates without `toJson` are injectable; the API port 4456 exposed |
| T31 | B2; S, I | A6 | ch02 D2 C, ch02 D4 C | **Cloudflare Access trust.** An origin that does not validate `Cf-Access-Jwt-Assertion` is open to anyone who reaches it another way; Cloudflare sees every request in plain text |
| T32 | B7, B12; R | A9 | All | **Repudiation.** Admin identity changes and admin session revocations are recorded only as trace span events; shared tool accounts (Airflow `admin`) are unattributable |
| T33 | B1; S | A1 | ch01 D4 with TOTP | **TOTP replay and guessing.** A code is accepted again within its window, and there is no guess limit |
| T34 | B15; I | A2, A8 | Web hooks, SMTP, back-channel URIs | **Outbound leaks.** Kratos web hooks receive the request's cookies including the session; mail without SPF and DKIM; back-channel URIs aimed at internal services |
| T35 | B1, B10; S | A1 | ch03 D4 | **Passkey RP ID too broad.** Any host under the RP ID can run passkey ceremonies for it |
| T36 | B1; E | A1, A7 | All | **Self-service privilege escalation.** A role kept in traits is editable by its owner; an admin JSON patch writes credentials; an admin password change keeps the attacker's sessions |
| T37 | B4; I, E | A6 | ch02 D7 B, C (ch08 D3 B, C) | **`metrics.sunny`**: plain HTTP, no login, and the Kratos cookie can never reach it, so no login wall can cover it |
| T38 | B16; S | A1, A2 | ch01 D7 A | **Polis account takeover.** SAML response replay into another browser and audience prefix matching in Polis v26.2.0 ([[08 - Threat Model - Enterprise SAML Federation]]) |

## 5. Impact

| Vectors | If it succeeds |
|---|---|
| T8, T24, T25 | Total compromise: every identity, every session, the ability to mint tokens for anyone. Nothing in the platform can detect forged ID tokens signed with the real key |
| T9 | A login as anyone with a live session, without a password; identity edits that bypass every self-service rule |
| T1, T5, T10, T23, T34 | M1, M2 or M8 holds a session cookie or one-time code: a login as that person until the session ends |
| T2, T3, T33, T13, T14, T35, T38 | Takeover of one account at a time (all accounts for T14 if GitHub is compromised, and every tenant of a customer for T38) |
| T4, T19, T21 | Long-lived API access as a person or a workload: the CLI's refresh token slides, a workload's token is minted on demand |
| T6, T7, T29, T30, T31, T37 | Direct access to tools that rely on the gateway, often as an admin (Grafana `auth.proxy`, vmui has no users at all) |
| T12, T36, T28 | A stranger or a low-privilege person gains platform access or admin rights inside a tool |
| T15, T16, T17, T18, T22 | Access outlives logout or offboarding, or a token meant for one purpose works for another; at worst a code interception gives the attacker a person's tokens |
| T20, T26 | Code of the attacker's choosing deploys into the cluster, or the platform's behaviour changes without anyone deciding it |
| T11, T32 | An incident cannot be reconstructed: the wrong address is recorded, events are missing, actions cannot be tied to a person |
| T27 | Nobody can log in to anything; with fail-closed gateways, every tool behind them is down too (R12 is the break-glass requirement) |

## 6. Controls

| ID | Control | Vectors | Where, and which decision | Status |
|---|---|---|---|---|
| C1 | HTTP-to-HTTPS permanent redirects and HSTS on every login hostname, at Envoy and at Cloudflare | T1 | Edge; ch01 D5 | Blocker (G1, G2) |
| C2 | `allowed_return_urls` as exact URLs with trailing slashes, never a wildcard; the login UI normalises `return_to` and refuses dot segments before passing it on | T23, T1 | Kratos config (chapter 06 auth-host components), UI | Base, plus UI work |
| C3 | Admin ports only on ClusterIP Services with explicit `serve.admin.host`; default-deny NetworkPolicy in `identity`; named callers only, tested from another namespace | T8, T28, T21 | ch02 D5, ch13 D10, chapter 06 step 8 | Blocker (G7, N4) |
| C4 | Ory database roles not usable from `pg-lan` (pg_hba or no LAN Service) | T9 | ch03 D8, ch06 D3 | Decision |
| C5 | Log protection: Fluent Bit filters for `received_cookies`, `message_subject` and Oathkeeper's "Loaded config"; a login on `logs.lab`; courier at `info`, not `trace` | T10 | ch13 D7; chapter 06 base sets the courier level | Blocker (G6, N7) |
| C6 | Edge rate limits per address and per identifier on `/self-service/login`, `/registration`, `/recovery`, `/settings`, the TOTP step and the device endpoints, on both the LAN and public paths | T2, T33, T4 | Envoy and Cloudflare; ch01 D4 | Before first user |
| C7 | `hashers.argon2.expected_duration` set to the measured hash time with a small deviation | T3 | Kratos config | Decision (with ch01 D4) |
| C8 | The edge overwrites `X-Forwarded-For`, `True-Client-IP` and the `Cf-*` location headers, and strips `traceparent` and `tracestate` from clients | T11 | Envoy, Cloudflare | Before first user |
| C9 | Self-service registration off; the GitHub gate of chapter 07; offboarding revokes sessions by provider as well as by identity | T12 | ch01 D2, ch07 D1, ch05 D2 | Base (registration off), decision (gate) |
| C10 | The GitHub mapper marks an email verified only from GitHub's own verified primary email; no automatic linking to existing identities | T13 | ch07 D2, ch03 D3 | Decision |
| C11 | A second way in for when GitHub is unavailable, and MFA on the platform's own credentials | T14 | ch07 D7, ch01 D4 | Decision |
| C12 | One API middleware that checks token type, audience, known client, scope, caller kind and the Keto permission, and fails closed; opaque tokens with introspection or short JWTs | T15, T16 | ch04 D2, D3; chapter 10 | Decision |
| C13 | The offboarding and logout runbook: Kratos sessions, Hydra login sessions, consents by subject with `all=true`, tool sessions, PATs, in that order, with a written time | T17 | ch05 D1, D2; ch08 D6; ch09 D4; ch10 D2; ch13 runbooks | Runbook |
| C14 | Hydra's hardened base: `oauth2.pkce.enforced: true`, `strategies.scope: exact`, no dynamic client registration, `clients.http.disallow_private_ip_ranges: true`; `audit.py` on every client change | T18, T20, T22, T34 | Chapter 06 base, ch03 D7 (closed for Grafana and Airflow by ch09 D6) | Base |
| C15 | Keto: strict mode, `max_read_depth` from tests, write port behind NetworkPolicy, one reviewed process that writes tuples | T28 | ch03 D6 | Decision |
| C16 | Device flow: `entropy_preset: medium`, the device page upper-cases input and names the client, and confirmation demands fresh authentication if chosen | T4 | Chapter 06 base, ch05 D4 | Base, plus decision |
| C17 | Security headers on the login, consent and settings pages (`frame-ancestors 'none'`, `X-Frame-Options: DENY`, a nonce-based CSP, `Cache-Control: no-store`); the consent handler maps scopes to claims and grants only what was requested; `skip_consent` only for first-party tools you list | T22, T23 | UI and proxy; ch05 D3 | Before first user |
| C18 | CLI tokens in the OS credential store; refresh rotation (reuse revokes the family); an absolute cap enforced outside Hydra | T19 | ch10 D1, D2; ch04 D6 | Decision |
| C19 | Machine credentials: `private_key_jwt` or a trust record pinned to one subject, never `allow_any_subject`; `jti` required; `oauth2.grant.jwt.max_ttl` lowered; `hydra janitor --grants` removes expired trust; an inventory with owners | T20, T21 | ch04 D4, ch10 D3 | Decision |
| C20 | Secrets from your own Secret with all keys (never chart-generated), an off-box encrypted copy, a rotation calendar with forced re-login after Hydra key rotation | T24 | ch06 D1, ch13 D3 | Blocker (secrets supplied), decision |
| C21 | Encrypted, access-restricted backups; a written post-restore policy that revokes everything and replays offboarding | T25 | ch13 D4, D5 | Blocker (G8, or a written decision) |
| C22 | Images pinned by digest, a chosen image source, update tracking; branch protection on the lab repository and a read-only Flux deploy key | T26, T20 | ch06 D6, ch13 D1 | Base (digests), decision |
| C23 | Two replicas where the database allows, a written migration window, a break-glass path that does not depend on Ory | T27 | ch06 D5, ch09 D3, ch13 D2, D9 | Decision |
| C24 | Envoy OIDC: a short filter cookie and a logout path wired into the platform's logout | T29 | ch02 D1 A, ch08 D6 | Decision |
| C25 | Oathkeeper: no `x-forwarded-*` in `headersToExtAuth`; every `jwt` authenticator with `trusted_issuers`, `target_audience` and required `exp`; `toJson` in `remote_json`; API port never exposed; `log.level: warn` | T30 | ch02 D1 B | Decision |
| C26 | Cloudflare Access: every origin validates `Cf-Access-Jwt-Assertion`, or the tunnel goes through Envoy | T31, T7 | ch02 D2 B, C | Decision |
| C27 | Identity events exported (tracing pipeline or bridge) with retention; named accounts in every tool; alerts on bursts of failures and admin calls | T32, T11 | ch13 D6, D8 | Decision |
| C28 | Web hooks only to in-cluster Services, with cookies removed in the Jsonnet body; authenticated SMTP with SPF and DKIM; back-channel URIs reviewed | T34 | ch07, ch13; ch01 D4 | Decision |
| C29 | Passkey RP ID set to the auth host, not the registrable domain | T35 | ch03 D4 | Decision |
| C30 | Roles in `metadata_admin` only; `revoke_active_sessions` hooks after recovery and password change; an explicit session revocation after every admin password change; tooling refuses JSON patches to `/credentials` | T36 | ch03 D2, chapter 06 base | Base, plus runbook |
| C31 | Cookie scope as narrow as the login wall allows: ch02 D3 A or B, and C only with the static sites moved off the registrable domain; tools keep their own host-only cookies | T5 | ch02 D3 | Decision |
| C32 | Header-trusting tools reachable only from the gateway (NetworkPolicy), and the public path covered by the same wall or by app-native OIDC; `metrics.sunny` removed; Polis behind a replay filter with exact audience matching, or OIDC-only customers | T6, T7, T37, T38 | ch02 D1, D2, D7 (ch08 D1, D3, D4); ch14 D3 | Decision |

## 7. Detection signals

| Signal | Source | Catches |
|---|---|---|
| Bursts of `400` on `/self-service/login` per identifier or per address; `429` counts at the edge | Envoy and Cloudflare access logs, Kratos events | T2, T3, T33 |
| Device-flow confirmations from a network different from the polling client's | Hydra logs, device page logs | T4 |
| Requests to header-trusting tools whose source is not the gateway | NetworkPolicy drop logs (if your CNI logs them), tool access logs | T6, T7 |
| Any connection to admin ports from an unexpected namespace or address; admin calls outside a runbook window | NetworkPolicy logs, a proxy in front of the admin ports (ch02 D5 C), Kratos and Hydra request logs | T8, T28, T9 |
| Logins from `pg-lan` by Ory roles | Postgres `log_connections` | T9 |
| A scheduled query for `received_cookies`, `ory_st_`, `ory_at_`, `ory_rt_`, `message_subject` and "Loaded config" in VictoriaLogs | VictoriaLogs (chapter 13 `ops.py`) | T10, T34 |
| A session's recorded address differs from the edge's log for the same request; identity events missing for logins the edge saw | Kratos sessions vs edge logs | T11, T32 |
| New identities with a GitHub credential not on the allowlist; sessions of deactivated identities | Kratos admin listing compared with the allowlist (chapter 07 runbook) | T12, T13 |
| Many logins failing with GitHub errors; GitHub security notifications for members | Kratos logs, GitHub | T14 |
| `401` with `token_use=refresh_token`, wrong audience or unknown client at your APIs | Middleware logs (chapter 10) | T15, T16 |
| Tokens or tool sessions active after an offboarding run | The offboarding check in [[12 - Capstone Test Plan]] (M12) | T17 |
| Token requests without `code_verifier` refused; redirect URI mismatches | Hydra logs | T18, T22 |
| Refresh token reuse (Hydra revokes the family); one refresh token used from two networks | Hydra logs, API logs | T19 |
| Token exchanges whose subject is not in the machine inventory; `jti_known` errors | Hydra logs, inventory | T20, T21 |
| `audit.py` findings on a client change | CI on the lab repository | T20, T22 |
| `return_to` values containing `..` or a foreign host in login flow requests | Edge logs | T23, T1 |
| Plain-HTTP requests to login hostnames | Edge logs, `harness.py --live` | T1 |
| JWKS fetch failures after a rotation; tokens with an unknown `kid` | Verifier logs | T24 |
| Restored database without the post-restore runbook having run | Restore runbook checklist | T25 |
| Deployed digest differs from the pinned one; new advisories for a running image | Flux, the chosen scanner | T26 |
| Readiness failures, replica count below two, Keto or introspection timeouts | Kubernetes, alerting (ch13 D8) | T27 |
| Requests to vmui or logs with a gateway cookie but no Kratos session; logins after Kratos logout | Envoy logs | T29 |
| Oathkeeper decisions allowing requests whose path differs from the upstream path | Oathkeeper and upstream logs | T30 |
| Requests at an origin without a valid `Cf-Access-Jwt-Assertion` | Origin or gateway logs | T31 |
| Edits to identities whose traits hold role-like values; admin JSON patches to `/credentials` | Admin tooling logs | T36 |
| Any request to `metrics.sunny` | Envoy logs | T37 |
| Two SAML logins with the same assertion ID; assertions for an audience that is not exact | Polis logs (with traces redacted) | T38 |
| Outbound connections from the identity namespace to anything not on the list | NetworkPolicy egress logs | T34 |
| Logins to a passkey from a host other than the auth host | Kratos events | T35 |
| Logins without a matching session at Kratos | none found for T5: cookie reach is silent; see RR3 | T5 |

## 8. Residual risks

| ID | Risk that stays after the controls | Vectors | Accept, reduce or avoid (your decision) |
|---|---|---|---|
| RR1 | The admin APIs have no authentication: anything inside the allowed set of callers is a full administrator. NetworkPolicy reduces who that is, not what they can do | T8, T28 | ch02 D5 B or C reduce it further |
| RR2 | Open-source Kratos has no rate limiting, lockout or TOTP guess limit; the edge is the only control and only for requests that go through it | T2, T3, T33 | Accept with C6, or remove passwords (ch01 D4, ch03 D1 S2) |
| RR3 | A parent-domain cookie reaches every host under it (ch02 D3 B: every `*.lab` host; C: also the static sites built by CI) | T5 | Accept B, or choose A and give up forward-auth |
| RR4 | Revocation is not instant everywhere: tool sessions, Envoy OIDC cookies, JWT access tokens and cached introspection live on; skipped-consent grants escape a list-based cap | T16, T17, T29 | Accept with written times (ch05 D2) |
| RR5 | Cloudflare terminates TLS and sees every public request in plain text | T31, T7 | Accept, or ch02 D2 D (no public tools) |
| RR6 | Device-code phishing is made harder, not prevented; a remembered login confirms without a password unless ch05 D4 demands it | T4 | Accept, or loopback only (ch04 D5) |
| RR7 | Hydra v26.2.0 refreshed tokens carry the old `kid` after a key rotation (ory/hydra#3573): every rotation must force re-login | T24 | Accept, rotate rarely (ch13 D3) |
| RR8 | A restore resurrects revoked sessions, tokens and offboarded identities until the post-restore policy runs | T25 | Accept with ch13 D5 |
| RR9 | A TOTP code can be replayed within its window | T33 | Accept, or passkeys only for the second factor |
| RR10 | GitHub is your identity source for GitHub users: their account security is yours | T14, T12, T13 | Accept with ch07 D7 and MFA |
| RR11 | Two nodes: "msi down = everything down"; fail-closed gateways turn an identity outage into a tool outage | T27 | Accept with break-glass (ch13 D9) |
| RR12 | Unfixed upstream bugs: the Hydra PKCE bypass when PKCE is not enforced, JWT-bearer trust expiry ignored with a `kid`, any client presenting another workload's assertion, Polis replay and audience takeover, Keto accepting undeclared relations | T18, T21, T28, T38 | Compensating controls C14, C19, C15, C32; disclosure is your decision (D3 below) |
| RR13 | The login and consent UI and your API middleware are code you own; their bugs are your vulnerabilities | T22, T23, T15 | Reduce with the test plan; accept the rest |
| RR14 | Identity events exist only if the tracing pipeline is built; a client can still suppress sampling through any path that skips the edge | T32, T11 | ch13 D6 |
| RR15 | Logs and backups are copies of secrets; the dqlite backup holds every Secret in clear text | T10, T25 | ch13 D7, an encrypted off-box copy |

## Go-live blockers

Chapter 13's production checklist already lists the blockers from chapters 01 to 06. This review confirms them and maps them to vectors; it adds nothing to the "before the first deploy" list on its own authority, because which risks block a launch is your decision (D2 below).

| Blocker (chapter 13 checklist) | Chapter 01 ID | Vectors | Control | Check in [[12 - Capstone Test Plan]] | State on 2026-12-03 |
|---|---|---|---|---|---|
| HTTP-to-HTTPS redirects and HSTS on every login hostname | G1, G2, N3 | T1 | C1 | L01, L02, M05 | Open: the live check below found no HSTS and plain-HTTP `200` on all three public hostnames |
| VictoriaLogs protected or filtered before Kratos logs land there | G6, N7 | T10 | C5 | H13, H30, M06 | Open: not applied in the lab repository |
| NetworkPolicies on the admin ports, tested from another namespace | G7, N4 | T8, T28 | C3 | H14 to H16, M01, M02 | Written in chapter 06, not applied |
| PostgreSQL backups, or the decision to launch without them written down | G8, N5 | T25, T24 | C20, C21 | M13 | Open |
| Secrets supplied, never chart-generated; all seven keys present | None (chapter 06) | T24 | C20 | H02, chapter 06 `validate.sh` | Written in chapter 06, not applied |
| Courier at `info`, `--sqa-opt-out`, images pinned by digest | N7 (courier), N2 (images) | T10, T26 | C5, C22 | H02, M19 | Written in chapter 06, not applied |

Candidates from this review for the "before the first real user" list, each already in chapter 13's list or in the controls above: edge rate limits (C6), client-IP and trace header reset (C8), UI security headers and the consent handler's scope mapping (C17), the offboarding runbook tested once (C13), and, if your choice of ch02 D1 and D2 leaves header-trusting tools, the NetworkPolicy that makes them reachable only from the gateway (C32).

## Findings collected from the book

Every finding from earlier chapters that lands on this design, with where it ends up here. "Disclosure" marks findings that are undisclosed upstream bugs; whether to report them is the separate decision collected in the action items, not a design question.

| Finding | Found in | Vectors | Lands in |
|---|---|---|---|
| No HSTS, plain-HTTP `200`, Airflow cookie without `Secure` | Chapter 01 G1 to G3, Module 08 ch00 to 02 | T1 | C1, blocker |
| `return_to=https:evil.example` is an open redirect when Kratos is reached over HTTP and an `https` root entry covers the default return host (not the case in chapter 06's variants) | [[08 - Open Redirects, Fixation, Hijacking and Replay]] | T1, T23 | C1, C2 |
| Kratos logs session cookies on CSRF failures; courier logs codes during SMTP outages | [[06 - Reading Ory Logs and Errors]], Kratos ch13 | T10 | C5, blocker |
| Oathkeeper logs its whole configuration at `info` | Module 07 ops | T10, T30 | C5, C25 |
| Kratos admin API exports password hashes and decrypted provider tokens | [[10 - Admin APIs and Identity Management]] | T8 | C3, RR1 |
| Hydra admin API returns private signing keys | Module 08 ch07, re-confirmed by H16 below | T8, T24 | C3, RR1 |
| Kratos timing leak (random delay centred on zero); disclosure | [[01 - Threat Model - Password Authentication]] | T3 | C7, RR2 |
| No rate limit, lockout or TOTP guess limit; TOTP codes replayable; disclosure (optional) | Module 08 ch01, Kratos ch08 | T2, T33 | C6, RR2, RR9 |
| Kratos trusts client-IP headers; `traceparent` suppresses events | Module 07 ops 11 | T11 | C8, RR14 |
| Admin identity changes and admin session revocations produce no log line, only span events | Module 08 ch12 | T32 | C27, RR14 |
| Web hooks receive the session cookie | Kratos ch09 | T34 | C28 |
| Admin password change keeps sessions; role-like traits are user-editable; admin JSON patch can write credentials | Module 08 ch12, Module 05 patterns | T36 | C30 |
| Hydra PKCE bypass for public clients when PKCE is not enforced; disclosure (urgent) | Module 03 OAuth ch03 | T18 | C14 (`pkce.enforced: true`), RR12 |
| Back-channel logout tokens lack `exp`; Hydra logout revokes no tokens | Module 03 OIDC | T17 | C13, RR4 |
| Consent app must map scopes to claims; Hydra does no filtering | Module 03 OIDC | T22 | C17 |
| Refresh token lifetime slides; a skipped-consent grant escapes a list-based cap | Module 08 ch03, [[10 - Securing Your Own Tools, APIs and CLIs]] | T19, T17 | C18, RR4 |
| Device user codes compared case-sensitively | Chapter 10, re-confirmed by H31 | T4 | C16 |
| `private_key_jwt` assertions with the issuer as audience (RFC 10070 form) rejected | Chapter 10, Module 09 | T21 | C19 (clients use the token URL) |
| JWT-bearer trust `expires_at` ignored with a `kid`; any client can present another workload's assertion; disclosure | Lab 18 | T21 | C19, RR12 |
| `allow_any_subject` hands CI tokens to pull requests and other repositories | [[15 - Threat Model - CLI Tools and CI Pipelines]] | T20 | C19 |
| Keto fails open at limits under `!`, accepts tuples it later ignores, has no authentication on any port | [[08 - Keto APIs, Deployment and Testing]], Module 05 patterns | T28 | C15, RR12 |
| Oathkeeper `X-Forwarded-Uri` bypass, `jwt` without issuer and audience, `remote_json` injection | [[08 - API Gateway Authorization]], Module 04 Keto | T30 | C25 |
| Polis replay and audience-prefix takeover; disclosure (urgent) | [[08 - Threat Model - Enterprise SAML Federation]] | T38 | C32, RR12 |
| Hydra key rotation: refreshed tokens carry the old `kid` (ory/hydra#3573) | [[07 - Hydra JWKS and Key Rotation]], chapter 13 | T24 | C20, RR7 |
| A restore resurrects revoked state; the dqlite backup holds Secrets in clear text | Chapter 13, Module 07 ops 10 | T25 | C21, RR8, RR15 |
| Official images built with an old Go toolchain and many reachable advisories in binary mode | Module 07 ops 10 | T26 | C22 |
| Kratos upgrade v25.4.0 to v26.2.0 is not zero-downtime; never two migrators | Module 07 ops 10 | T27 | C23 |
| Tunnel routes bypass Envoy; public Grafana and Airflow have only local logins | Chapter 01 G4, G5, chapter 02 | T7 | C26, C32 |
| `metrics.sunny` serves vmui over plain HTTP without login | Chapter 01 G6, chapter 02 D7, closed by chapter 08 D3 | T37 | C32 |
| A parent-domain cookie reaches the static sites | Chapter 01, chapter 02 TB10 | T5 | C31, RR3 |
| GitHub mapper decides email verification | [[09 - Threat Model - OIDC Federation]] | T13 | C10 |
| Grafana `use_pkce` and `validate_id_token` default to off | Module 05 patterns, Module 03 OIDC | T18, T15 | C14 for Grafana, M11 |

New in this review, from the captured run below: Kratos accepts a `return_to` with dot segments under an allowed prefix (H06); under every auth-host variant of chapter 06, the `https:evil.example` form is refused, because no allowed entry on the auth host is the bare host (matrix in [[12 - Capstone Test Plan]]); a Kratos session alone does not give single sign-on into Hydra clients, because Kratos forces `refresh=true` whenever Hydra's login request is not skippable (`selfservice/flow/login/handler.go` in Kratos v26.2.0), so single sign-on rests on Hydra's remembered login (H24); and the same remembered login confirms a device code without a password (H31).

## Verifying the model: lint, then the harness

The script in `demos/10-capstone/11-threat-model/` runs `tmlint.py` from [[00 - How These Threat Models Work]] on this chapter, then the test harness of [[12 - Capstone Test Plan]] with the MFA and Keto options and `--by-threat`, which prints the checks behind every vector. The harness starts Kratos, Hydra and Keto v26.2.0 on `127.0.0.1:24950` to `24957` with the configuration it reads from chapter 06's manifests (auth-host component B and schema S1 by default), never with `--dev`, and plays the browser, the login UI and Envoy's route table itself. The manual post-deploy checks are listed in chapter 12 and filtered out here.

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
CH="../../../10 Capstone - Homelab Identity Platform/11 - Capstone Security Review and Threat Model.md"
echo "== tmlint"
python3 -I ../../08-threat-models/00-how-threat-models-work/tmlint.py --matrix "$CH"
echo
../12-test-plan/run.sh --mfa --keto --live --by-threat | grep -v '^  M[0-9][0-9]  '
```

Output (Linux 6.12, Python 3.13.5, Go 1.27.4, Kratos, Hydra and Keto v26.2.0 built from the release tags, captured 2026-12-03; two consecutive runs produced identical output, and earlier runs differed only in H11's timing counts, which are random by design):

```text
== tmlint
11 - Capstone Security Review and Threat Model.md: OK
  STRIDE coverage by boundary (letters with at least one vector):
    B1   S T R I D E
    B2   S . . I . E
    B3   . . . . . E
    B4   S . . I . E
    B5   S . . . . E
    B6   S . . I . E
    B7   . T R I . E
    B8   S T . I D .
    B9   S . . . D E
    B10  S . . . . E
    B11  S . . I . E
    B12  . T R I . .
    B13  S T . I . .
    B14  . T . . . E
    B15  . . . I . .
    B16  S . . . . .

capstone test harness, run on 2026-12-03: hydra v26.2.0, kratos master, keto v26.2.0, Python 3.13.5
configuration under test: chapter 06 components auth-host-b-lab-cookie + schema-s1-email (auth host auth.lab.sanskararora.in, cookie domain lab.sanskararora.in, 5 allowed return URLs); MFA on (TOTP, required_aal highest_available); Keto on; no --dev

== Automated local checks (Kratos and Hydra v26.2.0 with the configuration above)
  H01  PASS   N1            open-source binaries: hydra v26.2.0, kratos master (built from the v26.2.0 tag), keto v26.2.0
  H02  PASS   N2 N4 T24 T26 chapter 06 base sets 12 of 12 hardening settings the harness relies on
  H03  PASS   N2            schema s1-email in chapter 06 equals chapter 03's validated candidate: True
  H04  PASS   N3 R7 T5      Set-Cookie ory_kratos_session: Secure=True HttpOnly=True SameSite=Lax Domain=lab.sanskararora.in Max-Age=86399 (persistent; lifetime is chapter 03 D5)
  H05  PASS   T5 T35        hosts that receive the session cookie: auth.lab.sanskararora.in metrics.lab.sanskararora.in grafana.lab.sanskararora.in
  H06  KNOWN  T1 T23        return_to accepted for: allowed tool URL, dot segments under an allowed prefix; refused: 6 of 8 probes (KNOWN: the UI must normalise return_to before use, C2; plain HTTP must never reach Kratos, C1)
  H07  PASS   R5 T12        self-service registration: HTTP 400 Registration is not allowed because it was disabled.
  H08  PASS   R3            password login by identifier: ravi@example.com=200, RAVI@EXAMPLE.COM=200
  H09  PASS   R3 T2         settings: 12-character password -> 400 "The password must be at least 15 characters long, but got 12"; random 32-character password -> 200 (breach check at api.pwnedpasswords.com reached)
  H10  KNOWN  T2            20 wrong passwords for one identifier: 20 x 400, 0 x 429 (no rate limit in open-source Kratos; control C6 at the edge, M07)
  H11  KNOWN  T3            logins answered in under 50 ms: unknown identifier 6 of 12, known identifier with a wrong password 0 of 12 (random delay centred on 0; control C7)
  H12  KNOWN  T11           login sent with X-Forwarded-For 203.0.113.7: session device ip_address = 203.0.113.7 (control C8: the edge overwrites these headers, M08)
  H13  KNOWN  T10 N7        POSTs without a CSRF token carrying a session cookie -> HTTP 403, 303; cookie value in Kratos's log at info: True (control C5: Fluent Bit filter or log-store login, M06)
  H14  KNOWN  T8 N4         Kratos admin API without credentials: HTTP 200, password hash returned: $2a$... (control C3: NetworkPolicy, M01)
  H15  PASS   N4 T8         public ports do not serve admin APIs: Kratos public /admin/identities -> 307, Hydra public /admin/clients -> 404 (route /admin nowhere, M02)
  H16  KNOWN  T8 T24        Hydra admin API without credentials returns the ID-token signing key set; private parts (d, p, q) present: True (control C3; anyone there can forge ID tokens offline)
  H17  PASS   R8 T20        discovery issuer https://auth.lab.sanskararora.in/; dynamic client registration POST /oauth2/register -> 404
  H18  PASS   R1 R8         Grafana-style login through Hydra and Kratos: 7 hops, one password form, ID token sub = Kratos identity ID: True, amr=['password']
  H19  PASS   T18 R8        homelab-cli without PKCE: invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a 
  H20  PASS   R8 T15        homelab-cli asks for homelab.*: invalid_scope: The requested scope is invalid, unknown, or malformed. The OAuth 
  H21  PASS   T18           loopback redirect: 127.0.0.1 with any port -> login form shown; localhost -> invalid_request: The request is missing a required parameter...
  H22  PASS   R8 T19        CLI refresh rotates (True); reusing the old refresh token -> 400, and the whole family is revoked (new refresh token active=False)
  H23  PASS   R7 R10 T17    offboarding calls 204/204/204: Kratos session -> whoami 401; CLI access token active=False, refresh token active=False (tool sessions: M11, M12)
  H24  PASS   R7            second client in the same browser gets a code without a form: True; after Kratos logout the next login shows the form: True; a Kratos session without Hydra's remembered login still gets the form (Kratos sets refresh=true): True
  H25  PASS   T20 T22 T15   audit.py on 5 registered clients: 0 HIGH, 2 MEDIUM, 6 INFO; client IDs equal to an API audience or a subject: none
  H26  PASS   R8 T15 T16    chapter 10 authn middleware unit tests: ok   (audience, token_use, unknown client, fail closed, cache delay, PATs, JWT checks)
  H27  PASS   R4            TOTP enrolment 200; password-only session whoami -> 403 session_aal2_required; TOTP step -> 200, aal=aal2
  H28  KNOWN  T33           the same TOTP code used again in a second login -> 200 (codes are not single-use; control C6 rate limit and short windows, residual RR9)
  H29  PASS   R6            Keto OPL model: ravi administer grafana=True, kabir use grafana=False (writes [201, 201])
  H30  PASS   N7 T10        Kratos and Hydra logs at info contain no passwords or configured secrets: True
  H31  KNOWN  T4            device user code 8 letters; typed in lower case -> 400 (the device page must upper-case input, C16); confirmation in a browser with a remembered login needed no password: True (chapter 05 D4 decides; residual RR6)
  H32  KNOWN  T28           Keto write API: tuple with a relation the model does not declare -> 201; unknown namespace -> 404; no credentials asked (controls C3 and C15: NetworkPolicy and a reviewed tuple writer)

== Live read-only checks of the public hostnames (GET and HEAD only)
  L01  FAIL   G1 N3 T1      Strict-Transport-Security missing on: sanskararora.in, grafana.sanskararora.in, airflow.sanskararora.in
  L02  FAIL   G2 N3 T1      plain HTTP not permanently redirected to HTTPS on: sanskararora.in (200), grafana.sanskararora.in (200), airflow.sanskararora.in (200)
  L03  FAIL   G3            Airflow session cookie Secure: False (cookie set: True)
  L04  RISK   G9            version reported without login by: grafana.sanskararora.in, airflow.sanskararora.in

== Manual post-deploy checks (30, not run here; each needs the deployed homelab or a real browser)

== By threat (chapter 11): the checks behind each attack vector
  T1   H06 KNOWN, L01 FAIL, L02 FAIL, M05 MANUAL
  T2   H09 PASS, H10 KNOWN, M07 MANUAL
  T3   H11 KNOWN
  T4   H31 KNOWN
  T5   H04 PASS, H05 PASS
  T6   M03 MANUAL, M04 MANUAL
  T7   M03 MANUAL
  T8   H14 KNOWN, H15 PASS, H16 KNOWN, M01 MANUAL, M02 MANUAL
  T9   M24 MANUAL
  T10  H13 KNOWN, H30 PASS, M06 MANUAL
  T11  H12 KNOWN, M08 MANUAL
  T12  H07 PASS, M09 MANUAL
  T13  M09 MANUAL
  T14  M09 MANUAL
  T15  H20 PASS, H25 PASS, H26 PASS
  T16  H26 PASS
  T17  H23 PASS, M11 MANUAL, M12 MANUAL
  T18  H19 PASS, H21 PASS
  T19  H22 PASS
  T20  H17 PASS, H25 PASS, M20 MANUAL
  T21  M20 MANUAL
  T22  H25 PASS, M15 MANUAL
  T23  H06 KNOWN
  T24  H02 PASS, H16 KNOWN, M14 MANUAL
  T25  M13 MANUAL
  T26  H02 PASS, M19 MANUAL
  T27  M17 MANUAL, M18 MANUAL
  T28  H32 KNOWN, M01 MANUAL
  T29  M21 MANUAL
  T30  M21 MANUAL
  T31  M21 MANUAL
  T32  M16 MANUAL
  T33  H28 KNOWN, M07 MANUAL
  T34  M25 MANUAL
  T35  H05 PASS, M10 MANUAL
  T36  M30 MANUAL
  T37  M22 MANUAL
  T38  M23 MANUAL

== Summary: 22 PASS, 10 KNOWN, 1 RISK, 3 FAIL, 0 SKIP; 30 manual; IDs from chapters 01 and 11 without any check: none
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **The lint passes, and the matrix shows the shape of the platform.** Every vector is mentioned in impact, controls and detection, every asset is attacked somewhere, and there is a repudiation vector (T11, T32). B1 is the only boundary with all six STRIDE letters, because the browser edge carries both the login surface and the logs' input. B3 shows only E: what crosses from `cloudflared` to a tool is not spoofed or tampered, it simply skips the gateway (T7). B16 has one letter because the B2B extension has one known, severe vector (T38).
- **H01 to H03: the harness tests what chapter 06 deploys.** H02 reads chapter 06's base manifests and stops trusting its own configuration if any of the twelve hardening settings is missing; H03 checks the schema in the Flux component is the one chapter 03 validated. Kratos reports `master` because the book's build script does not stamp the version; it is built from the v26.2.0 tag.
- **H04 and H05: cookie scope under variant B.** The session cookie is `Secure`, `HttpOnly`, `SameSite=Lax`, scoped to `lab.sanskararora.in` and persistent for 24 hours. It reaches every `*.lab` host and none of the public or static ones. Run with `--auth-host c` and H05 becomes RISK and names `notes.sanskararora.in` and the apex: T5 under ch02 D3 C, residual risk RR3.
- **H06: the allow-list holds against foreign hosts, but not against dot segments.** Six probes were refused, including `https:evil.example`, which chapter 08 of Module 02 showed passing. It fails here because every allowed entry on the auth host is under `/ui/`, so the host-less URL that Go's parser fills in does not match a prefix. A URL that starts with `https://auth.lab.sanskararora.in/ui/` and then climbs out with `../` is accepted, and the browser resolves it to a path outside `/ui/`. Control C2 puts the fix in the login UI.
- **H07 to H09: the base works.** Registration is off, logins accept the email case-insensitively, a 12-character password is refused with the policy's message, and a long random one is accepted after the breach check (which needs egress to `api.pwnedpasswords.com`, because `ignore_network_errors` is `false`).
- **H10 to H14 and H16: the KNOWN lines are the vectors this model sends elsewhere.** Twenty wrong passwords produced twenty `400` and no `429` (T2, the edge's job); half the unknown-identifier logins answered in under 50 ms while no wrong password for a known identifier did (T3); a forged `X-Forwarded-For` became the session's recorded address (T11); a stray POST with a cookie put that cookie's value into Kratos's log (T10); the Kratos admin API returned a password hash, and Hydra's admin API returned the ID-token signing key with its private parts (T8). Each line names the control that must hold outside Ory.
- **H15: admin paths are not served on the public ports,** but Kratos answers `/admin/...` on its public port with a `307` to the admin URL, which is why chapter 06 routes no `/admin` path at all.
- **H18 to H24: the OAuth side holds.** A Grafana-style client logs in through Hydra and Kratos with one password form; a public client without PKCE is refused; wildcard scopes are refused under `scope: exact`; the loopback IP matches with any port while `localhost` does not; refresh-token reuse revokes the whole family; the offboarding calls end the Kratos session and the CLI's tokens. H24's third result is new: a Kratos session alone does not give single sign-on into a Hydra client, because Kratos asks for the password again whenever Hydra's login request is not skippable. Single sign-on comes from Hydra's remembered login.
- **H25 and H26:** `audit.py` finds no HIGH issue in the five candidate clients (its two MEDIUM findings are `skip_consent` on Grafana and Airflow, which the harness sets as one option of chapter 05 D3; the INFO lines are shared-secret authentication and clients without an audience), and chapter 10's middleware tests pass.
- **H27 and H28 (MFA on):** a password-only session is refused with `session_aal2_required` once TOTP is enrolled, and the TOTP step lifts it to `aal2`. The same code then worked again in a second login: T33, residual risk RR9.
- **H29 and H32 (Keto on):** the model answers correctly, and the write API accepted a tuple with a relation the model does not declare (`201`), with no credentials asked. Only an unknown namespace is refused.
- **H31: device flow.** The user code is 8 letters; typed in lower case it is refused, so the device page must upper-case it (C16). Confirmation in a browser that already had Hydra's remembered login needed no password: T4, chapter 05 D4.
- **L01 to L04: the live gaps.** On 2026-12-03 no public hostname sends HSTS, all three answer plain HTTP with `200`, Airflow's session cookie has no `Secure` flag, and Grafana and Airflow report their versions without login. These are chapter 01's G1, G2, G3 and G9, still open, and the first two are go-live blockers.
- **By threat:** every vector has at least one check, and the summary confirms that no requirement, gap or vector of chapters 01 and 11 is without one. Sixteen vectors (T6, T7, T9, T13, T14, T21, T25, T27, T29 to T32, T34 and T36 to T38) can only be checked after deployment; [[12 - Capstone Test Plan]] lists those manual checks.

## How it looks in Ory

- **Kratos** owns A1 and A2 and most of the browser-side vectors. Its controls are configuration (`allowed_return_urls`, cookie domain, hashers, methods, hooks) plus things it does not do in open source (rate limits, idle timeouts, an audit log), which this model pushes to the edge and to chapter 13.
- **Hydra** owns A3 and A4. Its hardened base (PKCE enforced, exact scopes, no dynamic registration, private IP ranges refused) closes T18 and much of T20 by configuration; logout (T17) and key rotation (T24) need runbooks because Hydra v26.2.0 does not do them for you.
- **Keto** owns A7. Its controls are network isolation and testing, because it trusts every caller (T28).
- **Oathkeeper and Polis** appear only in variants (ch02 D1 B, ch01 D7 A), and each brings its own vectors (T30, T38).
- **All four** expose admin or write APIs without authentication. That single fact is why C3 is a blocker and RR1 is the largest residual risk.

## In the homelab

What this review means for the lab repository, read-only, as of 2026-12-03:

- Nothing of Ory is deployed yet, so every Ory-side vector is still theoretical; the edge and tool gaps (G1 to G7, G9) are real today, and four of them were confirmed live by the run above (L01 to L04).
- The order in which chapter 13 applies things matters for this model: the log filters (C5) and NetworkPolicies (C3) must exist before the first Kratos pod starts, because the first CSRF failure writes a session cookie, and the first pod is reachable from every namespace.
- The public path is the largest variable. Under ch02 D2 A, every vector at B5 (T6, T29, T30) is a LAN-only concern and the public tools depend entirely on their own OIDC configuration (M11); under ch02 D2 B, Envoy becomes the single choke point and its configuration is the review's most important artefact.
- The operator workstation (B13) holds the Cloudflare token in `passwords.json` and the system:masters kubeconfig; this model does not read either, and the controls (C20, a daily lower-privilege kubeconfig) are listed in [[12 - Threat Model - Privileged and Admin Users]].

## Security review checklist

- [ ] Every vector in part 4 has a control in part 6 that is either in place, or tied to a decision you have made.
- [ ] Every residual risk in part 8 has an "accept", "reduce" or "avoid" written next to it in the place D1 below decides.
- [ ] The go-live blockers table shows no "Open" state, and the harness run shows no FAIL in L01 to L03.
- [ ] `harness.py` runs green for the variant you chose (auth host, schema, MFA, Keto), and every MANUAL check of chapter 12 has a date.
- [ ] For your ch02 D1 choice, T29 or T30 has been tested on the deployed gateway (M21).
- [ ] For every tool that believes headers, a forged header from another pod was refused (M04).
- [ ] The offboarding runbook has been timed once (M12), and the time is written down.
- [ ] One restore drill and one key rotation with forced re-login have been done (N6, M13, M14).
- [ ] The disclosure decisions for the undisclosed findings in RR12 have been made.
- [ ] This model is re-run after every change to a decision listed in "The system under review" and after every Ory upgrade.

## When to redo this review

| Trigger | What to re-check |
|---|---|
| A decision from the system table changes (for example ch02 D3 B to C) | The vectors tagged with that decision; the harness for the new variant |
| An Ory upgrade | RR7, RR12 (fixed upstream?), the harness, the baseline in [[00 - How These Threat Models Work]] |
| A new tool, API or hostname | Part 3 (does it cross a boundary?), T5 cookie reach, T6 if it trusts headers |
| A new kind of user (a friend, a customer tenant) | Actors, T12, T36, and the B2B rows if ch01 D7 changes |
| An incident | The vectors it used, the detection signals that should have fired, the residual risk it turned out to be |

## Decisions for you

This chapter adds three decisions and does not choose any option of the earlier ones. The decisions that change the model most are, in order: chapter 02 D5 (admin isolation, RR1), ch02 D2 (the public path, T7 and RR5), ch02 D3 (cookie reach, T5 and RR3), ch01 D4 with ch03 D1 (passwords at all, T2, T3, T33), ch04 D5 with ch05 D4 (device flow, T4), and ch13 D4 and D5 (backups and post-restore, T25).

### D1. Where accepted residual risks are recorded

| Option | Pros | Cons |
|---|---|---|
| A. A "risk acceptance" section in the lab repository's `decision.md`, one entry per RR with date and reason | Next to the other decisions; your existing habit | Mixed with design decisions; easy to forget to revisit |
| B. A risk register page in the lab `runbooks/` with a review date per risk | Easy to review on a schedule; can link the harness result | One more document to keep current |
| C. One issue per residual risk in the lab repository, labelled and closed only when re-reviewed | Visible, dated, linkable from commits | Issue tracker becomes a dependency; private repository needed |

Related: ch13 D6 (where identity events live), the checklist above.

### D2. What the go-live gate is

| Option | Pros | Cons |
|---|---|---|
| A. Chapter 13's "before the first deploy" list only | Matches what is already written; fastest | Deploys with no rate limits, no UI headers and no tested offboarding |
| B. A plus this review's "before the first real user" candidates, with Ory deployed but unused until they are done | Ory can be tested in place; real users meet the full control set | Needs discipline: nobody may use it in between |
| C. B plus: the harness shows no FAIL for the chosen variant (including `--live`) and every MANUAL check of chapter 12 has a date | The gate is measurable | Slowest; some manual checks need a second person or device |

Related: ch01 D5 (which gaps are fixed before Ory), ch13's checklist.

### D3. What happens to the undisclosed upstream findings in this design

| Option | Pros | Cons |
|---|---|---|
| A. Report them privately to the maintainers before go-live; go live with the compensating controls | Responsible; fixes may arrive before you need them | Takes time; may still be unfixed at launch |
| B. Go live with compensating controls; report in parallel | No delay | The platform runs with known bugs whose only defence is configuration |
| C. Avoid the affected features (no Polis, no JWT-bearer, PKCE always enforced) and report at leisure | The bugs cannot reach you | Loses ch04 D4 B and ch01 D7 A as options |

Related: the "URGENT" disclosure items in your collected action items, ch04 D4, ch01 D7. The publishing hold on the book's undisclosed chapters is a separate decision already recorded there.

## Key takeaways

- A platform threat model is a composition: most of the serious vectors here (T8, T10, T1 with T23) are two individually known gaps meeting.
- One fact dominates: every Ory admin and write API is unauthenticated, so network isolation (C3) is a blocker, not a hardening step, and RR1 remains after it.
- Options change the model, not just the controls: cookie domain, public path, gateway, passwords and device flow each add or remove whole vectors.
- The edge carries controls Ory does not have in open source: HSTS, rate limits, client-IP and trace-header hygiene, security headers on the UI.
- Logout, offboarding and restore are where the platform's own state disagrees with reality; they need runbooks with written times, not configuration.
- A threat model is only as good as its checks: every vector here maps to an automated or manual check in [[12 - Capstone Test Plan]], and the lint keeps the model complete.
- Four of the gaps this model depends on are live today on the public hostnames; nothing else in this list should go live before they are closed.

## Common misconceptions

- **"NetworkPolicy secures the admin APIs."** It decides who can reach them. Anything that can reach them is a full administrator, which is why RR1 stays.
- **"Kratos logout logs you out."** It ends the Kratos session and, through it, the next Hydra login. Tool sessions, the Envoy OIDC cookie, refresh tokens and PATs all continue (T17).
- **"With MFA on, stolen sessions don't matter."** MFA protects the login. A session cookie from a log line or a backup is already past it (T10, T25).
- **"Option C of chapter 02 D3 only adds a public hostname."** It also sends the session cookie to every static page under the registrable domain (T5, H05).
- **"Threat-modelling the components separately is enough."** The Module 08 models are the building blocks; this chapter exists because their gaps meet in this platform.
- **"A restore puts things back as they were."** It puts back the database as it was, including revoked sessions and offboarded people (T25).

## Self-check questions

1. Why is T8 rated as total compromise even though Hydra's signing keys are encrypted at rest?
2. Which variant of ch02 D3 makes T5 include the static sites, and what does H05 print for it?
3. Why does the model say a Kratos session alone does not give single sign-on into Grafana, and which check shows it?
4. Which two controls must exist before the first Kratos pod starts, and why before rather than after?
5. Name three vectors whose only controls are at the edge.
6. Why is T17 a residual risk even with a complete offboarding runbook?
7. Which residual risk would choosing schema S2 reduce, and which would it increase?

> [!success]- Answers
> 1. The admin API decrypts them for the caller: `GET /admin/keys/hydra.openid.id-token` returns the private parts (H16), so anyone who reaches it can sign tokens offline that no verifier can tell from real ones.
> 2. Option C (cookie domain `sanskararora.in`). Run with `--auth-host c`, H05 reports RISK and lists `notes.sanskararora.in` and `sanskararora.in` among the hosts that receive the cookie; the configuration matrix in [[12 - Capstone Test Plan]] shows "yes" under "static sites get cookie" only for C.
> 3. Kratos sets `refresh=true` whenever Hydra's login request cannot be skipped, so a Kratos session without Hydra's remembered login still gets the password form. H24 prints this as its third result; single sign-on comes from Hydra remembering the login.
> 4. C5 (log protection) and C3 (NetworkPolicies): the first CSRF failure writes a session cookie into the logs (H13), and the first pod's admin port is reachable from every namespace until a policy exists.
> 5. Any three of T1 (HSTS and redirects), T2 and T33 (rate limits), T11 (header reset), T22 (UI security headers, set at the proxy).
> 6. Tool sessions and cached or JWT tokens end on their own schedule, and Hydra's logout tokens lack `exp`, so the runbook can only bound the time, not make it zero (RR4).
> 7. It removes the password vectors (RR2 for T2 and T3) and increases RR10, because GitHub becomes the only primary credential unless ch07 D7 adds a second way in.

## Exercises

1. Run `demos/10-capstone/12-test-plan/run.sh --auth-host c --by-threat` and compare the T5 line with the default run. Which status changes, and which residual risk does it correspond to?
2. Pick your preferred answers for ch02 D1, D2 and D3 and delete every vector row that no longer applies. Run `tmlint.py --matrix` on your copy: which boundaries lose all their vectors, and does that mean they are safe?
3. Add a vector for a tool you plan to build (for example a backup dashboard that trusts `X-Auth-User`). Give it a boundary, STRIDE letters, a control and a detection signal, and make `tmlint.py` pass.
4. Write the RR entries for your choices in the format D1 selects, with a review date.
5. Change chapter 06's base so that one hardening setting is missing (for example `scope: exact` to `wildcard`) in a scratch copy, point the harness at it, and confirm H02 fails before anything else runs.

## What changed in your mental model?

Before this chapter, security was a property of each component: Kratos hashes well, Hydra enforces PKCE, Keto checks relations. After it, security is a property of how the platform is assembled and operated: which host gets which cookie, which pod can reach which port, what a log line or a backup contains, and what a restore undoes. The open decisions are not configuration details; each one moves vectors in or out of the model.

## Can you explain this to a teammate?

"We drew every boundary the identity platform has, from the browser to the backups, and listed thirty-eight ways across them. Most are closed by configuration we already have. A handful only close at the edge, like HSTS and rate limits, because open-source Ory doesn't do them. The big one is that every Ory admin API has no login, so network policy has to be in place before the first pod runs, and even then anything allowed to call it is a full admin. Each open design decision changes which of the thirty-eight apply, and the test harness has a check for every one of them."

## Red-team this design

You are M3, code running in a compromised Grafana plugin in namespace `monitoring`, after the platform went live with ch02 D1 B (Oathkeeper), D3 B and the default chapter 06 manifests. What do you try first, and what stops you?

> [!success]- Discussion
> - **Admin APIs first (T8).** From `monitoring`, try `kratos-admin.identity:4434`, `hydra-admin.identity:4445` and Keto's write port. C3's NetworkPolicy should refuse all three; if it was never applied, or if `monitoring` was added as a "named caller" for metrics scraping (ch06 D4), you export every password hash and Hydra's private keys. This is why the metrics decision and the admin isolation decision interact.
> - **Header forgery (T6).** Send requests with `X-Auth-User: you` straight to Airflow's or your own API's Service. If they trust headers and C32's NetworkPolicy does not limit them to the gateway, you are the admin.
> - **The cookie (T5).** Grafana is under `lab.sanskararora.in`, so the browser sends it the Kratos session cookie on every request; your plugin can read it from requests to its own endpoints and replay it at Oathkeeper for every other `*.lab` tool. Only ch02 D3 A prevents this, at the cost of forward-auth.
> - **Logs (T10).** Query VictoriaLogs for `received_cookies`; without C5, live session cookies are there.
> - **Persistence.** With admin access, add a key to an existing confidential client or create a JWT-bearer trust with `allow_any_subject`; detection depends on the `audit.py` run and the admin-call alerting (C27), which only exist if you built them.

## Common interview and system-design question

*"Threat-model the identity platform you would build for a small team: login, SSO into a few tools, an API with a CLI, and some automation."* A strong answer starts by drawing the boundaries (browser to edge, edge to tools, tools to the IdP, anything to the IdP's admin plane, IdP to its database, CI and CLIs to the token endpoint, the platform to its logs and backups) and the assets on each side. It then walks the vectors by boundary rather than by component, ties each to a control and a signal, and is explicit about residual risks: unauthenticated admin planes behind network policy, revocation delays at relying parties, the edge as the only rate limiter, and what restores and key rotations undo. Strong candidates show how design choices (cookie scope, gateway versus app-native OIDC, device flow, passwords at all) add or remove whole classes of vectors, and that every line in the model maps to a test.

## What to build next

Run the harness for the variant you intend to deploy, then read [[12 - Capstone Test Plan]] for the full map of requirements, gaps and vectors to checks and the manual post-deploy list. After deployment, [[13 - Operating Identity in the Homelab]] turns the runbook controls (C13, C20, C21, C27) into procedures.

**Next:** [[12 - Capstone Test Plan]]
