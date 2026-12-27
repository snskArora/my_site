# SSO / IAM architecture for the homelab (Ory open source)

Status on 2026-12-27: **design, nothing deployed yet**. Decisions are logged in `lab/decision.md`, research and implementation notes in `lab/pad.md`. Items marked **(to verify)** are checked during the build step named beside them, and this file is updated when they are.

Companion guides in the lab repo:

- `lab/runbooks/sso-connect-an-app.md`: how to put an app or tool behind this SSO.
- `lab/runbooks/sso-users-and-roles.md`: onboarding, groups, role mapping, offboarding.

## 1. What this gives you

- One place where a person proves who they are: `auth.sanskararora.in`.
- Two ways to prove it, both followed by a TOTP code: "Sign in with GitHub", or username + password.
- Nobody can sign themselves up. Every person is created by you.
- Each app trusts that one place instead of keeping its own passwords.
- One list of groups per person decides what they may open, and inside some tools, what they may see.
- Later: a logged-in person can "act as" a named service principal to reach tools such as Postgres for a short time.

## 2. The ideas, from first principles

| Term | Meaning here |
|---|---|
| Identity provider (IdP) | The service that knows who people are and checks their credentials. Here: Ory Kratos. |
| OAuth2 / OpenID Connect (OIDC) | The standard conversation by which an app asks the IdP "who is this browser?" and gets back a signed answer. Here: Ory Hydra speaks it. |
| Client | An app registered with Hydra (Grafana, Airflow, the gateway for metrics). Each has an id, a secret and an exact list of allowed return addresses. |
| Authorization code flow | The app sends the browser to Hydra, Hydra sends it back with a one-time code, the app swaps the code for tokens over a back channel. The browser never sees the client secret. PKCE adds a per-login proof so a stolen code is useless. |
| ID token | A signed JSON document (JWT) saying who logged in: `sub` (stable user id), `email`, `groups`. Anyone can verify it with Hydra's public keys. |
| Access token | What a client presents to an API. Here it lives 5 minutes. |
| Refresh token | Lets a client get new tokens without the person logging in again. Each refresh is a point where we can say no. |
| Login vs consent | Login answers "who are you". Consent answers "may this client learn that". Hydra does neither itself; it hands both to other services. |
| AAL | Authenticator assurance level. `aal1` = one factor (password or GitHub). `aal2` = that plus TOTP. We require `aal2` everywhere. |
| Session | The cookie on `auth.sanskararora.in` saying "this browser already logged in". Apps keep their own, shorter-lived sessions on top. |
| Authentication vs authorization | Authentication: who you are (Kratos). Authorization: what you may do (groups, checked at the gateway and in each app). |

Why two Ory services: Kratos is the user database and the login screens' engine. Hydra is the token issuer. Hydra has no users; when an app starts a login, Hydra asks Kratos "log this browser in and tell me who it is". Splitting them means the part that issues tokens never touches passwords.

## 3. Components

| Component | Role | Version | Reachable from |
|---|---|---|---|
| Ory Kratos | Identities, password, GitHub sign-in, TOTP, sessions | v26.2.0 | Public API through the public Gateway. Admin API: in-cluster only, never routed |
| Ory Hydra | OAuth2 / OIDC server, token signing keys | v26.2.0 | Public API through the public Gateway. Admin API: in-cluster only, never routed |
| hydra-maester | Turns `OAuth2Client` objects in git into Hydra clients + Secrets | v0.0.42 | Nothing; limited to the namespaces that need clients |
| Login UI | Login, TOTP, settings and error pages | Reference image `oryd/kratos-selfservice-ui-node:v26.2.0` first, our own in step 6 | Public |
| `sso-ui` (ours, Go) | Consent decision, consent screen, refresh check, then all the UI pages, with the lab links in header/footer | new, in the `tools` repo | Public for pages; its hook endpoints in-cluster only |
| Envoy Gateway, public Gateway | Entry for everything coming through the Cloudflare tunnel. Runs the OIDC login for apps without their own, checks groups, rate limits | 1.9.1 | Only the `cloudflared` pods |
| Envoy Gateway, LAN Gateway (exists) | `*.lab.sanskararora.in` at 10.10.10.1. Break-glass logins, redirects, Jellyfin until v2 | 1.9.1 | LAN |
| vmauth | Sits behind the public Gateway, in front of VictoriaMetrics and VictoriaLogs. Verifies the forwarded ID token again, allows read endpoints only, and holds the per-group forced filters | OSS | In-cluster only |
| CloudNativePG cluster `pg` | Databases `kratos` and `hydra`, one role each | existing | In-cluster only |
| cloudflared | The tunnel. No inbound port is open on your router | existing | Outbound only |
| Ory Oathkeeper | v2: decision API for apps that need cookie-session checks (Jellyfin phase) | v26.2.0 | In-cluster only |
| Ory Keto + act-as broker (ours) | Workload IAM phase: who may act as which service principal | v26.2.0 + new | See section 12 |

