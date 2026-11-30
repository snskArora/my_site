#argocd #security #threat-model #multi-tenancy #rbac

# Threat model: multi-tenant Argo CD

> [!abstract] What you will learn
> - What changes when one Argo CD serves several teams: the attacker is usually another tenant, a legitimate user who tries to reach past her own project.
> - What is worth protecting between tenants: their workloads and namespaces, cluster-scoped and platform-owned resources, the AppProjects that define every boundary, credentials, and each tenant's confidentiality inside Argo CD.
> - Where the tenant boundaries actually are: Argo CD RBAC per project, Kubernetes RBAC on tenant Application namespaces, `sourceNamespaces`, the AppProject's allow and deny lists, the identity used on the destination, and the components every tenant shares.
> - Twelve attack vectors, from reaching a privileged project through a namespace pattern to escalating through a permitted RoleBinding, adopting another tenant's resources, borrowing global credentials, abusing self-service, and outliving offboarding.
> - Which published advisories broke tenant isolation before, and which design choices (applications in any namespace, sync impersonation, project-scoped credentials, an instance per tenant) close each vector.
> - The detection signals and residual risks of sharing one control plane between teams that do not trust each other.

This model takes the design built in [[03 - Platform-Team Multi-Tenancy]] and attacks it from the inside. The method, IDs and ratings follow [[00 - How These Argo Threat Models Work]]. The control-plane vectors that do not depend on tenants (the public API, Redis, the `argocd` namespace in general) are in [[03 - Threat Model - Argo CD Control Plane]]; the shared renderer is in [[04 - Threat Model - Repo Server and Manifest Generation]]. The building blocks are explained in [[01 - AppProjects]], [[02 - The RBAC Model and Policy Language]], [[05 - Applications in Any Namespace]] and [[06 - Sync Impersonation and Multi-Tenant Designs]]; this chapter links them instead of repeating them.

## The system under review

Ravi's platform team runs one Argo CD v3.6.3 for several product teams. Each team is a tenant with one AppProject, rendered from a tenant file in the admin-only `platform-bootstrap` repository. The `shop` team (Asha) and the `pay` team (Mallory) each have:

- an AppProject (`shop`, `pay`) with `sourceRepos` limited to the team's repositories on `git.example.com`, destinations limited to the team's namespace on `staging` and `prod`, and project roles bound to the team's SSO group;
- a namespace on the hub (`apps-shop`, `apps-pay`) where team members write Application objects with `kubectl` or from their own app-of-apps, enabled through `application.namespaces: apps-*` and each project's `sourceNamespaces` ([[05 - Applications in Any Namespace]]);
- a namespace on each workload cluster (`shop`, `pay`), with quotas and network policy from the platform.

The controller, repo server, Redis, API server and ApplicationSet controller are shared by every tenant.

**In scope:** everything one tenant can do to another tenant or to the platform through Argo CD: the API with project roles, Application objects in tenant namespaces, AppProject enforcement, the identity used to apply, shared credentials, shared components as channels between tenants, self-service features, and tenant offboarding. **Out of scope, with the model that covers it:** tenant ApplicationSets and SCM or pull-request generators ([[06 - Threat Model - ApplicationSets with SCM Generators]], [[08 - ApplicationSet Security]]); code execution in the shared repo server ([[04 - Threat Model - Repo Server and Manifest Generation]]); attacks on the API server, Redis or the `argocd` namespace by non-tenants ([[03 - Threat Model - Argo CD Control Plane]]); isolation between tenant workloads at runtime (pod security, network policy, quotas), which Kubernetes enforces and the platform's namespace bundle configures ([[03 - Platform-Team Multi-Tenancy]]).

**Assumptions.** The default install of [[00 - How These Argo Threat Models Work]] (v3.6.3, `install.yaml`, SSO configured) with applications in any namespace enabled for `apps-*`. Sync impersonation, which the docs mark **Beta**, is off (`application.sync.impersonation.enabled` unset), so the controller applies with its own credentials. `policy.default` is unset. Repository credentials are a mix of project-scoped Secrets and one global credential template for `https://git.example.com/`. The ratings are for that design; the controls say what impersonation, project-scoped credentials and separate instances change.

The data flow diagram. Flows F1 to F8.

