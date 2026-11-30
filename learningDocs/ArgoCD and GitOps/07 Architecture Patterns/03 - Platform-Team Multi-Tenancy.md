#argocd #patterns #multi-tenancy #rbac #multi-cluster

# Platform-team multi-tenancy

> [!abstract] What you will learn
> - The architecture of a shared Argo CD run by a platform team for many product teams: what each team owns, what the platform owns, and which component enforces each line between them.
> - Three choices to make first: where tenants write their Applications, how strong the isolation must be, and whether tenants share clusters.
> - Eight trust boundaries, including the ones without a line on any diagram: tenant to tenant inside a shared component, and tenant to the platform's own configuration.
> - The two flows that matter: onboarding a tenant as one reviewed change, and a tenant deploying without involving the platform team.
> - Where each decision lives, from "who is this person" to "with whose Kubernetes permissions is this applied".
> - A complete example: a tenant file, the ApplicationSets that turn it into an AppProject, namespaces, quotas and service accounts, and the tenant's own ApplicationSet.
> - Implementation and security review checklists, and when to give a tenant its own instance instead.

## The problem

Ravi's platform team runs one Argo CD on `in-cluster` that deploys to shared clusters `staging` and `prod`. A dozen product teams use it: Asha's `shop` team, a `pay` team, a data team. Each team wants to deploy its own services, from its own repositories, whenever it likes, without opening a ticket. Each team also wants assurance that no other team can touch its workloads. The platform team wants the add-ons, the cluster-wide resources and Argo CD itself to stay out of every team's reach, and wants onboarding team number thirteen to be a pull request, not a week of manual work.

Argo CD has every building block, and Module 02 explains each one: AppProjects ([[01 - AppProjects]]), the RBAC model ([[02 - The RBAC Model and Policy Language]]), SSO groups ([[04 - SSO in Argo CD]]), Applications in any namespace ([[05 - Applications in Any Namespace]]), sync impersonation ([[06 - Sync Impersonation and Multi-Tenant Designs]]) and ApplicationSet security ([[08 - ApplicationSet Security]]). [[06 - Sync Impersonation and Multi-Tenant Designs]] already lists five designs from "shared instance, API-only tenants" to "an instance per tenant". This pattern picks the most common target, a shared instance with self-service tenants, and assembles it end to end: who writes what, where each check runs, how a tenant is onboarded, and what remains shared.

The Kubernetes multi-tenancy guide frames the goal: "hard" multi-tenancy "is often used to describe cases where the tenants do not trust each other", while "'hardness' or 'softness' is better understood as a broad spectrum" (Kubernetes documentation, "Multi-tenancy"). A shared Argo CD sits towards the soft end, because its controller, repo server and Redis serve every tenant. The design below makes it as hard as one instance can be, and the last sections say when that is not enough.

## Architecture

```mermaid
flowchart TB
    subgraph People["People and CI"]
        AS["Asha and the shop team (SSO group shop-developers)"]
        RV["Ravi and the platform team (SSO group platform-admins)"]
    end
    subgraph Git["git.example.com"]
        PB["platform-bootstrap: tenants/*.yaml, charts, ApplicationSets (admin only)"]
        SD["shop/shop-deploy (shop team only)"]
    end
    subgraph Hub["in-cluster: Argo CD"]
        NSA["namespace argocd: AppProjects, platform ApplicationSets, argocd-cm, argocd-rbac-cm"]
        NST["namespace apps-shop: shop's ApplicationSet and Applications"]
        API["argocd-server: SSO, RBAC"]
        CTRL["application controller"]
        ASC["ApplicationSet controller"]
        RS["repo server (shared by every tenant)"]
    end
    subgraph WL["staging and prod clusters"]
        NSS["namespace shop: quota, limits, default-deny network policy, ServiceAccount shop-deployer"]
        NSP["namespace pay"]
        ADD["platform add-ons, cluster-scoped resources"]
    end
    RV -->|"PR, admin review"| PB
    AS -->|"push"| SD
    AS -->|"UI and CLI as project role shop:developers"| API
    PB -->|"root and platform ApplicationSets render tenant objects"| NSA
    PB -->|"tenant namespace bundle per cluster"| NSS
    SD -.->|"read by shop's ApplicationSet"| ASC
    ASC -->|"Applications forced into apps-shop"| NST
    NST --> CTRL
    CTRL -->|"checks project shop, sourceNamespaces"| NSA
    CTRL -->|"manifests"| RS
    CTRL -->|"sync impersonating shop:shop-deployer"| NSS
```

Two repositories, two kinds of writer. `platform-bootstrap` is admin-only and holds the definition of every tenant: one small data file per team. Everything a tenant may do follows from that file, rendered by platform ApplicationSets into an AppProject, a tenant namespace for Application objects on the hub, and a namespace bundle on every workload cluster. `shop-deploy` belongs to the `shop` team; it can contain anything, because every object rendered from it is checked against project `shop` and applied with the permissions of `shop-deployer`.

### Three choices to make first

