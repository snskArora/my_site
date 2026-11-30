#argocd #security #rbac #multi-tenancy #secrets

# Argo CD security model and hardening

> [!abstract] What you will learn
> - Argo CD's documented security model at v3.6.3: how callers authenticate, how authorization is decided, what each component may do, what Argo CD treats as untrusted, and what it hides and records.
> - The privilege map: which component holds which credential and what an attacker gains by compromising each one.
> - Which defaults of a stock install matter for security, and why each one exists.
> - A hardening checklist, layer by layer, with every control linked to the chapter that explains it.
> - What published Argo CD advisories teach about which controls matter most.
> - Where in the source each control is enforced, which log lines and events show it working, and what breaks when you turn it on.

## The problem

Argo CD is a deployment control plane. Whoever controls it controls every cluster it manages: the application controller holds credentials that can create any resource in every destination, the API server can read every repository and cluster Secret in its namespace, and the repo server runs Helm, Kustomize and plugins on content that tenants write. A stock install is built to work on the first try for one team: a permissive `default` project, a local `admin` account, an API server that admits traffic from anywhere, a controller with cluster-admin rights. That is the right starting point for a lab and the wrong one for a shared production platform.

Hardening Argo CD is not one setting. It is a set of decisions at each layer (identity, authorization, network, manifest generation, credentials, cluster privileges, optional features, audit), each of which earlier chapters explain in depth. This chapter collects the documented security model from `docs/operator-manual/security.md` at v3.6.3, shows where the trust sits, and turns it into a checklist that links to the chapter where each control is explained. The threat models that follow ([[03 - Threat Model - Argo CD Control Plane]], [[04 - Threat Model - Repo Server and Manifest Generation]], [[05 - Threat Model - Multi-Tenant Argo CD]]) use this checklist as their control catalogue. The format of those models is in [[00 - How These Argo Threat Models Work]].

## The documented security model

The upstream security page opens by saying Argo CD "has undergone rigorous internal security reviews and penetration testing to satisfy PCI compliance requirements" (PCI DSS, the Payment Card Industry Data Security Standard). It then describes the model in a few parts. Each is summarised here with the chapter that covers it in depth.

### Authentication

"Authentication to Argo CD API server is performed exclusively using JSON Web Tokens (JWTs)" (a JWT is a signed JSON document that carries claims about its holder). There are three ways to get one:

| Token | Issued by | Lifetime and revocation (docs) | Chapter |
|---|---|---|---|
| Local user session (the built-in `admin` and other local accounts) | The API server, after `/api/v1/session` checks the password against a bcrypt hash | Expires after 24 hours; changing the admin password "immediately revoked" existing admin tokens | [[03 - Local Users, Accounts and API Tokens]] |
| SSO session | The identity provider, through Dex or a direct OIDC provider (OIDC, OpenID Connect, the identity layer on top of OAuth 2.0) | Expiry and revocation handled by the provider; "Dex tokens expire after 24 hours" | [[04 - SSO in Argo CD]] |
| Project role token (automation) | The API server, for a role in an AppProject | Configurable expiry; revoked by deleting the token's ID from the project role | [[01 - AppProjects]] |

Local accounts can also hold API tokens (capability `apiKey`). How the API server finds and verifies each kind, including the HMAC check with `server.secretkey` for Argo CD-issued tokens, is in [[03 - The API Server]].

### Authorization

"Authorization is performed by iterating the list of group membership in a user's JWT groups claims, and comparing each group against the roles/rules in the RBAC policy." The policy is Casbin (the authorization library Argo CD uses) rules in `argocd-rbac-cm`, the built-in `role:readonly` and `role:admin`, project roles, and `policy.default` for everyone authenticated ([[02 - The RBAC Model and Policy Language]]). The second half of authorization is the AppProject: which repositories, destinations and resource kinds an Application may use, enforced by the API server when an Application is created or changed and by the controller before every sync ([[01 - AppProjects]]).

### Transport

"All network communication is performed over TLS including service-to-service communication between the three components (argocd-server, argocd-repo-server, argocd-application-controller)" (TLS, Transport Layer Security). Two qualifications from the same page and from code: Redis traffic is unencrypted by default, and the repo server's clients do not verify its certificate unless configured to, because it is self-signed unless you mount your own ([[01 - Argo CD Architecture Overview]], [[07 - Redis and the Caching Layers]]). Since the 3.5 release the repo server can also require client certificates (mTLS, mutual TLS, where both sides present certificates), but only when the `argocd-repo-server-mtls` Secret provides a client CA (`docs/operator-manual/mtls.md`).

### What each component may do

```mermaid
flowchart TB
    subgraph NS["argocd namespace"]
        S["argocd-server: reads cluster and repo Secrets, argocd-secret, issues sessions"]
        C["application controller: credentials for every managed cluster"]
        RS["argocd-repo-server: no Kubernetes token, runs tools on repo content"]
        AS["ApplicationSet controller: creates Applications, reads SCM tokens"]
        R[("Redis: manifest cache, app state, session revocations")]
        CS["commit server: pushes hydrated manifests with per-request credentials"]
    end
    subgraph MC["Managed clusters"]
        K["Kubernetes API: every resource, every namespace by default"]
    end
    S -->|"get, patch, delete any resource (UI actions)"| K
    C -->|"all verbs on all resources (sync, watch)"| K
    S -->|"GenerateManifest with credentials"| RS
    C -->|"GenerateManifest with credentials"| RS
    AS -->|"GetGitFiles, GetGitDirectories"| RS
    C -->|"commit request with credentials"| CS
    S --- R
    C --- R
    RS --- R
```

| Component | Holds | If an attacker controls it |
|---|---|---|
| Application controller | Credentials for every managed cluster; in-cluster ClusterRole with every verb on every resource (`manifests/cluster-rbac/application-controller/argocd-application-controller-clusterrole.yaml`) | Every managed cluster |
| API server | Read access to cluster and repository Secrets in the namespace, `server.secretkey` (signs local sessions), and a ClusterRole with `get`, `patch` and `delete` on every resource plus `create` on Jobs and Workflows (`manifests/cluster-rbac/server/argocd-server-clusterrole.yaml`) | Every credential Argo CD stores, every user session it issued, destructive access to every cluster |
| Repo server | No Kubernetes token (`automountServiceAccountToken: false`); repository credentials arrive with each request; manifests it renders, including any secrets a plugin injects | Every repository credential sent to it while compromised, and the ability to return chosen manifests to the controller |
| Redis | Rendered manifests, application state, revoked token IDs | Before the GHSA-9766-5277-j5hr fix, chosen manifests for any application (see "Lessons from published advisories") |
| ApplicationSet controller | SCM provider tokens it is configured with; can create, update and delete Applications | Applications in any project its templates may name ([[08 - ApplicationSet Security]]) |
| Commit server | Push credentials for each request | Push access to hydrated branches it is asked to write ([[08 - The Commit Server]]) |