```mermaid
flowchart LR
    subgraph TEN["Zone: tenant pay (Mallory)"]
        MU(["pay developers: UI, CLI, kubectl"])
        MR[("pay repositories")]
    end
    subgraph PLAT["Zone: platform (Ravi)"]
        PB[("platform-bootstrap: tenant files, AppProjects")]
    end
    subgraph HUB["Zone: hub cluster"]
        API["argocd-server: Argo CD RBAC"]
        NSP[("apps-pay: pay's Application objects")]
        NSA[("argocd: AppProjects, credentials, config")]
        CTL["application-controller"]
        RS["repo-server (shared)"]
    end
    subgraph WL["Zone: workload clusters"]
        WP[("namespace pay")]
        WS[("namespace shop")]
        CW[("cluster-scoped and platform resources")]
    end
    MU -->|"F1 API calls with project role"| API
    MU -->|"F2 kubectl apply Applications"| NSP
    API -->|"F1 writes Applications"| NSP
    PB -->|"F7 AppProjects, namespaces, RBAC"| NSA
    CTL -->|"F3 read Application, resolve project, check sourceNamespaces"| NSP
    CTL -->|"F3 read AppProject and credentials"| NSA
    MR -->|"F8 content"| RS
    CTL -->|"F4 render with credentials the project permits"| RS
    CTL -->|"F5 apply as controller or impersonated account"| WP
    CTL -.->|"F5 only if the project lets it"| WS
    CTL -.->|"F5 only if the project lets it"| CW
    API -->|"F6 live view, patch, delete, logs"| WP
```

The dotted edges are the whole model. Every arrow from Mallory's zone ends at the AppProject check in the controller or at Argo CD RBAC in the API server. If either check is too wide, or can be bypassed by writing objects directly, the controller's own identity, cluster-admin by default, carries her manifests into `shop` or into the cluster itself.

## Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Other tenants' workloads and namespaces on the workload clusters | The direct target: deploy into, change, or delete another team's resources |
| A2 | Cluster-scoped and platform-owned resources: ClusterRoles, CRDs, admission webhooks, quotas and network policies in tenant namespaces | Control of these is control of every tenant on the cluster |
| A3 | The tenant boundary definitions: AppProjects, `argocd-rbac-cm`, `application.namespaces`, impersonation settings | Whoever edits them redraws every boundary at once |
| A4 | Credentials: project-scoped and global repository credentials, cluster credentials, project role tokens | Borrowed credentials read other tenants' code or reach their clusters |
| A5 | Each tenant's confidentiality inside Argo CD: Application names, specs, rendered manifests, diffs, events, pod logs | Visible to whoever Argo CD RBAC lets read them |
| A6 | Shared capacity: controller processors and sync parallelism, repo-server renders, Redis | One tenant's load is every tenant's delay |
| A7 | Attribution per tenant | Needed to tell which team, and which person, changed what |

## Actors

| ID | Actor | Position and capability |
|---|---|---|
| - | Asha, `shop` developer | Project role `shop:developers`; writes Applications in `apps-shop`; pushes to `shop` repositories |
| - | Ravi, platform admin | Owns `platform-bootstrap`, AppProjects and Argo CD configuration |
| - | Application controller | Applies every tenant's manifests, with its own credentials unless impersonation is enabled |
| M1 | Mallory as a `pay` developer through the API | Everything her project role allows; can craft any API call |
| M2 | Mallory with Kubernetes write access to `apps-pay` | Writes any Application spec there, including `operation` and finalizers; Argo CD RBAC is not consulted |
| M3 | Mallory as a `pay` repository writer | Puts any manifest, chart or kustomization in front of the renderer for project `pay` |
| M4 | Mallory as `pay`'s tenant admin | Self-service rights scoped to `pay`: project role tokens, `repositories, create` on `pay/*`, perhaps `clusters, create` on `pay/*` |
| M5 | A former `pay` member | Offboarded at the IdP, but may still hold tokens, sessions or repository access |
| M6 | Mallory controlling a namespace name | Can create namespaces on the hub through some self-service process, and so choose a name that matches a pattern |

## Trust boundaries

| ID | Boundary | Flows that cross it | What the receiving side must not assume |
|---|---|---|---|
| B1 | Tenant users to the Argo CD API | F1, F6 | That a project role's patterns cover only that project; that "read" grants reveal nothing about other tenants |
| B2 | Tenant Kubernetes writers to Application objects | F2 | That Application writes passed Argo CD RBAC or the API server's validation |
| B3 | Application namespace to AppProject | F3 | That an Application in a given namespace may use the project it names |
| B4 | AppProject to what is deployed | F4, F5 | That the project's lists express what the platform intended, or that a permitted kind is harmless |
| B5 | The identity used on the destination | F5 | That the controller's credential limits a tenant to its own namespace (it does not, unless impersonation is used) |
| B6 | Tenant to tenant inside Argo CD | All flows, logically | That shared components, global credentials and caches keep tenants apart |
| B7 | Tenant to tenant and to the platform on a shared workload cluster | F5 | That a resource name in a namespace belongs to one Application |
| B8 | Platform to tenants: who defines the boundaries | F7 | That only the platform team can change AppProjects, `sourceNamespaces` and project roles |

B6 has no line on the diagram; it is everything the tenants share. B8 is the meta-boundary: every other boundary is configuration that someone can edit.