Charts: `ory/k8s` 0.65.0 from `https://k8s.ory.com/helm/charts`, images from `docker.io/oryd/*` pinned by digest. On record: Ory says community builds can lag on fixes without a paid licence.

Proposed namespace for Kratos, Hydra, maester and `sso-ui`: `ory` (settled in step 2).

## 4. Network picture

```mermaid
flowchart LR
  U[Browser anywhere] -->|HTTPS| CF[Cloudflare edge]
  CF -->|tunnel, outbound from the cluster| CFD[cloudflared pods]
  CFD -->|HTTPS :443, SNI checked| PG[Public Gateway - Envoy]

  subgraph cluster[MicroK8s on msi]
    CFD
    PG
    PG -->|auth.| KP[Kratos public]
    PG -->|auth. /oauth2, /.well-known, /userinfo| HP[Hydra public]
    PG -->|auth. UI pages| UI[Login UI / sso-ui]
    PG -->|metrics. logs.| VMA[vmauth]
    VMA --> VM[VictoriaMetrics]
    VMA --> VL[VictoriaLogs]
    PG -->|grafana.| GF[Grafana]
    PG -->|airflow.| AF[Airflow API server]
    UI -->|admin APIs| KA[Kratos admin]
    UI -->|admin APIs| HA[Hydra admin]
    KP --- DB[(Postgres pg: kratos, hydra)]
    HP --- DB
    LG[LAN Gateway - Envoy 10.10.10.1] -->|break-glass paths| GF
    LG -->|break-glass paths| AF
  end

  L[Device on the LAN] --> LG
  GH[github.com] <-->|OAuth, server to server| KP
```

Key points:

- The tunnel is the only way in from the internet. Today its routes go straight to the Grafana and Airflow Services and skip Envoy. Step 1 moves them through the public Gateway, so that every public request passes one place that can enforce rules.
- The tunnel talks HTTPS to Envoy with the real hostname, using a `*.sanskararora.in` certificate from the existing Let's Encrypt issuer. Plain HTTP would make Envoy build `http://` callback addresses and break login.
- The public Gateway is separate from the LAN one so that only the tunnel can reach it. That is what lets Envoy trust the `CF-Connecting-IP` header for per-visitor rate limits; a LAN device cannot forge it.
- Cloudflare terminates the visitor's TLS at its edge and re-encrypts into the tunnel. That is inherent in using the tunnel: Cloudflare can technically see everything that passes, passwords and TOTP codes included, as it already can for Grafana and Airflow today. TOTP and short tokens limit what a leaked password is worth; removing Cloudflare from the path would mean opening a port at home instead.
- Admin APIs of Kratos and Hydra have no route on any Gateway. NetworkPolicies allow them only from `sso-ui`, hydra-maester and the user script's job. Anyone who can call an admin API owns the whole system.

### Hostnames

