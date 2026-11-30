#argocd #app-controller #multi-tenancy #rbac

# Sync impersonation and multi-tenant designs

> [!abstract] What you will learn
> - Why AppProjects alone leave every tenant's sync running with the controller's cluster-wide credentials, and what that means when something goes wrong.
> - How sync impersonation (**Beta**) works: `application.sync.impersonation.enabled`, `application.sync.impersonation.enforced`, and `destinationServiceAccounts` in the AppProject.
> - Exactly how the service account is chosen: match order, glob matching, the namespace rule, and the `namespace:name` form.
> - Which operations impersonate (sync, server-side diff, cascade deletion, most API resource operations) and which do not (cluster cache reads, the web terminal).
> - What the controller still needs, and how to plan the Kubernetes RBAC for tenants and for Argo CD.
> - How the layers combine into multi-tenant designs, from one shared instance to an instance per tenant, and how to choose.

## The problem

After [[01 - AppProjects]], [[02 - The RBAC Model and Policy Language]], [[04 - SSO in Argo CD]] and [[05 - Applications in Any Namespace]], Ravi has teams that log in with their own identities, can only touch their own Applications, and whose Applications may only deploy what their projects allow. There is still one shared credential underneath: every sync, for every team, is applied to the cluster with the application controller's own service account, which in the default install has a ClusterRole granting every verb on every resource (`manifests/install.yaml`, ClusterRole `argocd-application-controller`).

So the AppProject is the only thing standing between a tenant's manifests and cluster-admin. The impersonation docs put it this way: "if an Argo CD instance has 10 Applications and only one of them requires admin privileges, then the Argo CD control plane must have admin privileges in order to be able to sync that one Application", and AppProjects are "not secure enough and if Argo CD is compromised, attackers will easily gain `cluster-admin` access to the cluster" (`docs/operator-manual/app-sync-using-impersonation.md`). A gap in a project, a bug in a project check, or a compromised controller all inherit the controller's full power.

Sync impersonation adds a second, independent boundary enforced by Kubernetes itself: each Application's sync is applied as a service account that Ravi creates per tenant, with exactly the Kubernetes RBAC that tenant should have.

> [!warning] Beta
> Service account impersonation is **Beta** in `docs/operator-manual/feature-maturity.md` at v3.6.3 (introduced in v2.13.0), covering `spec.destinationServiceAccounts` in the AppProject and `application.sync.impersonation.enabled` in `argocd-cm`. The feature page's own banner reads "Beta Feature (Since v3.5.0)". Beta features carry no backward-compatibility guarantee; read the release notes before upgrading.

## How Kubernetes impersonation works

Kubernetes impersonation lets an authenticated client act as another identity by sending `Impersonate-User` (and related) headers. The API server first authenticates the real caller, checks that the caller may use the `impersonate` verb on the kind of identity being impersonated (for service accounts, `serviceaccounts` in the core API group), then authorizes the request as the impersonated identity (Kubernetes documentation, "User impersonation", read 2026-11-30). A service account's username is `system:serviceaccount:<namespace>:<name>`.

For Argo CD this means: the controller still connects with its own credential (the in-cluster service account, or the credential in a cluster Secret for remote clusters), but every write during a sync is authorized against the tenant's service account. The controller's credential needs `impersonate` on those service accounts; it no longer needs write access to the tenant's resources for syncing.

```mermaid
sequenceDiagram
    participant C as "argocd-application-controller"
    participant K as "kube-apiserver (destination cluster)"
    C->>C: "DeriveServiceAccountToImpersonate(project, app, cluster)"
    C->>K: "PATCH deployment, Impersonate-User: system:serviceaccount:team-a:team-a-deployer"
    K->>K: "authenticate controller credential"
    K->>K: "authorize impersonate on serviceaccounts team-a/team-a-deployer"
    K->>K: "authorize PATCH as team-a-deployer"
    K-->>C: "200 OK, or 403 forbidden for the service account"
```

## Turning it on

