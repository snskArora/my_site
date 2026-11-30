#argocd #argocd-core #multi-tenancy #rbac

# Applications in any namespace

> [!abstract] What you will learn
> - Why Kubernetes write access to Applications in the control-plane namespace is equivalent to Argo CD admin, and how "applications in any namespace" removes that problem.
> - The two gates an Application outside the control-plane namespace must pass: `application.namespaces` on the components and `sourceNamespaces` on its AppProject.
> - How namespace patterns are matched (exact names, globs, `/regex/`) and the traps in each.
> - How names change: `<namespace>/<name>` in the CLI and UI, `appNamespace` in the API, `<project>/<namespace>/<name>` in RBAC, and `<namespace>_<name>` in resource tracking.
> - Where each check lives in the controller and the API server, and what a tenant with `kubectl` access can and cannot do.
> - How to set it up, debug "not permitted" errors, and when to use it instead of the API or ApplicationSets.

## The problem

By default every Application lives in the namespace Argo CD is installed in, usually `argocd`. Asha's team wants to manage its Applications declaratively, as YAML in its own repository, perhaps through an app-of-apps. The obvious way is to give the team `kubectl` write access to Applications in `argocd`. That is a privilege escalation: an Application in the control-plane namespace may name any AppProject in `spec.project`, and creating it with `kubectl` bypasses Argo CD RBAC entirely. The docs put it bluntly: "Any user with Kubernetes access to the Argo CD control plane's namespace (`argocd`), especially those with permissions to create or update `Applications` in a declarative way, is to be considered an Argo CD admin" (`docs/operator-manual/app-any-namespace.md`). [[02 - The Application Resource End to End]] showed the same risk from the other side.

Applications in any namespace, available since v2.5, lets the team create Applications in a namespace it owns, such as `team-a-apps`, and lets Ravi decide per AppProject which namespaces may use that project. Kubernetes RBAC on the tenant namespace says who may write Application objects there; the AppProject says what those Applications may do. A team with full control of `team-a-apps` can still only deploy what project `team-a` allows.

> [!question] Feature maturity
> `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3 marks `application.namespaces` as "Feature state: Beta". `docs/operator-manual/feature-maturity.md` at the same tag does not list it. Treat it as Beta: no backward-compatibility guarantee, and read the release notes before upgrades.

## The two gates

```mermaid
flowchart TB
    A["Application team-a-apps/web, spec.project: team-a"] --> G1{"namespace is the control-plane namespace?"}
    G1 -->|"yes"| P0["any AppProject allowed (backward compatibility)"]
    G1 -->|"no"| G2{"namespace matches application.namespaces?"}
    G2 -->|"no"| IGN["ignored by controller and API server, NamespaceNotPermitted in API"]
    G2 -->|"yes"| G3{"namespace matches AppProject team-a sourceNamespaces?"}
    G3 -->|"no"| REF["refused: UnknownError condition, API returns 'app is not allowed in project'"]
    G3 -->|"yes"| OK["reconciled under AppProject team-a rules"]
