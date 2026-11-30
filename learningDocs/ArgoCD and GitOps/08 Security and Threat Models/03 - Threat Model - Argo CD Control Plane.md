#argocd #security #threat-model #rbac #secrets

# Threat model: the Argo CD control plane

> [!abstract] What you will learn
> - What is worth protecting in an Argo CD installation: the controller's power over every destination cluster, the credentials in the Argo CD namespace, the JWT signing key, the configuration that encodes who may do what, and the caches the controller trusts.
> - Where the trust boundaries of the control plane are: the public API server, the unauthenticated webhook endpoint, the identity provider, Kubernetes RBAC on the Argo CD namespace, the pod network, Redis, the destination clusters, and the browser that renders tenant-controlled data in the Argo CD origin.
> - Fifteen attack vectors, from password guessing and long-lived tokens to admin-equivalent RBAC grants, direct Kubernetes access to the Argo CD namespace, Redis cache poisoning, unauthenticated crashes, stored cross-site scripting and secret leaks through diffs.
> - Which published Argo CD advisories each vector rests on, so every threat is anchored in something that actually happened, and which of them are fixed at v3.6.3.
> - The controls for each vector, on which side of which boundary they run, and how to check them on a real installation.
> - The detection signals Argo CD and Kubernetes actually emit, verified against the source, and the residual risks no setting removes.

This model covers the Argo CD control plane as a whole: the API server, the application controller, Redis, Dex and the Kubernetes objects in the Argo CD namespace that configure them. It is the model to start with, because every other model in this module ends at one of its boundaries. The method, the ID scheme and the rating scale are explained in [[00 - How These Argo Threat Models Work]]; the hardening settings themselves, with their defaults, are in [[01 - Argo CD Security Model and Hardening]]. This chapter does not repeat how each component works. It links the chapter that does.

## The system under review

Ravi runs Argo CD v3.6.3 from the stock `install.yaml` in the `argocd` namespace of the `in-cluster` cluster, and manages two further clusters, `staging` and `prod`, through cluster Secrets. The UI and API are published at `argocd.example.com` through an ingress, and people sign in through SSO with Dex in front of the company identity provider. Asha's team deploys from `git.example.com` through its own AppProject. A CI pipeline holds a project role token. The components, their ports and their Kubernetes privileges are as in [[01 - Argo CD Architecture Overview]]:

- **API server** (`argocd-server`): the only component meant for people and external systems. It authenticates users, enforces Argo CD RBAC, reads and writes Applications, AppProjects and the credential Secrets in its namespace, receives Git webhooks, proxies Dex, and reaches destination clusters for interactive features ([[03 - The API Server]]).
- **Application controller**: reconciles Applications and executes syncs with the cluster credentials. In its own cluster it holds a ClusterRole with `*` on every resource ([[05 - The Application Controller]]).
- **Redis**: the cache shared by the API server, controller and repo server ([[07 - Redis and the Caching Layers]]).
- **Dex** (optional): the OIDC broker in front of the upstream identity provider ([[04 - SSO in Argo CD]]).
- **Repo server**: renders manifests; it appears here only as a boundary, because [[04 - Threat Model - Repo Server and Manifest Generation]] covers it.

**In scope:** authentication and sessions, Argo CD RBAC as configured, the Argo CD namespace and who can reach it through Kubernetes, the pod network around the Argo CD pods, Redis, the webhook endpoint, the UI as a browser application, interactive cluster access through the API server, and the controller's credentials as the blast radius of everything else. **Out of scope, with the model that covers it:** manifest generation, plugins and the repo server's own attack surface ([[04 - Threat Model - Repo Server and Manifest Generation]]); one tenant attacking another inside a shared instance ([[05 - Threat Model - Multi-Tenant Argo CD]]); ApplicationSets and SCM generators ([[06 - Threat Model - ApplicationSets with SCM Generators]]); compromised Git content, signatures and images ([[02 - Supply Chain and Source Integrity]]); the Argo CD Agent's split control plane ([[07 - The Argo CD Agent]]); the commit server of the Source Hydrator (Beta), which holds write credentials for Git and is described in [[08 - The Commit Server]].

**Assumptions.** The default install of [[00 - How These Argo Threat Models Work]]: Argo CD v3.6.3 from `install.yaml` with SSO configured and its other defaults, local `admin` still enabled with its generated password, anonymous access off, the web terminal off (`exec.enabled` unset), proxy extensions off, a single Redis with the generated password and no TLS, the shipped NetworkPolicies applied. The cluster's network plugin may or may not enforce NetworkPolicy; the model says where that matters.

The data flow diagram. Flows F1 to F12; boundaries B1 to B8 are listed under "Trust boundaries".

```mermaid
flowchart LR
    subgraph EXT["Zone: outside the cluster (untrusted)"]
        U(["Browsers, CLI, CI"])
        GP(["Git and registry webhooks"])
        IDP(["Identity provider"])
    end
    subgraph NS["Zone: argocd namespace"]
        S["argocd-server"]
        C["application-controller"]
        R[("argocd-redis")]
        D["argocd-dex-server"]
        RS["argocd-repo-server"]
        K[("Secrets, ConfigMaps, Applications, AppProjects")]
    end
    subgraph POD["Zone: other workloads in the cluster"]
        W(["Any pod in another namespace"])
    end
    subgraph OPS["Zone: Kubernetes API users"]
        KU(["Anyone with kubectl rights in argocd"])
    end
    subgraph DEST["Zone: destination clusters"]
        DC[("in-cluster, staging, prod")]
    end
    U -->|"F1 HTTPS, gRPC: login, API calls, UI"| S
    GP -->|"F2 POST /api/webhook"| S
    S -->|"F3 OIDC redirect, Dex proxy, token verification"| D
    D -.->|"F3 upstream login"| IDP
    S -->|"F4 read and write objects and credential Secrets"| K
    C -->|"F5 watch Applications, read cluster Secrets, write status"| K
    C -->|"F6 watch, apply, delete with cluster credentials"| DC
    S -->|"F7 live view, patch, delete, logs, exec, server-side diff"| DC
    S -->|"F8 cache reads and writes"| R
    C -->|"F8 cache reads and writes"| R
    RS -->|"F8 manifest cache"| R
    S -->|"F9 manifests for the UI"| RS
    C -->|"F9 GenerateManifest"| RS
    KU -->|"F10 kubectl get, apply, exec"| K
    W -.->|"F11 TCP to Redis, metrics, repo server"| R
    S -->|"F12 UI renders app fields, annotations, chart metadata"| U
```