## Attack vectors

| ID | Boundary, STRIDE | Attack vector | Assets |
|---|---|---|---|
| T1 | B3, B8; E | **Reaching a privileged project from a tenant namespace.** An Application in the control-plane namespace may use any project; an Application in `apps-pay` may use any project whose `sourceNamespaces` matches `apps-pay`. A tenant namespace listed in a privileged project (the docs warn against `default`), a pattern wider than intended (`team-*` matches `team-admin`; an unanchored regex matches anywhere), or self-service namespace creation that lets Mallory (M6) create a matching name, all hand her a project she should not have ([[05 - Applications in Any Namespace]]). Published precedent: the controller ignored `application.namespaces` when sharding was enabled (GHSA-6p4m-hw2h-6gmw, CVE-2023-22736), and the API server did not enforce `sourceNamespaces` (GHSA-2gvw-w6fj-7m3c, CVE-2024-31990) | A1, A2, A3 |
| T2 | B4; E | **A project wider than intended.** Destinations with `namespace: "*"` or another tenant's namespace, `argocd` as a destination ("Projects with access to the namespace in which Argo CD is installed effectively have admin-level privileges", `docs/operator-manual/cluster-bootstrapping.md`), a cluster-scoped whitelist that is broader than meant, a global project whose `sourceRepos` or `destinations` are appended to every tenant, and deny entries that veto less than they appear to ([[01 - AppProjects]]). Mallory (M2 or M3) needs no bug: she deploys what the project allows | A1, A2, A3 |
| T3 | B4, B5; E | **Escalation through a permitted kind.** The project's kind lists check what is applied, not what it means. A permitted `RoleBinding` in Mallory's namespace can bind any ClusterRole, because Kubernetes' escalation check runs against the controller's broad identity, not hers ([[01 - AppProjects]]). The same applies to any kind whose effect reaches beyond the namespace. With impersonation off, the controller's identity is what the destination sees | A1, A2 |
| T4 | B7; T, D | **Adopting or overwriting another tenant's or the platform's resources.** If two projects can reach the same namespace, or a tenant's manifests contain an object with the same kind and name as a platform object in its namespace (a quota, a default-deny policy), the controller applies it and reports only a `SharedResourceWarning` (`<kind>/<name> is part of applications <a> and <b>`, `controller/state.go`) unless the sync uses `FailOnSharedResource=true` ([[05 - Sync Options]]). Pruning by one Application can then delete what the other relies on | A1, A2 |
| T5 | B6; I | **Borrowing credentials across tenants.** A global credential template supplies credentials to every repository under its prefix, in every project; any project whose `sourceRepos` permits another team's private repository can render it with those credentials ([[08 - Private Repositories and Credential Templates]]). Published leaks of credentials across this boundary: repository credentials returned to project tokens (GHSA-786q-9hcg-v9ff, CVE-2025-55190), every cluster's credentials through the ApplicationSet cluster generator (GHSA-hr74-g9pw-j38m) | A4, A5 |
| T6 | B1, B6; I | **Seeing other tenants.** `policy.default: role:readonly` shows every tenant every Application, cluster, repository and project. Policy globs have no separator, so `team-a*` also matches `team-asha/...` and `team-a/*` matches every namespace's Applications of that project ([[02 - The RBAC Model and Policy Language]]). Published precedent: Application and cluster name enumeration through error messages (GHSA-2q5c-qw9c-fmvq, CVE-2022-41354; GHSA-3cqf-953p-h5cp, CVE-2024-36106) and proxy-extension RBAC that ignored the Application namespace (GHSA-g3ff-q88g-chrj) | A5 |
| T7 | B8, B1; E | **Self-service that widens the tenant's own boundary.** A tenant with `projects, update` edits its own AppProject; a tenant with Kubernetes write access to AppProjects, or to anything in `argocd`, is admin ([[03 - Threat Model - Argo CD Control Plane]], T6). Documented self-service also widens: every repository scoped to `pay` is appended to project `pay`'s `sourceRepos`, every cluster scoped to `pay` becomes an implicit destination with namespace `*`, and any member of a group listed in a project role may mint tokens for that role ([[01 - AppProjects]], [[03 - Local Users, Accounts and API Tokens]]) | A3, A4 |
| T8 | B2, B4; E, D | **Paths that skip or outlast the sync check.** Through `kubectl`, Mallory (M2) can write `operation` with inline manifests (still validated at sync), delete an Application with the resources finalizer to cascade-delete its resources, and write `status`, which the CRD does not protect ([[05 - Applications in Any Namespace]]). PreDelete and PostDelete hooks skipped project checks and were created with the controller's credentials (GHSA-fmxq-cgp8-87wp, CVE-2026-77459, fixed in 3.6.0-rc2, 3.5.4, 3.4.10 and 3.3.15). An ApplicationSet could be deleted through the API outside the allowed namespaces (GHSA-rvmf-gjc9-wjgq, fixed in 3.6.3, 3.5.9 and 3.4.15) | A1, A2 |
| T9 | B6; D, I | **Shared components as a channel between tenants.** Every tenant's renders run in one repo server ([[04 - Threat Model - Repo Server and Manifest Generation]]); every tenant's syncs share the controller's processors and `--kubectl-parallelism-limit` (default 20); every tenant's trees and manifests sit in one Redis. One tenant's huge or failing renders delay everyone's reconciliation, and one tenant's code execution in a shared component reaches everyone's data | A6, A5 |
| T10 | B5; E | **Impersonation that does not separate.** When impersonation (Beta) is enabled, a catch-all entry with a bare service-account name lets a tenant choose the namespace, and so the account, through `spec.destination.namespace`; unrestricted `impersonate` on Argo CD's identity lets a project entry name any account; enforcement turned off falls back to the controller's identity for projects without a match; the web terminal and the cluster cache are never impersonated ([[06 - Sync Impersonation and Multi-Tenant Designs]]) | A1, A2 |
| T11 | B2, B1; R | **Unattributable tenant changes.** Application writes in `apps-pay` go through Kubernetes, not the API server, so Argo CD's own logs and events do not name the person; a team app-of-apps applies changes as the controller; shared project tokens hide which pipeline acted | A7 |
| T12 | B1, B3, B6; S, E | **Outliving offboarding.** Group removal at the IdP takes effect only when the token is replaced; project role tokens and account tokens without expiry survive; a deleted tenant's namespace name still matches `application.namespaces` and a project's `sourceNamespaces` if someone recreates it; project-scoped credentials and AppProjects left behind keep working ([[04 - SSO in Argo CD]]) | A3, A4, A1 |