Two keys in `argocd-cm`, read on every use through `SettingsManager.IsImpersonationEnabled` and `IsImpersonationEnforced` (`util/settings/settings.go`), so no restart is needed:

| Key | Default | Effect |
|---|---|---|
| `application.sync.impersonation.enabled` | off (only the exact string `"true"` enables it) | Turns impersonation on for every Application on this instance. There is no per-project or per-application switch |
| `application.sync.impersonation.enforced` | on (any value other than `"false"` keeps it on) | When on, an Application whose project has no matching `destinationServiceAccounts` entry fails to sync with "no matching service account found for destination server ... and namespace ...". When `"false"`, it falls back to the controller's own credential and logs "no matching service account found for impersonation ..., falling back to controller service account" |

> [!danger] Enabling with enforcement on breaks every project without a match
> Enforcement defaults to on, so the moment you set `enabled: "true"`, every Application whose project lacks a matching entry fails its next sync (and its server-side diff, see below). The docs suggest migrating with `enforced: "false"` first, adding service accounts project by project, then turning enforcement back on. While enforcement is off, any project without an entry still syncs with the controller's full credential; the docs warn this "reduces the security isolation between applications".

## Choosing the service account

`destinationServiceAccounts` is a list in the AppProject. Each entry has `server` (a glob matched against the destination cluster's API server URL), `namespace` (a glob matched against the Application's `spec.destination.namespace`) and `defaultServiceAccount`. `settings.DeriveServiceAccountToImpersonate` (`util/settings/impersonation.go`) runs this algorithm:

1. Walk the entries in order. For each, match `server` against the resolved destination cluster's server URL (so an Application that names its cluster with `destination.name` still matches by URL) and `namespace` against `spec.destination.namespace`, both with `glob.MatchWithError`, where `*` matches any characters including none.
2. The first entry where both match wins. An invalid glob is an error, not a skip.
3. If `defaultServiceAccount` is empty, or contains any of `!*[]{}\/`, the sync fails with "default service account contains invalid chars".
4. If it contains a colon, it is used as `<namespace>:<name>`, giving `system:serviceaccount:<namespace>:<name>`.
5. Otherwise the namespace is the Application's `spec.destination.namespace`, or, if that is empty, the namespace the Application object lives in.
6. No match returns an empty string, and enforcement decides what happens.

The result is the username `system:serviceaccount:<ns>:<name>`, set as `rest.ImpersonationConfig{UserName: ...}`. Only the username is set, no groups.

> [!warning] Matching uses the destination namespace, not the namespaces in the manifests
> A Deployment that sets `metadata.namespace: other` in an Application whose destination is `team-a` is still applied as the `team-a` service account. That is the point: Kubernetes then refuses it unless that service account has rights in `other`. But it also means an Application with an empty `spec.destination.namespace` only matches entries whose `namespace` pattern matches the empty string, such as `*`.

> [!danger] A bare name plus a wildcard lets tenants choose the namespace
> With an entry like `namespace: '*'`, `defaultServiceAccount: deployer`, the service account is `deployer` in whatever destination namespace the Application names. If the project's `destinations` let a tenant pick a namespace where some more privileged `deployer` exists, the tenant chooses that account. Keep `destinations` and `destinationServiceAccounts` aligned, prefer explicit `namespace:name` for catch-all entries, and give catch-alls the least privilege of all, as the docs' own example does with the `default` service account.

## What is impersonated, and what is not