Two facts shape the whole model. First, the API server and the controller never call each other: they meet in the Kubernetes objects of the `argocd` namespace and in Redis ([[01 - Argo CD Architecture Overview]]). Whoever can write those two places can steer the controller without touching the API server. Second, the controller acts with the cluster credentials, so every path that changes what the controller applies ends with the controller's identity on a destination cluster.

## Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | The controller's power over destination clusters: its `*` ClusterRole in `in-cluster` and the identity in each cluster Secret | Whatever reaches a sync acts with it; it is usually cluster-admin |
| A2 | Cluster credential Secrets (`argocd.argoproj.io/secret-type: cluster`) | Bearer tokens, client keys, exec-plugin configuration for every managed cluster ([[01 - Cluster Management and Credentials]]) |
| A3 | Repository credentials (`repository`, `repo-creds`, `repository-write`, `repo-write-creds` Secrets) | Read access to source code; write access for the Source Hydrator; control over where Argo CD fetches from |
| A4 | `argocd-secret`: `server.secretkey`, local password hashes, issued token lists, webhook secrets, SSO client secret | `server.secretkey` signs every Argo CD-issued token with HS256; holding it means minting any local session or token |
| A5 | Authorization configuration: `argocd-rbac-cm`, `argocd-cm` (accounts, anonymous access, OIDC), AppProjects | Encodes who may do what; whoever writes it decides |
| A6 | Applications, including their `operation` field | The desired state and the instruction to sync; writing them steers the controller |
| A7 | Sessions and tokens in use: the `argocd.token` cookie, account API tokens, project role tokens, SSO ID tokens | Bearer credentials for the API |
| A8 | Redis contents: manifest cache (`mfst|…`), resource trees, the token revocation list | The controller applies cached manifests; the UI shows cached trees |
| A9 | Availability of the API server and of reconciliation | Deployments, rollbacks and drift correction stop when it is down |
| A10 | Audit records: Kubernetes events, API server logs, Kubernetes audit logs | Needed to tell who did what, and to answer an incident |

## Actors

| ID | Actor | Position and capability |
|---|---|---|
| - | Asha, application developer | SSO user with sync rights on her team's project |
| - | Ravi, platform administrator | `role:admin` in Argo CD and cluster-admin in Kubernetes |
| - | CI pipeline | Holds a project role token for Asha's project |
| M1 | Mallory on the internet | Can reach `argocd.example.com` and `/api/webhook`; has no account |
| M2 | Mallory as an authenticated low-privilege user | A real SSO or local account with some read or project rights; can craft any API call |
| M3 | Mallory with a pod in the cluster | Runs a workload in some other namespace; can open TCP connections inside the cluster network |
| M4 | Mallory with Kubernetes rights in the `argocd` namespace | For example `get` on Secrets, write on ConfigMaps or AppProjects, `pods/exec`, or `create` on pods, through a role binding meant for something else |
| M5 | Mallory controlling identity data | A compromised IdP account, the ability to create or join a group the IdP asserts, or an admin of the IdP |
| M6 | Mallory who can write content Argo CD renders | Push access to a source repository, a Helm chart repository the project allows, or Application write access, so that her text appears in someone else's UI |

## Trust boundaries

| ID | Boundary | Flows that cross it | What the receiving side must not assume |
|---|---|---|---|
| B1 | Clients to the API server | F1 | That a caller is who a token says without verifying it; that an authenticated caller may do what they ask |
| B2 | Webhook senders to `/api/webhook` | F2 | That the payload comes from the Git provider, or is well formed, small or honest |
| B3 | API server to the identity provider | F3 | That an ID token was meant for Argo CD, or that its groups reflect current membership |
| B4 | Kubernetes RBAC on the `argocd` namespace | F4, F5, F10 | That only Argo CD changes Argo CD's objects; that Secrets are read only by Argo CD |
| B5 | Argo CD to destination clusters | F6, F7 | That what the controller applies was authorised by a person, or that the API server's live actions are limited to what the user should do |
| B6 | Argo CD components to Redis | F8 | That a cached value was written by an Argo CD component |
| B7 | Other workloads to the Argo CD pods | F11, reachability of F8 and F9 | That only Argo CD pods connect to Redis, the repo server or the metrics ports |
| B8 | Tenant-controlled data to the UI origin | F12 | That annotation values, URLs and chart metadata rendered in an administrator's browser are inert |

B4 has no network line on the diagram. It lives in Kubernetes RoleBindings and is the boundary most often crossed by accident: Argo CD RBAC (B1) protects the API, but anyone with Kubernetes rights in the `argocd` namespace goes around it.

## Attack vectors