## Impact

Ratings follow [[00 - How These Argo Threat Models Work]], for the shared design described under the assumptions: applications in any namespace on, impersonation off, one global credential template.

| ID | If the attack succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Mallory deploys with a privileged project: any destination, any kind | Medium: needs a pattern or project mistake, which multi-tenant setups often contain | Critical |
| T2 | Mallory writes into other tenants' namespaces, the cluster scope or `argocd` | High: wide destinations and global projects are the most common misconfiguration | Critical when `argocd` or cluster scope is reachable, High otherwise |
| T3 | Cluster-admin on the destination from a namespaced grant | High with impersonation off and RBAC kinds permitted | Critical |
| T4 | Another tenant's or the platform's resources replaced or pruned | Medium: needs overlapping destinations or a platform-owned name | High |
| T5 | Other teams' private repositories read; credentials exposed | Medium with a broad template and loose `sourceRepos` | High |
| T6 | Tenants learn each other's applications, clusters and manifests | High where `policy.default` or broad globs are used | Medium |
| T7 | A tenant redraws its own boundary | Medium: depends on what self-service was granted | High to Critical |
| T8 | Resources deleted or created outside the project's intent | Low at v3.6.3 for the patched bugs; Medium for finalizer-driven deletion by namespace writers | High |
| T9 | All tenants slowed; with a code-execution bug, all tenants exposed | Medium | Medium for load, Critical with code execution |
| T10 | A tenant applies as a more privileged account | Medium where impersonation is enabled without care | High |
| T11 | No credible answer to "which person on which team changed this" | High | Medium |
| T12 | A former member keeps access, or a recreated namespace inherits a project | Medium | High |

## Controls

The design behind these controls, with a full implementation and review checklist, is in [[03 - Platform-Team Multi-Tenancy]]; the instance-wide settings are in the hardening checklist of [[01 - Argo CD Security Model and Hardening]].