```

1. **Globally enabled namespaces.** `--application-namespaces` on `argocd-server`, `argocd-application-controller` and `argocd-notifications-controller`, normally set once through `application.namespaces` in `argocd-cmd-params-cm` (environment variable `ARGOCD_APPLICATION_NAMESPACES`, which the install manifests wire into all three). It is a comma-separated list; each entry is trimmed of spaces (`env.StringsFromEnv`). The control-plane namespace is always allowed. The value is read at startup, so the docs tell you to restart `argocd-server` and `argocd-application-controller` after changing it.
2. **Per-project source namespaces.** `spec.sourceNamespaces` in the AppProject. An Application outside the control-plane namespace may reference the project only if its namespace matches one entry (`AppProject.IsAppNamespacePermitted`). An Application in the control-plane namespace may reference any project, whatever `sourceNamespaces` says.

Both lists only allow; neither grants anything by itself. A namespace in `sourceNamespaces` but not in `application.namespaces` does nothing ("Any namespace not configured here cannot be used from any `AppProject`"). AppProjects themselves still live only in the control-plane namespace: the controller's project informer is created for that namespace alone (`NewAppProjectInformer(applicationClientset, namespace, ...)` in `controller/appcontroller.go`).

### Prerequisites

- **A cluster-scoped installation.** The controller and API server must list and watch Applications across namespaces. The docs say it "will not work with an Argo CD installed in namespace-scoped mode" ([[10 - Installation Flavours]]).
- **Kubernetes RBAC for the API server.** The default `argocd-server` ClusterRole in `manifests/install.yaml` grants `get`, `list` and `watch` on `applications` cluster-wide (plus generic `get`, `patch` and `delete` on all resources), but not `create` or `update`. If people should create and edit Applications in tenant namespaces through the UI or CLI, apply the ClusterRole and ClusterRoleBinding from `examples/k8s-rbac/argocd-server-applications/` (`argocd-server-cluster-apps`: `create`, `delete`, `update`, `patch` on `applications`, plus `create` on events). Its README warns that this grants "read and write permissions cluster-wide, which may not be what you want".
- **Notifications** need the extra ClusterRole in the same directory and, for per-namespace notification configuration, `notificationscontroller.selfservice.enabled` ([[01 - Notifications]]).
- **Tracking.** Tracking values for these Applications are `<namespace>_<name>` ([[04 - Resource Tracking]]), which can exceed the 63-character label limit with `label` tracking. The docs "strongly suggest" annotation tracking; at v3.6.3 `annotation` is already the default when `application.resourceTrackingMethod` is unset (`SettingsManager.GetTrackingMethod`), so the docs' remark that `label` is the default is out of date.

## How namespace patterns match

Both gates use `glob.MatchStringInList(list, namespace, glob.REGEXP)` (`util/glob/list.go`). For each entry:

- An entry wrapped in slashes and longer than two characters, such as `/^team-[a-z]+-apps$/`, is a regular expression evaluated with the `regexp2` library (which supports lookahead, hence the docs' `/^((?!not-allowed).)*$/` "everything except" example).
- Otherwise it is a glob compiled with `gobwas/glob` without separators, so `*` matches any characters: `team-*` matches `team-a-apps` and also `team-admin`.
- A plain name with no special characters is a glob that matches only itself.

> [!danger] Patterns are wider than they look
> A regular expression is not anchored for you: `/team-a/` matches `team-a`, `team-a-apps` and `not-team-a-at-all`. A glob like `team-*` matches any namespace someone can create with that prefix. If namespace creation is self-service in your cluster, a pattern hands the project to whoever creates a matching namespace. Prefer exact names in `sourceNamespaces`, or anchor every regex with `^` and `$`. Because the list is split on commas, a regex containing a comma (such as `{1,3}`) cannot be used in `application.namespaces`.

## Names in every interface

The same Application, `web` in namespace `team-a-apps`, project `team-a`:

| Interface | How it is named | Source |
|---|---|---|
| CLI and UI | `team-a-apps/web`, or `web` with `-N team-a-apps` (`--app-namespace`). An unqualified name means the control-plane namespace | `util/argo/argo.go`, `ParseFromQualifiedName` (splits on the first `/`: namespace, then name) |
| REST API | `GET /api/v1/applications/web?appNamespace=team-a-apps`; for `POST` and `PUT` the namespace is in the body | `server/application/application.proto`, `appNamespace` fields |
| RBAC object | `team-a/team-a-apps/web` | `util/security/rbac.go`, `RBACName` |
| Resource tracking and caches | `team-a-apps_web` | `Application.InstanceName` in `pkg/apis/application/v1alpha1/types.go` |
| Inside the control-plane namespace | `web`, `team-a/web` and `web` respectively, unchanged from before | Same functions |

> [!warning] The docs' CLI example has the order backwards
> `docs/operator-manual/app-any-namespace.md` at v3.6.3 says that to get "the `Application` named `foo` in the namespace `bar`" you run `argocd app get foo/bar`. `ParseFromQualifiedName` treats the part before the slash as the namespace, so `foo/bar` is the Application `bar` in namespace `foo`, which is also what the same page's UI section says. The code wins.

### What this does to RBAC

`RBACName` returns three segments, `<project>/<namespace>/<name>`, only when the Application's namespace is set and differs from the control-plane namespace; otherwise two. Three consequences, all from `docs/operator-manual/app-any-namespace.md` and the code:

- A rule `p, role:team-a, applications, get, team-a/*, allow` matches Applications of project `team-a` in every namespace, because `*` also matches `/` in Argo CD's policy matching. To restrict by namespace, write `team-a/team-a-apps/*`.
- You cannot write a rule that targets the control-plane namespace by name: `team-a/argocd/*` never matches, because those Applications are always checked as `team-a/<name>`.
- Project role policies are written the same way, since project roles are evaluated with the same object string ([[01 - AppProjects]], [[02 - The RBAC Model and Policy Language]]).

## What a tenant with `kubectl` can do

This is the heart of the design, so be precise about it. Once `team-a-apps` is enabled and project `team-a` lists it, a member of Asha's team with Kubernetes write access to Applications in `team-a-apps`:

- **Can** create, change and delete Applications there, with any spec the AppProject accepts, without Argo CD RBAC being consulted. Kubernetes RBAC is the only authorization for those writes.
- **Can** set `operation` directly on the object, which triggers a sync, including one with inline `operation.sync.manifests` (the controller passes `syncOp.Manifests` to `CompareAppState` in `controller/sync.go`). Through the API, `Create` strips `operation` and logs a warning; through `kubectl` nothing strips it. At sync time the controller still checks every resource against the project's resource allow and deny lists and its destinations (`validateSyncPermissions` in `controller/sync.go`).
- **Can** delete an Application that carries the resources finalizer, which deletes its managed resources in the destination ([[11 - Orphaned Resources, Finalizers and Application Deletion]]).
- **Can** write `status`. The Application CRD declares `subresources: {}` (`manifests/crds/application-crd.yaml`), so there is no separate status subresource; the controller overwrites status on its next reconcile, but do not treat status on tenant-owned objects as evidence of anything.
- **Cannot** reference a project whose `sourceNamespaces` does not match `team-a-apps`. The controller refuses with the condition "application 'web' in namespace 'team-a-apps' is not permitted to use project 'platform'" (`argo.ErrProjectNotPermitted`, raised in `getAppProj`), and the API answers "app is not allowed in project \"platform\", or the project does not exist" (`getAppProject`, deliberately vague so project names cannot be enumerated).
- **Cannot** deploy outside the project's destinations. Note that the Application's own namespace has no relation to `spec.destination.namespace`: an Application in `team-a-apps` can deploy to any cluster and namespace the project allows.

So the AppProject is now the real security boundary for tenant namespaces. Every weakness in it (a wildcard destination, an empty `clusterResourceBlacklist`, a source repository the team controls that Ravi did not mean to allow) is directly reachable by `kubectl apply`. [[01 - AppProjects]] is about making that boundary tight, and [[06 - Sync Impersonation and Multi-Tenant Designs]] adds a second one at the cluster level.

> [!danger] Never list tenant namespaces in a privileged project
> The docs warn: "Do not add user controlled namespaces in the `.spec.sourceNamespaces` field of any privileged AppProject like the `default` project." The `default` project allows every source and destination unless you lock it down. Listing `team-*` in it turns every matching namespace into an admin namespace.

## Example

Ravi enables two tenant namespaces, gives team A a tight project, a Kubernetes Role in its namespace, and an Argo CD role scoped to that namespace.

```yaml
# not-validated: argocd-cmd-params-cm fragment
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cmd-params-cm
    app.kubernetes.io/part-of: argocd
data:
  application.namespaces: team-a-apps, team-b-apps
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: team-a
  namespace: argocd
spec:
  description: Team A workloads, Applications managed from team-a-apps
  sourceNamespaces:
    - team-a-apps
  sourceRepos:
    - https://git.example.com/team-a/*
  destinations:
    - server: https://prod.example.com
      namespace: team-a
    - server: https://staging.example.com
      namespace: team-a
  clusterResourceWhitelist: []
  namespaceResourceBlacklist:
    - group: ""
      kind: ResourceQuota
    - group: ""
      kind: LimitRange
  roles:
    - name: developers
      description: Team A may sync and read its Applications in team-a-apps
      policies:
        - p, proj:team-a:developers, applications, get, team-a/team-a-apps/*, allow
        - p, proj:team-a:developers, applications, sync, team-a/team-a-apps/*, allow
      groups:
        - team-a-devs
```

```yaml
# not-validated: Kubernetes RBAC in the tenant namespace, not an Argo CD resource
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: argocd-applications-editor
  namespace: team-a-apps
rules:
  - apiGroups: ["argoproj.io"]
    resources: ["applications"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: team-a-applications-editor
  namespace: team-a-apps
subjects:
  - kind: Group
    name: team-a-devs
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: Role
  name: argocd-applications-editor
  apiGroup: rbac.authorization.k8s.io
```

Asha's team now commits this to its own repository and applies it (or lets a parent app-of-apps in `team-a-apps` apply it):

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
  namespace: team-a-apps
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  project: team-a
  source:
    repoURL: https://git.example.com/team-a/web.git
    targetRevision: main
    path: deploy/prod
  destination:
    server: https://prod.example.com
    namespace: team-a
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

From the CLI it is `argocd app get team-a-apps/web` or `argocd app sync web -N team-a-apps`. If someone changes `spec.project` to `platform`, the controller marks the Application with the "not permitted to use project" condition and stops reconciling it.

> [!info] Built from
> `docs/operator-manual/app-any-namespace.md`, `docs/operator-manual/argocd-cmd-params-cm.yaml` and `examples/k8s-rbac/argocd-server-applications/` at v3.6.3, with field names checked against the Application and AppProject CRDs at v3.6.3. The project's resource lists are illustrative; design your own from [[01 - AppProjects]].

## Under the hood

In the order the code runs:

1. **Startup flags.** `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `cmd/argocd-server/commands/argocd_server.go` and `cmd/argocd-notification/commands/argocd_notification.go` each declare `--application-namespaces` from `ARGOCD_APPLICATION_NAMESPACES`.
2. **Controller informer.** `newApplicationInformerAndLister` (`controller/appcontroller.go`) watches all namespaces as soon as the list is non-empty (`watchNamespace = ""`) and filters the initial list through `isAppNamespaceAllowed`, which is `app.Namespace == ctrl.namespace || glob.MatchStringInList(ctrl.applicationNamespaces, app.Namespace, glob.REGEXP)`. `canProcessAppWithDestination` repeats the check for every event, so an Application in a namespace that is not enabled is silently ignored: no condition, no event, no log at default level.
3. **Project gate in the controller.** `getAppProj` loads the project from the per-project cache, then calls `proj.IsAppNamespacePermitted(app, ctrl.namespace)` and returns `ErrProjectNotPermitted` on failure. `refreshAppConditions` turns that into an `UnknownError` condition (a missing project becomes `InvalidSpecError` "Application referencing project ... which does not exist"); an operation in progress fails with "Failed to load application project: ...". The cluster info updater and orphaned-resource index use the same check.
4. **API server informer.** `NewServer` (`server/server.go`) builds the Application informer cluster-wide with `newNamespaceFilterTransform`, which drops objects from namespaces that fail `security.IsNamespaceEnabled` (`util/security/application_namespaces.go`) before they reach the cache.
5. **API server requests.** `appNamespaceOrDefault` turns an empty `appNamespace` into the control-plane namespace. `getApplicationEnforceRBACInformer` and `getApplicationEnforceRBACClient` return `namespace '<ns>' is not permitted` for a namespace that is not enabled, inside the existence-hiding `getAppEnforceRBAC` flow described in [[03 - The API Server]]. `Create` checks RBAC against `a.RBACName(s.ns)`, then `getAppProject` (which calls `argo.GetAppProject`, which calls `IsAppNamespacePermitted`), then `isNamespaceEnabled`, then strips `operation`. The terminal and badge handlers use `security.IsNamespaceEnabled` the same way, and so does the API server's ApplicationSet service, which `NewServer` hands the same `application.namespaces` list (the ApplicationSet controller has its own list, see [[01 - ApplicationSet Controller Architecture]]).
6. **RBAC object.** Every check passes `app.RBACName(s.ns)`, which calls `security.RBACName`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Application in `team-a-apps` never gets a status, no error anywhere | Namespace not in `application.namespaces`, or the controller was not restarted after the change | Add it and restart `argocd-application-controller` (and `argocd-server`) |
| Condition "application 'web' in namespace 'team-a-apps' is not permitted to use project 'team-a'" | `sourceNamespaces` of the project does not match | Add the namespace (exact name preferred) to the project |
| API or CLI: "namespace 'team-a-apps' is not permitted" | `argocd-server` does not have the namespace enabled | Same setting, restart `argocd-server` |
| UI shows the Application but create or edit fails with a Kubernetes "forbidden" error | `argocd-server` ServiceAccount lacks `create`/`update` on Applications outside its namespace | Apply `examples/k8s-rbac/argocd-server-applications/` or an equivalent, narrower role |
| Sync fails or resources are not tracked, error about a label value longer than 63 characters | `label` tracking with long `<namespace>_<name>` values | Use `annotation` tracking (the default) |
| Team can read Applications of its project in other teams' namespaces | RBAC rule `team-a/*` matches all namespaces | Use `team-a/team-a-apps/*` |
| A new namespace unexpectedly gains a project's privileges | Glob or unanchored regex in `sourceNamespaces` or `application.namespaces` matched it | Use exact names or anchored regexes; control namespace creation |
| `argocd app get foo/bar` returns "not found" | You meant name `foo` in namespace `bar`; the CLI reads `namespace/name` | `argocd app get bar/foo` |
| ApplicationSet cannot generate Applications into another namespace | Not supported: generated Applications go in the ApplicationSet's namespace (docs cite issue 11104) | Put the ApplicationSet in the target namespace; see [[01 - ApplicationSet Controller Architecture]] |

## Debugging

- **Is the namespace enabled?** `kubectl -n argocd get cm argocd-cmd-params-cm -o jsonpath='{.data.application\.namespaces}'`, and check the running pods' `ARGOCD_APPLICATION_NAMESPACES` value with `kubectl -n argocd get pod <pod> -o yaml`; a changed ConfigMap does nothing until the pods restart.
- **Which project does it use, and is it allowed?** `kubectl -n team-a-apps get application web -o jsonpath='{.spec.project}{"\n"}{.status.conditions}'`, then `kubectl -n argocd get appproject team-a -o jsonpath='{.spec.sourceNamespaces}'`.
- **Through Argo CD:** `argocd app get team-a-apps/web` shows conditions; `argocd app list -N team-a-apps` lists only that namespace.
- **RBAC:** remember the object string is `<project>/<namespace>/<name>`. `argocd admin settings rbac can role:team-a get applications 'team-a/team-a-apps/web' --policy-file policy.csv` checks a rule offline, and a live denial prints the object, for example "permission denied: applications, get, team-a/team-a-apps/web, sub: ...".
- **Messages to search for:** "is not permitted to use project" (controller condition), "app is not allowed in project" (API), "namespace '...' is not permitted" (API), and "User attempted to set operation on application creation" (API server warning when a client tries to set `operation` on create).

## When to use applications in any namespace

| Need | Choose | Why |
|---|---|---|
| Teams manage their own Applications declaratively with `kubectl` or app-of-apps, without becoming Argo CD admins | Applications in any namespace | Kubernetes RBAC on the tenant namespace plus `sourceNamespaces` keeps them inside their project |
| Teams use only the UI or CLI | Plain Applications in `argocd` with Argo CD RBAC | The API server enforces RBAC; no extra moving parts |
| A platform team generates Applications for many teams from templates | ApplicationSets in the control-plane namespace, or ApplicationSets in any namespace | Central templates; see [[08 - ApplicationSet Security]] |
| Teams should configure their own notifications | Applications in any namespace plus self-service notifications | Notification config lives next to the Applications ([[01 - Notifications]]) |
| Namespace-scoped installation of Argo CD | Not available | The feature needs cluster-wide list and watch |
| Hard isolation between tenants who do not trust each other | Separate Argo CD instances, or this plus impersonation | One controller with cluster-admin is shared otherwise ([[06 - Sync Impersonation and Multi-Tenant Designs]]) |

## Sources

- `argo-cd` `docs/operator-manual/app-any-namespace.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` (`application.namespaces`) at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `docs/operator-manual/notifications/index.md` ("Namespace based configuration") at v3.6.3
- `argo-cd` `examples/k8s-rbac/argocd-server-applications/` (ClusterRole, ClusterRoleBinding, README) at v3.6.3
- `argo-cd` `manifests/install.yaml` (`argocd-server` ClusterRole, `ARGOCD_APPLICATION_NAMESPACES` wiring) and `manifests/crds/application-crd.yaml` (`subresources`) at v3.6.3
- `argo-cd` `util/security/application_namespaces.go`, `IsNamespaceEnabled`, `NamespaceNotPermittedError`, and `util/security/rbac.go`, `RBACName`, at v3.6.3
- `argo-cd` `util/glob/list.go`, `MatchStringInList`, `util/glob/glob.go`, `Match`, and `util/regex/regex.go`, `Match`, at v3.6.3
- `argo-cd` `util/env/env.go`, `StringsFromEnv`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go`, `IsAppNamespacePermitted`, `ValidateProject`, and `pkg/apis/application/v1alpha1/types.go`, `AppProjectSpec.SourceNamespaces`, `Application.InstanceName`, `QualifiedName`, `RBACName`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `getAppProj`, `isAppNamespaceAllowed`, `canProcessAppWithDestination`, `newApplicationInformerAndLister`, `refreshAppConditions`, `projectErrorToCondition`, at v3.6.3
- `argo-cd` `controller/sync.go`, `SyncAppState` (`syncOp.Manifests`), at v3.6.3
- `argo-cd` `util/argo/argo.go`, `GetAppProject`, `ErrProjectNotPermitted`, `ParseFromQualifiedName`, `parseName`, and `util/argo/types.go`, `ErrApplicationNotAllowedToUseProject`, at v3.6.3
- `argo-cd` `server/server.go`, `newNamespaceFilterTransform`, and `server/application/application.go`, `Create`, `getAppProject`, `getApplicationEnforceRBACInformer`, `getApplicationEnforceRBACClient`, `appNamespaceOrDefault`, `isNamespaceEnabled`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `GetTrackingMethod`, at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `cmd/argocd-server/commands/argocd_server.go`, `cmd/argocd-notification/commands/argocd_notification.go` (`--application-namespaces`), and `cmd/argocd/commands/app.go` (`--app-namespace`), at v3.6.3

## Key takeaways

- Kubernetes write access to Applications in the control-plane namespace is Argo CD admin, because those Applications may use any project and `kubectl` skips Argo CD RBAC.
- Applications outside the control-plane namespace need two allowances: the namespace in `application.namespaces` (on server, controller and notifications controller, restart required) and in the project's `sourceNamespaces`.
- Patterns are globs where `*` matches anything, or `/regex/` that is not anchored for you. Prefer exact names.
- Names change: `namespace/name` in the CLI, `appNamespace` in the API, `<project>/<namespace>/<name>` in RBAC, `namespace_name` in tracking.
- `team-a/*` in RBAC matches all namespaces; the control-plane namespace can never be named in an RBAC object.
- For `kubectl` users in a tenant namespace, Kubernetes RBAC replaces Argo CD RBAC and the AppProject is the whole security boundary, including direct `operation` writes.
- Never list tenant namespaces in privileged projects such as `default`.

## Common misconceptions

- **"An Application in `team-a-apps` can only deploy to namespace `team-a-apps`."** The Application's namespace and its destination are unrelated; the project's `destinations` decide.
- **"Argo CD RBAC still protects Applications created with `kubectl` in tenant namespaces."** It does not run for `kubectl`. Kubernetes RBAC on the namespace and the AppProject are what remain.
- **"Adding a namespace to `sourceNamespaces` enables it."** It must also be in `application.namespaces`, and the components must be restarted.
- **"`sourceNamespaces` restricts Applications in `argocd` too."** Applications in the control-plane namespace may use any project, for backward compatibility.
- **"The API strips `operation`, so tenants cannot set it."** Only the API strips it on create. With `kubectl`, tenants can set `operation`, which is why the project must be tight.
- **"`argocd app get foo/bar` means app `foo` in namespace `bar`."** It means app `bar` in namespace `foo`.

## Self-check questions

1. Why is giving a team `kubectl` write access to Applications in `argocd` a privilege escalation, while the same access in `team-a-apps` is not?
2. `application.namespaces` is `team-*` and project `team-a` has `sourceNamespaces: [team-a-apps]`. Someone creates namespace `team-admin` and an Application there with `project: team-a`. What happens, and what if the project had `sourceNamespaces: [team-*]`?
3. Write the RBAC object string the API server checks when Asha syncs `web` in `team-a-apps` (project `team-a`), and the same for an Application `web` in `argocd`.
4. A tenant writes `operation.sync.manifests` into an Application in their namespace. What limits what gets deployed?
5. An Application sits in `team-c-apps`, which is not enabled. What does the user see in the UI, in `kubectl`, and in the controller logs?
6. Why does the docs page recommend annotation tracking for this feature, and what is the default at v3.6.3?

> [!success]- Answers
> 1. Applications in the control-plane namespace may reference any AppProject, so the team could move an Application into `default` or a platform project, and `kubectl` writes bypass Argo CD RBAC. In `team-a-apps`, the controller and API server allow only projects whose `sourceNamespaces` match that namespace.
> 2. `team-admin` matches the global `team-*`, so it is enabled, but not `team-a-apps` in the project, so the controller refuses with "not permitted to use project 'team-a'". With `sourceNamespaces: [team-*]` the Application is accepted and gets every permission of project `team-a`: a pattern hands the project to whoever can create a matching namespace.
> 3. `team-a/team-a-apps/web` for the tenant namespace, and `team-a/web` for the control-plane namespace (`RBACName`).
> 4. The AppProject. `sourceRepos` is still checked against `spec.source`, but the inline manifests do not come from that repository, so it does not vet their content. What does apply is the sync-time check in `validateSyncPermissions` (`controller/sync.go`): every resource's kind must be permitted by the project's resource allow and deny lists, and every namespaced resource's namespace must be a permitted destination. Nothing in Argo CD RBAC applies, because no API call is made. With impersonation enabled, the destination service account's Kubernetes permissions also apply ([[06 - Sync Impersonation and Multi-Tenant Designs]]).
> 5. The UI does not show it (the API server's informer filters it out). `kubectl` shows the object with no status. The controller ignores it silently, so there is nothing in the logs at the default level.
> 6. Tracking values are `<namespace>_<name>`, which with `label` tracking can exceed the 63-character label value limit. At v3.6.3 `annotation` is the default when `application.resourceTrackingMethod` is unset.

## Exercises

1. Read `IsAppNamespacePermitted` and `isAppNamespaceAllowed` and write down, for ten namespace names of your choosing, which of these entries match them: `team-a-apps`, `team-*`, `/team-a/`, `/^team-a-.*$/`. Then decide which entries you would allow in production.
2. Design the full tenancy for three teams with this feature: `argocd-cmd-params-cm`, three AppProjects, Kubernetes Roles in the tenant namespaces, and `argocd-rbac-cm`. Include how the platform team keeps the ability to see everything.
3. List every way a tenant could try to escape their project starting from `kubectl` access to Applications in their namespace, and name the check in the code that stops each one (or admit that nothing does).
4. Read `newNamespaceFilterTransform` in `server/server.go` and explain why dropping objects in the informer transform, rather than filtering in each handler, is the safer design.

## What changed in your mental model?

Before: an Application is an Argo CD object, and Argo CD RBAC decides who may create it. After: an Application is a Kubernetes object, and whoever can write it in a namespace Argo CD watches can drive Argo CD. Argo CD RBAC only guards the API. Applications in any namespace accept that fact and move the boundary: Kubernetes RBAC decides who may write Applications in a namespace, `sourceNamespaces` decides which projects that namespace may use, and the project decides what can reach the clusters.

## Can you explain this to a teammate?

Your teammate wants to give developers `kubectl` access to `argocd` "just for Applications, nothing else". In two minutes, explain why that makes them admins, what applications in any namespace changes, and which two settings and one Kubernetes Role you would create instead.

## Red-team this design

> To let teams self-serve, Ravi sets `application.namespaces: "*"` and adds `sourceNamespaces: ["*-apps"]` to the `default` project "so any team can get started". Teams get a ClusterRole that allows writing Applications in any namespace ending in `-apps`, enforced by an admission policy. Namespaces are created on request through a self-service portal. RBAC in `argocd-rbac-cm` grants `role:developer` `applications, *, */*, allow` because "projects already isolate teams". The `argocd-server-cluster-apps` ClusterRole is applied.

What can go wrong?

> [!success]- Discussion
> - **`default` with tenant namespaces:** `default` allows every repository and destination unless locked down, so every `*-apps` namespace can deploy anything anywhere, including cluster-scoped resources. Tenant namespaces must map to tightly scoped per-team projects.
> - **`*-apps` plus self-service namespaces:** anyone who can request a namespace named `x-apps` gets the project's privileges. Use exact names, or bind namespace creation to the project assignment.
> - **`application.namespaces: "*"`:** every namespace in the cluster is a potential Application source; only `sourceNamespaces` stands between a namespace and a project. Enable only the namespaces you mean.
> - **`*/*` in RBAC:** through the UI and CLI every developer can act on every team's Applications, in every namespace and project. Use `<project>/<namespace>/*` per team.
> - **Projects "already isolate":** projects isolate what Applications may deploy, not who may operate them through the API, and with `kubectl` the team can set `operation` directly. The design needs both RBAC and tight projects.
> - **Wide `argocd-server` write access:** combined with the above, a bug or a compromised API server can write Applications anywhere. Narrow the ClusterRole to the enabled namespaces with RoleBindings if possible.

## Common interview and system-design question

*"How would you let application teams manage their own GitOps deployments declaratively on a shared Argo CD without giving them admin?"* A strong answer explains why write access to the control-plane namespace is admin, then uses applications in any namespace: one namespace per team for Application objects, enabled explicitly in `application.namespaces`, Kubernetes RBAC limiting each team to its namespace, one AppProject per team with exact `sourceNamespaces`, tight destinations and resource lists, and Argo CD RBAC rules scoped with `<project>/<namespace>/*` for UI and CLI use. It notes the residual risks (the project is the whole boundary for `kubectl` users, `operation` can be set directly, glob patterns can widen access, the controller still syncs with its own broad credentials unless impersonation is on) and when to fall back to separate instances.

## What to build next

Draft the AppProject and namespace layout for your own teams, then read [[06 - Sync Impersonation and Multi-Tenant Designs]], which adds the missing layer: making the controller deploy each team's resources with that team's Kubernetes permissions instead of its own.

**Next:** [[06 - Sync Impersonation and Multi-Tenant Designs]]