| ID | Boundary, STRIDE | Attack vector | Assets |
|---|---|---|---|
| T1 | B1; S, E | **Password guessing against local accounts.** `admin` is enabled with a generated password, and the clear text sits in `argocd-initial-admin-secret` until someone deletes it. Login protections are per API server replica and in memory ([[03 - Local Users, Accounts and API Tokens]]). Published bypasses of earlier versions show the pressure on this code: concurrent requests beating the failure counter (GHSA-4439-h7jw-5cjj, CVE-2025-61560), crashing the server to reset the in-memory counts (GHSA-x32m-mvfj-52xv, CVE-2024-21652), and overflowing the failure cache (GHSA-2vgg-9h6w-m454, CVE-2024-21662) | A7, then everything |
| T2 | B1; S, I | **Stolen or long-lived tokens.** Account API tokens and project role tokens never expire unless `--expires-in` is given. Any valid token of an account with `apiKey` can mint more tokens for that account, because `ensureHasAccountPermission` skips RBAC for an account acting on itself. SSO ID tokens keep their groups until refreshed. Behind an ingress with `server.insecure: "true"` the cookie loses `Secure` ([[03 - The API Server]]) | A7 |
| T3 | B1, B4; E | **Admin-equivalent Argo CD permissions granted as if they were ordinary.** `clusters, create` or `update` decides where Argo CD connects, with which identity and through which proxy; `repositories, create` or `update` decides where manifests come from; `projects, update` widens a project; `accounts, update` mints tokens for an account; `exec, create` opens shells; `applications, update` or `override` changes what is deployed. GHSA-mfgm-4p7x-3ccr showed `repositories, create` with `upsert` overwriting an existing repository's proxy and `insecure` flag so the attacker served the revision; GHSA-g623-jcgg-mhmm (CVE-2023-50726) showed `create` without `override` performing a local sync; GHSA-2f5v-8r3f-8pww (CVE-2022-1025) showed push access or `sync` plus `override` escalating to admin | A1, A2, A3, A5 |
| T4 | B1, B3; S, E | **Authentication switched off or widened by configuration.** `users.anonymous.enabled` lets tokenless requests through with `policy.default`; `server.disable.auth` turns the enforcer off entirely; a broad `allowedAudiences` or `skipAudienceCheckWhenTokenHasNoAudience` accepts tokens issued for other services. The advisories behind these settings: GHSA-r642-gv9p-2wjj (CVE-2022-29165, forged JWTs accepted when anonymous access was on), GHSA-q9hr-j4rf-8fjc (CVE-2023-22482, audience not verified), GHSA-7943-82jg-wmw5 (CVE-2022-31105, OIDC provider certificate not verified) | A5, A7 |
| T5 | B3; S, E | **Identity data decides Argo CD roles.** Groups from the token map to roles through `g` lines. If Mallory (M5) can create or join a group named in `policy.csv`, or if a group value collides with a local account name, she gets its role. Group removal at the IdP takes effect only when the token is replaced ([[04 - SSO in Argo CD]]) | A5, A7 |
| T6 | B4; I, T, E | **Kubernetes access to the `argocd` namespace bypasses Argo CD RBAC.** `get` on Secrets yields every cluster and repository credential and `server.secretkey`, from which Mallory signs any local token. Write on `argocd-rbac-cm`, `argocd-cm` or AppProjects rewrites authorization; AppProjects applied with `kubectl` skip the API server's validation ([[01 - AppProjects]]). `pods/exec` into the controller gives its ServiceAccount token. `create` on pods with an Argo CD component label passes the shipped NetworkPolicies, which select by label. The same applies to an Application that Argo CD itself is allowed to deploy into the `argocd` namespace | A1 to A6 |
| T7 | B6, B7; T, I, E | **Redis read or write.** The manifest cache is protected by an unkeyed FNV hash that detects corruption, not tampering, so a writer can make the controller apply any manifests: GHSA-9766-5277-j5hr (CVE-2024-31989), where the reporters reached an unprotected Redis because the network plugin did not enforce the NetworkPolicy. Editing `app|resources-tree` makes the UI show invented resources. Redis traffic is plaintext by default ([[07 - Redis and the Caching Layers]]) | A8, then A1 |
| T8 | B7; I, D, E | **Internal ports reachable from other pods.** The repo server's gRPC port has no authentication interceptor and trusts its callers' credentials (vector T1 of [[04 - Threat Model - Repo Server and Manifest Generation]]). The shipped policies admit the metrics ports 8082, 8083, 8084 and 8087 from any namespace. The pprof endpoints on those ports used to be always on (GHSA-9mrf-wvv5-62p9); since v2.13.0 they answer only when profiling is enabled (`util/profile/profile.go`, `wrapHandler`) | A8, A9, then A1 |
| T9 | B1, B2; D, I | **Unauthenticated endpoint abuse.** `/api/webhook` uses no Argo CD authentication, a shared secret per provider is optional, and the docs state that the endpoint "currently lacks rate limiting protection". Published crashes and exhaustion from a single unauthenticated request: GHSA-jmvp-698c-4x3w (CVE-2024-40634, large payload), GHSA-h67h-99w8-xf8r (empty repository path), GHSA-f9gq-prrc-hrhc, GHSA-gpx4-37g2-c8pv and GHSA-wp4p-9pxh-cgx2 (malformed Bitbucket Server, Azure DevOps and Gogs payloads), GHSA-w7rw-fg89-2cjf (a pre-authentication nil dereference in the API server, fixed in v3.6.3, v3.5.9 and v3.4.15). GHSA-q4f6-wc8m-r246 went further: a forged Bitbucket Cloud push made Argo CD send stored repository credentials to a host taken from the payload | A9, A3 |
| T10 | B8; E | **Stored cross-site scripting and other attacks in the UI origin.** Text Mallory (M6) controls is rendered in an administrator's session: `javascript:` links in `link.argocd.argoproj.io/*` annotations (GHSA-h98r-wv3h-fr38, CVE-2026-45738, "developer-to-admin privilege escalation"), a Helm chart's `home` URL (GHSA-rxm8-qc6h-3c8h), external URLs (GHSA-h4w9-6x78-8vrj, CVE-2022-31035), the repositories page (GHSA-2hj5-g64g-fp6p, CVE-2025-47933), the application summary (GHSA-jwv5-8mqv-g387, CVE-2024-28175). A sibling page on the same parent domain could also forge requests before the content-type check existed (GHSA-92mw-q256-5vwg, CVE-2024-22424). A UI extension is code running with the user's session ([[03 - UI Extensions and Proxy Extensions]]) | A7, then A1 to A5 |
| T11 | B1, B4; I | **Secrets disclosed through API responses, diffs and logs.** Server-side diff returned plaintext Secret data to read-only users (GHSA-3v3m-wc6v-x4x3, CVE-2026-42880), then again through `last-applied-configuration` (GHSA-rg3g-4rw9-gqrp, CVE-2026-45737, and GHSA-jj8j-82j2-7ph7). Earlier: cluster credentials in the cluster details page (GHSA-fwr2-64vr-xv9m, CVE-2023-40029), repository credentials to project tokens (GHSA-786q-9hcg-v9ff, CVE-2025-55190), credentials in error messages (GHSA-mv6w-j4xc-qpfw, CVE-2023-25163; GHSA-47g2-qmh2-749v, CVE-2025-23216), the generated Dex configuration written world-readable (GHSA-8cfq-7w4v-ggm3). By design, the API server logs the full body of non-sensitive calls such as Application create and update at info level, so inline Helm values with passwords reach the logs ([[03 - The API Server]]) | A2, A3, A4 |
| T12 | B1, B5; E | **Interactive cluster access through the API server.** The API server's ClusterRole has `get`, `patch` and `delete` on every resource and can create Jobs and Workflows for resource actions. Users with the right Argo CD permissions patch and delete live resources, run resource actions, read logs, open the web terminal (`exec, create`) and call proxy extensions. Published gaps: terminal sessions that outlived their token (GHSA-c8xw-vjgf-94hr, CVE-2023-40025) or the user's permissions (GHSA-v8wx-v5jq-qhhw, CVE-2024-41666), and proxy-extension RBAC that ignored the application namespace (GHSA-g3ff-q88g-chrj) | A1 |
| T13 | B5; E | **The controller as the blast radius.** Any path that changes what the controller applies, a Git push, a poisoned cache (T7), a compromised repo server ([[04 - Threat Model - Repo Server and Manifest Generation]]), an over-broad project, executes with the cluster credential, usually cluster-admin. GHSA-fmxq-cgp8-87wp (CVE-2026-77459) showed delete hooks skipping project checks and being created with the controller's credentials | A1 |
| T14 | B1, B4; R | **Unattributable actions.** A shared `admin` login or a shared machine account hides who acted. Argo CD does not log client IP addresses ("since the API server is typically behind a proxy", `docs/operator-manual/security.md`). Changes made with `kubectl` produce no Argo CD event naming a user, and the API server's logs are the only record of API calls | A10 |
| T15 | B4, B6; D | **Control-plane outage by configuration or cache loss.** A malformed `argocd-rbac-cm` makes every RBAC check fail, `admin` included ([[02 - The RBAC Model and Policy Language]]); an unparsable account key breaks all local logins; a changed `server.secretkey` logs everyone out; Redis loss empties the UI tree until caches refill. Whoever has write access to these objects (M4), or a careless change, takes the control plane down | A9 |