| ID | Vectors | Control | Enforced at | How to test it |
|---|---|---|---|---|
| C1 | T1 | **Exact namespace names, never in privileged projects.** List each tenant namespace by exact name (or an anchored regex) in exactly one project's `sourceNamespaces`; never list tenant namespaces in `default` or any platform project; keep `application.namespaces` as narrow as the convention allows; make hub namespace creation a platform action | AppProjects, `argocd-cmd-params-cm`, Kubernetes (B3) | For each project, `kubectl -n argocd get appproject <p> -o jsonpath='{.spec.sourceNamespaces}'` lists only that tenant's namespaces |
| C2 | T2, T7 | **Projects as tight allow lists, owned by the platform.** Exact `sourceRepos`; destinations limited to the tenant's namespaces, never `argocd` or `*`; `clusterResourceWhitelist: []`; platform-owned namespaced kinds denied; global projects used only to add blacklists and sync windows; empty the `default` project ([[01 - AppProjects]]) | AppProjects, enforced by the controller (B4) | A test Application in project `pay` targeting `shop` or `argocd` gets an `InvalidSpecError` condition |
| C3 | T3, T10 | **A second boundary on the destination.** Enable sync impersonation (Beta) with enforcement on; one service account per tenant with the namespaced `admin` role or narrower; `namespace:name` form in every `destinationServiceAccounts` entry; `impersonate` limited with `resourceNames`; then narrow the controller's write rights as a separate, tested step. Deny `RoleBinding`, `Role` and other RBAC kinds in tenant projects unless the tenant account's own RBAC makes them safe ([[06 - Sync Impersonation and Multi-Tenant Designs]]) | Destination kube-apiserver and AppProjects (B5) | `kubectl auth can-i create clusterrolebindings --as=system:serviceaccount:pay:pay-deployer` answers `no`; a sync of a ClusterRoleBinding from `pay` fails |
| C4 | T4 | **One owner per resource.** Non-overlapping destinations; `FailOnSharedResource=true` in tenant sync options; platform-owned kinds denied in tenant projects and in the tenant service account's RBAC; alert on `SharedResourceWarning` | AppProjects, sync options, destination RBAC (B7) | A tenant manifest named like the platform's quota fails to sync |
| C5 | T5 | **Project-scoped credentials for tenant repositories.** No global credential template covering tenant URL prefixes; each tenant's repositories as Secrets with `project: <tenant>`; `sourceRepos` naming exactly the tenant's repositories; read-only credentials ([[08 - Private Repositories and Credential Templates]]) | Repository Secrets, AppProjects (B6) | An Application in `pay` that points at a `shop` repository is refused by `sourceRepos` and, if allowed by mistake, finds no credential |
| C6 | T6 | **Tenants read only their own projects.** `policy.default` unset; reads granted through project roles; object patterns end in `/` and include the namespace segment where needed (`pay/apps-pay/*`); run a release with the enumeration and extension-proxy fixes ([[02 - The RBAC Model and Policy Language]]) | API server RBAC (B1) | Logged in as a `pay` developer, `argocd app list`, `argocd proj list`, `argocd cluster list` and `argocd repo list` show only `pay`'s objects |
| C7 | T7, T1 | **The platform owns the boundary definitions.** AppProjects, `argocd-rbac-cm` and Argo CD settings only from the admin-reviewed repository; no tenant holds `projects, update`, Kubernetes write access to anything in `argocd`, or global `repositories`/`clusters` rights; project-scoped self-service granted deliberately, knowing that scoped repositories widen `sourceRepos` and scoped clusters become destinations | Argo CD RBAC, Kubernetes RBAC, Git review (B8) | `kubectl auth can-i create appprojects.argoproj.io -n argocd --as <tenant user>` answers `no`; `argocd admin settings rbac can` answers `No` for `projects update` on every tenant role |
| C8 | T8 | **Namespace writers are trusted with deletion.** Grant Kubernetes write access to `apps-<tenant>` only to people allowed to delete the tenant's workloads; protect production Applications with review in Git rather than direct `kubectl`; run a release with the delete-hook and ApplicationSet-delete fixes | Kubernetes RBAC on tenant namespaces, release level (B2) | `kubectl auth can-i delete applications.argoproj.io -n apps-pay --as <non-owner>` answers `no` |
| C9 | T9 | **Bound and, if needed, separate shared components.** Repo-server limits and replicas ([[05 - Manifest Generation at Scale]]); controller processors and sharding ([[06 - Performance Tuning]]); no tenant-selectable plugins without review; an Argo CD instance per tenant group when a shared repo server, controller and Redis are not an acceptable blast radius ([[03 - Hub-and-Spoke vs Instance per Cluster]]) | Deployment configuration, topology (B6) | One tenant's mass refresh leaves other tenants' reconciliation latency within target |
| C10 | T11 | **Attribution for tenant writes.** Kubernetes audit logging on `apps-*` namespaces; tenant Applications changed through Git with reviewed commits; one project token per pipeline, with expiry ([[04 - Logs, Tracing and Observability]]) | Kubernetes audit, Git, token issuance (B2, B1) | One change to a tenant Application can be traced to a person through the audit log or a commit |
| C11 | T12 | **An offboarding runbook.** Revoke project role tokens and rotate tenant repository credentials; delete the tenant's Applications, then its AppProject, hub namespace and project-scoped Secrets; remove the namespace from patterns; keep IdP token lifetimes short ([[03 - Platform-Team Multi-Tenancy]]) | Operations (B1, B3, B6) | After a drill, no token, Secret, namespace or project for the tenant remains, and recreating its namespace name reaches no project |

> [!danger] Production-critical
> In the default shared design, the AppProject is the only thing between a tenant and the controller's cluster-admin credential, and anyone who can write Application objects in a tenant namespace reaches that check with `kubectl`, without Argo CD RBAC. Treat every project field as a security setting, enable impersonation with a narrowed controller when tenants do not trust each other, and run an instance per trust level when even that is not enough.