The upstream page states the repo server's position plainly: it "does not carry any Kubernetes privileges and does not store credentials to any services (including git)". The controller is the opposite: "By default, Argo CD uses a clusteradmin level role", which "can be modified such that write privileges are limited to only the namespaces and resources that you wish Argo CD to manage."

### What Argo CD treats as untrusted

- **Git content.** "Gaining unauthorized write access to a git repository trusted by Argo CD will have serious security implications": unauthorized deployments, and malicious Helm charts or kustomizations "that attempt to read files out-of-tree", including adjacent repositories and files on the repo server. Write access to a tracked repository is deploy access ([[04 - Git as the Source of Truth]]).
- **Remote content.** "Argo CD's repository allow-list only restricts the initial repository which is cloned." Kustomize remote bases and Helm dependencies can reach other repositories ([[02 - Supply Chain and Source Integrity]]).
- **Webhook payloads.** "Payloads from webhook events are considered untrusted." Argo CD uses them only to choose which applications to refresh ([[12 - Reconciliation Timing and Webhooks]]).

### What it hides

"Argo CD never returns sensitive data from its API, and redacts all sensitive data in API payloads and logs", listing cluster credentials, Git credentials, OAuth2 client secrets and Kubernetes Secret values. Secret values in diffs and resource views are masked by gitops-engine's `HideSecretData` (`gitops-engine/pkg/diff/diff.go`). This is a design goal, and published advisories show it has had gaps (below), which is why patch level is part of hardening.

### What it records

"The Git commit history provides a natural audit log" of what changed, but not of who synced what and when. Argo CD therefore emits Kubernetes Events on the Application with the responsible actor, for example reason `OperationStarted` with message `admin initiated sync to HEAD (...)`. Events expire from the cluster, so the docs suggest exporting them. Security-relevant log lines carry a `security` field from 1 (low) to 5 (emergency), with a `CWE` field (Common Weakness Enumeration number) where applicable, and "not all security logs are comprehensively tagged yet" ([[04 - Logs, Tracing and Observability]]).

## Defaults that matter

Each default below is documented and exists for a reason. Whether to change it depends on who your tenants are and who can reach the cluster network.