## Impact

Ratings follow [[00 - How These Argo Threat Models Work]]: likelihood and impact are rated for a first deployment, the stock `install.yaml` at v3.6.3 with the defaults listed under the assumptions, the API server published through an ingress, and no extra controls.

| ID | If the attack succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Mallory is `admin`: every application, credential and cluster | Medium: a generated 16-character password resists guessing; reuse or a leaked initial Secret is the real risk | Critical |
| T2 | Mallory acts as the token's owner for as long as the token lives, and can mint replacements | Medium: tokens leak through CI logs and laptops | High for a project token, Critical for an admin-capable account |
| T3 | A user with a "small" permission becomes cluster-admin on a destination, or reads source code | Medium: depends entirely on the policy written | Critical |
| T4 | Unauthenticated users act with `policy.default`, or anyone with a token from the same IdP logs in | Low: all off by default; a setting someone changes | Critical |
| T5 | Mallory gets the role mapped to a group she can join | Medium where groups are self-service | High to Critical |
| T6 | All credentials read, tokens forged, authorization rewritten, controller identity taken | Medium: stray RoleBindings in the `argocd` namespace are common | Critical |
| T7 | Arbitrary manifests applied by the controller; UI shows invented state | Low at v3.6.3 with the password, the NetworkPolicy and an enforcing network plugin; High without enforcement and with a leaked password | Critical |
| T8 | Manifests rendered with caller-chosen credentials; runtime data from profiles | Medium where the network plugin does not enforce NetworkPolicy | High |
| T9 | API server down repeatedly from the internet; on unpatched versions, repository credentials sent to Mallory | High for patched-later bugs on unpatched versions; Medium at v3.6.3 for forged refreshes and load | Medium for availability, High for credential theft |
| T10 | Mallory acts with the clicking administrator's session | Medium on unpatched versions: needs one click | Critical |
| T11 | Secrets readable by users who should only read Applications | Medium on unpatched versions; High for secrets placed in Application specs at any version | High |
| T12 | A user changes or enters live workloads directly, outside Git | Medium: depends on RBAC and on whether the terminal is enabled | High |
| T13 | Every path above becomes cluster-admin on a destination | Follows from the other vectors | Critical |
| T14 | No credible answer to "who deployed this" | High: shared admin and missing audit logs are the default | Medium |
| T15 | Nobody can use the API until someone fixes the objects with `kubectl` | Medium | Medium |

## Controls

The settings behind these controls, with their defaults and the order to apply them in, are collected in the hardening checklist of [[01 - Argo CD Security Model and Hardening]]. This table ties each one to the vectors it answers and says where it is enforced.