| Name | Serves | Protection |
|---|---|---|
| `auth.sanskararora.in` | Kratos public, Hydra public, UI pages | Public by nature; rate limited; the credentials are the protection |
| `metrics.sanskararora.in` | vmui + read-only query API through vmauth | Envoy OIDC login + token and group check, then vmauth; `metrics.lab` stays on the LAN without login as the offline way in |
| `logs.sanskararora.in` | VictoriaLogs UI + query API through vmauth | Same; `logs.lab` stays on the LAN without login |
| `grafana.sanskararora.in` | Grafana | Grafana's own OIDC login against Hydra |
| `airflow.sanskararora.in` | Airflow | Airflow's own OIDC login against Hydra; `/auth/token` blocked on this name |
| `*.lab.sanskararora.in` (LAN) | The same four names redirect to the public ones; break-glass login paths stay here | LAN only |
| `metrics.sunny` | Removed | Plain HTTP cannot carry a secure login cookie |

Cost accepted on 2026-12-17: from home, these four apps go out through Cloudflare and are down when the internet is. Break-glass covers Grafana and Airflow.

## 5. Flows

### 5.1 Logging in (any app)

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as App or Envoy (the client)
  participant H as Hydra
  participant K as Kratos + login UI
  participant C as sso-ui (consent)
  B->>A: open app, no session
  A->>B: redirect to Hydra /oauth2/auth (client id, PKCE, state)
  B->>H: authorization request
  H->>B: redirect to login UI with a login challenge
  B->>K: GitHub button, or username + password
  K->>B: TOTP prompt
  B->>K: TOTP code
  K->>H: accept login (admin API): subject = identity id
  H->>B: redirect to consent
  B->>C: consent challenge
  C->>K: read identity + session (admin API)
  Note over C: reject unless active, aal2 with TOTP,<br/>and in a group allowed for this client
  C->>H: accept consent with claims email, groups
  H->>B: redirect back to the app with a one-time code
  B->>A: code
  A->>H: code + client secret + PKCE verifier (back channel)
  H->>A: ID token, access token, refresh token
  A->>B: app session
```

"Sign in with GitHub" inside this: Kratos sends the browser to github.com, GitHub sends it back with a code, Kratos swaps it server to server and learns the **numeric GitHub user id**. It looks for an identity that you pre-linked to that id. If none exists, login fails and nothing is created. A GitHub username or email is never the match key, because both can change hands.

### 5.2 Why the consent service is ours

Kratos only demands TOTP from people who already enrolled it; a person with no TOTP passes at `aal1`. There is also a path (existing `aal1` session + Hydra remembering the login) that completes without a fresh check. Kratos has no setting that closes either. Hydra calls the consent endpoint on **every** authorization, even for clients that skip the consent screen, so that is the one gate every login passes. `sso-ui` therefore:

1. Refuses unless the session is `aal2` with TOTP. A person without TOTP gets a page that sends them to settings to enrol, and gets nothing until they have. The tie to the Kratos session is the browser's own session cookie: the consent page is on the same hostname as Kratos, so `sso-ui` passes that cookie to Kratos (`/sessions/whoami`), and requires a live session that belongs to the same account Hydra is asking about. No session sends the person to log in; a session that skipped an enrolled second factor sends them to enter it.
2. Refuses if the identity is inactive.
3. Refuses unless the person is in a group the client allows. Each client lists them in its own Hydra metadata (`allowed_groups`); a client with no list admits nobody.
4. Reads `groups` from the identity's admin-only metadata and puts `groups` into the tokens, plus `email` and `preferred_username` / `name` when the client asked for the `email` / `profile` scopes.
5. Auto-accepts for our own clients (no "do you allow Grafana" click). A real consent screen for a future third-party client is not built yet.
6. Answers Hydra's refresh hook (5.4).

### 5.3 The two ways an app is protected

**Pattern A, the gateway wall** (metrics, logs; any app with no login of its own). Envoy is the OIDC client. It keeps the tokens in encrypted cookies on that app's hostname, verifies the ID token's signature on every request, and allows the request only if `groups` contains an allowed group. The app never sees an unauthenticated request. For metrics and logs, Envoy forwards the ID token to vmauth, which verifies it again and rewrites the query so a group only sees its own data.

**Pattern B, native OIDC** (Grafana, Airflow). The app is the OIDC client, verifies the ID token itself, and maps `groups` to its own roles. Envoy only routes and rate limits.

Why not the wall in front of everything: an app with its own users (Grafana, Airflow) needs to know who you are inside the app, and a wall plus a second native login is two logins.

### 5.4 Staying logged in, and being removed

| Layer | Lifetime | What ends it |
|---|---|---|
| Access / ID token | 5 minutes | Expiry |
| Refresh | Every 5 minutes, silently | The refresh hook in `sso-ui` denies when the person is inactive or their groups no longer allow that client; it also re-issues `groups`, so a group change takes effect within 5 minutes on gateway-wall apps |
| Sign-out reaching gateway-wall apps | Within 5 minutes | Each token is tied to the Kratos session it was issued under (`sso_session`, kept server-side). The refresh hook asks Kratos whether that session is still alive; signed out, expired or ended by the admin means no new token |
| Kratos session on `auth.` | 24 hours | Expiry, logout, admin revocation |
| Grafana / Airflow session | The app's own setting; to be set short | Expiry; deleting the user in the app for immediate effect |

Envoy has no server-side session to kill. Removing someone means: mark the identity inactive, revoke their Kratos sessions, revoke their Hydra consent/refresh tokens. The worst case after that is one access-token lifetime, 5 minutes.

### 5.5 Logout

Logging out of one app ends that app's session. "Log out everywhere" is `https://auth.sanskararora.in/logout` (`sso-ui`): it ends this browser's Kratos session, then has Hydra end its own session and notify apps. A sign-out an app starts with the person's ID token goes straight through; a bare link shows a confirmation button first, so another site cannot sign people out. gateway-wall apps follow at the next refresh. Front/back-channel logout towards Grafana and Airflow is **(to verify in step 5)**.