| Choice | Options | Pros | Cons |
|---|---|---|---|
| Where tenants write Application objects | A. Platform-written per-team ApplicationSet in `argocd`, team data only ([[01 - App of Apps vs ApplicationSets]]). B. Tenant namespace on the hub (`apps-shop`) with Applications and ApplicationSets in any namespace. C. API and UI only | A needs no any-namespace setup and keeps every template under platform review. B is real self-service: teams write any Application spec, and `sourceNamespaces` is a second check behind them. C is simplest and every write passes Argo CD RBAC | A limits teams to what the template exposes. B needs any-namespace configured for the API server, controller, notifications and ApplicationSet controllers, plus the SCM controls for tenant ApplicationSets. C has no declarative self-service |
| How strong the isolation is | 1. AppProject only. 2. AppProject plus sync impersonation (**Beta**) with the controller's write rights narrowed. 3. An Argo CD instance per tenant | 1 is cheapest. 2 adds Kubernetes RBAC as an independent second boundary for writes. 3 separates controller, repo server, Redis and credentials | 1 leaves the controller's cluster-wide credential as the only thing behind a project mistake. 2 is Beta and the controller keeps broad read rights. 3 multiplies upgrades and monitoring |
| Whether tenants share clusters | Namespace per tenant on shared clusters, or a cluster per tenant (optionally a project-scoped cluster) | Shared clusters are cheaper and are where Argo CD's project model fits naturally | Shared clusters need quotas, network policy and admission policy for data-plane isolation; dedicated clusters need fleet tooling ([[04 - Fleet Management Across Many Clusters]]) |

This chapter builds B, 2 and shared clusters. The example notes where A or 1 would differ.

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Ravi (platform admin) | Owns `platform-bootstrap`, Argo CD configuration, AppProjects, cluster add-ons | Everything on the platform, through review | Day-to-day changes inside tenant namespaces |
| Asha (`shop` developer) | Owns `shop-deploy` and the `apps-shop` namespace | Anything inside project `shop` | Other tenants, AppProjects, Argo CD configuration, cluster-scoped resources |
| Mallory | A malicious member of the `pay` team, or anyone who compromises a tenant's repository | Exactly what `pay` is trusted for | Anything outside project `pay` |
| Application controller | Reconciles every Application | Enforcing projects on every refresh and sync | Being the only boundary: it is shared and, by default, cluster-admin |
| Repo server | Renders every tenant's manifests | Rendering | Isolation between tenants' renders: they run in the same component ([[04 - The Repo Server]]) |
| ApplicationSet controller | Turns tenant ApplicationSets into Applications | Forcing them into the ApplicationSet's namespace | Deciding what a tenant may read: `tokenRef` Secrets and the cluster list ([[08 - ApplicationSet Security]]) |
| Destination kube-apiserver | Authorises every write | Enforcing the impersonated service account's RBAC | Knowing which tenant asked, beyond that account |

The boundaries:

1. **Person to Argo CD API.** SSO decides who Asha is and which groups she has; Argo CD RBAC decides what she may do through the API ([[04 - SSO in Argo CD]]). Project roles bind `shop-developers` to `shop/*` only. A `policy.default` of `role:readonly` would show every tenant every other tenant's Applications, clusters, repositories and projects (`assets/builtin-policy.csv`), so a multi-tenant instance leaves it unset or uses a narrow role.
2. **Tenant namespace to project.** Kubernetes RBAC decides who may write Application and ApplicationSet objects in `apps-shop`; for those writers Argo CD RBAC does not apply at all. The controller reconciles an Application outside `argocd` only if its project lists that namespace in `sourceNamespaces` (`AppProject.IsAppNamespacePermitted`), so `apps-shop` can reach project `shop` and nothing else ([[05 - Applications in Any Namespace]]).
3. **The control-plane namespace.** Write access to Applications, ApplicationSets or AppProjects in `argocd` is admin: Applications there may use any project, and `kubectl` skips the API server's checks. No tenant gets Kubernetes write access to `argocd`, and no tenant project lists `argocd` in `destinations` or `sourceNamespaces`; the cluster bootstrapping docs warn that "Projects with access to the namespace in which Argo CD is installed effectively have admin-level privileges".
4. **Project to what is deployed.** Project `shop` limits sources to `shop-deploy`, destinations to namespace `shop` on `staging` and `prod`, cluster-scoped kinds to none, and denies the namespaced kinds the platform owns ([[01 - AppProjects]]). Editing an AppProject widens every boundary at once, so AppProjects live in `platform-bootstrap` and tenants hold neither Kubernetes write access to them nor `projects, update` in Argo CD RBAC.
5. **Controller to destination cluster.** With impersonation enabled and enforced, every sync, server-side diff and cascade deletion for project `shop` is authorised as `shop:shop-deployer` ([[06 - Sync Impersonation and Multi-Tenant Designs]]). That account has the Kubernetes `admin` role in namespace `shop` only, which "does not allow write access to resource quota or to the namespace itself" (Kubernetes documentation, "Using RBAC Authorization"). This boundary holds even if the project has a gap.
6. **Tenant to tenant on a shared cluster.** Namespaces, quotas and network policies, owned by the platform. The Kubernetes guide: "By default, all pods in a Kubernetes cluster are allowed to communicate with each other", and resource quotas keep "_noisy neighbor_ issues from affecting other tenants that share a control plane". Argo CD does none of this; the platform's namespace bundle does.
7. **Tenant to tenant inside Argo CD.** The controller, repo server, Redis and ApplicationSet controller are shared. A tenant's render runs next to everyone else's, global repository credentials are usable by any project whose `sourceRepos` match, and the cluster generator lists every registered cluster. Project-scoped repository credentials, no tenant-installed config management plugins, and the ApplicationSet controls narrow this; only an instance per tenant removes it.
8. **Tenant to platform objects in its own namespace.** If a tenant's manifests contain an object with the same name as one the platform put in namespace `shop` (the quota, the default-deny policy), Argo CD applies it unless something stops it. The controller reports a `SharedResourceWarning` ("... is part of applications ... and ...", `controller/state.go`); the sync option `FailOnSharedResource=true` makes such a sync fail ([[05 - Sync Options]]), and denying those kinds in the project and in `shop-deployer`'s RBAC stops it at two layers.