| Default at v3.6.3 | Why it exists | When it becomes a risk |
|---|---|---|
| `default` AppProject allows any source, destination and cluster-scoped kind | Lets the first Application work without project setup | As soon as more than one team, or any untrusted repository, uses the instance |
| Local `admin` enabled; initial password in `argocd-initial-admin-secret` | First login before SSO exists | Shared, unattributable superuser; the docs say to delete the Secret after changing the password |
| `policy.default` unset | Authenticated users get nothing unless a policy grants it | Safe as shipped; becomes a risk when someone sets it to `role:readonly` (which can read every project's applications, repositories and clusters, `assets/builtin-policy.csv`) or anything broader |
| Controller and server ClusterRoles cover all resources | Argo CD can manage anything you put in Git | Any tenant who can get a manifest synced past the project rules gets that power |
| `argocd-server` NetworkPolicy admits all ingress; metrics ports admit all namespaces | The UI and API must be reachable; Prometheus runs in various namespaces | Any pod can reach the API server's unauthenticated endpoints and the metrics ports |
| Repo server has no caller authentication; mTLS off | Simple install; the NetworkPolicy does the job if the CNI enforces it | When NetworkPolicies are not enforced (the CNI must support them), any pod can call `GenerateManifest` |
| Redis without TLS | In-cluster traffic, protected by a password and NetworkPolicy | Untrusted network paths, or external Redis |
| Webhook secrets unset | Webhooks work without coordination with the Git provider | Public endpoint: anyone can trigger refreshes |
| All built-in tools (Helm, Kustomize, Jsonnet) enabled | Tool detection just works | Every enabled tool is attack surface on tenant content |
| `application.sync.requireOverridePrivilegeForRevisionSync` false | Backward compatibility ("false is default in order to not break existing installations", `util/settings/settings.go`) | Anyone with `sync` can sync an Application to a revision other than its `targetRevision`; the example `argocd-cm.yaml` says "We highly recommend that this be set to `true`" |
| `server.sync.replace.allowed` true | `Replace=true` syncs are a supported option | Users with `sync` can choose replace semantics from the API |

## The hardening checklist

Each row is a control, what to do, and where the control is explained. Work top to bottom: the early layers protect everything below them.

### 1. Version and patch level

| Control | Do | Explained in |
|---|---|---|
| Run a supported, patched release | Stay on one of the three newest minor versions and take patch releases promptly; many advisories below were fixed only in patch releases | [[09 - Release Cadence, Support and Feature Maturity]], [[02 - Upgrades and Breaking Changes]] |
| Verify what you install | Verify image signatures and SLSA provenance of Argo CD's own release (SLSA, Supply-chain Levels for Software Artifacts) and pin images by digest | [[09 - Release Cadence, Support and Feature Maturity]], [[02 - Supply Chain and Source Integrity]] |
| Apply the whole manifest set on upgrade | New releases add mounts and policies (the mTLS Secret mounts came this way) | [[02 - Upgrades and Breaking Changes]] |
| Track Alpha and Beta features you use | They carry no compatibility guarantee (`docs/operator-manual/feature-maturity.md`) | [[09 - Release Cadence, Support and Feature Maturity]] |

### 2. Identity and sessions

| Control | Do | Explained in |
|---|---|---|
| SSO for people | Configure OIDC (direct or through Dex) with groups; use the provider's MFA (multi-factor authentication) | [[04 - SSO in Argo CD]] |
| Disable local `admin` once SSO works | `admin.enabled: "false"` in `argocd-cm`; delete `argocd-initial-admin-secret` | [[03 - Local Users, Accounts and API Tokens]] |
| Machine identities are narrow | Project role tokens for CI acting on one project; local accounts with only `apiKey` for cross-project automation; expiry on every token | [[03 - Local Users, Accounts and API Tokens]], [[08 - CI Integration and the argocd CLI]] |
| Keep anonymous access off | Leave `users.anonymous.enabled` unset | [[03 - The API Server]] |
| Never `--disable-auth` | `server.disable.auth` turns off authentication and RBAC enforcement | [[03 - The API Server]] |
| Short sessions | Tune `users.session.duration` (default 24h) | [[03 - Local Users, Accounts and API Tokens]] |
| Protect `server.secretkey` | It signs local sessions and derives the key for the encrypted OIDC token cache; rotating it logs everyone out | [[03 - The API Server]], [[07 - Redis and the Caching Layers]] |

### 3. Authorization and projects

| Control | Do | Explained in |
|---|---|---|
| Lock down the `default` project | Empty `sourceRepos`, `destinations` and `sourceNamespaces`, deny all namespaced kinds (the docs' manifest, used in the example below) | [[01 - AppProjects]] |
| One project per team or trust zone | Explicit `sourceRepos`, `destinations`, and a `clusterResourceWhitelist` that is empty unless needed | [[01 - AppProjects]], [[03 - Platform-Team Multi-Tenancy]] |
| Keep `policy.default` empty or minimal | Grant read access per group and per project instead of `role:readonly` for everyone | [[02 - The RBAC Model and Policy Language]] |
| Separate who edits projects from who uses them | `projects, update` only for the platform team; Applications cannot widen their own project | [[02 - The RBAC Model and Policy Language]], [[01 - AppProjects]] |
| Require `override` for revision syncs | `application.sync.requireOverridePrivilegeForRevisionSync: "true"` | [[03 - The API Server]] |
| Restrict Applications in other namespaces | Set `application.namespaces` narrowly and `sourceNamespaces` per project | [[05 - Applications in Any Namespace]] |
| Do not let the controller's power be the tenant's power | Sync impersonation (Beta) per project with `destinationServiceAccounts`, or a narrowed controller ClusterRole | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| Guard ApplicationSets | Templates must not let generator input pick the project; restrict SCM providers | [[08 - ApplicationSet Security]] |

### 4. Network and transport

| Control | Do | Explained in |
|---|---|---|
| Make sure NetworkPolicies are enforced | The stock policies only help if the CNI (Container Network Interface plugin) enforces them; the secret-management docs say "Make sure your cluster supports those network policies and can actually enforce them" | [[01 - Argo CD Architecture Overview]] |
| Restrict `argocd-server` ingress | Replace the allow-all policy with one that admits only your ingress controller (example below) | [[03 - The API Server]] |
| Restrict metrics ports | Admit 8082 (controller), 8083 (server) and 8084 (repo server) only from your monitoring namespace; keep `*.profile.enabled` false | [[03 - Argo CD Metrics and Alerting]] |
| TLS at the edge, no plain-HTTP path | If the ingress terminates TLS and the server runs `server.insecure: "true"`, redirect HTTP to HTTPS at the ingress, because the session cookie then lacks `Secure` | [[03 - The API Server]] |
| Minimum TLS version | `server.tls.minversion` (default `1.2`) | [[03 - The API Server]] |
| Repo server mTLS | Create `argocd-repo-server-mtls` with `client-ca.crt`, `client.crt`, `client.key`; it authenticates callers but does not authorise per component | [[04 - The Repo Server]] |
| Verify the repo server's certificate | Mount a real certificate as `argocd-repo-server-tls` and set `*.repo.server.ca.cert.path` on clients (the older `--repo-server-strict-tls` is deprecated) | [[01 - Argo CD Architecture Overview]], [[02 - Upgrades and Breaking Changes]] |
| Redis | Keep the generated password; use TLS for external Redis or untrusted paths | [[07 - Redis and the Caching Layers]] |
| Webhook secrets | Set the provider's secret in `argocd-secret`; keep `webhook.maxPayloadSizeMB` modest | [[12 - Reconciliation Timing and Webhooks]] |
| Consider a dedicated cluster | The secret-management docs suggest "running Argo CD on its own cluster, with no other applications running on it" | [[03 - Hub-and-Spoke vs Instance per Cluster]] |

### 5. Repo server and manifest generation

| Control | Do | Explained in |
|---|---|---|
| Disable unused tools | `kustomize.enable`, `helm.enable`, `jsonnet.enable` set to `"false"` in `argocd-cm`; "Disabling unused config management tools can be a helpful security enhancement" (`docs/user-guide/tool_detection.md`) | [[01 - Application Sources and Tool Detection]] |
| Keep symlink checks on | Leave `reposerver.allow.oob.symlinks: "false"` | [[04 - The Repo Server]] |
| Keep size limits | Directory, Helm, OCI and streamed-manifest limits; set `reposerver.max.combined.directory.manifests.size` from the docs' formula | [[04 - The Repo Server]], [[02 - Directories and Jsonnet]] |
| Treat plugins as code execution | Each CMP (Config Management Plugin) sidecar with its own `/tmp`, no secrets it does not need, only trusted repositories | [[07 - Config Management Plugins]] |
| Be careful with global build options | Kustomize `--enable-helm` and `--load-restrictor LoadRestrictionsNone` apply to every tenant | [[03 - Kustomize in Argo CD]] |
| Limit value-file URLs | `helm.valuesFileSchemes` defaults to `https, http`; narrow it if unused | [[04 - Helm in Argo CD]] |
| Pin and verify sources | Source integrity for Git; digests for OCI; versions for charts | [[02 - Supply Chain and Source Integrity]] |

### 6. Credentials and secrets

| Control | Do | Explained in |
|---|---|---|
| Least-privilege repository credentials | Read-only deploy keys or tokens per repository or credential template; never an organisation-admin token | [[08 - Private Repositories and Credential Templates]] |
| Scope repositories to projects | Project-scoped repositories so one team's credentials are not usable by another | [[08 - Private Repositories and Credential Templates]] |
| Short-lived cluster credentials | Prefer exec providers or workload identity over the non-expiring token `argocd cluster add` creates; narrow `argocd-manager-role` | [[01 - Cluster Management and Credentials]] |
| Keep secrets out of Application specs | The API server logs most request bodies; inline Helm values with passwords end up in logs | [[03 - The API Server]], [[05 - Secrets in GitOps]] |
| Prefer cluster-side secret operators to render-time injection | Secrets injected by plugins are cached in Redis and served by the repo server (`docs/operator-manual/secret-management.md`) | [[05 - Secrets in GitOps]] |
| Back up and protect `argocd-secret` and credential Secrets | They are the crown jewels of a restore | [[05 - Argo CD Disaster Recovery and Backups]] |

### 7. Cluster privileges

| Control | Do | Explained in |
|---|---|---|
| Narrow write access where possible | Edit the controller's and server's ClusterRoles in-cluster, and `argocd-manager-role` on managed clusters, to the namespaces and kinds you manage | [[01 - Cluster Management and Credentials]] |
| Exclude kinds Argo CD must never touch | `resource.exclusions` in `argocd-cm` | [[09 - Configuration Surfaces]] |
| Namespace-scoped install where it fits | The namespace install has no cluster-wide rights in its own cluster | [[10 - Installation Flavours]] |
| Self-management with care | An Application that manages Argo CD itself is as powerful as Argo CD; put it in a project only admins can sync | [[01 - Declarative Setup and Self-Management]] |

### 8. Optional surfaces

| Surface | Default | Do | Explained in |
|---|---|---|---|
| Web terminal | Off (`exec.enabled`) | Enable only with `exec, create` granted narrowly | [[05 - The Web-Based Terminal]] |
| Proxy extensions (Beta) | Off (`server.enable.proxy.extension`) | Each backend is reachable with the user's Argo CD identity; review each | [[03 - UI Extensions and Proxy Extensions]] |
| Status badges | Off (`statusbadge.enabled`) | Enabling exposes application status without login | [[04 - Deep Links, External URLs, Badges and UI Customization]] |
| Swagger UI | On, unauthenticated "by design" | `server.disable.swagger.ui: "true"` if you want a smaller unauthenticated surface | [[03 - The API Server]] |
| Profiling endpoints | Off (`*.profile.enabled`) | Leave off; if enabled, restrict the metrics ports | [[03 - Argo CD Metrics and Alerting]] |
| Content-type enforcement | On (`server.api.content.types: application/json`) | Never empty it; it is the CSRF defence (CSRF, cross-site request forgery) for the cookie-authenticated API | [[03 - The API Server]] |

### 9. Audit and detection

| Control | Do | Explained in |
|---|---|---|
| Export Kubernetes Events | Ship Application events (`OperationStarted`, `ResourceUpdated`, …) to long-term storage | [[04 - Logs, Tracing and Observability]] |
| Alert on security log fields | Alert on `security` ≥ 3 in Argo CD logs; review level 2 trends (access denied) | [[04 - Logs, Tracing and Observability]] |
| Log client IPs at the proxy | "Argo CD does not log IP addresses of clients requesting API endpoints"; the docs recommend logging them at the proxy in front | [[03 - The API Server]] |
| Watch login metrics | `argocd_login_request_total{status}` for failures | [[03 - Argo CD Metrics and Alerting]] |
| Kubernetes audit logs | Record writes to Argo CD's ConfigMaps, Secrets and AppProjects, which bypass the API server's RBAC | [[01 - Declarative Setup and Self-Management]] |

## Lessons from published advisories

Published advisories show which controls matter in practice. All IDs and versions below are as published on GitHub (fetched 2026-11-30); the full catalogue is in [[09 - Past Argo Advisories and What They Teach]].

| Advisory | What it was | Hardening lesson |
|---|---|---|
| GHSA-9766-5277-j5hr (CVE-2024-31989, critical, 2024-05-21) | "By default, the Redis database server is not password-protected"; an attacker who could reach Redis could modify the `mfst` manifest key "to cause ArgoCD to execute any deployment". The reporter found the stock NetworkPolicy was not enforced because their CNI needed "manual enablement through configuration to enforce network policies". Patched in 2.11.1, 2.10.10, 2.9.15, 2.8.19 | NetworkPolicies are a control only if enforced. Keep the Redis password, and treat the cache as part of the trust boundary |
| GHSA-r642-gv9p-2wjj (CVE-2022-29165, critical, 2022-05-18) | "Argo CD will trust invalid JWT claims if anonymous access is enabled". Patched in 2.3.4, 2.2.9, 2.1.15 | Anonymous access widens what a bug can reach; keep it off |
| GHSA-92mw-q256-5vwg (CVE-2024-22424, high, 2024-01-18) | Cross-site request forgery against the API. Patched in 2.10-rc2, 2.9.4, 2.8.8, 2.7.16 | The content-type enforcement that fixed it must stay on |
| GHSA-9mrf-wvv5-62p9 (medium, 2026-11-20) | "Unauthenticated pprof endpoints on the controller and API server metrics ports". Patched in 2.13.0, after which profiling is off by default | Metrics ports are an attack surface; restrict them to monitoring |
| GHSA-4439-h7jw-5cjj (CVE-2025-61560, high, 2026-10-07) | "Login failure rate limit can be bypassed via concurrent requests" for local accounts; it "does not apply to SSO or OIDC logins". Patched in 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 | Prefer SSO and disable local `admin` |
| GHSA-786q-9hcg-v9ff (CVE-2025-55190, critical, 2025-09-04) | "Project API Token Exposes Repository Credentials" through the detailed project endpoint. Patched in v3.1.2, v3.0.14, v2.14.16, v2.13.9 | Redaction is a goal with a history of gaps; patch level and least-privilege repository credentials limit the damage |
| GHSA-fmxq-cgp8-87wp (CVE-2026-77459, critical, 2026-10-07) | "AppProject restrictions bypassed by PreDelete/PostDelete resource hooks", created "with the application-controller's credentials". Patched in 3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2 | Project rules are one layer; a narrowed controller ClusterRole or sync impersonation limits what a bypass can reach |
| GHSA-jmvp-698c-4x3w (CVE-2024-40634, high, 2024-07-22) and the 2025 to 2026 webhook advisories | Unauthenticated denial of service through `/api/webhook` payloads. The first was patched in 2.11.6, 2.10.15, 2.9.20 | The webhook endpoint is the largest unauthenticated surface; set secrets, limit payload size, patch |

## Example

Ravi hardens a stock v3.6.3 install for a multi-team platform. SSO with groups already works. He applies a Kustomize overlay with the changes below; this is the part that is configuration, while the process items (deleting the initial admin Secret, CNI enforcement, patch cadence) are on the checklist.

```yaml
# argocd-cm: identity, revision overrides, tools and surfaces.
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
data:
  url: https://argocd.example.com
  # SSO (oidc.config) is configured elsewhere in this ConfigMap and has been tested.
  admin.enabled: "false"
  # Syncing to a revision other than targetRevision now needs the override privilege.
  application.sync.requireOverridePrivilegeForRevisionSync: "true"
  # Nobody here uses Jsonnet; every disabled tool is less attack surface.
  jsonnet.enable: "false"
  # Value files only from HTTPS URLs.
  helm.valuesFileSchemes: https
  users.session.duration: 12h
```

```yaml
# argocd-rbac-cm: no default role; read and sync are granted per group and project.
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
data:
  policy.default: ""
  scopes: "[groups]"
  policy.csv: |
    g, platform-admins, role:admin
    p, role:team-payments, applications, get, payments/*, allow
    p, role:team-payments, applications, sync, payments/*, allow
    p, role:team-payments, logs, get, payments/*, allow
    g, team-payments, role:team-payments
```

```yaml
# argocd-cmd-params-cm: smaller unauthenticated surface, verified repo-server certificate.
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  server.disable.swagger.ui: "true"
  # argocd-repo-server-tls holds a certificate issued by this CA; clients verify it.
  server.repo.server.ca.cert.path: /app/config/reposerver/mtls/server-ca.crt
  controller.repo.server.ca.cert.path: /app/config/reposerver/mtls/server-ca.crt
  applicationsetcontroller.repo.server.ca.cert.path: /app/config/reposerver/mtls/server-ca.crt
  notificationscontroller.repo.server.ca.cert.path: /app/config/reposerver/mtls/server-ca.crt
```

```yaml
# The default project can no longer deploy anything (manifest from docs/user-guide/projects.md).
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: default
  namespace: argocd
spec:
  sourceRepos: []
  sourceNamespaces: []
  destinations: []
  namespaceResourceBlacklist:
    - group: '*'
      kind: '*'
```

```yaml
# Replaces the stock allow-all policy for argocd-server: only the ingress controller may connect.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: argocd-server-network-policy
  namespace: argocd
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: argocd-server
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress-system
      ports:
        - protocol: TCP
          port: 8080
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
      ports:
        - protocol: TCP
          port: 8083
```

He also creates the `argocd-repo-server-mtls` Secret with `client-ca.crt`, `client.crt`, `client.key` and `server-ca.crt` from the platform's internal CA, exactly in the shape `docs/operator-manual/mtls.md` shows; the stock manifests already mount it into every client at `/app/config/reposerver/mtls`. The `server-ca.crt` key is the one the `*.repo.server.ca.cert.path` values above point at.

> [!info] Built from
> `docs/operator-manual/argocd-cm.yaml`, `argocd-rbac-cm.yaml`, `argocd-cmd-params-cm.yaml`, `mtls.md` and `user-management/index.md` ("Disable admin user"), `docs/user-guide/projects.md` ("The Default Project") and the stock `manifests/base/server/argocd-server-network-policy.yaml` at v3.6.3. The AppProject was validated against the v3.6.3 CRD. The namespaces `ingress-system` and `monitoring` and the group names are illustrative. Keys in `argocd-cmd-params-cm` are read at startup, so the affected Deployments need a restart.

What changes: a new Application in the `default` project is refused by the API server (`InvalidArgument`, "application spec for ... is invalid"), or, if created with `kubectl`, gets an `InvalidSpecError` condition from the controller and never syncs; local login is gone, so a broken SSO configuration now locks everyone out (keep a break-glass procedure, see Failure modes); `team-payments` can see and sync only its own project; pods outside the ingress and monitoring namespaces cannot reach the API server at all; and a pod impersonating the repo server without the platform CA's certificate is rejected by every client.

## Under the hood

Where the controls above are enforced, in the order a user's sync request meets them (all `argo-cd` at v3.6.3):

1. **`server/server.go`, `NewServer`.** Builds the RBAC enforcer with the built-in policy and calls `enf.EnableEnforce(!opts.DisableAuth)`: with `--disable-auth`, enforcement is off for the whole process. `InitializeSettings` (`util/settings/settings.go`) generates `server.secretkey`, the admin password and the self-signed certificate if they are missing.
2. **`enforceContentTypes`.** Rejects non-GET API requests whose `Content-Type` is not allowed. If `server.api.content.types` is empty, startup logs at security level 3: `Content-Type enforcement is disabled, which may make your API vulnerable to CSRF attacks`.
3. **`Authenticate` and `getClaims`.** Verify the token (HMAC with `server.secretkey` for `iss: argocd`, the OIDC provider otherwise). On failure, continue with empty claims only if `users.anonymous.enabled` is true ([[03 - The API Server]]).
4. **Per-method RBAC.** Each service method calls `s.enf.EnforceErr(...)`. For Applications, `getAppEnforceRBAC` in `server/application/application.go` logs denials at security level 2 (`user tried to %s application which they do not have access to: %s`) and returns the same error for "denied" and "missing".
5. **Project validation on write.** Creating or updating an Application calls `argo.ValidatePermissions` (`util/argo/argo.go`), which returns conditions such as `application repo %s is not permitted in project '%s'` for sources outside `sourceRepos`, and checks the destination against the project. `validateAndNormalizeApp` turns any condition into an `InvalidArgument` error, so the write is refused.
6. **Controller re-validation.** `refreshAppConditions` in `controller/appcontroller.go` runs `argo.ValidatePermissions` again on every refresh and stores failures as `InvalidSpecError`. The API server's check is not trusted alone, because Applications can be created with `kubectl`.
7. **Manifest generation.** The controller calls the repo server over gRPC. On the repo server side, `reposerver/server.go`, `NewServer` sets `tls.RequireAndVerifyClientCert` only when a client CA was loaded; otherwise any client completes the handshake. Out-of-bounds symlinks in a checkout, chart or OCI image are rejected and logged at security level 3 ([[04 - The Repo Server]]).
8. **Resource-level project checks.** `CompareAppState` in `controller/state.go` marks each target resource whose group and kind the project does not permit (`IsGroupKindNamePermitted`) as `Unknown`. At sync, `validateSyncPermissions` in `controller/sync.go` refuses such resources with `resource %s:%s is not permitted in project %s`, and namespaces outside the destinations with `namespace %v is not permitted in project '%s'`.
9. **Refusing a sync with errors.** `SyncAppState` in `controller/sync.go` stops before applying anything if the Application has a `ComparisonError` or `InvalidSpecError` condition, which is also how a failed source integrity check blocks a sync ([[02 - Supply Chain and Source Integrity]]).
10. **What the user sees.** Diff and resource responses pass through gitops-engine's `HideSecretData` (`gitops-engine/pkg/diff/diff.go`), which replaces Secret values before they leave the server.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Nobody can log in after disabling `admin` | SSO broken or misconfigured, and no other local account | Keep a documented break-glass path: re-enable `admin.enabled` with `kubectl` and set a new bcrypt hash in `admin.password` (with `admin.passwordMtime`) in `argocd-secret`, as `docs/faq.md` describes, under change control |
| New Applications show `application repo ... is not permitted in project 'default'` | `default` project locked down as intended | Move the Application to its team's project |
| A team's sync fails with `resource ...:ClusterRole is not permitted in project ...` | `clusterResourceWhitelist` empty for that project, as intended | Grant the specific kind in that project, or move the resource to a platform-owned project |
| CLI or UI unreachable after replacing the server NetworkPolicy | Ingress controller in a namespace the policy does not admit, or CLI users connecting by port-forward or directly | Fix the namespace label; document how operators reach the API |
| Webhooks stop refreshing applications | Server NetworkPolicy blocks the Git provider's path, or the webhook secret differs between provider and `argocd-secret` | Admit the ingress path; look for `GitHub webhook HMAC verification failed` (or the provider's equivalent) at security level 3 |
| All manifest generation fails after enabling repo-server mTLS | Secret missing `client.crt` or `client.key`, Deployments not restarted, or `--disable-tls` set on the repo server (`--client-ca-path cannot be used when --disable-tls is enabled`) | Complete the Secret, restart, remove `--disable-tls` |
| Repo-server calls fail with certificate errors after setting `*.repo.server.ca.cert.path` | The repo server still serves its self-signed certificate | Mount `argocd-repo-server-tls` issued by the CA the clients trust |
| Redis `NOAUTH` errors after a change | The `argocd-redis` Secret was recreated and components hold different passwords | Restart Redis and its clients together ([[07 - Redis and the Caching Layers]]) |
| Stock NetworkPolicies exist but any pod can reach Redis and the repo server | The CNI does not enforce NetworkPolicy | Enable enforcement in the CNI, then test from a pod in another namespace |
| An Application with inline Helm secrets leaks them in logs | API server payload logging of non-sensitive methods | Move secrets out of the spec; treat API server logs as sensitive |

## Debugging

- **Check a policy before you ship it.** `argocd admin settings rbac can role:team-payments sync applications 'payments/web' --policy-file argocd-rbac-cm.yaml` evaluates a local policy file; `argocd admin settings rbac validate` checks its syntax. Against the live server, `argocd account can-i sync applications payments/web`.
- **Who does the server think I am?** `argocd account get-user-info` prints the username and groups the server extracted with the configured `scopes`.
- **Project rules in effect.** `argocd proj get payments` shows sources, destinations, allowed and denied kinds, and configured source integrity methods.
- **Conditions on an Application.** `kubectl -n argocd get application web -o jsonpath='{.status.conditions}'` shows `InvalidSpecError` (project validation) and `ComparisonError` (manifest or integrity failures) with their messages.
- **Audit trail.** `kubectl -n argocd get events --field-selector involvedObject.kind=Application` shows `OperationStarted` and similar events with the initiating user, until they expire.
- **Security-tagged logs.** Filter Argo CD's JSON logs on the `security` field. Level 3 lines include `repository contains out-of-bounds symlink`, the webhook verification failures (`GitHub webhook HMAC verification failed`, `GitLab webhook token verification failed`, and the Bitbucket, Gogs and Azure DevOps equivalents in `util/webhook/scm.go`) and the content-type warning. Level 2 includes `user tried to ... application which they do not have access to`. The one level 4 line at v3.6.3 is `error removing generate manifest workdir` on the repo server (`reposerver/repository/repository.go`).
- **Is mTLS on?** The repo server logs `Generated ephemeral health-check client certificate (CN=...)` at startup when a client CA is configured (`docs/operator-manual/mtls.md`).
- **Is a NetworkPolicy enforced?** From a throwaway pod in another namespace, try to open a TCP connection to `argocd-redis:6379` and `argocd-repo-server:8081`. If it connects, the policy is not being enforced, whatever `kubectl get networkpolicy` says.
- **Login abuse.** `argocd_login_request_total{status="failure"}` on the API server metrics port.

## When to use which hardening level

| Situation | Minimum | Add |
|---|---|---|
| Personal lab, one user, no untrusted repositories | Patched release; delete the initial admin Secret | Anything else is practice |
| One team, production clusters | SSO with MFA, `admin` disabled, `default` project locked, team project with explicit destinations, webhook secrets, enforced NetworkPolicies, exported events | Narrowed controller ClusterRole; source integrity on the production repository |
| Several teams sharing one instance | All of the above, plus per-team projects and RBAC, empty `policy.default`, restricted `application.namespaces`, override required for revision syncs, tools you do not use disabled, repo-server mTLS | Sync impersonation (Beta), a dedicated Argo CD cluster, per-team repository credentials |
| Untrusted contributors can open pull requests that render (preview environments, CMP plugins) | All of the above, plus a strict ApplicationSet template that pins the project, and plugins only for trusted repositories | A separate Argo CD instance for untrusted rendering ([[06 - Threat Model - ApplicationSets with SCM Generators]]) |
| Regulated environment | All of the above, plus source integrity in `strict` mode, verified Argo CD release artefacts, Kubernetes audit logging of the `argocd` namespace, client IP logging at the proxy | Change control on `argocd-cm`, `argocd-rbac-cm` and AppProjects through Git |

## Sources

- `argo-cd` `docs/operator-manual/security.md` at v3.6.3
- `argo-cd` `docs/operator-manual/secret-management.md` ("Mitigating Risks of Secret-Injection Plugins") at v3.6.3
- `argo-cd` `docs/operator-manual/mtls.md` and `docs/operator-manual/tls.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cm.yaml`, `argocd-cmd-params-cm.yaml`, `argocd-rbac-cm.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/user-management/index.md` ("Disable admin user") at v3.6.3
- `argo-cd` `docs/user-guide/projects.md` ("The Default Project") at v3.6.3
- `argo-cd` `docs/user-guide/tool_detection.md` ("Disable built-in tools") at v3.6.3
- `argo-cd` `docs/getting_started.md` at v3.6.3
- `argo-cd` `docs/faq.md` ("I forgot the admin password, how do I reset it?") at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `docs/user-guide/commands/argocd_admin_settings_rbac_can.md` at v3.6.3
- `argo-cd` `assets/builtin-policy.csv` at v3.6.3
- `argo-cd` `manifests/cluster-rbac/application-controller/argocd-application-controller-clusterrole.yaml`, `manifests/cluster-rbac/server/argocd-server-clusterrole.yaml` at v3.6.3
- `argo-cd` `manifests/base/*/*-network-policy.yaml`, `manifests/base/repo-server/argocd-repo-server-deployment.yaml` at v3.6.3
- `argo-cd` `server/server.go`, `NewServer`, `enforceContentTypes`, `Authenticate`, at v3.6.3
- `argo-cd` `server/application/application.go`, `getAppEnforceRBAC`, at v3.6.3
- `argo-cd` `util/argo/argo.go`, `ValidatePermissions`, at v3.6.3
- `argo-cd` `server/application/application.go`, `validateAndNormalizeApp`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `refreshAppConditions`, at v3.6.3
- `argo-cd` `controller/state.go`, `CompareAppState`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, `validateSyncPermissions`, at v3.6.3
- `argo-cd` `reposerver/server.go`, `NewServer`, at v3.6.3
- `argo-cd` `reposerver/repository/repository.go` (security-tagged log lines), at v3.6.3
- `argo-cd` `util/webhook/scm.go` (webhook verification log lines), at v3.6.3
- `argo-cd` `util/settings/settings.go`, `InitializeSettings`, `RequireOverridePrivilegeForRevisionSync`, at v3.6.3
- `argo-cd` `common/common.go`, `SecurityField` and severity constants, at v3.6.3
- `argo-cd` `gitops-engine/pkg/diff/diff.go`, `HideSecretData`, at v3.6.3
- GitHub security advisories for `argoproj/argo-cd`, fetched from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30): GHSA-9766-5277-j5hr, GHSA-r642-gv9p-2wjj, GHSA-92mw-q256-5vwg, GHSA-9mrf-wvv5-62p9, GHSA-4439-h7jw-5cjj, GHSA-786q-9hcg-v9ff, GHSA-fmxq-cgp8-87wp, GHSA-jmvp-698c-4x3w, each at https://github.com/argoproj/argo-cd/security/advisories/<ID>