### 5.6 Break-glass

If Kratos, Hydra, Postgres or the tunnel is down, SSO logins fail. Grafana and Airflow keep one local admin each (existing secrets `grafana-admin` and the Airflow admin from script 12), usable only through the LAN Gateway: Grafana at `/login?disableAutoLogin=true`, Airflow through its password login. On the public names those paths are blocked at Envoy. Each break-glass admin's email must differ from every SSO email, or Grafana would merge the accounts.

## 6. Identity model

| Field | Who can change it | Use |
|---|---|---|
| `id` (UUID) | nobody | The `sub` claim. Apps key their users on this, never on email |
| traits: username (the login name), email, name | admin only (the self-service profile form switched off) | Email is what Grafana and Airflow display; if users could edit it they could claim someone else's |
| credentials: password | the person | Checked against the breached-password list; the check fails closed |
| credentials: GitHub link | you, at creation (numeric GitHub id); or the person, on the settings page while logged in | Sign in with GitHub |
| credentials: TOTP | the person enrols; you can delete it when a phone is lost | Second factor. It cannot be pre-seeded |
| `metadata_public.groups` | admin API only | The `groups` claim. Opaque names, about 20 or fewer (they travel in a cookie) |
| state: active / inactive | you | Off switch |

Token claims issued: `sub`, `email`, `groups`, plus the standard ones (`iss`, `aud`, `exp`, `iat`). Whether Hydra also emits `amr` (how the person authenticated) is **(to verify in step 3)**; nothing depends on it because the consent gate already enforced TOTP.

## 7. Authorization: where each "may they?" is answered

| Layer | Question | Mechanism |
|---|---|---|
| Consent gate (`sso-ui`) | May this person use this client at all? | `allowed_groups` in each client's Hydra metadata (in git, on its `OAuth2Client`) |
| Envoy `authorization` | May this request pass (group, path, method)? | SecurityPolicy on the route, default deny |
| vmauth | Which series / log streams may this group read? | Per-group forced `extra_label` / `extra_filters` / `extra_stream_filters`, read endpoints only |
| Grafana | Which org and role? | `org_mapping` + role mapping on `groups`. One org per audience, because in OSS everyone in an org can query all its data sources |
| Airflow | Which role, which DAGs? | `AUTH_ROLES_MAPPING` on `groups`; per-DAG `access_control`; custom roles created by an init job |
| Keto (workload IAM phase) | May this person act as that service principal? | Relation tuples, asked by our broker |