| Operation | Impersonated? | Where |
|---|---|---|
| Sync: apply, replace, create, prune, and hooks, everything the sync context sends | Yes | `controller/sync.go`, `SyncAppState` sets `Impersonate` on both `rawConfig` and `restConfig` before building the sync context |
| Server-side diff dry runs | Yes, honouring enforcement | `controller/sync.go`, `getServerSideDiffDryRunApplier`, `applyDiffImpersonationConfig` |
| Cascade deletion of resources through the Application finalizer, including pre-delete hooks | Yes, with the account derived the same way | `controller/appcontroller.go`, `finalizeApplicationDeletion` calls `applyImpersonationConfig` |
| API server operations on live resources: get, patch, delete resource, resource actions, events, pod logs, manifests | Yes, honouring enforcement | `server/application/application.go`, `getApplicationClusterConfig`, used by `getAppLiveResource`, `getUnstructuredLiveResourceOrApp`, `ListResourceEvents`, `PodLogs`, `GetManifests` |
| Watching and reading the cluster for the cluster cache, refresh and normal diff | No, controller credential | The cluster cache is shared by all Applications on a cluster ([[06 - The Cluster Cache]]) |
| Web terminal (`exec`) | No, the server's cluster credential | `server/application/terminal.go`, `getApplicationClusterRawConfig` uses the raw cluster config without impersonation ([[05 - The Web-Based Terminal]]) |

The feature scope in the docs matches the first rows: "sync operations (creation, update and pruning of resources) and deletion as part of Application finalizer logic. It is also supported for UI operations triggered by the user."

### What Argo CD itself still needs

Impersonation reduces what the controller does with its own identity; it does not remove that identity:

- The cluster cache still lists and watches every resource kind it manages with the controller's credential, so the controller (or the cluster Secret's credential for remote clusters) keeps broad read access.
- The controller's credential needs `impersonate` on every service account named in any project. Restrict it with `resourceNames` where you can, as the design proposal suggests (`docs/proposals/decouple-application-sync-user-using-impersonation.md`).
- The API server's credential needs `impersonate` too, because it impersonates for UI operations.
- Removing write permissions from the controller is a separate step that you take. The default install's `*` on `*` ClusterRole stays in place when you enable the feature, and the docs at v3.6.3 do not publish a minimal controller role. Until you narrow it, impersonation limits what a buggy or misconfigured project can do through syncs, but not what a compromised controller can do.