| ID | Vectors | Control | Enforced at | How to test it |
|---|---|---|---|---|
| C1 | T1, T2 | **SSO for people, no shared local logins.** Configure SSO, then set `admin.enabled: "false"` once bootstrap is done and delete `argocd-initial-admin-secret`. Give automation accounts only `apiKey`, never `login` ([[03 - Local Users, Accounts and API Tokens]], [[04 - SSO in Argo CD]]) | API server (B1) | `argocd login` as `admin` fails with the account disabled; `kubectl -n argocd get secret argocd-initial-admin-secret` returns NotFound |
| C2 | T2 | **Expiring, narrow, rotated tokens.** Issue every account and project token with `--expires-in`; prefer project tokens for one project; keep IdP ID-token lifetimes short and set `logoutURL`; revoke a leaked account token by password change, disabling the account or removing `apiKey`, which invalidate all of its tokens | API server, IdP (B1, B3) | `argocd account get --account <name>` and `argocd proj role get <proj> <role>` show no token without expiry |
| C3 | T3, T12 | **Treat the admin-equivalent permissions as admin.** Grant `clusters`, `repositories` and `write-repositories` create and update, `projects, update`, `accounts, update`, `exec, create`, `applications, override` and `extensions, invoke` only to people trusted with the `argocd` namespace. Turn on `application.sync.requireOverridePrivilegeForRevisionSync` where developers should not pick revisions. Keep `policy.default` empty or `role:readonly` only where reading everything is acceptable ([[02 - The RBAC Model and Policy Language]]) | API server RBAC (B1) | `argocd admin settings rbac can <role> update clusters '*' --policy-file policy.csv` answers `No` for every non-admin role |
| C4 | T4 | **Keep authentication defaults.** `users.anonymous.enabled` unset or `false`, never `server.disable.auth`, `allowedAudiences` limited to Argo CD's own clients, `skipAudienceCheckWhenTokenHasNoAudience` unset, OIDC provider TLS verified (a `rootCA` in `oidc.config` for a private CA instead of an insecure setting) | API server configuration (B1, B3) | A config review in CI: the keys are absent or at their safe values |
| C5 | T5 | **Groups as security attributes.** Map roles to IdP groups that only administrators can create or change, preferably by immutable ID; keep `scopes` to the claims you mean; do not name local accounts like groups | IdP and `argocd-rbac-cm` (B3) | `argocd account get-user-info` for a test user shows only the expected groups |
| C6 | T6, T13 | **Kubernetes RBAC on the `argocd` namespace is admin access.** Only platform administrators get `get` or `list` on Secrets, write on ConfigMaps, Secrets, AppProjects and Applications in `argocd`, `pods/exec` and pod creation there. Run the control plane on a cluster that tenants do not have rights on where possible, and back up `argocd-secret` ([[05 - Argo CD Disaster Recovery and Backups]]) | Kubernetes API (B4) | `kubectl auth can-i get secrets -n argocd --as=<any non-admin user>` answers `no` |
| C7 | T6, T13 | **No project except the platform's own may deploy into the `argocd` namespace or create AppProjects, Applications or ApplicationSets there.** Tenant projects list destinations as allow lists that exclude `argocd` and blacklist those kinds ([[01 - AppProjects]], [[05 - Threat Model - Multi-Tenant Argo CD]]) | AppProjects, enforced by the controller (B5) | A test Application in a tenant project that targets `argocd` gets an `InvalidSpecError` condition |
| C8 | T7 | **Redis reachable only by its three clients and only with the password.** Keep `argocd-redis-network-policy` (or the HA equivalents) and confirm the network plugin enforces it; keep the generated password and restrict who can read the `argocd-redis` Secret; one Redis per Argo CD instance; TLS (`--redis-use-tls` on all three components) for external Redis ([[07 - Redis and the Caching Layers]]) | Network and Redis (B6, B7) | From a pod in another namespace, a TCP connection to `argocd-redis:6379` fails |
| C9 | T8 | **The pod network is a boundary only if it is enforced.** Use a network plugin that enforces NetworkPolicy; restrict the metrics ports to the monitoring namespace with your own policies; keep profiling off (`<component>.profile.enabled` unset); enable repo-server mTLS and strict TLS on its clients ([[04 - The Repo Server]]) | Network (B7) | A pod outside `argocd` cannot connect to `argocd-repo-server:8081`; `/debug/pprof/` answers 401 |
| C10 | T9 | **Webhook hardening.** Configure the secret for every provider you use (`webhook.github.secret`, `webhook.gitlab.secret`, `webhook.bitbucket.uuid`, `webhook.bitbucketserver.secret`, `webhook.gogs.secret`, `webhook.azuredevops.username` and `password`); lower `webhook.maxPayloadSizeMB` from its 50 MB default; at the ingress, rate-limit `/api/webhook` and, where the provider publishes them, allow only its source ranges ([[12 - Reconciliation Timing and Webhooks]]) | API server and ingress (B2) | An unsigned GitHub-style push to `/api/webhook` is logged as `GitHub webhook HMAC verification failed` and refreshes nothing |
| C11 | T9, T10, T11, T12, T13 | **Run a patched release and track advisories.** Every advisory cited in this model is fixed at v3.6.3; several were fixed only in the v3.6.3, v3.5.9 and v3.4.15 patch releases. Watch the advisory feed and the supported release lines ([[09 - Release Cadence, Support and Feature Maturity]], [[09 - Past Argo Advisories and What They Teach]]) | Operations | The running image tag matches a currently supported patch release |
| C12 | T10 | **Keep the UI's browser defences and its origin to itself.** Keep `server.api.content.types` (default `application/json`), `X-Frame-Options` and the frame-ancestors CSP at their defaults; serve Argo CD on a hostname whose parent domain hosts no content that others can write; install only reviewed UI extensions; keep `sourceRepos` narrow so fewer people can put text in front of administrators | API server and DNS (B8) | A cross-origin form `POST` with `text/plain` gets 415; the response headers carry `X-Frame-Options: sameorigin` |
| C13 | T11 | **Keep secrets out of what Argo CD shows and logs.** No secret values in Application specs or inline Helm values; manage Secrets with server-side apply or a secrets operator so `last-applied-configuration` holds no data ([[05 - Secrets in GitOps]]); treat API server logs as sensitive data | Authors and log pipeline (B1) | A search of API server logs for known secret prefixes returns nothing |
| C14 | T12 | **Interactive features off unless needed.** Leave `exec.enabled` and `server.enable.proxy.extension` unset where unused; grant `exec, create`, resource-level `update/...` and `delete/...` and `action/...` per project; trim the `argocd-server` ClusterRole where you do not use resource actions or live edits ([[05 - The Web-Based Terminal]]) | API server RBAC and ClusterRole (B1, B5) | `argocd account can-i create exec '<proj>/*'` answers `no` for developers |
| C15 | T13 | **Narrow the controller's identity.** Register destinations with a dedicated ServiceAccount and Role, or in namespaced mode, instead of cluster-admin; use sync impersonation (Beta) per project; set `resource.respectRBAC` ([[01 - Cluster Management and Credentials]], [[06 - Sync Impersonation and Multi-Tenant Designs]]) | Destination clusters (B5) | `kubectl auth can-i '*' '*' --as=system:serviceaccount:kube-system:<argocd SA>` on `prod` answers `no` |
| C16 | T14 | **Attribution.** Every person through SSO, no shared `admin`; Kubernetes audit logging covering the `argocd` namespace; API server logs and Kubernetes events shipped off the cluster; client IP addresses logged at the ingress ([[04 - Logs, Tracing and Observability]]) | Ingress, Kubernetes, log pipeline (B1, B4) | One sync produces an `OperationStarted` event naming the user, an API server log line with the claims, and an ingress line with the IP |
| C17 | T15 | **Configuration changes are reviewed and validated.** Validate `argocd-rbac-cm` with `argocd admin settings rbac validate` in CI, review `argocd-cm` and `argocd-secret` changes, keep a break-glass path that does not depend on the API ([[01 - Declarative Setup and Self-Management]]) | CI and change process (B4) | A pull request with a malformed `p` line fails CI |