## Key takeaways

- Argo CD's documented model: JWT-only authentication (local sessions, SSO, project tokens), RBAC on group claims plus AppProject rules, TLS between components, a repo server with no Kubernetes privileges, a controller with cluster-admin rights by default, Git and webhook content treated as untrusted, sensitive data redacted, and Kubernetes Events as the sync audit trail.
- The controller and the API server are the crown jewels; the repo server is where untrusted content runs; Redis and the repo-server port are protected mainly by the network.
- Stock defaults (permissive `default` project, local `admin`, allow-all server ingress, no repo-server mTLS, optional webhook secrets, all tools enabled) are documented starting points, each worth a deliberate decision.
- Harden in layers: patch level, identity, authorization and projects, network and transport, manifest generation, credentials, cluster privileges, optional surfaces, audit.
- NetworkPolicies are controls only if the CNI enforces them, as GHSA-9766-5277-j5hr showed.
- Project checks run in the API server and again in the controller before every sync; failures surface as `InvalidSpecError` and block the sync.

## Common misconceptions

- **"Argo CD only reads Git, so it is low-risk."** It writes to every managed cluster with cluster-admin rights by default, and holds every credential needed to do so.
- **"The repo server has no Kubernetes token, so compromising it is harmless."** It sees every repository credential sent to it and decides what manifests the controller applies.
- **"The stock NetworkPolicies protect Redis and the repo server."** Only if the CNI enforces NetworkPolicy, and the `argocd-server` policy admits everything anyway.
- **"`role:readonly` as the default role is harmless."** It lets every authenticated user read every project's Applications, repositories, clusters and logs.
- **"A project is a security boundary on its own."** It is enforced by Argo CD's code with the controller's credentials; a bug or a bypass meets whatever the controller's ClusterRole allows, which is why impersonation or narrowed roles matter.
- **"Disabling `admin` is risky, so leave it on."** A shared superuser with a password that bypasses SSO and MFA is the bigger risk; plan a break-glass procedure instead.