> [!question] Verify against current documentation
> A least-privilege ClusterRole for the controller with impersonation (read everything, write Argo CD's own objects, impersonate tenant service accounts) is not specified in the v3.6.3 docs. Derive it from your own audit logs and test it outside production before relying on it.

## Multi-tenant designs

Each layer covered in this sub-module answers a different question, and a design is a choice of which layers to use:

```mermaid
flowchart TB
    U["Person or CI"] -->|"who are you? SSO, local accounts, tokens"| API["argocd-server, Argo CD RBAC"]
    U -.->|"kubectl on Application objects"| NS["Tenant namespace, Kubernetes RBAC"]
    API --> APP["Application"]
    NS --> APP
    APP -->|"which project? sourceNamespaces"| PROJ["AppProject: repos, destinations, resource lists"]
    PROJ --> CTRL["argocd-application-controller"]
    CTRL -->|"as which identity? destinationServiceAccounts"| K8S["Destination cluster, Kubernetes RBAC for the tenant service account"]
```

| Layer | Question it answers | Enforced by | Chapter |
|---|---|---|---|
| Authentication | Who is calling? | API server | [[03 - Local Users, Accounts and API Tokens]], [[04 - SSO in Argo CD]] |
| Argo CD RBAC | May this caller do this to this Application or project? | API server only | [[02 - The RBAC Model and Policy Language]] |
| Application namespaces | Who may write Application objects directly, and which projects may they use? | Kubernetes RBAC, controller and API server | [[05 - Applications in Any Namespace]] |
| AppProject | What may these Applications deploy, from where, to where? | Controller and API server | [[01 - AppProjects]] |
| Impersonation | With whose Kubernetes permissions is it applied? | The destination cluster's API server | This chapter |
| Instance boundary | Which control plane, credentials and repo server does a tenant share? | Separate deployments | [[03 - Hub-and-Spoke vs Instance per Cluster]], [[10 - Installation Flavours]] |

Five common designs, from loosest to strictest:

1. **Shared instance, API-only tenants.** Tenants use the UI and CLI; Argo CD RBAC plus one AppProject per team. Simple, but the project is the only boundary and only Ravi can create Applications declaratively.
2. **Shared instance, applications in any namespace.** Tenants own Application objects in their namespaces. Adds self-service and app-of-apps; the project remains the only boundary for what gets deployed, now reachable with `kubectl`.
3. **Design 2 plus impersonation, controller write access narrowed.** Kubernetes RBAC on each tenant's service account becomes a second, independent boundary for writes. The controller, repo server and Redis are still shared, and the controller keeps cluster-wide read.
4. **An instance per tenant or per environment.** A namespace-scoped or cluster-scoped Argo CD per team, each with its own credentials. Strong isolation, at the price of many control planes to upgrade and observe.
5. **Hub with agents.** The Argo CD Agent splits control plane and workload clusters differently ([[07 - The Argo CD Agent]]); it changes where credentials live rather than replacing projects and RBAC.

What stays shared even in design 3, and deserves its own review: the repo server runs every tenant's manifest generation, including config management plugins ([[04 - The Repo Server]], [[04 - Threat Model - Repo Server and Manifest Generation]]); repository and cluster credentials are visible to anyone who can reference them through a project, unless they are project-scoped; and anyone who can edit an AppProject can widen every boundary at once. The full pattern is in [[03 - Platform-Team Multi-Tenancy]] and the attacker's view in [[05 - Threat Model - Multi-Tenant Argo CD]].

## Example

Ravi onboards team A with impersonation. First, the tenant's Kubernetes RBAC in the destination cluster:

```yaml
# not-validated: Kubernetes RBAC, not an Argo CD resource
apiVersion: v1
kind: ServiceAccount
metadata:
  name: team-a-deployer
  namespace: team-a
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: team-a-deployer
  namespace: team-a
rules:
  - apiGroups: ["", "apps", "batch", "networking.k8s.io", "autoscaling", "policy"]
    resources: ["*"]
    verbs: ["*"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: team-a-deployer
  namespace: team-a
subjects:
  - kind: ServiceAccount
    name: team-a-deployer
    namespace: team-a
roleRef:
  kind: Role
  name: team-a-deployer
  apiGroup: rbac.authorization.k8s.io
---
# lets the controller impersonate only this service account
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: argocd-impersonate-team-a
  namespace: team-a
rules:
  - apiGroups: [""]
    resources: ["serviceaccounts"]
    resourceNames: ["team-a-deployer"]
    verbs: ["impersonate"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: argocd-impersonate-team-a
  namespace: team-a
subjects:
  - kind: ServiceAccount
    name: argocd-application-controller
    namespace: argocd
  - kind: ServiceAccount
    name: argocd-server
    namespace: argocd
roleRef:
  kind: Role
  name: argocd-impersonate-team-a
  apiGroup: rbac.authorization.k8s.io
```

Then the switch in `argocd-cm`, during migration with enforcement off:

```yaml
# not-validated: argocd-cm fragment
data:
  application.sync.impersonation.enabled: "true"
  application.sync.impersonation.enforced: "false"
```

And the project, with an explicit entry per destination and a deliberately powerless catch-all in a namespace Ravi controls:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: team-a
  namespace: argocd
spec:
  description: Team A, synced as team-a-deployer
  sourceNamespaces:
    - team-a-apps
  sourceRepos:
    - https://git.example.com/team-a/*
  destinations:
    - server: https://kubernetes.default.svc
      namespace: team-a
  clusterResourceWhitelist: []
  destinationServiceAccounts:
    - server: https://kubernetes.default.svc
      namespace: team-a
      defaultServiceAccount: team-a-deployer
    - server: '*'
      namespace: '*'
      defaultServiceAccount: argocd-tenants:no-permissions
```

With this, an Application in `team-a-apps` that deploys to `team-a` is synced as `system:serviceaccount:team-a:team-a-deployer`. If its manifests include a ClusterRole, the project already refuses it (empty cluster resource allow list); if a project change ever allowed it, Kubernetes would still refuse, because the Role grants nothing cluster-scoped. Once every project has entries, Ravi removes the `enforced: "false"` line.

The same entry from the CLI: `argocd proj add-destination-service-account team-a https://kubernetes.default.svc team-a team-a-deployer`.

> [!info] Built from
> `docs/operator-manual/app-sync-using-impersonation.md`, `docs/operator-manual/feature-maturity.md` and `docs/proposals/decouple-application-sync-user-using-impersonation.md` at v3.6.3, the matching rules in `util/settings/impersonation.go`, and the Kubernetes "User impersonation" documentation (read 2026-11-30). The tenant Role is illustrative; grant what your teams actually need. `argocd-tenants:no-permissions` is a service account Ravi creates with no bindings.

## Under the hood

In the order the code runs during a sync:

1. **Operation starts.** `processRequestedAppOperation` (`controller/appcontroller.go`) loads the project with `getAppProj` and calls `appStateManager.SyncAppState`.
2. **Comparison.** `SyncAppState` (`controller/sync.go`) runs `CompareAppState`. With server-side diff, the dry-run applier comes from `getServerSideDiffDryRunApplier`, which calls `applyDiffImpersonationConfig`: it returns an error under enforcement when no account matches, falls back silently (debug log) otherwise, and sets `config.Impersonate` when one matches.
3. **Credentials.** `SyncAppState` gets the destination cluster's `rawConfig` and `restConfig`, then checks `IsImpersonationEnabled`. If enabled, `settings.DeriveServiceAccountToImpersonate(project, app, destCluster)` picks the account; an error sets the operation to `Error` with "failed to derive service account to impersonate: ..."; an empty result under enforcement sets `Error` with "no matching service account found for destination server %s and namespace %s"; a match adds `impersonationEnabled` and `serviceAccount` fields to the sync log entry and sets `Impersonate.UserName` on both configs.
4. **Sync context.** gitops-engine's sync context is built from those configs, so every `kubectl`-style operation (apply, create, replace, delete for prune, hooks) carries the impersonation headers. Project checks still run first through `WithPermissionValidator` and `validateSyncPermissions`, so a resource the project forbids never reaches the cluster.
5. **Deletion.** When an Application with the resources finalizer is deleted, `finalizeApplicationDeletion` builds the cluster REST config, calls `applyImpersonationConfig`, and then runs pre-delete hooks and deletes the managed resources with it.
6. **API server.** For resource-level requests, `getApplicationClusterConfig` (`server/application/application.go`) repeats the same derivation and enforcement before talking to the cluster.
7. **Validation.** `AppProject.ValidateProject` (`pkg/apis/application/v1alpha1/app_project_types.go`) rejects entries whose `server` or `namespace` contain `!`, whose `defaultServiceAccount` is blank or has disallowed characters, whose patterns do not compile, or that duplicate a server and namespace pair.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Every sync fails right after enabling: "no matching service account found for destination server ... and namespace ..." | Enforcement on (the default) and the project has no matching entry | Add entries, or migrate with `application.sync.impersonation.enforced: "false"` |
| Sync fails with `... is forbidden: User "system:serviceaccount:team-a:team-a-deployer" cannot create resource ...` | The tenant service account lacks the Kubernetes permission | Grant it in the tenant's Role, or remove the resource from the manifests |
| Sync fails with `... cannot impersonate resource "serviceaccounts" ...` | The controller's (or remote cluster Secret's) credential lacks `impersonate` on that service account | Bind `impersonate` on `serviceaccounts`, ideally with `resourceNames` |
| UI resource actions or logs fail while syncs work | `argocd-server`'s credential cannot impersonate | Give the API server's service account (or the remote credential) `impersonate` too |
| The wrong service account is used | Entries are matched in order and an earlier wildcard matched | Put specific entries first, catch-alls last |
| Account resolved in an unexpected namespace | Bare name used: namespace came from `spec.destination.namespace`, or the Application's namespace when that is empty | Use `namespace:name` |
| "default service account contains invalid chars" | `defaultServiceAccount` blank or contains `!*[]{}\/` | Fix the entry |
| Resources written into a namespace other than the destination are refused | The account is derived from the destination namespace only | Grant that account rights in the other namespace, or split the Application |
| `argocd proj remove-destination-service-account` prints help and exits | It takes four arguments, `PROJECT SERVER NAMESPACE SERVICE_ACCOUNT`; the feature page's example shows three | Pass the service account too |