## Detection signals

| ID | Vectors | Signal | Where it comes from | Starting threshold |
|---|---|---|---|---|
| D1 | T1 | Application conditions `application '<name>' in namespace '<ns>' is not permitted to use project '<project>'`; Applications outside `argocd` whose project lists more than one tenant namespace | Controller conditions (`argo.ErrProjectNotPermitted`); periodic scan of AppProjects | Any occurrence |
| D2 | T2, T3 | Sync failures `one or more synchronization tasks are not valid` or `namespace <ns> is not permitted in project '<project>'`; RoleBindings in tenant namespaces that reference ClusterRoles | Application conditions and operation state; destination audit log or a periodic scan | Any occurrence in a tenant project |
| D3 | T4 | `SharedResourceWarning` conditions (`<kind>/<name> is part of applications <a> and <b>`) | Controller conditions (`controller/state.go`) | Any occurrence involving two projects or a platform object |
| D4 | T5 | Applications whose `repoURL` belongs to another tenant; global credential templates covering tenant prefixes | Periodic scan of Applications and repository Secrets | Any occurrence |
| D5 | T6 | Repeated `user tried to <action> application which they do not have access to` warnings (`security: 2`) from one user across projects | API server logs (`getAppEnforceRBAC`) | More than a handful per user per hour |
| D6 | T7 | Changes to AppProjects, project roles, scoped repository or cluster Secrets, and the AppProject event `<user> created token` | Kubernetes audit log; Kubernetes events; Git history of `platform-bootstrap` | Any change not made by the platform pipeline |
| D7 | T8 | Deletions of Applications in tenant namespaces; Applications created with `operation` already set; PreDelete or PostDelete hooks in tenant repositories | Kubernetes audit log; repository scan | Any production deletion outside a change window |
| D8 | T9 | `argocd_repo_pending_request_total` and reconciliation latency dominated by one tenant's repositories or Applications | Repo-server and controller metrics ([[03 - Argo CD Metrics and Alerting]]) | One tenant above half of pending work for more than a few minutes |
| D9 | T10 | Sync failures `no matching service account found`; `destinationServiceAccounts` entries with `namespace: '*'` and a bare name; Roles granting `impersonate` without `resourceNames` | Application conditions; scans of AppProjects and destination RBAC | Any occurrence |
| D10 | T11 | Tenant Application changes with no matching Git commit or audit entry naming a person | Kubernetes audit log joined with Git history | Any occurrence in production |
| D11 | T12 | Tokens, sessions or audit entries for users no longer in the tenant's IdP group; a namespace created with a former tenant's name | Token lists (`argocd proj role get`), IdP audit, Kubernetes audit | Any occurrence after offboarding |

## Residual risks

| ID | Risk | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | Tenants share the controller, repo server, Redis and API server (T9) | Sharing is the point of one instance; only separate instances remove it | The platform owner, by choosing the topology |
| R2 | The AppProject is configuration, and configuration drifts (T1, T2, T7) | Every new field, global project or pattern is a chance to widen a tenant; reviews and scans narrow it, nothing removes it | The platform owner |
| R3 | The controller keeps broad read access and, until narrowed, broad write access (T3, T10) | The cluster cache watches with the controller's credential even with impersonation; the docs publish no minimal controller role at v3.6.3 | The platform owner |
| R4 | Kubernetes writers in tenant namespaces bypass Argo CD RBAC (T8, T11) | Applications in any namespace delegate authorization of Application writes to Kubernetes by design | Each tenant owner, for who they grant namespace access |
| R5 | Impersonation is Beta (T10) | No backward-compatibility guarantee; behaviour may change between releases ([[09 - Release Cadence, Support and Feature Maturity]]) | The platform owner |
| R6 | Data-plane isolation on shared workload clusters is outside Argo CD (T4) | Network policy, quotas and admission policy are Kubernetes features the platform must configure | The platform owner |

## Sources

- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go`, `IsAppNamespacePermitted`, `IsDestinationPermitted`, `IsGroupKindNamePermitted`, at v3.6.3
- `argo-cd` `util/argo/argo.go`, `GetAppProjectByName` (project-scoped repositories and clusters), `ErrProjectNotPermitted`, at v3.6.3
- `argo-cd` `controller/state.go` (`SharedResourceWarning`, "is part of applications"), at v3.6.3
- `argo-cd` `controller/sync.go`, `validateSyncPermissions`, at v3.6.3
- `argo-cd` `util/settings/settings.go` (`application.sync.impersonation.enabled`, `application.sync.impersonation.enforced`), and `util/settings/impersonation.go`, `DeriveServiceAccountToImpersonate`, at v3.6.3
- `argo-cd` `server/application/application.go`, `getAppEnforceRBAC`, at v3.6.3
- `argo-cd` `docs/operator-manual/app-any-namespace.md`, `docs/operator-manual/app-sync-using-impersonation.md`, `docs/operator-manual/cluster-bootstrapping.md`, `docs/user-guide/projects.md`, `docs/operator-manual/feature-maturity.md` at v3.6.3
- GitHub security advisories for `argoproj/argo-cd`, fetched from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30): GHSA-6p4m-hw2h-6gmw (CVE-2023-22736), GHSA-2gvw-w6fj-7m3c (CVE-2024-31990), GHSA-786q-9hcg-v9ff (CVE-2025-55190), GHSA-hr74-g9pw-j38m, GHSA-2q5c-qw9c-fmvq (CVE-2022-41354), GHSA-3cqf-953p-h5cp (CVE-2024-36106), GHSA-g3ff-q88g-chrj, GHSA-fmxq-cgp8-87wp (CVE-2026-77459), GHSA-rvmf-gjc9-wjgq

## Key takeaways

- In a shared Argo CD the attacker is usually another tenant: a legitimate user reaching past her own project.
- With applications in any namespace, Kubernetes RBAC on the tenant namespace replaces Argo CD RBAC for Application writes, and the AppProject becomes the only check between a tenant and the controller's credential.
- Namespace patterns, privileged projects, global projects and wide destinations widen tenants without any bug. Use exact names and allow lists, and keep `argocd` out of every tenant project.
- Project kind lists do not understand what a kind does. A permitted RoleBinding applied with the controller's identity can grant cluster-admin; impersonation with a narrowed controller is the second boundary.
- Global credential templates and broad `sourceRepos` let tenants render each other's private repositories. Scope credentials to projects.
- Shared components stay shared: one repo server, controller and Redis are a channel between tenants that only separate instances close.

## Common misconceptions

- **"Argo CD RBAC isolates tenants."** It governs the API. Tenants who write Application objects with `kubectl` never pass it; the AppProject and the destination identity do the isolating.
- **"An Application in a tenant's namespace deploys into that namespace."** The Application's own namespace has no relation to its destination; the project's `destinations` decide.
- **"If the project only allows namespaced kinds, the tenant cannot affect the cluster."** A RoleBinding is namespaced and can bind a ClusterRole; without impersonation the controller's identity makes that work.
- **"Impersonation removes the controller's power."** It changes the identity used for syncs, server-side diff, finalizer deletion and UI operations. The controller still watches with its own credential, and its write rights stay until you narrow them.
- **"Project-scoped self-service cannot widen a project."** Scoped repositories are appended to `sourceRepos` and scoped clusters become destinations with namespace `*`, by design.

## Self-check questions

1. Name two ways Mallory can end up using a privileged project from `apps-pay` without any Argo CD bug.
2. Why does a permitted `RoleBinding` in Mallory's namespace allow her to gain more than her namespace when impersonation is off?
3. What does the controller do when two Applications in different projects manage the same resource, and what turns that into a failed sync?
4. Which three independent mechanisms keep a tenant's Applications out of another tenant's namespace in the design of [[03 - Platform-Team Multi-Tenancy]]?
5. A tenant admin has `repositories, create` on `pay/*`. What does that change about project `pay` even though nobody edited the AppProject?
6. Which published advisories showed the namespace gates themselves failing, and what did each skip?

> [!success]- Answers
> 1. A privileged project (such as `default`) lists `apps-pay` or a pattern that matches it in `sourceNamespaces`; or a pattern like `apps-*` or an unanchored regex in a privileged project matches a namespace she can create. Also: write access to the `argocd` namespace, where Applications may use any project.
> 2. The project's kind lists only check that `RoleBinding` is allowed in that namespace. Kubernetes checks whether the identity creating the binding holds the permissions it grants, and that identity is the controller's, which has `*` on everything by default. So the binding to `cluster-admin` succeeds and gives her ServiceAccount cluster-wide rights.
> 3. It applies the object and sets a `SharedResourceWarning` condition naming both Applications. The sync option `FailOnSharedResource=true` makes such a sync fail instead.
> 4. The AppProject's `destinations` (checked by the controller at every refresh and sync), sync impersonation of a tenant service account whose Kubernetes RBAC covers only its namespace, and Kubernetes RBAC on who may write Application objects in each tenant namespace (with `sourceNamespaces` tying that namespace to one project).
> 5. Every repository she registers with `project: pay` is appended in memory to project `pay`'s `sourceRepos`, so `pay` may now deploy from it. It does not show in the AppProject object.
> 6. GHSA-6p4m-hw2h-6gmw (CVE-2023-22736): with sharding enabled, the controller did not enforce `application.namespaces`. GHSA-2gvw-w6fj-7m3c (CVE-2024-31990): the API server did not enforce a project's `sourceNamespaces`. GHSA-rvmf-gjc9-wjgq: the ApplicationSet delete API ignored the allowed ApplicationSet namespaces.

## Exercises

1. For an installation you know, list every AppProject's `sourceNamespaces`, `destinations` and cluster-scoped whitelist. Mark every entry that matches more than one tenant, the `argocd` namespace, or a pattern someone else could create.
2. Write the Kubernetes RBAC for a tenant service account that impersonation could use for `pay`. Then list what the tenant could still do to `shop` if the AppProject were wrong, and what it could not.
3. Read `GetAppProjectByName` in `util/argo/argo.go` at v3.6.3 and describe, for each kind of project-scoped Secret, how it changes the effective project.
4. Design an offboarding drill for one tenant: the order of steps, and the checks that prove nothing remains.
5. Decide, with arguments, at what point your organisation should move from one shared instance to an instance per tenant group. Use R1 and the costs from [[03 - Hub-and-Spoke vs Instance per Cluster]].

## What changed in your mental model?

Before: multi-tenancy in Argo CD means one AppProject and one RBAC role per team. After: a tenant boundary is a stack of separate checks (Argo CD RBAC for the API, Kubernetes RBAC for Application objects, `sourceNamespaces`, the AppProject's lists, the identity on the destination), each of which can be widened by configuration or bypassed by writing objects directly, on top of components that every tenant shares. Isolation is as strong as the weakest of those layers, and the controller's credential is what a mistake hands over.

## Can you explain this to a teammate?

A teammate proposes letting every team create Applications in its own hub namespace "because the AppProject will keep them in line". In two minutes, explain what changes about authorization (Kubernetes RBAC instead of Argo CD RBAC), why the AppProject now has to be perfect, and what impersonation adds behind it.

## Red-team this design

> Ravi enables applications in any namespace with `application.namespaces: team-*` and gives each team a namespace `team-<name>` on the hub, which teams create themselves through a self-service portal. Each team's AppProject lists `sourceNamespaces: [team-*]` "to keep the projects identical", destinations `{server: "*", namespace: "team-<name>*"}`, and allows `Role` and `RoleBinding` "so teams can manage their own access". One global credential template covers `https://git.example.com/`. `policy.default` is `role:readonly` so everyone can help debug. Impersonation is not enabled.

What can go wrong?

> [!success]- Discussion
> - **`sourceNamespaces: [team-*]` in every project (T1):** every team namespace can use every team's project. Mallory creates Applications in her namespace that name `shop`'s project and deploy into `shop`'s namespaces.
> - **Self-service namespaces plus a prefix pattern (T1, M6):** anyone who can create `team-anything` is enabled; if a platform project ever lists `team-*`, it is handed over.
> - **`namespace: "team-<name>*"` destinations (T2):** `team-pay*` also matches `team-payroll`, another team's namespace.
> - **`RoleBinding` allowed with no impersonation (T3):** a tenant binds `cluster-admin` to its own ServiceAccount; the controller's identity makes Kubernetes accept it.
> - **One global credential template (T5):** any project allowed to point at another team's repository renders it with the platform's credentials.
> - **`policy.default: role:readonly` (T6):** every tenant reads every other tenant's applications, manifests, clusters and repositories.
> - **The fix:** exact `sourceNamespaces` per project, hub namespaces created by the platform, exact destinations, RBAC kinds denied or impersonation with a namespaced tenant account and a narrowed controller, project-scoped credentials, and no default role.

## Common interview and system-design question

*"How would you let many teams deploy through one Argo CD without letting them affect each other?"* A strong answer separates the layers: SSO and Argo CD RBAC with project roles per team for the API; a decision about whether teams write Application objects directly (applications in any namespace), and if so, exact `sourceNamespaces` and Kubernetes RBAC on those namespaces; one AppProject per team as a tight allow list of repositories, destinations and kinds, owned by the platform in Git; sync impersonation of a per-team service account with namespaced rights, with the controller's own write access narrowed; project-scoped credentials; protection of platform-owned resources with `FailOnSharedResource` and denied kinds; and data-plane isolation through quotas and network policy. It names what stays shared (repo server, controller, Redis) and when that justifies an instance per tenant group, and it treats offboarding and attribution as part of the design.

## What to build next

Turn the security review checklist of [[03 - Platform-Team Multi-Tenancy]] and exercise 1 into a script that reads every AppProject and fails if a project's `sourceNamespaces` or `destinations` match another tenant or `argocd`, or if a tenant project allows RBAC kinds without impersonation. Then read [[06 - Threat Model - ApplicationSets with SCM Generators]], which adds the last self-service path: Applications generated from what an SCM provider reports.

**Next:** [[06 - Threat Model - ApplicationSets with SCM Generators]]