> [!danger] Production-critical
> Two shipped defaults hold most of this model together, and both depend on things Argo CD cannot check. The NetworkPolicies protect Redis and the repo server only if the cluster's network plugin enforces them, and only while nobody else can run pods with Argo CD's labels in the `argocd` namespace. Argo CD RBAC protects the API only while Kubernetes RBAC keeps everyone else out of the `argocd` namespace. Verify both on every cluster you run Argo CD on; nothing in Argo CD will tell you they are missing.

## Detection signals

| ID | Vectors | Signal | Where it comes from | Starting threshold |
|---|---|---|---|---|
| D1 | T1 | `argocd_login_request_total{status="failure"}` rising; log lines `User <name> failed login <n> time(s)` and `User <name> had too many failed logins (<n>)` | API server metrics on 8083 (`server/metrics/metrics.go`); `util/session/sessionmanager.go` | More than the account's normal daily failures, or any `too many failed logins` line for `admin` |
| D2 | T2 | New entries in `accounts.<name>.tokens` in `argocd-secret` or `status.jwtTokensByRole` in an AppProject; the AppProject event `<user> created token` | Periodic diff of those fields; Kubernetes events | Any token not issued by the pipeline that owns the account |
| D3 | T3, T15 | Changes to `argocd-rbac-cm`, `argocd-cm`, `argocd-secret` and AppProjects outside the GitOps pipeline | Kubernetes audit log; GitOps diff of the Argo CD configuration | Any change not made by the GitOps pipeline |
| D4 | T4 | `users.anonymous.enabled`, `server.disable.auth`, `allowedAudiences` or `skipAudienceCheckWhenTokenHasNoAudience` present with a non-default value | Configuration scan in CI and against the live ConfigMaps | Any occurrence |
| D5 | T5 | A user's groups (`argocd account get-user-info`, or the claims in API server payload logs) include a group mapped to an admin role that was not expected | API server logs (`grpc.request.claims`); IdP group-change audit | Any admin-mapped group on a user outside the platform team |
| D6 | T6 | `get` or `list` on Secrets, `pods/exec` or pod creation in `argocd` by any identity other than the platform team and Argo CD's own ServiceAccounts | Kubernetes audit log | Any occurrence by a non-platform identity |
| D7 | T7 | Connections to Redis from pods other than the three clients; `NOAUTH` or `WRONGPASS` errors; repo-server log `Manifest hash did not match expected value or cached manifests response is empty, treating as a cache miss` | Network flow logs; Redis and component logs | Any connection from an unexpected pod; any hash mismatch |
| D8 | T8 | Connections to 8081, 8082, 8083, 8084 or 8087 from unexpected namespaces | Network flow logs | Any connection from outside the monitoring namespace |
| D9 | T9 | Webhook verification failures (`GitHub webhook HMAC verification failed` and the provider equivalents, all with `security: 3`), `Webhook processing failed: payload too large or corrupted`, API server restarts | API server logs (`util/webhook/scm.go`, `util/webhook/webhook.go`); pod restart counts | A burst of verification failures from one source; any unexplained API server restart |
| D10 | T10 | `link.argocd.argoproj.io/*` annotations or chart `home` values with a scheme other than `http` or `https`; unexpected API calls from an administrator's session right after viewing an application | Repository scan; API server logs | Any non-http(s) scheme |
| D11 | T11 | Requests for server-side diff and manifests of applications that manage Secrets, by users who rarely use them; secret-shaped strings in API server logs | API server logs; log scanning | A user's first server-side diff of a Secret-managing application; any match in logs |
| D12 | T12 | `exec` terminal sessions, `PatchResource`, `DeleteResource` and `RunResourceAction` calls, by user | API server logs (`received unary call` lines with claims); Kubernetes audit log on the destination for the API server's identity | Any terminal session; resource patches and deletes above the user's baseline |
| D13 | T13 | Resources created on a destination by the controller's identity that no Application lists; sync operations initiated outside the usual pipeline | Destination audit log; Kubernetes events `OperationStarted` | Any resource with no owning Application |
| D14 | T14 | API calls by the shared `admin` subject; events without an initiating user | API server logs; Kubernetes events | Any call by the shared `admin` after SSO is in place |
| D15 | T15 | `Recovered from panic` in API server logs, API server restarts, every user logged out at once | API server logs; restart counts; `argocd_login_request_total` | Any occurrence |
| D16 | T3, T12 | Warnings `user tried to <action> application which they do not have access to` with `security: 2`, by user | API server logs (`server/application/application.go`, `getAppEnforceRBAC`) | Repeated denials for one user within an hour |

## Residual risks

| ID | Risk | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | The controller is a highly privileged identity on every destination (T13) | Reconciliation needs write access to what it manages; impersonation (Beta) and namespaced clusters narrow it but someone must still hold the credential | The platform owner |
| R2 | Kubernetes administrators of the Argo CD cluster are Argo CD administrators (T6) | Argo CD stores its secrets and configuration as Kubernetes objects by design | The cluster owner |
| R3 | Redis cache entries are not signed (T7) | At v3.6.3 the cache hash is "only for detecting data corruption" (`reposerver/cache/cache.go`, `generateCacheEntryHash`); network policy and the password are the controls | The platform owner |
| R4 | `/api/webhook` is unauthenticated for providers without a configured secret and has no built-in rate limit (T9) | Designed so that forged events can only trigger refreshes; availability depends on the ingress | The platform owner |
| R5 | The identity provider decides group membership and therefore roles (T5) | Argo CD trusts the IdP's assertions within the audience check | The IdP owner |
| R6 | New stored-XSS and pre-authentication bugs will be found (T9, T10) | The UI renders tenant data and the API parses untrusted input before authentication; the advisory history shows a steady rate | The platform owner, by patching promptly |
| R7 | Logged-in sessions stay alive while active, and a stolen account token can mint more (T2) | Renewal and self-service token creation are intended behaviour | Each account owner, with C2 |