## Self-check questions

1. Name the three kinds of token the security docs list, who issues each, and how each is revoked.
2. Where is AppProject compliance checked, and why is the API server's check not enough on its own?
3. What does the repo server have, and not have, that makes it both less and more dangerous than the controller?
4. Why did GHSA-9766-5277-j5hr matter even for installations that had the stock NetworkPolicies?
5. What changes when you set `application.sync.requireOverridePrivilegeForRevisionSync: "true"`, and why is it not the default?
6. Which log field and levels would you alert on, and give one line at each of levels 2, 3 and 4.
7. You disable local `admin`. What must exist first, and what is the break-glass path?

> [!success]- Answers
> 1. Local sessions issued by the API server after a password check (24-hour expiry; changing the admin password revokes existing admin tokens; logout revokes the session); SSO tokens issued by the identity provider through Dex or OIDC (provider handles expiry and revocation); project role tokens issued by the API server (configurable expiry; revoked by deleting the token ID from the project role).
> 2. In the API server on create and update (`argo.ValidatePermissions`), and in the controller on every refresh (`refreshAppConditions`) and at sync (`validateSyncPermissions`). Applications can be created with `kubectl` or by the ApplicationSet controller without passing through the API server, so the controller must check again.
> 3. It has no Kubernetes token and stores no credentials, so it cannot touch clusters directly. But it runs Helm, Kustomize, Jsonnet and plugins on tenant content, receives repository credentials with every request, and its output decides what the controller applies.
> 4. The reporter's CNI did not enforce NetworkPolicy without extra configuration, so any pod could reach Redis, which then had no password; editing the cached `mfst` entry (and recomputing its non-cryptographic hash) made Argo CD deploy chosen manifests.
> 5. Syncing to a revision other than the Application's `targetRevision` then needs `applications, override` instead of just `sync`. It defaults to false "in order to not break existing installations", though the example ConfigMap recommends true.
> 6. The `security` field: alert on 3 and above, review 2. Level 2: `user tried to sync application which they do not have access to: ...`. Level 3: `repository contains out-of-bounds symlink` or `GitHub webhook HMAC verification failed`. Level 4: `error removing generate manifest workdir: ...` on the repo server.
> 7. Working SSO with group claims mapped to an admin role, tested. Break-glass: an operator with Kubernetes access to the `argocd` namespace re-enables `admin.enabled` and writes a new bcrypt hash to `admin.password` in `argocd-secret` (`docs/faq.md`, "I forgot the admin password, how do I reset it?"), under change control and with the action recorded, then disables it again.