## Request and data flow

### Onboarding a tenant

```mermaid
sequenceDiagram
    participant R as "Ravi"
    participant G as "platform-bootstrap"
    participant AS as "ApplicationSet controller"
    participant C as "application controller"
    participant H as "in-cluster (argocd, apps-shop)"
    participant W as "staging and prod"
    R->>G: "PR adds tenants/shop.yaml, admin review, merge"
    G-->>AS: "Git files generator sees a new file"
    AS->>H: "create Application tenant-shop-argocd (project platform-tenants)"
    AS->>H: "create Applications tenant-shop-staging, tenant-shop-prod"
    C->>H: "sync tenant-shop-argocd: AppProject shop, namespace apps-shop, Role for shop-developers"
    C->>W: "sync tenant-shop-staging and -prod: namespace shop, quota, limits, network policy, ServiceAccount, RoleBindings"
    Note over R,W: "Asha can now push to shop-deploy and create Applications in apps-shop"
```

One reviewed file is the whole onboarding. The platform ApplicationSets hard-code their project (`platform-tenants`) and read only `platform-bootstrap`, which only admins can change, so the "admins must control all sources of truth" rule of `docs/operator-manual/applicationset/Security.md` holds. Project `platform-tenants` may write AppProjects into `argocd`, so it is an admin project, reachable only from admin-reviewed input.

`application.namespaces` is read at startup, and adding a namespace to an explicit list means restarting the API server, the controller and the notifications controller ([[05 - Applications in Any Namespace]]). A naming convention with one glob, such as `apps-*`, avoids a restart per tenant. The price is that any namespace matching the glob is a candidate, so `sourceNamespaces` on each project, which names exactly one namespace, is what keeps tenants apart.

### A tenant deploying

```mermaid
sequenceDiagram
    participant A as "Asha"
    participant G as "shop-deploy"
    participant AS as "ApplicationSet controller"
    participant C as "application controller"
    participant RS as "repo server"
    participant K as "prod kube-apiserver"
    A->>G: "push apps/cart/envs/prod (team review)"
    G-->>AS: "Git generator in shop's ApplicationSet (namespace apps-shop)"
    AS->>AS: "render, force namespace apps-shop, project shop must exist"
    AS->>C: "Application apps-shop/shop-cart-prod"
    C->>C: "project shop permits namespace apps-shop? source? destination?"
    C->>RS: "generate manifests"
    C->>C: "every resource kind permitted by project shop?"
    C->>K: "apply, Impersonate-User: system:serviceaccount:shop:shop-deployer"
    K-->>C: "allowed only inside namespace shop"
```

Nobody on the platform team took part. If Asha's ApplicationSet named project `pay`, the controller would refuse the generated Applications, because project `pay` does not list `apps-shop` in `sourceNamespaces`. If her manifests contained a ClusterRole, project `shop` would refuse the sync task. If both failed, the API server of `prod` would refuse the write, because `shop-deployer` has no cluster-scoped rights.

## Where decisions live

| Decision | Lives in | Mechanism | Owner |
|---|---|---|---|
| Which teams exist and what they may use | `platform-bootstrap/tenants/*.yaml` | Reviewed data rendered by platform ApplicationSets | Platform |
| Who a person is and their groups | Identity provider, through SSO | `groups` claim | Identity team |
| What a person may do through the API | Project roles and `argocd-rbac-cm` | Casbin policy ([[02 - The RBAC Model and Policy Language]]) | Platform, rendered from the tenant file |
| Who may write Application objects for `shop` | Kubernetes RBAC in `apps-shop` | Role and RoleBinding for `shop-developers` and the team's CI | Platform, rendered |
| Which project those objects may use | Project `shop` `sourceNamespaces` | `IsAppNamespacePermitted` in the controller | Platform |
| What may be deployed, from where, to where | Project `shop` | Sources, destinations, resource allow and deny lists | Platform |
| With whose Kubernetes rights it is applied | Project `shop` `destinationServiceAccounts`, `shop-deployer`'s RoleBindings | Kubernetes impersonation (**Beta** in Argo CD) | Platform |
| How much a tenant may consume | ResourceQuota and LimitRange in `shop` | Kubernetes admission | Platform |
| Who may talk to the tenant's pods | NetworkPolicy in `shop` | CNI enforcement | Platform default-deny; tenant additions within it |
| Which repository credentials a tenant can use | Project-scoped repository Secrets | `project` field in the Secret (`docs/user-guide/projects.md`) | Platform, or the tenant with `repositories, create` scoped to its project |
| Which services exist and what they run | `shop-deploy` | Anything within the boundaries above | Tenant |
| Notification destinations for the tenant | `argocd-notifications-cm` in `apps-shop`, with self-service notifications | `notificationscontroller.selfservice.enabled` ([[01 - Notifications]]) | Tenant |