## Sources

- `argo-cd` `server/server.go`, `Authenticate`, `getClaims`, `getToken`, `enforceContentTypes`, at v3.6.3
- `argo-cd` `server/account/account.go`, `ensureHasAccountPermission`, at v3.6.3
- `argo-cd` `server/application/application.go`, `getAppEnforceRBAC`, at v3.6.3
- `argo-cd` `server/session/session.go`, `Create`; `server/metrics/metrics.go`, `argocd_login_request_total`, at v3.6.3
- `argo-cd` `util/session/sessionmanager.go`, `VerifyUsernamePassword`, `updateFailureCount`, at v3.6.3
- `argo-cd` `util/profile/profile.go`, `wrapHandler`, `RegisterProfiler`, at v3.6.3
- `argo-cd` `util/webhook/scm.go` and `util/webhook/webhook.go` (verification failure log lines), at v3.6.3
- `argo-cd` `reposerver/cache/cache.go`, `generateCacheEntryHash`, at v3.6.3
- `argo-cd` `common/common.go`, `SecurityField` and the security levels, at v3.6.3
- `argo-cd` `manifests/base/*/*-network-policy.yaml` and `manifests/cluster-rbac/**`, at v3.6.3
- `argo-cd` `docs/operator-manual/security.md` at v3.6.3
- `argo-cd` `docs/operator-manual/webhook.md` and `docs/operator-manual/argocd-secret.yaml` at v3.6.3
- GitHub security advisories for `argoproj/argo-cd`, fetched from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30): GHSA-4439-h7jw-5cjj (CVE-2025-61560), GHSA-x32m-mvfj-52xv (CVE-2024-21652), GHSA-2vgg-9h6w-m454 (CVE-2024-21662), GHSA-mfgm-4p7x-3ccr, GHSA-g623-jcgg-mhmm (CVE-2023-50726), GHSA-2f5v-8r3f-8pww (CVE-2022-1025), GHSA-r642-gv9p-2wjj (CVE-2022-29165), GHSA-q9hr-j4rf-8fjc (CVE-2023-22482), GHSA-7943-82jg-wmw5 (CVE-2022-31105), GHSA-9766-5277-j5hr (CVE-2024-31989), GHSA-9mrf-wvv5-62p9, GHSA-jmvp-698c-4x3w (CVE-2024-40634), GHSA-h67h-99w8-xf8r, GHSA-f9gq-prrc-hrhc (CVE-2025-59531), GHSA-gpx4-37g2-c8pv (CVE-2025-59538), GHSA-wp4p-9pxh-cgx2 (CVE-2025-59537), GHSA-w7rw-fg89-2cjf, GHSA-q4f6-wc8m-r246, GHSA-h98r-wv3h-fr38 (CVE-2026-45738), GHSA-rxm8-qc6h-3c8h, GHSA-h4w9-6x78-8vrj (CVE-2022-31035), GHSA-2hj5-g64g-fp6p (CVE-2025-47933), GHSA-jwv5-8mqv-g387 (CVE-2024-28175), GHSA-92mw-q256-5vwg (CVE-2024-22424), GHSA-3v3m-wc6v-x4x3 (CVE-2026-42880), GHSA-rg3g-4rw9-gqrp (CVE-2026-45737), GHSA-jj8j-82j2-7ph7, GHSA-fwr2-64vr-xv9m (CVE-2023-40029), GHSA-786q-9hcg-v9ff (CVE-2025-55190), GHSA-mv6w-j4xc-qpfw (CVE-2023-25163), GHSA-47g2-qmh2-749v (CVE-2025-23216), GHSA-8cfq-7w4v-ggm3, GHSA-c8xw-vjgf-94hr (CVE-2023-40025), GHSA-v8wx-v5jq-qhhw (CVE-2024-41666), GHSA-g3ff-q88g-chrj, GHSA-fmxq-cgp8-87wp (CVE-2026-77459)

## Key takeaways

- The API server and the controller meet only in the Kubernetes objects of the `argocd` namespace and in Redis. Whoever can write either steers the controller without touching Argo CD RBAC.
- The controller's credentials are the blast radius of every vector: anything that changes what it applies acts as it, usually cluster-admin.
- Several Argo CD permissions are admin in disguise: cluster and repository create and update, project update, account update, exec, override. Grant them as admin.
- Kubernetes access to the `argocd` namespace is Argo CD admin access: Secrets hold every credential and the key that signs every local token.
- Shipped NetworkPolicies and the Redis password protect the cache and the repo server only if the network plugin enforces policy. The cache itself is not signed.
- `/api/webhook` and the pre-authentication code are reachable from the internet; the advisory history is a steady stream of single-request crashes, so patch quickly and configure webhook secrets.
- The UI renders tenant-controlled text in administrators' sessions; stored XSS turns a developer into an admin.

## Common misconceptions

- **"Argo CD RBAC is the security boundary."** It protects the API. Kubernetes RBAC on the `argocd` namespace, the pod network and Redis are boundaries too, and each goes around Argo CD RBAC.
- **"Redis is only a cache, so its security does not matter."** Losing it costs performance; writing to it costs the cluster (GHSA-9766-5277-j5hr).
- **"A webhook can only trigger a refresh, so the endpoint is harmless."** It is unauthenticated, internet-facing and parses untrusted input: it has crashed the API server repeatedly and once leaked repository credentials.
- **"Read-only users cannot see secrets."** Several advisories leaked Secret data through diffs, details pages and errors to exactly those users; and anything in an Application spec is visible to everyone who can read it.
- **"Short token expiry contains a stolen API token."** A valid account token can mint new tokens for its own account without expiry. Revoke by password change, disabling the account or removing `apiKey`.

## Self-check questions

1. Name two ways to change what the controller applies without making any call to the API server.
2. Why is `get` on Secrets in the `argocd` namespace equivalent to Argo CD admin, even for a user Argo CD RBAC knows nothing about?
3. Which three facts together made GHSA-9766-5277-j5hr possible, and which one is still true at v3.6.3?
4. A developer has `applications, update` on her project and nothing else. Through which published class of bug could she become an Argo CD administrator, and which control removes it?
5. Why does the model rate T4 (authentication switched off) as low likelihood but critical impact?
6. What does Argo CD log when a GitHub webhook arrives with a wrong signature, and what does it do with the event?