## Exercises

1. Read `manifests/base/server/argocd-server-network-policy.yaml` and the other stock policies at v3.6.3. Draw which pods can reach which ports, then redraw it after the example's server policy. Which operator workflows break?
2. Take your own `argocd-rbac-cm` and run every line through `argocd admin settings rbac can` for three representative users. Find one permission nobody intended.
3. Read `validateSyncPermissions` in `controller/sync.go` and `argo.ValidatePermissions` in `util/argo/argo.go`. List what each checks, and find one property checked in only one of them.
4. Design the narrowed ClusterRole for a managed cluster where Argo CD should manage only namespaces `payments`, `orders` and their Namespace objects. What breaks in the UI, and which resources can no longer be pruned?
5. Pick three advisories from [[09 - Past Argo Advisories and What They Teach]] that are not in this chapter's table, and add the hardening lesson each teaches to the right layer of the checklist.

## What changed in your mental model?

Before: Argo CD security means "turn on SSO and set some RBAC". After: Argo CD is a privileged control plane whose documented model puts trust in a few places (the controller's credentials, the API server's Secrets and signing key, the repo server's network position, the AppProject checks in code) and treats Git, remote content and webhooks as untrusted. Hardening is a sequence of deliberate decisions at each layer, each one moving a documented default, with patch level and enforced NetworkPolicies as the controls that published advisories show matter most.

## Can you explain this to a teammate?

A teammate asks why the platform team will not give their team `role:admin` "just for our own apps". In two minutes, explain what `role:admin` covers in the built-in policy, why project roles and per-project policies give them everything they need for their own Applications, and what an attacker who stole one of their sessions could do with each.

## Red-team this design

> A company runs one Argo CD for twenty teams. SSO works, but local `admin` stays enabled "for emergencies" with its password in a shared vault, and `argocd-initial-admin-secret` was never deleted. `policy.default` is `role:readonly` so that everyone can see everything. All Applications live in the `default` project "to keep things simple", and teams are separated by naming conventions. The controller keeps its stock ClusterRole on every cluster. The NetworkPolicies are the stock ones, on an EKS cluster where nobody checked NetworkPolicy enforcement. Webhook secrets are not set, and the API server is reachable from the internet. The instance is on a 3.4 release from early 2026.

What can go wrong?

> [!success]- Discussion
> - **Local `admin` and the initial Secret:** a shared superuser that bypasses SSO and MFA, with no attribution; anyone who can read Secrets in `argocd` has the password. Before the GHSA-4439-h7jw-5cjj fix, its login throttle could be bypassed by concurrent requests. Disable it and delete the Secret.
> - **`role:readonly` for everyone:** every engineer can read every team's Application specs, repositories, cluster list and logs.
> - **Everything in `default`:** any team can deploy from any repository to any cluster and namespace, including cluster-scoped kinds. Naming conventions are not enforcement.
> - **Stock controller ClusterRole:** whatever slips past project rules (or a bypass like GHSA-fmxq-cgp8-87wp) runs with cluster-admin rights.
> - **Unverified NetworkPolicy enforcement:** exactly the GHSA-9766-5277-j5hr situation; Redis and the repo server may be reachable from any pod.
> - **Public API server without webhook secrets:** anyone can trigger refreshes; the webhook endpoint has had several unauthenticated denial-of-service advisories.
> - **An old 3.4 release:** misses fixes published since (for example the October and November 2026 advisories, patched in 3.4.10, 3.4.11 and 3.4.15). Patch to the newest release of a supported minor line.
> - **Better design:** SSO only, per-team projects and RBAC, empty default role, locked `default` project, narrowed controller roles or impersonation, verified NetworkPolicy enforcement, webhook secrets, a patched release.

## Common interview and system-design question

*"You inherit an Argo CD installation shared by many teams. How do you assess and harden it?"* A strong answer starts with the privilege map: which component holds which credentials and what a compromise of each yields. It checks patch level against published advisories first, then identity (SSO, local `admin` off, scoped machine tokens), authorization (locked `default` project, per-team projects, empty default role, override for revision syncs), network (enforced NetworkPolicies, restricted server and metrics ingress, repo-server mTLS, Redis password), manifest generation (unused tools off, symlink checks and size limits on, plugins only for trusted repositories), credentials (least-privilege repository and cluster credentials, secrets out of specs), cluster privileges (narrowed roles or impersonation), optional surfaces off, and audit (exported events, security log alerts, proxy IP logging). Strong candidates mention that project checks run in the controller as well as the API server, and that NetworkPolicies need an enforcing CNI.

## What to build next

Do exercise 1 on your own installation; most teams find at least one pod that can reach Redis or the repo server. Then read [[02 - Supply Chain and Source Integrity]], which covers the controls on what goes into manifest generation: signed commits, pinned sources, and what Argo CD does not verify.

**Next:** [[02 - Supply Chain and Source Integrity]]