## Debugging

- **Which account did the sync use?** Controller sync logs carry the fields `impersonationEnabled` and `serviceAccount` when an account matched, and "no matching service account found for impersonation (project: ..., server: ..., namespace: ...), falling back to controller service account" when it fell back.
- **Operation message.** `argocd app get team-a-apps/web` or `kubectl -n team-a-apps get application web -o jsonpath='{.status.operationState.message}'` shows "no matching service account found ..." or the Kubernetes forbidden error naming the impersonated user.
- **Test the tenant's rights directly.** `kubectl auth can-i create deployments -n team-a --as system:serviceaccount:team-a:team-a-deployer` asks the API server the same question the sync will. Check the controller's right to impersonate with `kubectl auth can-i impersonate serviceaccounts/team-a-deployer -n team-a --as system:serviceaccount:argocd:argocd-application-controller`.
- **Settings.** `kubectl -n argocd get cm argocd-cm -o jsonpath='{.data.application\.sync\.impersonation\.enabled}'` and the same for `enforced`. Remember: only `"true"` enables, only `"false"` disables enforcement.
- **Project entries.** `kubectl -n argocd get appproject team-a -o jsonpath='{.spec.destinationServiceAccounts}'`; walk them in order against the Application's destination server URL and namespace.
- **Kubernetes audit logs** on the destination cluster record both the real user (the controller) and the impersonated user for each request, which is the best evidence of what the feature actually did.