> [!success]- Answers
> 1. Write the Application or AppProject objects directly with `kubectl` (B4), or write a manifest entry into Redis that the repo server serves to the controller (B6). Pushing to the source repository is a third, covered by the supply-chain and repo-server models.
> 2. The namespace's Secrets hold every cluster and repository credential and `server.secretkey`, which signs every Argo CD-issued token with HS256. With it, she can sign a token for `admin` that the API server accepts, and she can use the cluster credentials directly without Argo CD at all.
> 3. Redis had no password by default, the reporters' network plugin did not enforce the shipped NetworkPolicy, and the manifest cache was protected only by an unkeyed hash, so a writer could produce a valid entry. The password was added in the patched releases; the cache entries are still not signed at v3.6.3.
> 4. Stored cross-site scripting through `link.argocd.argoproj.io/*` annotations (GHSA-h98r-wv3h-fr38): she writes a `javascript:` link with a harmless label and waits for an administrator to click it. Running a patched release removes that bug; C12 (narrow `sourceRepos`, the UI's own origin, reviewed extensions) limits the class.
> 5. Every one of those settings is off by default, so someone has to change configuration to create the exposure. If they do, unauthenticated users or tokens issued for other services act with real permissions, which can be everything.
> 6. `GitHub webhook HMAC verification failed`, logged with the `security` field at level 3 (`util/webhook/scm.go`), when `webhook.github.secret` is configured. The event is dropped and refreshes nothing.

## Exercises

1. On a cluster you run, list every RoleBinding and ClusterRoleBinding that grants any verb on Secrets, ConfigMaps, AppProjects or `pods/exec` in the Argo CD namespace. For each subject, decide whether it should be an Argo CD administrator, because it is one.
2. Read `argocd-rbac-cm` from a real installation and mark every line that grants one of the admin-equivalent permissions from T3. For each, write the narrower grant that would serve the same purpose.
3. Read `util/webhook/scm.go` and `util/webhook/webhook.go` at v3.6.3. For each provider, write down what happens when its secret is not configured, and decide which providers your installation should refuse at the ingress.
4. Draw the diagram of this chapter for an installation that uses the Argo CD Agent ([[07 - The Argo CD Agent]]). Which boundaries move, which disappear, and which new ones appear?
5. Pick three advisories from the Sources list. For each, name the vector here it belongs to and the control that would have limited it before a patch existed.

## What changed in your mental model?

Before: Argo CD is an application with a login page and RBAC, and securing it means configuring SSO and policies. After: it is a small distributed system whose real boundaries are the Kubernetes namespace it lives in, the pod network around it, a cache its controller trusts, an internet-facing webhook parser and a browser origin that renders tenant data. Argo CD RBAC is one boundary of eight, and the controller's credentials are the prize behind all of them.

## Can you explain this to a teammate?

In two minutes, explain to a teammate why giving the CI system's ServiceAccount `get` on Secrets in the `argocd` namespace "just to read the admin password once" makes CI an Argo CD administrator, and what they should do instead. Use T6 and C6.

## Red-team this design

> Ravi's company exposes Argo CD at `argocd.example.com` and keeps the marketing site at `www.example.com`, where agencies can upload landing pages. SSO is configured, but `admin` stays enabled "for emergencies" with a password shared in the team vault. The `argocd` namespace grants the `developers` group `view` plus `get` on Secrets so they can debug repository connections. Webhooks are configured without secrets because "they only trigger refreshes". The cluster uses a network plugin without NetworkPolicy support, so the shipped policies are applied but inert. Every project may deploy to `in-cluster` with `namespace: "*"`. Redis is the default single pod.

What can go wrong?

> [!success]- Discussion
> - **Secrets readable by developers (T6):** every developer can read every cluster credential and `server.secretkey`, and can forge an `admin` token. Remove the Secrets grant; debug repositories through `argocd repo get`.
> - **Inert NetworkPolicies (T7, T8):** any pod in any namespace can reach Redis and the repo server. With the Redis password from the `argocd-redis` Secret, which developers can also read, they can poison the manifest cache and have the controller apply anything. Use an enforcing network plugin.
> - **Shared `admin` (T1, T14):** a vault-shared password is a credential nobody can attribute or rotate cleanly. Disable `admin`; keep a break-glass path through Kubernetes instead.
> - **Webhooks without secrets (T9):** anyone on the internet can drive refreshes and reach the payload parsers that have crashed the server before; on affected versions a forged Bitbucket Cloud event leaked credentials.
> - **Projects deploying to `in-cluster` with `namespace: "*"` (T6, T13):** any developer can deploy into `argocd` itself, including AppProjects and RoleBindings. Exclude the namespace and those kinds.
> - **Sibling content on `example.com` (T10):** agency-uploaded pages share the parent domain, which is the position GHSA-92mw-q256-5vwg needed. Keep the content-type enforcement and move Argo CD or the uploads to a separate registrable domain.

## Common interview and system-design question

*"How would you secure an Argo CD installation that manages production clusters?"* A strong answer starts from what the controller can do: it holds write credentials to production, so every path to what it applies is a path to production. It then names the boundaries beyond the login page: Kubernetes RBAC on the Argo CD namespace (Secrets include the token-signing key), the pod network around Redis and the repo server (enforced NetworkPolicy, the Redis password, repo-server mTLS), the unauthenticated webhook endpoint, the identity provider's groups, and the UI as a browser application that renders tenant data. It treats cluster, repository, project, account, exec and override permissions as admin; narrows the controller's identity on each destination; keeps secrets out of Application specs; patches promptly because the advisory history is steady; and makes every action attributable with SSO, Kubernetes audit logs and shipped API server logs.

## What to build next

Write the RoleBinding audit from exercise 1 as a small script that runs in CI against the cluster's RBAC objects and fails if any non-admin subject can read Secrets or write AppProjects in the Argo CD namespace. Then read [[04 - Threat Model - Repo Server and Manifest Generation]], which takes the repo server boundary from this model and opens it up.

**Next:** [[04 - Threat Model - Repo Server and Manifest Generation]]