## Example

The tenant file Ravi merges to onboard `shop`. It is data, not a Kubernetes object, and it is the only per-tenant input:

```yaml
# platform-bootstrap/tenants/shop.yaml
tenant: shop
ssoGroups:
  developers: example.com:shop-developers
  release: example.com:shop-release
repos:
  - https://git.example.com/shop/shop-deploy.git
quota:
  cpu: "20"
  memory: 40Gi
```

The platform ApplicationSet that renders the hub-side objects for every tenant. The project is fixed, the source is the admin repository, and the tenant file supplies only values:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: tenant-argocd
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - git:
        repoURL: https://git.example.com/platform/platform-bootstrap.git
        revision: main
        files:
          - path: tenants/*.yaml
  syncPolicy:
    applicationsSync: create-update
    preserveResourcesOnDeletion: true
  template:
    metadata:
      name: 'tenant-{{.tenant}}-argocd'
    spec:
      project: platform-tenants
      source:
        repoURL: https://git.example.com/platform/platform-bootstrap.git
        targetRevision: main
        path: charts/tenant-argocd
        helm:
          valueFiles:
            - '../../tenants/{{.tenant}}.yaml'
      destination:
        name: in-cluster
        namespace: argocd
      syncPolicy:
        automated:
          enabled: true
          prune: false
          selfHeal: true
```

`create-update`, `preserveResourcesOnDeletion: true` and `prune: false` mean that deleting a tenant file, or a bad merge that empties `tenants/`, never deletes an AppProject or a tenant namespace. Offboarding is a deliberate runbook ([[06 - Controlling Resource Modification and Deletion]]). A sibling ApplicationSet, `tenant-namespaces`, combines the same files with a cluster generator (`tier: workload`) in a matrix and renders `charts/tenant-namespace` once per tenant and cluster, as in [[01 - App of Apps vs ApplicationSets]].

What `charts/tenant-argocd` renders for `shop`. First the AppProject, the heart of the design:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: shop
  namespace: argocd
spec:
  description: Tenant shop. Rendered from platform-bootstrap/tenants/shop.yaml; do not edit.
  sourceRepos:
    - https://git.example.com/shop/shop-deploy.git
  sourceNamespaces:
    - apps-shop
  destinations:
    - name: staging
      namespace: shop
    - name: prod
      namespace: shop
  clusterResourceWhitelist: []
  namespaceResourceBlacklist:
    - group: ""
      kind: ResourceQuota
    - group: ""
      kind: LimitRange
    - group: networking.k8s.io
      kind: NetworkPolicy
  destinationServiceAccounts:
    - server: '*'
      namespace: shop
      defaultServiceAccount: shop:shop-deployer
  roles:
    - name: developers
      groups:
        - example.com:shop-developers
      policies:
        - p, proj:shop:developers, applications, get, shop/*, allow
        - p, proj:shop:developers, applications, sync, shop/*, allow
        - p, proj:shop:developers, logs, get, shop/*, allow
        - p, proj:shop:developers, applicationsets, get, shop/*, allow
```

Points to notice:

- `sourceNamespaces` names exactly one namespace, and never `argocd`.
- `clusterResourceWhitelist: []` means no cluster-scoped kind is allowed. Namespaced kinds are open unless listed, so the blacklist names the kinds the platform owns in `shop` ([[01 - AppProjects]]). In this design the platform renders network policies the tenant asks for in its tenant file; a team that should manage its own would get `NetworkPolicy` removed from the list and keep the platform's default-deny under a name the tenant cannot reuse (boundary 8).
- `destinationServiceAccounts` uses the explicit `namespace:name` form, as [[06 - Sync Impersonation and Multi-Tenant Designs]] recommends for wildcard entries; the destinations keep namespace `shop` the only match.
- The roles grant `get`, `sync` and logs, but no `create`, `update` or `delete` on Applications through the API: the team creates Applications declaratively in `apps-shop`. No role grants `projects, update`, `exec` or anything on clusters or repositories.

Then the hub namespace for the tenant's Application objects and the Kubernetes RBAC that lets the team and its CI write them:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: apps-shop
  labels:
    platform.example.com/tenant: shop
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: argocd-objects-editor
  namespace: apps-shop
rules:
  - apiGroups: ["argoproj.io"]
    resources: ["applications", "applicationsets"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: shop-developers-argocd-objects
  namespace: apps-shop
subjects:
  - apiGroup: rbac.authorization.k8s.io
    kind: Group
    name: example.com:shop-developers
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: argocd-objects-editor
```

The Role deliberately excludes Secrets: `apps-shop` holds only Argo CD objects. SCM and pull request generators read their `tokenRef` Secret from the ApplicationSet's own namespace, so keeping Secrets out of tenant namespaces, and disabling those generators in the configuration below, closes the Secret-to-URL channel ([[08 - ApplicationSet Security]]).

What `charts/tenant-namespace` renders on each workload cluster:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: shop
  labels:
    platform.example.com/tenant: shop
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: platform-quota
  namespace: shop
spec:
  hard:
    requests.cpu: "20"
    requests.memory: 40Gi
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: platform-default-deny
  namespace: shop
spec:
  podSelector: {}
  policyTypes: ["Ingress"]
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: shop-deployer
  namespace: shop
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: shop-deployer-admin
  namespace: shop
subjects:
  - kind: ServiceAccount
    name: shop-deployer
    namespace: shop
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: admin
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: argocd-impersonate-shop-deployer
  namespace: shop
rules:
  - apiGroups: [""]
    resources: ["serviceaccounts"]
    verbs: ["impersonate"]
    resourceNames: ["shop-deployer"]
```

The last Role is bound (binding not shown) to the identity Argo CD uses for that cluster: the credential in the cluster Secret for `staging` or `prod`. Both the controller (for syncs) and the API server (for UI operations, which also impersonate) connect with that credential ([[06 - Sync Impersonation and Multi-Tenant Designs]]). `resourceNames` limits it to this one account.

Instance-wide settings. Applications and ApplicationSets are accepted from `apps-*` namespaces, SCM generators are off because no tenant needs them, the ApplicationSet policy is fixed for everyone, and impersonation is on and enforced:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
data:
  application.namespaces: apps-*
  applicationsetcontroller.namespaces: apps-*
  applicationsetcontroller.enable.scm.providers: "false"
  applicationsetcontroller.policy: create-update
  notificationscontroller.selfservice.enabled: "true"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
data:
  application.sync.impersonation.enabled: "true"
  application.sync.impersonation.enforced: "true"
  exec.enabled: "false"
```

`applicationsetcontroller.policy: create-update` stops tenant ApplicationSets from deleting Applications when their input shrinks; with no override flag set, a controller policy wins over the ApplicationSet's own ([[06 - Controlling Resource Modification and Deletion]]). A team that wants removed directories to remove services can be given an exception by policy, not by default.

Finally, Asha's own ApplicationSet in `apps-shop`. She writes it and changes it at will; the boundaries above make that safe:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: shop
  namespace: apps-shop
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - matrix:
        generators:
          - git:
              repoURL: https://git.example.com/shop/shop-deploy.git
              revision: main
              directories:
                - path: apps/*
          - list:
              elements:
                - env: staging
                - env: prod
  template:
    metadata:
      name: 'shop-{{.path.basename}}-{{.env}}'
    spec:
      project: shop
      source:
        repoURL: https://git.example.com/shop/shop-deploy.git
        targetRevision: main
        path: '{{.path.path}}/envs/{{.env}}'
      destination:
        name: '{{.env}}'
        namespace: shop
      syncPolicy:
        automated:
          enabled: true
          prune: true
          selfHeal: true
        syncOptions:
          - FailOnSharedResource=true
```

> [!info] Built from
> `argo-cd` `docs/user-guide/projects.md` (default project, project roles, project-scoped repositories and clusters), `docs/operator-manual/app-any-namespace.md`, `docs/operator-manual/applicationset/Appset-Any-Namespace.md`, `Security.md`, `docs/operator-manual/app-sync-using-impersonation.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/argocd-cm.yaml`, `docs/user-guide/sync-options.md` (`FailOnSharedResource`), and the AppProject and ApplicationSet CRD schemas at v3.6.3 (validated by this book's checker); Kubernetes documentation "Multi-tenancy" and "Using RBAC Authorization" (read 2026-11-30). Chart names, group names and quota values are illustrative. The single-file view of the tenant chart outputs is for reading; in the repository they are templates. The environment-per-project split from [[02 - Environment Promotion Patterns]] fits in by rendering `shop-staging` and `shop-prod` instead of `shop`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A tenant deployed into another tenant's namespace | Project destinations too wide (`namespace: '*'`), or a catch-all impersonation entry with a bare service account name | One namespace per tenant in `destinations`; `namespace:name` service accounts; a review check on the tenant chart |
| A tenant Application is created but never reconciled | `apps-shop` not matched by `application.namespaces`, or project `shop` lacks it in `sourceNamespaces` | Fix the glob or the project ([[05 - Applications in Any Namespace]]) |
| A tenant's ApplicationSet created Applications in a privileged project | Tenant ApplicationSet in `argocd`, or a privileged project lists the tenant namespace in `sourceNamespaces` | Tenant ApplicationSets only in tenant namespaces; never list tenant namespaces in privileged projects |
| Every tenant sees every other tenant's Applications in the UI | `policy.default: role:readonly` | Leave `policy.default` unset or narrow; grant reads through project roles |
| After enabling impersonation, every tenant sync fails with "no matching service account found" | Enforcement is on by default and some projects have no `destinationServiceAccounts` | Render entries for every tenant before enabling, or migrate with `enforced: "false"` first |
| Syncs fail with "cannot impersonate resource serviceaccounts" | The cluster Secret's credential lacks `impersonate` on the tenant account | Bind the per-tenant impersonate Role to that credential |
| A tenant's manifests overwrote the platform's quota or network policy | Same kind and name in the tenant's manifests, and the kind was not denied | Deny platform-owned kinds in the project, `FailOnSharedResource=true`, alert on `SharedResourceWarning` |
| A tenant could read a private repository of another tenant | A global repository credential matched the URL, and the tenant's project permitted it | Project-scoped repository credentials per tenant; narrow `sourceRepos` |
| Deleting a tenant file deleted the tenant's AppProject and namespaces | Platform ApplicationSet with default policy, resources finalizer, root pruning | `create-update`, `preserveResourcesOnDeletion`, `prune: false`, offboarding runbook |
| A tenant gained wider destinations through the UI | The tenant had `projects, update` | Remove it; AppProjects only from Git, admin-owned |
| One tenant's huge render slows everyone's syncs | Shared repo server and controller | Repo server scaling and limits ([[05 - Manifest Generation at Scale]]); an instance per heavy tenant |

## Implementation checklist

- [ ] The `default` project is emptied as `docs/user-guide/projects.md` shows, so an Application without a project is denied.
- [ ] One tenant file per team in an admin-only repository is the single input; platform ApplicationSets render the AppProject, the hub namespace with its RBAC, and the namespace bundle on each workload cluster, with `project` hard-coded and conservative deletion settings.
- [ ] Each tenant AppProject: exact `sourceRepos`, one `sourceNamespaces` entry, destinations limited to the tenant's namespaces, `clusterResourceWhitelist: []`, platform-owned kinds denied, `destinationServiceAccounts` in `namespace:name` form, roles bound to SSO groups.
- [ ] No tenant holds Kubernetes write access to the `argocd` namespace, or `projects, update`, `clusters`, `repositories` (beyond its own project scope), `exec` or `applicationsets, create` outside its project in Argo CD RBAC.
- [ ] `policy.default` is unset or a narrow role; admins are bound by SSO group in `argocd-rbac-cm`; `argocd-rbac-cm` is validated in CI ([[02 - The RBAC Model and Policy Language]]).
- [ ] Applications and ApplicationSets in any namespace are enabled with one naming convention on every component that needs it; the SCM generators are disabled or restricted with an allow-list and `tokenRef` strict mode; a controller-wide ApplicationSet policy without override.
- [ ] Impersonation (**Beta**) is enabled and enforced; each tenant service account has the namespaced `admin` role (or narrower) in its namespace only; Argo CD's identities have `impersonate` limited by `resourceNames`; the controller's write rights are narrowed as a separate, tested step.
- [ ] Every tenant namespace on every workload cluster has a ResourceQuota, a LimitRange and a default-deny NetworkPolicy, rendered by the platform; admission policy for pod security is in place.
- [ ] Repository credentials for tenant repositories are project-scoped; no global credential template covers tenant URL prefixes.
- [ ] No config management plugins that tenants can select are installed unless the platform reviewed them; tenant renders share the repo server ([[07 - Config Management Plugins]]).
- [ ] Tenant ApplicationSet templates use `FailOnSharedResource=true`; `SharedResourceWarning` conditions are alerted on.
- [ ] Offboarding is a written runbook: freeze, remove Applications, then project, namespaces and credentials, in that order.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| No tenant can write in `argocd` | `kubectl auth can-i create applications.argoproj.io -n argocd --as <tenant user>`, and the same for `applicationsets` and `appprojects` | Boundary 3: admin-equivalent |
| No privileged project accepts tenant namespaces | `kubectl -n argocd get appprojects -o yaml`; read every `sourceNamespaces` | Boundary 2 |
| Tenant projects cannot reach the control plane or other tenants | Read every tenant project's `destinations`; no `argocd`, no other tenant namespace, no `*` | Boundaries 3 and 4 |
| No tenant can edit projects through the API | Search `argocd-rbac-cm` and every project role for `projects, update` and `projects, *` | Boundary 4 |
| Impersonation is on and enforced, and every project has a match | `argocd-cm` keys; each project's `destinationServiceAccounts` | Boundary 5 |
| Each tenant service account is namespace-limited | `kubectl auth can-i --list -n shop --as system:serviceaccount:shop:shop-deployer`, and `kubectl auth can-i create clusterroles --as ...` | Boundary 5 |
| Argo CD can impersonate only tenant accounts | Roles granting `impersonate` and their `resourceNames` on each cluster | Unrestricted `impersonate` lets a project entry name any account |
| Network and quota isolation exist | Each tenant namespace has the platform quota and default-deny policy; a test pod in `pay` cannot reach `shop` | Boundary 6 |
| Tenants cannot see each other | Log in as a `shop` developer: Applications, projects, clusters and repositories visible | Boundary 1 and `policy.default` |
| Shared components are hardened | Repository credentials project-scoped; CMP list; SCM generator settings | Boundary 7 |

The attacker's view of all of this is in [[05 - Threat Model - Multi-Tenant Argo CD]].

## When to use this pattern

| Situation | Use | Why |
|---|---|---|
| Teams in one organisation, shared clusters, self-service wanted | This pattern: tenant namespaces, per-tenant projects, impersonation | The strongest isolation one instance offers, with self-service |
| Teams that must not change Application specs freely | This pattern with choice A: platform-written per-team ApplicationSets | Template fixes every sensitive field ([[01 - App of Apps vs ApplicationSets]]) |
| A handful of trusted teams | Projects and SSO roles only, Applications in `argocd`, API-driven | Lower cost; the project is the only boundary |
| Tenants who do not trust each other, or regulatory separation | An Argo CD instance per tenant ([[03 - Hub-and-Spoke vs Instance per Cluster]], [[10 - Installation Flavours]]) | Controller, repo server, Redis and credentials are not shared |
| Tenants with their own clusters | Project-scoped clusters with `permitOnlyProjectScopedClusters`, or the Argo CD Agent ([[07 - The Argo CD Agent]]) | Clusters registered per project; watch the implicit `namespace: "*"` destination the docs describe |
| Tenants need cluster-scoped resources (CRDs, operators) | Platform-delivered add-ons, not tenant projects | Cluster-scoped power stays with the platform |

## Sources

- `argo-cd` `docs/user-guide/projects.md` (The Default Project, Project Roles, Configuring Global Projects, Project scoped Repositories and Clusters) at v3.6.3
- `argo-cd` `docs/operator-manual/app-any-namespace.md` and `docs/operator-manual/applicationset/Appset-Any-Namespace.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Security.md` at v3.6.3
- `argo-cd` `docs/operator-manual/cluster-bootstrapping.md` (admin-only warning) at v3.6.3
- `argo-cd` `docs/operator-manual/app-sync-using-impersonation.md` and `docs/operator-manual/feature-maturity.md` (Service Account Impersonation: Beta) at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml`, `docs/operator-manual/argocd-cm.yaml`, `docs/operator-manual/argocd-rbac-cm.yaml` at v3.6.3
- `argo-cd` `docs/user-guide/sync-options.md` (`FailOnSharedResource`) at v3.6.3
- `argo-cd` `assets/builtin-policy.csv` (`role:readonly`) and `manifests/base/config/argocd-rbac-cm.yaml` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go` (`IsAppNamespacePermitted`) at v3.6.3
- `argo-cd` `controller/state.go` (`SharedResourceWarning` condition) at v3.6.3
- Kubernetes documentation, "Multi-tenancy": https://kubernetes.io/docs/concepts/security/multi-tenancy/ (read 2026-11-30)
- Kubernetes documentation, "Using RBAC Authorization" (user-facing roles): https://kubernetes.io/docs/reference/access-authn-authz/rbac/ (read 2026-11-30)
- Kubernetes documentation, "User impersonation": https://kubernetes.io/docs/reference/access-authn-authz/user-impersonation/ (read 2026-11-30)

## Key takeaways

- Multi-tenancy on one Argo CD is layered: SSO and project roles for API users, Kubernetes RBAC plus `sourceNamespaces` for Application objects, the AppProject for what is deployed, impersonation for whose rights it is applied with, and Kubernetes namespaces, quotas and network policy for the data plane.
- The control-plane namespace and the AppProjects are admin surfaces. Tenants never write there, and tenants never hold `projects, update`.
- Make onboarding one reviewed data file rendered by platform ApplicationSets with a hard-coded project and conservative deletion. Everything a tenant may do follows from it.
- Impersonation (**Beta**) is the only boundary that holds when a project is wrong, because the destination cluster's API server enforces it. Namespace-limited tenant service accounts and `resourceNames`-limited `impersonate` make it meaningful.
- Argo CD does not isolate the data plane. Quotas, limits and network policy in each tenant namespace come from the platform.
- The controller, repo server, Redis, credentials and the cluster list stay shared. Project-scoped credentials and ApplicationSet controls narrow that; only an instance per tenant removes it.

## Common misconceptions

- **"An AppProject per team is multi-tenancy."** It is one layer. Without impersonation, the shared controller's credential sits behind every project gap, and without namespace policy nothing separates pods.
- **"Argo CD RBAC protects Applications in tenant namespaces."** For anyone writing them with `kubectl`, Kubernetes RBAC and `sourceNamespaces` are the controls; Argo CD RBAC never sees those writes.
- **"`role:readonly` as the default is harmless."** It shows every tenant every Application, project, cluster and repository on the instance.
- **"Letting teams edit their own project is self-service."** Project edits can widen every boundary at once; keep projects in admin-owned Git.
- **"Impersonation makes the controller least-privilege."** It changes the identity used for writes; the controller keeps its own credential for reads, and narrowing its write rights is a separate step.
- **"Tenants in one instance are isolated inside Argo CD."** Their manifests are rendered by the same repo server and reconciled by the same controller.

## Self-check questions

1. Asha writes an ApplicationSet in `apps-shop` whose template says `project: pay`. Trace what happens and name the check that stops it.
2. Why does the design deny `ResourceQuota` in project `shop` when the Kubernetes `admin` role already cannot write quotas?
3. Which three settings must be true for a tenant Application in `apps-shop` to be reconciled at all?
4. A tenant's ClusterRole slips through because someone added `clusterResourceWhitelist: [{group: '*', kind: '*'}]` to project `shop` by mistake. What still stops it from being created on `prod`?
5. Why is `application.namespaces: apps-*` acceptable even though any namespace called `apps-something` would match?
6. What stays shared between tenants in this design, and what is the only way to stop sharing it?
7. Why does the onboarding ApplicationSet use `create-update` and `preserveResourcesOnDeletion: true`?

> [!success]- Answers
> 1. The ApplicationSet controller renders the Application, forces it into `apps-shop`, and accepts it because project `pay` exists. The application controller then refuses to reconcile it: project `pay` does not list `apps-shop` in `sourceNamespaces`, so `IsAppNamespacePermitted` is false.
> 2. Defence in depth at two layers: the project refuses the sync task before anything reaches the cluster, and the Kubernetes role refuses the write if the project check ever fails. It also produces a clear Argo CD error instead of a Kubernetes forbidden error.
> 3. The namespace matches `application.namespaces` on the components that read it, the Application's project lists `apps-shop` in `sourceNamespaces`, and the project exists. (Then the project's sources and destinations must also permit the Application.)
> 4. Impersonation: the sync runs as `shop:shop-deployer`, which has only a namespaced `admin` RoleBinding, so the `prod` API server refuses to create a ClusterRole.
> 5. Matching the glob only makes a namespace a candidate. An Application there is reconciled only in a project that lists that exact namespace in `sourceNamespaces`, and only admins create namespaces on the hub and write projects.
> 6. The application controller, repo server, Redis, ApplicationSet controller, any global credentials and the registered cluster list. Only an Argo CD instance per tenant stops the sharing.
> 7. So that deleting or breaking a tenant file never deletes the tenant's AppProject or namespaces, which would stop or remove every workload of that tenant. Offboarding is a deliberate runbook instead.

## Exercises

1. Write `charts/tenant-argocd` and `charts/tenant-namespace` as Helm templates from the rendered output in this chapter, and decide which values must never come from the tenant file.
2. Read `IsAppNamespacePermitted` in `pkg/apis/application/v1alpha1/app_project_types.go` at v3.6.3 and list every case in which it returns true. Which one matters for the control-plane namespace?
3. Design the offboarding runbook for a tenant: the order of removing Applications, the project, credentials and namespaces, and what to verify after each step.
4. Using `kubectl auth can-i`, write the full test script for the security review checklist for one tenant.
5. A data team needs to install its own CRD-based operator. Design how it reaches the cluster without giving the tenant project cluster-scoped kinds.

## What changed in your mental model?

Before: multi-tenant Argo CD means one AppProject per team plus some RBAC. After: it is a stack of boundaries, each enforced by a different component, with the platform owning every layer and the tenant owning only the contents of its repository and its namespace on the hub. The project decides what may be deployed, `sourceNamespaces` decides which projects a tenant can reach, impersonation makes the destination cluster enforce the same intent, Kubernetes namespaces and policies separate the data plane, and a single reviewed tenant file creates all of it. What remains shared is a choice to accept, or a reason for a separate instance.

## Can you explain this to a teammate?

A teammate asks why the `shop` team cannot simply be given `projects, update` on project `shop` "so they can add their own namespaces without bothering us". In two minutes, explain which boundaries a project edit can widen, why AppProjects belong in admin-owned Git, and how the tenant file gives the same self-service through review.

## Red-team this design

> Ravi's instance has one AppProject per team, each allowing `namespace: '*'` on `staging` and `prod` "so teams can create namespaces". Teams create Applications in `argocd` with `kubectl`, through a ClusterRole that allows writing `applications.argoproj.io` in every namespace. `policy.default` is `role:readonly`. Impersonation is enabled with `enforced: "false"` and a single entry `server: '*'`, `namespace: '*'`, `defaultServiceAccount: deployer`. Team leads have `projects, update` on their projects. A global credential template covers `https://git.example.com/`. The SCM provider generator is enabled for "experiments".

What can go wrong?

> [!success]- Discussion
> - **Applications in `argocd` via `kubectl`:** any team can create an Application in any project, including privileged ones; Kubernetes write to `argocd` is admin. Use tenant namespaces with `sourceNamespaces`.
> - **`namespace: '*'` destinations:** teams can deploy into each other's namespaces and into system namespaces. One namespace per tenant, namespaces created by the platform.
> - **`role:readonly` default:** every team sees everyone's Applications, clusters and repositories.
> - **Impersonation with a bare `deployer` and wildcards:** the account is `deployer` in whatever namespace the Application names; a team that can target a namespace with a more privileged `deployer` uses it. `enforced: "false"` falls back to the controller's credential wherever nothing matches.
> - **`projects, update` for team leads:** they can widen their own boundaries. AppProjects only from admin-owned Git.
> - **Global credential template:** every project whose `sourceRepos` match can read every repository under that prefix, including other teams' private ones. Project-scoped credentials.
> - **SCM provider generator enabled:** with ApplicationSets in tenant reach, the Secret-to-URL channel and repository-driven Application creation are open ([[08 - ApplicationSet Security]]).
> - **Fix:** the design in this chapter.

## Common interview and system-design question

*"You run Argo CD for 50 product teams on shared clusters. How do you give teams self-service while preventing one team from affecting another or the platform?"* A strong answer layers the controls: SSO groups bound to per-team project roles with no broad default; per-team AppProjects with exact sources, one destination namespace per cluster, no cluster-scoped kinds and platform-owned kinds denied; Applications and ApplicationSets in tenant namespaces with `sourceNamespaces` as the second check; sync impersonation with namespace-limited service accounts so the destination cluster enforces the same boundary; Kubernetes quotas, limits and network policy per tenant namespace; project-scoped repository credentials and restricted SCM generators; onboarding as one reviewed tenant file rendered by platform ApplicationSets. Strong candidates name what stays shared (controller, repo server, Redis, cluster list), explain why the control-plane namespace and AppProject edits are admin, and say when to move a tenant to its own instance.

## What to build next

Read [[04 - Fleet Management Across Many Clusters]] to extend this design from two shared clusters to a fleet, then [[05 - Threat Model - Multi-Tenant Argo CD]] for the attacks it must survive. If you run a shared instance, start with the security review table: find every identity that can write in `argocd`, every project that lists a tenant namespace, and the value of `policy.default`.

**Next:** [[04 - Fleet Management Across Many Clusters]]