## When to use impersonation and each design

| Situation | Choose | Why |
|---|---|---|
| One team, or teams that fully trust each other | Shared instance, AppProjects, no impersonation | Lowest operational cost |
| Many teams, platform team owns all Application objects | Design 1, consider impersonation | Projects plus RBAC; impersonation adds defence in depth |
| Teams self-serve Applications with `kubectl` | Design 2, strongly consider design 3 | The project becomes reachable with `kubectl`; impersonation backs it up |
| Tenants need different cluster privileges (one needs CRDs, others nothing cluster-wide) | Impersonation | The controller no longer needs to match the most privileged tenant for syncs |
| Regulatory or hostile-tenant isolation, separate blast radius for the control plane itself | Instance per tenant | Impersonation does not separate the controller, repo server or Redis |
| Migrating an existing instance | Impersonation with `enforced: "false"`, then enforce | Avoids a fleet-wide sync outage |

## Sources

- `argo-cd` `docs/operator-manual/app-sync-using-impersonation.md` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `docs/proposals/decouple-application-sync-user-using-impersonation.md` at v3.6.3
- `argo-cd` `manifests/install.yaml` (ClusterRole `argocd-application-controller`) at v3.6.3
- `argo-cd` `util/settings/impersonation.go`, `DeriveServiceAccountToImpersonate`, `serviceAccountDisallowedCharSet`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `IsImpersonationEnabled`, `IsImpersonationEnforced`, `impersonationEnabledKey`, `impersonationEnforcedKey`, `defaultImpersonationEnabledFlag`, `defaultImpersonationEnforcedFlag`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState`, `getServerSideDiffDryRunApplier`, `applyDiffImpersonationConfig`, `validateSyncPermissions`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `finalizeApplicationDeletion`, `applyImpersonationConfig`, `processRequestedAppOperation`, at v3.6.3
- `argo-cd` `server/application/application.go`, `getApplicationClusterConfig` and its callers, at v3.6.3
- `argo-cd` `server/application/terminal.go`, `getApplicationClusterRawConfig`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `ApplicationDestinationServiceAccount`, and `app_project_types.go`, `ValidateProject`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/project.go`, `add-destination-service-account`, `remove-destination-service-account`, at v3.6.3
- Kubernetes documentation, "User impersonation": https://kubernetes.io/docs/reference/access-authn-authz/user-impersonation/ (read 2026-11-30)