Starting groups: `admins`, `grafana`, `airflow`, `metrics`, `logs`. Adding a group is a config change in the places above; see the users-and-roles guide.

## 8. Data, secrets and keys

| Thing | Where | Notes |
|---|---|---|
| Kratos data | database `kratos` on `pg`, role `kratos` | Password hashes (Argon2/bcrypt), TOTP secrets and GitHub tokens encrypted at rest (cipher set explicitly; the default is none) |
| Hydra data | database `hydra` on `pg`, role `hydra` | Clients, consent records, refresh tokens (hashed), signing keys (encrypted with the system secret) |
| Kratos secrets | Secret in the cluster, values in `passwords.json` under `.ory` | cookie, cipher, default |
| Hydra secrets | same | system, cookie. Losing the system secret loses the signing keys |
| GitHub client id + secret | same | From the GitHub app you create |
| Client secrets (Grafana, Airflow, Envoy) | generated in-cluster by hydra-maester, one Secret per client | Not in `passwords.json` because nothing outside the cluster needs them |
| Envoy cookie key | Secret `envoy-oidc-hmac` | Envoy Gateway never rotates it; rotation is a manual, logs-everyone-out step |

`scripts/16-ory-secrets.sh` owns exactly the `.ory` section, following `scripts/07-postgres-secrets.sh`: generates values once, never prints them, never takes them on a command line. The two database passwords stay in `.postgres` (script 07); script 16 only reads them. `scripts/17-sso-users.sh` manages people.

Backups: the two databases ride the existing Postgres backup story. Restoring `hydra` without its system secret is useless, so the secret and the database are a pair.

## 9. Hardening that is always on

- Registration off; unknown GitHub accounts create nothing.
- TOTP enforced at the consent gate for every login, every client.
- Per-visitor rate limits at Envoy on the login, TOTP and token paths (Kratos and Hydra have none of their own, and no lockout).
- 5-minute access and ID tokens.
- Breached-password check that fails closed.
- Exact redirect addresses per client, PKCE, `SameSite` set explicitly on Hydra's cookies.
- Admin APIs unreachable from outside the namespace allowlist.
- vmauth allows read endpoints only (today the vmui route exposes delete, import and admin endpoints).
- Images pinned by digest; the `sso-ui` image signed and verified.
- Clients declared in git; hydra-maester limited to the namespaces that need it.
- No login cookie on the apex domain: the public sites on `sanskararora.in` never receive SSO cookies.

Known limits, accepted or pending: no audit log in MicroK8s yet; one node, so the IdP is a single point of failure for logins; Envoy's cookie session cannot be revoked server-side (bounded at 5 minutes); community builds may lag on fixes.

## 10. When something is down

| Down | Effect | Way through |
|---|---|---|
| Kratos, Hydra or `sso-ui` | No new logins; gateway-wall apps stop within 5 minutes; Grafana/Airflow sessions last until they expire | Break-glass on the LAN |
| Postgres `pg` | Same as above, plus Grafana and Airflow themselves | Fix Postgres first |
| Tunnel or internet | Nothing public works, also from home | Break-glass on the LAN |
| GitHub | GitHub sign-in fails | Username + password |
| msi | Everything | One node; accepted until the next machine arrives |

## 11. Build order (v1)

1. **Public Gateway**: `*.sanskararora.in` certificate, tunnel routes for Grafana and Airflow moved through Envoy. No login change. Brief interruption of the two public names, any time is fine.
2. **Ory core**: Kratos, Hydra, reference UI on `auth.sanskararora.in`; databases; script 16; the user script; hand-written HTTPRoutes and NetworkPolicies.
3. **Consent service** (`sso-ui`, first cut): TOTP gate, groups in the token, refresh hook. Nothing goes public behind SSO before this exists.
4. **Metrics and logs** (the proof of concept): Envoy OIDC + vmauth on `metrics.` and `logs.`; hydra-maester in single-namespace mode; NetworkPolicies on both stores; `.lab` names stay on the LAN without login (the way in when the internet is down); `metrics.sunny` removed.
5. **Grafana, then Airflow**: native OIDC, break-glass on the LAN only.
6. **Our own UI**: `sso-ui` takes over the login, TOTP, settings and error pages from the reference image, styled like the sites, with the shared link header/footer. Needs a small change in `my_site` to list the new links.