## Key takeaways

- Without impersonation, every sync runs with the controller's credential, which in the default install can do anything; the AppProject is the only boundary.
- Impersonation (**Beta**) applies syncs, server-side diffs, cascade deletions and most API resource operations as a per-destination service account, so Kubernetes RBAC becomes a second boundary.
- It is instance-wide (`application.sync.impersonation.enabled: "true"`), and enforcement is on by default: no matching entry means the sync fails.
- The account is the first `destinationServiceAccounts` entry whose `server` and `namespace` globs match; a bare name lives in the destination namespace, `ns:name` is explicit.
- Cluster cache reads and the web terminal do not impersonate, and the controller keeps its own credential, which you must narrow yourself.
- Multi-tenancy is layered: identity, Argo CD RBAC, Application namespaces, projects, impersonation, and finally separate instances when tenants must not share a control plane.

## Common misconceptions

- **"Enabling impersonation removes the controller's cluster-admin."** It changes which identity syncs use. The controller's ClusterRole is untouched until you narrow it.
- **"Impersonation replaces AppProjects."** Project checks still run first; impersonation is a second boundary, not a substitute.
- **"No matching service account means the controller's account is used."** Only with `enforced: "false"`. By default the sync fails.
- **"The namespace in `destinationServiceAccounts` matches each resource's namespace."** It matches the Application's destination namespace only.
- **"Everything a user does in the UI is impersonated."** Resource operations are; the web terminal uses the server's own cluster credential.
- **"It can be enabled for one project to try it out."** It is instance-wide; use `enforced: "false"` for a gradual rollout.

## Self-check questions

1. Name the two `argocd-cm` keys and the exact values that turn impersonation on and enforcement off.
2. A project has entries `[{server: '*', namespace: '*', defaultServiceAccount: base}, {server: https://prod.example.com, namespace: payments, defaultServiceAccount: payments-deployer}]`. An Application deploys to `prod.example.com`, namespace `payments`. Which username is impersonated, and why?
3. An Application has no `spec.destination.namespace`, lives in `team-a-apps`, and its project has one entry `{server: '*', namespace: 'team-*', defaultServiceAccount: deployer}`. What happens with enforcement on?
4. Which Kubernetes permission must the controller's credential hold for impersonation to work, and on what?
5. Impersonation is on and enforced. Which of these still use Argo CD's own credentials: refreshing the Application, a resource action from the UI, opening the web terminal, cascade deletion?
6. Why does enabling impersonation not, by itself, protect against a compromised application controller?