Each step ends with a runbook in `pad.md`; you run, commit and push.

Later:

- **v2**: Oathkeeper, and Jellyfin behind the wall. Jellyfin has no native OIDC and its SSO plugin was archived in 2026; a wall breaks TV and mobile apps, so this needs its own decision round.
- **Workload IAM**: section 12.

## 12. Workload IAM (decided 2026-12-27: our own broker + Keto)

Goal: a person logged in through Ory can act as a named service principal for a short time, and that principal is what holds access to a tool up to a set level.

```mermaid
sequenceDiagram
  participant P as Person (CLI or browser)
  participant H as Hydra
  participant Br as Broker (ours, Go)
  participant Ke as Keto
  participant T as Target (Kubernetes API, Postgres)
  P->>H: log in (device flow for a CLI), get an access token
  P->>Br: "act as sp:pg-readonly" + token
  Br->>H: verify token, require a recent aal2 login
  Br->>Ke: check ServicePrincipal:pg-readonly#actAs@user:<sub>
  Ke->>Br: allowed
  Br->>T: mint a short-lived credential for that principal
  Br->>P: credential, expiry
  Note over Br: every mint is written to the logs:<br/>who, as what, for how long
```

Design rules for it:

- A service principal is an entry in git: a name, the Kubernetes service account or Postgres role it maps to, and a maximum lifetime.
- "Who may act as what" is Keto relation tuples, also declared in git, so one place answers that question. Groups can be subjects, so `group:admins` can be granted a principal.
- Kubernetes: the broker asks the API server for a token for one named service account (`create` on `serviceaccounts/token`, restricted by `resourceNames`). The broker's own RBAC lists exactly the accounts it may mint for and nothing else.
- Postgres: the broker creates a role that expires (`VALID UNTIL`), is a member of the principal's role, and is dropped afterwards. People never hold a standing database password.
- Hydra's open-source build has no token exchange, which is why the broker exists.
- The broker is the most privileged code written here. It gets the smallest possible surface, its own namespace and NetworkPolicy, signed images, and it needs the cluster audit log switched on so that mint-time records can be matched with what the credential then did.

The detailed design (API, CLI, audit policy, how Kubernetes learns to trust Hydra for `kubectl`) is its own question round when that phase starts.

## 13. Where things live

| Repo | Holds |
|---|---|
| `lab` | All manifests (Flux), scripts 16+, the Cloudflare tunnel routes (Pulumi), the two guides in `runbooks/`, `decision.md`, `pad.md` |
| `tools`, folder `sso-ui` | The Go service: consent, refresh hook, UI pages. Later a sibling folder for the broker |
| `my_site` | Source of the look (`global.css`, header/footer) and the link list that gains the new names |

## 14. Still to verify (and when)

| Item | Step |
|---|---|
| Per-listener ClientTrafficPolicy does not leak across listeners sharing 443 | 1 |
| Env-var name for injecting the GitHub client secret into Kratos; chart behaviour with the mail courier off; ory/k8s issue #844 (Hydra connection resets) | 2 |
| How the consent request is tied to the Kratos session and its AAL; `amr` in the ID token | 3 |
| Envoy cookie encryption mode and the CVE-2026-47775 flags; `https` token endpoint with an in-cluster backend; bridging hydra-maester's Secret keys to what Envoy expects; vmui working through vmauth | 4 |
| Grafana behaviour on an email collision; Airflow `/auth/token` at runtime; logout propagation | 5 |
| Jellyfin clients behind a wall; Cloudflare's current terms on video | v2 |