> [!success]- Answers
> 1. `application.sync.impersonation.enabled: "true"` and `application.sync.impersonation.enforced: "false"`.
> 2. `system:serviceaccount:payments:base`. Entries are tried in order and the first match wins; the wildcard entry matches first, and with a bare name the namespace is the destination namespace `payments`. Put the specific entry first.
> 3. No match: the namespace pattern `team-*` is matched against the empty destination namespace and fails, so with enforcement on the sync fails with "no matching service account found". (Had it matched, the bare name would resolve in the Application's own namespace, `team-a-apps`.)
> 4. The `impersonate` verb on `serviceaccounts` (core API group) for each tenant service account, ideally limited with `resourceNames`. The API server's credential needs the same for UI operations.
> 5. Refresh (cluster cache reads and normal diff) and the web terminal. The resource action and cascade deletion are impersonated.
> 6. The controller still holds its own credential, which in the default install grants every verb on every resource. A compromised controller simply does not send impersonation headers. Only narrowing the controller's own permissions limits that.

## Exercises

1. Read `util/settings/impersonation.go` and write a table of ten Applications (destination server, destination namespace, Application namespace) against one project's `destinationServiceAccounts`, predicting the username for each. Include an empty destination namespace and a `namespace:name` entry.
2. Design the Kubernetes RBAC for three tenants and the Argo CD components under impersonation: tenant Roles, impersonation bindings, and a proposal for a narrowed controller ClusterRole. List what you would test before trusting the narrowed role.
3. Read `SyncAppState` in `controller/sync.go` and `getApplicationClusterConfig` in `server/application/application.go`, and list every place the enforcement setting is consulted.
4. Take the five multi-tenant designs in this chapter and write, for each, the one compromise (a tenant's Git repository, a tenant's `kubectl` credentials, the repo server, the controller) that does the most damage.

## What changed in your mental model?

Before: AppProjects isolate tenants, and Argo CD's permissions on the cluster are an implementation detail. After: AppProjects are policy checked by Argo CD with Argo CD's own all-powerful credential, so their strength is the strength of Argo CD's code and configuration. Impersonation moves part of that policy into Kubernetes, where each tenant's writes are authorized against an identity with only that tenant's rights, but only for the operations that impersonate, and only once the controller's own power is cut back. Multi-tenancy is a stack of independent checks, and each one you add should still hold when the one above it fails.

## Can you explain this to a teammate?

A teammate says "we turned on impersonation, so a malicious Application can't escalate any more". In two minutes, explain what impersonation does protect against, what still uses the controller's own credential, and the two follow-up changes (Kubernetes RBAC for the controller, enforcement) that make the claim closer to true.

## Red-team this design

> Ravi enables impersonation with `enforced: "false"` "for safety" and leaves it that way. Every project gets one entry: `server: '*'`, `namespace: '*'`, `defaultServiceAccount: deployer`. Each team namespace contains a `deployer` service account; the platform namespace `platform` also has a `deployer` with cluster-admin for platform components. Team projects allow destinations `namespace: '*'` on the in-cluster server "because impersonation now limits what they can do". The controller keeps the default ClusterRole. Teams use applications in any namespace.

What can go wrong?

> [!success]- Discussion
> - **Tenant chooses the account:** a bare `deployer` resolves in the destination namespace, and project destinations allow any namespace, so a team sets `destination.namespace: platform` and is synced as `platform:deployer`, cluster-admin. Restrict destinations per team and use explicit `namespace:name` entries.
> - **Enforcement off forever:** any project that loses or never had an entry silently syncs with the controller's credential. Turn enforcement on after migration.
> - **"Impersonation limits them" used to justify wide destinations:** the two layers are meant to back each other up. Widening the project because Kubernetes RBAC exists leaves only one layer, and here that layer is defeated by the account choice above.
> - **Default controller ClusterRole:** a compromised controller, or any path that does not impersonate, still has every permission. Narrow the controller's role.
> - **Self-service Application objects:** with `kubectl` access tenants can set `spec.destination.namespace` and `operation` directly, so the account-selection flaw is reachable without any Argo CD RBAC check.

## Common interview and system-design question

*"Design a multi-tenant GitOps platform on one Kubernetes cluster where a compromised tenant cannot affect others."* A strong answer layers identity (SSO with group-based RBAC), per-team AppProjects with exact source repositories, destinations and resource lists, per-team namespaces for Application objects with Kubernetes RBAC, and sync impersonation so each team's resources are applied with that team's service account, with enforcement on and the controller's own role narrowed to read plus impersonate. It names what is still shared (controller, repo server and its plugins, Redis, credentials visible through projects, whoever can edit AppProjects), when that sharing is unacceptable (hostile tenants, compliance), and the next step: separate instances per tenant or a hub-and-agent model. It mentions that impersonation is Beta and how to roll it out without an outage.

## What to build next

Write `destinationServiceAccounts` and the matching Kubernetes RBAC for one real team, and test them with `kubectl auth can-i --as`. Then move on to [[02 Argo CD/05 ApplicationSets/_landing]], where Applications are generated rather than written, and come back to [[03 - Platform-Team Multi-Tenancy]] and [[05 - Threat Model - Multi-Tenant Argo CD]] for the complete design and its attack surface.

**Next:** [[02 Argo CD/05 ApplicationSets/_landing]]
