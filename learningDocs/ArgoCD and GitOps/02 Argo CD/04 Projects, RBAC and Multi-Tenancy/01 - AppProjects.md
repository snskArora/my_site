#argocd #argocd-core #multi-tenancy #rbac

# AppProjects

> [!abstract] What you will learn
> - What an AppProject restricts (sources, destinations, resource kinds, application namespaces) and what it does not.
> - The exact matching rules at v3.6.3: glob patterns with and without separators, deny patterns, and the asymmetry between namespaced and cluster-scoped resource lists.
> - The `default` project, global projects, and project-scoped repositories and clusters, and how they merge into the "virtual" project the controller enforces.
> - Where each restriction is enforced in the code: API server validation, the controller's refresh, live-state filtering, the sync permission validator and delete hooks.
> - What the API server checks when a project is created, updated or deleted, and what `kubectl apply` skips.
> - How project roles fit in, and where the RBAC, token and multi-tenancy details live.
> - How to read the conditions, sync errors and log lines a project produces.

## The problem

One Argo CD instance usually serves many teams. Asha's team deploys a guestbook to two namespaces; Ravi, the platform admin, owns the cluster. Argo CD's application controller runs with very broad Kubernetes credentials on every destination cluster (in a default install, cluster-admin; see [[01 - Argo CD Architecture Overview]]). Whatever an Application points at, the controller can apply. Without a boundary, any team that can create an Application, or push to a repository an Application reads, can deploy anything anywhere: a `ClusterRoleBinding`, a workload in `kube-system`, a copy of another team's app.

The AppProject is that boundary. It is a custom resource in the Argo CD namespace that every Application must name in `spec.project`. It answers four questions before anything is applied: may this Application live in this namespace, may it read from this repository, may it deploy to this cluster and namespace, and may it create this kind of object. It also carries project roles, which give people and CI tokens permissions on the project's applications. This chapter covers the restriction side and the mechanics; the policy language is in [[02 - The RBAC Model and Policy Language]], tokens are in [[03 - Local Users, Accounts and API Tokens]], and complete tenant designs are in [[06 - Sync Impersonation and Multi-Tenant Designs]].

## What an AppProject contains

The type is `AppProjectSpec` in `pkg/apis/application/v1alpha1/types.go`; methods are in `app_project_types.go`. AppProjects are namespaced objects that the controller and API server read only from the Argo CD namespace; the short names are `appproj` and `appprojs` (`kubebuilder:resource:path=appprojects,shortName=appproj;appprojs`).

| Field | What it controls | Covered in |
|---|---|---|
| `sourceRepos` | Repository URLs (Git, Helm, OCI) Applications may use, as globs, with `!` deny entries | This chapter |
| `destinations` | Cluster (`server` or `name`) and namespace pairs Applications may deploy to, with `!` deny entries | This chapter |
| `clusterResourceWhitelist`, `clusterResourceBlacklist` | Cluster-scoped kinds (with optional `name` glob) that may or may not be deployed | This chapter |
| `namespaceResourceWhitelist`, `namespaceResourceBlacklist` | Namespaced kinds that may or may not be deployed | This chapter |
| `sourceNamespaces` | Namespaces other than the Argo CD namespace in which Applications of this project may live | [[05 - Applications in Any Namespace]] |
| `permitOnlyProjectScopedClusters` | Restrict destinations to clusters that belong to this project | This chapter |
| `roles` | Project roles: Casbin policy lines, SSO groups, and issued JWT tokens | This chapter (overview), [[02 - The RBAC Model and Policy Language]], [[03 - Local Users, Accounts and API Tokens]] |
| `syncWindows` | When syncs may or may not run | [[08 - Selective Sync, Sync Windows and Skip Reconcile]] |
| `orphanedResources` | Warn about, or ignore, resources in destination namespaces that no Application manages | [[11 - Orphaned Resources, Finalizers and Application Deletion]] |
| `destinationServiceAccounts` (**Beta**) | Service account to impersonate per destination during sync | [[06 - Sync Impersonation and Multi-Tenant Designs]] |
| `sourceIntegrity`, `signatureKeys` (deprecated) | GnuPG signature verification of Git sources | [[03 - Supply Chain and Source Integrity]] |
| `description` | Free text, at most 255 characters (CRD validation) | |
| `status.jwtTokensByRole` | Metadata (issued-at, expiry, ID) of tokens issued for each role | [[03 - Local Users, Accounts and API Tokens]] |

The type's own doc comment summarises the intent: an AppProject controls "where the apps may deploy to", "what may be deployed", "who can access these applications" and "what they can do".

## The default project

An Application with an empty `spec.project` is treated as belonging to `default` (`ApplicationSpec.GetProject`), although the Application CRD marks `project` as required. The API server creates `default` at startup if it does not exist (`server/server.go`, `initializeDefaultProject`), with the most permissive spec possible:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: default
  namespace: argocd
spec:
  sourceRepos: ["*"]
  destinations:
    - server: "*"
      namespace: "*"
  clusterResourceWhitelist:
    - group: "*"
      kind: "*"
```

`ProjectService.Delete` refuses to delete it ("name 'default' is reserved and cannot be deleted"). Deleting it with `kubectl` works, but the next API server start recreates it with this spec. In a multi-tenant installation the safe move is to keep `default` and empty it, as `docs/user-guide/projects.md` recommends, so that any Application that falls into it is refused (see the example below).

## Sources

`AppProject.IsSourcePermitted` normalises both the Application's `repoURL` and every `sourceRepos` entry with `git.NormalizeGitURL` (lowercase, trailing `.git` removed, `git@host:org/repo` rewritten to `host/org/repo`), then matches with `/` as a separator:

- `*` matches within one path segment; `**` matches across segments. `https://github.com/example-org/*` matches `https://github.com/example-org/guestbook` but not `https://github.com/example-org/team/guestbook`; `https://gitlab.example.com/platform/**` matches any depth.
- The single entry `*` matches every URL (special-cased in `globMatch`).
- An entry starting with `!` is a deny entry. If the URL matches the pattern after the `!`, the source is refused, whatever else matches. `!*` is rejected by validation.

The documented rule is: a source is valid if any allow entry permits it and no deny entry rejects it (`docs/user-guide/projects.md`).

> [!warning] Prefer narrow allow lists to deny entries
> Write `sourceRepos` as a short list of explicit allow patterns. Use a deny entry only to carve an exception out of an allow entry in the same project, as the docs' examples do, and never as the only entries of a list. Deny entries are easy to get subtly wrong, and an allow list that names exactly what a team owns needs none.

The same check runs for every source of a multi-source Application and for both the dry and the sync source of a Source Hydrator Application (`util/argo/argo.go`, `ValidatePermissions`). `sourceRepos` also filters credentials: the controller and the API server pass only the Helm and OCI repositories and credential templates whose URLs the project permits to the repo server (`GetPermittedRepos`, `GetPermittedReposCredentials`), and a failed `helm dependency build` against an unpermitted repository is reported as "helm repos ... are not permitted in project".

## Destinations

`IsDestinationPermitted` first resolves the Application's destination to a registered cluster (by `server` or by `name`); an unknown cluster is never permitted. It then compares the resolved cluster's server URL *and* name, plus the namespace, against each `destinations` entry (`isDestinationMatched`). Unlike sources, destination globs use no separator, so `*` also matches `/`, `.` and `:`.

An entry matches when (`server` matches or `name` matches) and `namespace` matches; the destination is permitted if some entry matches and no deny entry rejects it. Deny entries are evaluated per entry: a deny entry only vetoes where its other half matches. `{server: https://prod.k8s.example.com, namespace: "!kube-system"}` refuses `kube-system` on that cluster only.

> [!warning] Express tenants' destinations as allow lists
> `{name: prod, namespace: team-asha-*}` never matches `kube-system` or `argocd`, so it needs no deny entry. Deny entries are useful to carve exceptions out of broad allow entries in the same project (the docs write them with `server`), but they are the part of project matching where mistakes hide. Keep them out of tenant projects where you can, and out of global projects entirely.

`docs/user-guide/projects.md` still says that for `argocd proj add-destination` "the name is not used for matching". At v3.6.3 the code matches either, and the CLI has a `--name` flag that writes a name-based entry.

If `permitOnlyProjectScopedClusters: true`, a destination that matched must also be a cluster whose secret carries this project in its `project` field (see below); otherwise it is refused.

## Resource kinds

`IsGroupKindNamePermitted` decides per object, with Go's `filepath.Match` globs on `group`, `kind` and (for cluster-scoped items only) `name`:

| | Whitelist absent (`nil`) | Whitelist present | Blacklist |
|---|---|---|---|
| Namespaced objects | Everything allowed | Only listed kinds allowed | Listed kinds refused |
| Cluster-scoped objects | Nothing allowed | Only listed kinds (and names) allowed | Listed kinds (and names) refused |

The asymmetry is deliberate and documented ("namespaced-scoped resources are restricted via a deny list, whereas cluster-scoped resources are restricted via allow list"). A new project with no lists may deploy any namespaced kind and no cluster-scoped kind. An object must pass the whitelist and miss the blacklist.

The `name` field of `ClusterResourceRestrictionItem` supports globs; empty means any name. This is how a tenant may create only `Namespace` objects called `team-asha-*`.

> [!warning] Present-but-empty is not absent
> The namespaced check is `namespaceWhitelist == nil || len(namespaceWhitelist) != 0 && isResourceInList(...)`. A whitelist that is present but empty denies every namespaced kind, and the unit test `TestAppProject_IsGroupKindPermitted` asserts exactly that. Do not rely on the difference between an empty and an absent list in YAML you hand to different tools. To lock a project, use a blacklist of `group: "*"`, `kind: "*"`, as the docs do for `default`.

The kind lists cover what Argo CD *applies*. They do not inspect object content: a permitted `RoleBinding` in an allowed namespace can bind any `ClusterRole`, because Kubernetes' escalation check runs against the controller's own (broad) identity. Decide carefully which RBAC kinds a tenant project may deploy, and consider impersonation ([[06 - Sync Impersonation and Multi-Tenant Designs]]).

## Application namespaces

`IsAppNamespacePermitted` always permits Applications in the Argo CD namespace (and Applications with an empty namespace at creation time). For any other namespace it matches `sourceNamespaces` with `glob.MatchStringInList(..., glob.REGEXP)`: an entry wrapped in slashes (`/^team-.*$/`) is a regular expression, anything else is a glob. An Application outside the allowed namespaces is treated as if it could not use the project at all: the controller sets the condition "application '<name>' in namespace '<ns>' is not permitted to use project '<project>'". The full feature, including the separate `application.namespaces` switch, is in [[05 - Applications in Any Namespace]].

## Project-scoped repositories and clusters

A repository or cluster Secret can carry a `project` field. That makes it project-scoped: it belongs to one project, and RBAC on it uses the object `<project>/<url>` (see [[02 - The RBAC Model and Policy Language]]). Project-scoped resources change the effective project at evaluation time (`util/argo/argo.go`, `GetAppProjectByName`):

- Each project-scoped repository's URL is appended to `sourceRepos`.
- Each project-scoped cluster becomes an implicit destination: `{server: <cluster>, namespace: "*"}`, or one entry per namespace if the cluster secret lists `namespaces`.

These implicit entries never appear in the AppProject object or the UI. They are how a team with `repositories, create` or `clusters, create` on `team-asha/*` can add its own repository or cluster without editing the project. `permitOnlyProjectScopedClusters` turns this around: destinations must then be clusters that belong to the project. Repository and cluster credentials themselves are covered in [[08 - Private Repositories and Credential Templates]] and [[01 - Cluster Management and Credentials]].

## Global projects

`globalProjects` in `argocd-cm` is a YAML list of `{projectName, labelSelector}` (`util/settings/settings.go`, `GlobalProjectSettings`). Every project whose labels match a selector inherits from the named project (`util/argo/argo.go`, `GetGlobalProjects` and `mergeVirtualProject`). The merge appends the global project's entries to these eight lists and nothing else: `clusterResourceWhitelist`, `clusterResourceBlacklist`, `namespaceResourceWhitelist`, `namespaceResourceBlacklist`, `syncWindows`, `sourceRepos`, `destinations`, `destinationServiceAccounts`. Roles, `sourceNamespaces` and `orphanedResources` are not inherited.

```mermaid
flowchart LR
    P["AppProject team-asha (stored object)"] --> V["Virtual project"]
    SR["Repository Secrets with project: team-asha"] -->|"URLs appended to sourceRepos"| V
    SC["Cluster Secrets with project: team-asha"] -->|"implicit destinations"| V
    GP["Global projects whose selector matches team-asha's labels"] -->|"eight lists appended"| V
    V --> C["Controller and API server checks"]
```

Because the merge appends, it can change meaning, not just add entries:

- A project without a `namespaceResourceWhitelist` allows every namespaced kind; if a matching global project has a whitelist, the merged project has one too, and now only those kinds are allowed.
- `sourceRepos` and `destinations` entries of a global project are appended to every matching project. An allow entry there widens every tenant at once.
- Blacklists and sync windows only tighten. That is the safe, common use: one place for "no tenant deploys `ResourceQuota` or `AppProject` objects" and "no syncs on Friday evening".

Settings changes are picked up live: a change to `argocd-cm` invalidates the controller's project cache through the settings manager (`argoCDConfigMapEventHandler`). `argocd proj get <name>` calls `GetDetailedProject`, which returns the project merged with its global projects and lists the global projects and scoped resources separately.

## Project roles in one paragraph

Each entry in `spec.roles` has a name (letters, digits, `-` and `_`, starting and ending with a letter or digit), Casbin policy lines whose subject must be `proj:<project>:<role>` and whose object must start with `<project>/`, a list of SSO groups, and the tokens issued for it. `ProjectPoliciesString` turns a role into policy at request time: the role's lines, an automatic `p, proj:<project>:<role>, projects, get, <project>, allow`, and one `g, <group>, proj:<project>:<role>` per group. The API server evaluates these lines together with the global policy whenever a request names an object in the project. How that evaluation works, including why a deny in `argocd-rbac-cm` still wins over a project role, is in [[02 - The RBAC Model and Policy Language]].

## Example

Ravi locks down `default`, defines a global project with installation-wide rules, and gives Asha's team a project.

```yaml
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
    - group: "*"
      kind: "*"
---
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: global-guardrails
  namespace: argocd
spec:
  description: Rules inherited by every project labelled tenant=true
  namespaceResourceBlacklist:
    - group: ""
      kind: ResourceQuota
    - group: ""
      kind: LimitRange
    - group: argoproj.io
      kind: AppProject
  syncWindows:
    - kind: deny
      schedule: "0 18 * * 5"
      duration: 62h
      applications: ["*"]
      manualSync: true
---
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: team-asha
  namespace: argocd
  labels:
    tenant: "true"
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  description: Asha's team, guestbook on staging and prod
  sourceRepos:
    - https://git.example.com/team-asha/*
    - "!https://git.example.com/team-asha/sandbox"
  destinations:
    - name: staging
      namespace: team-asha-*
    - name: prod
      namespace: team-asha-*
  clusterResourceWhitelist:
    - group: ""
      kind: Namespace
      name: team-asha-*
  namespaceResourceBlacklist:
    - group: rbac.authorization.k8s.io
      kind: RoleBinding
    - group: networking.k8s.io
      kind: NetworkPolicy
  orphanedResources:
    warn: true
  roles:
    - name: developer
      description: Read and sync every app in the project
      groups:
        - example-org:team-asha
      policies:
        - p, proj:team-asha:developer, applications, get, team-asha/*, allow
        - p, proj:team-asha:developer, applications, sync, team-asha/*, allow
        - p, proj:team-asha:developer, logs, get, team-asha/*, allow
    - name: ci
      description: CI may sync the staging app only
      policies:
        - p, proj:team-asha:ci, applications, sync, team-asha/guestbook-staging, allow
```

And the global project registration in `argocd-cm`:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/part-of: argocd
data:
  globalProjects: |-
    - projectName: global-guardrails
      labelSelector:
        matchExpressions:
          - key: tenant
            operator: In
            values: ["true"]
```

What this does, by the rules above:

- `guestbook-staging` in project `team-asha` with `repoURL: https://git.example.com/team-asha/guestbook.git` and destination `staging`/`team-asha-staging` is valid: the source matches the first allow entry (after `.git` is stripped), the deny entry does not match it, and the destination matches the first entry.
- The same app pointed at `https://git.example.com/team-asha/sandbox` is refused by the deny entry.
- A `ClusterRoleBinding` in its manifests fails the sync: cluster-scoped kinds need a whitelist entry and only `Namespace` named `team-asha-*` has one.
- A `Deployment` with `metadata.namespace: kube-system` fails the sync: every object's own namespace is checked against the destinations, and only `team-asha-*` is allowed.
- The team cannot deploy an `AppProject` through an Application (blacklisted by the global project), and cannot deploy into the `argocd` namespace (not an allowed destination), so it cannot widen its own boundary through GitOps.
- The global project contributes only blacklists and a sync window, so it tightens `team-asha` and never widens it.
- The finalizer makes Kubernetes wait with deleting `team-asha` until no Application references it.

> [!info] Built from
> Field names and validation from `pkg/apis/application/v1alpha1/types.go` (`AppProjectSpec`, `ClusterResourceRestrictionItem`, `ProjectRole`) and the AppProject CRD at v3.6.3; matching rules from `app_project_types.go`; the `default` lockdown and `globalProjects` format from `docs/user-guide/projects.md` at v3.6.3. Cluster names `staging` and `prod` assume cluster Secrets with those names exist.

## Under the hood

Projects are enforced in several places. Each one exists because a different path can introduce a forbidden object. In the order a change travels (all at v3.6.3):

1. **Creating or updating the project through the API.** `server/project/project.go`, `Create` and `Update`, check RBAC (`projects, create` or `projects, update` on the project name), normalise policy strings (`NormalizePolicies`) and call `validateProject`: `AppProject.ValidateProject` (no `!*`, no duplicate destinations, sources, source namespaces, roles, policies, groups or sync windows; valid role names and group names; each role policy has six fields, the subject `proj:<project>:<role>`, a project-scoped resource, a known action, an object `<project>/...` and an effect `allow` or `deny`; valid `destinationServiceAccounts`), then `rbac.ValidatePolicy` on the generated policy. `Update` additionally requires `clusters, update` on every newly added destination cluster and `repositories, update` on every newly added source URL, `clusters, update` on all destination clusters if any whitelist or blacklist changed, and refuses the update if an Application in the control-plane namespace would lose a source or destination it currently has ("as a result of project update N applications source became invalid").
2. **Creating or updating an Application through the API.** `server/application/application.go`, `validateAndNormalizeApp`, resolves the project with `argo.GetAppProject` (which applies `IsAppNamespacePermitted`), requires `applications, create` in the new project and `applications, update` in the old one when the project changes, and calls `argo.ValidatePermissions`, which returns an `InvalidSpecError` condition for a forbidden source or destination. Any condition makes the request fail with `InvalidArgument`.
3. **Every controller refresh.** `controller/appcontroller.go`, `refreshAppConditions`, calls `getAppProj`. That reads the project from a per-name cache (`projByNameCache`, invalidated when the project, a scoped repository or cluster, or `argocd-cm` changes); on a miss it builds the virtual project with `argo.GetAppProjectByName`, which appends scoped repositories and clusters and merges global projects. Then it checks `IsAppNamespacePermitted` and runs the same `argo.ValidatePermissions`. If there is any error condition, the controller sets sync and health to `Unknown`, stores an empty resource tree and skips comparison for this round. A missing project gives "Application referencing project <name> which does not exist".
4. **Comparing live state.** `controller/state.go`, `CompareAppState`, removes every live object that `IsLiveResourcePermitted` refuses before diffing, so forbidden live objects are neither shown as managed nor pruned. Desired objects whose kind is not permitted get resource status `Unknown`. When building the resource tree and looking for orphans (`appcontroller.go`, around `IsResourcePermitted`), children and orphans that the project does not permit are left out, which is why a narrow `namespaceResourceWhitelist` hides `ReplicaSet` and `Pod` nodes in the UI.
5. **Syncing.** `controller/sync.go` registers `validateSyncPermissions` as gitops-engine's permission validator. For every task the engine looks up the API resource, then calls the validator: the kind must pass `IsGroupKindNamePermitted` and, for namespaced kinds, the object's own namespace must pass `IsDestinationPermitted`. Any failure marks that task `SyncFailed` and the whole operation fails before anything is applied, with "one or more synchronization tasks are not valid: resource apps:Deployment is not permitted in project team-asha" or "namespace kube-system is not permitted in project 'team-asha'" (`gitops-engine/pkg/sync/sync_context.go`).
6. **Delete hooks.** `controller/hook.go` creates PreDelete and PostDelete hooks when an Application is deleted. It decides namespaced versus cluster-scoped from API discovery, not from `metadata.namespace`, and runs the same `validateSyncPermissions`. This closes GHSA-fmxq-cgp8-87wp (CVE-2026-77459, critical): from v2.10.0 until the fixed releases (3.3.15, 3.4.10, 3.5.4, 3.6.0-rc2), PreDelete and PostDelete hooks skipped the project check, so a user with push access to the source repository could commit a hook the project would refuse and have it created with the controller's credentials when the Application was deleted.
7. **Deleting the project.** `ProjectService.Delete` refuses while Applications in the control-plane namespace reference it ("project is referenced by N applications"). Independently, if the AppProject carries `resources-finalizer.argocd.argoproj.io`, the controller's `finalizeProjectDeletion` keeps the finalizer while any Application (in any allowed namespace) references the project, confirming cached references against the Kubernetes API before deciding, and logs "Cannot remove project '<name>' finalizer as it is still referenced by application <app>".

> [!danger] `kubectl` and GitOps skip step 1 and step 2
> `ValidateProject`, the role policy checks and the "applications would become invalid" check run only in the API server. An AppProject applied with `kubectl` or synced from Git is stored as written; a malformed role policy is then ignored at evaluation time (the enforcer logs "Failed to load project '<name>' policy" and falls back to the global policy). Steps 3 to 7 still protect the clusters. More importantly, whoever can write AppProjects in the Argo CD namespace can widen any project: Kubernetes write access to AppProjects is admin-equivalent. Never let a tenant's Application manage AppProjects or deploy into the Argo CD namespace.

The pattern functions are worth knowing by name: `globMatch` (deny handling and `*`), `util/glob/glob.go`, `Match` (gobwas/glob v1.0.0 patterns compiled once and kept in an LRU cache of 10,000 entries), `isResourceInList` and `isNamedResourceInList` (`filepath.Match` on group, kind and name), and `glob.MatchStringInList` (`/regex/` or glob for `sourceNamespaces`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| App shows `Unknown` sync and health, condition `InvalidSpecError` "application repo ... is not permitted in project" | `repoURL` does not match `sourceRepos` after normalisation, or matches a deny entry | Compare the normalised URL (lowercase, no `.git`) with the patterns; remember `*` stops at `/` |
| Condition "application destination server '...' and namespace '...' do not match any of the allowed destinations" | Destination not in `destinations`, cluster not registered, or `permitOnlyProjectScopedClusters` without a scoped cluster | Check with `argocd proj get`; check the cluster's name and server with `argocd cluster list` |
| Condition "Application referencing project X which does not exist" | Project missing or misspelled; the controller skips comparison | Create the project or fix `spec.project` |
| Condition "application 'x' in namespace 'y' is not permitted to use project 'z'" | Application outside the Argo CD namespace and `sourceNamespaces` does not match | Add the namespace (glob or `/regex/`) to `sourceNamespaces` |
| Sync fails: "one or more synchronization tasks are not valid: resource rbac.authorization.k8s.io:ClusterRoleBinding is not permitted in project ..." | Cluster-scoped kind without a whitelist entry, or kind on a blacklist | Whitelist the kind deliberately, or move the object to a platform project |
| Sync fails: "namespace X is not permitted in project ..." | A manifest sets its own `metadata.namespace` outside the project's destinations | Fix the manifest or the destinations |
| Pods and ReplicaSets missing from the UI tree | `namespaceResourceWhitelist` does not list them; tree building filters unpermitted children | Add `apps/ReplicaSet` and `/Pod` to the whitelist |
| After adding a global project, a tenant suddenly cannot deploy most namespaced kinds | The global project has a `namespaceResourceWhitelist`, and the merge turned "no whitelist" into "this whitelist" | Put only blacklists and sync windows in global projects, or whitelist everything tenants need |
| Project update through the UI rejected: "as a result of project update 2 applications destination became invalid" | Removing a destination that existing apps use | Move or delete those apps first, or apply the change with `kubectl` knowingly |
| Project deletion hangs | The finalizer is waiting for Applications that still reference the project | `argocd app list -p <project>`; move or delete them |
| A project role "does nothing" after a `kubectl apply` | Malformed policy line (wrong subject, five fields) skipped at load; enforcer logs "Failed to load project ... policy" | Create roles with `argocd proj role add-policy` or validate lines against the format before committing |
| Tenant deployed a `RoleBinding` granting itself `cluster-admin` in its namespace | RBAC kinds allowed; content is not inspected | Blacklist RBAC kinds for tenants or use impersonation |

## Debugging

- **See the effective project.** `argocd proj get team-asha -o yaml` returns the project merged with its global projects (`GetDetailedProject`); the wide output also lists project-scoped repositories and clusters. `kubectl get appproj team-asha -n argocd -o yaml` shows the stored object without merges.
- **See why an app is refused.** `argocd app get <app>` prints conditions; `kubectl get app <app> -n argocd -o jsonpath='{.status.conditions}'` shows the raw `InvalidSpecError` messages listed above.
- **See why a sync failed.** `argocd app get <app>` shows the operation message ("one or more synchronization tasks are not valid: ...") and the per-resource `SyncFailed` messages.
- **Test patterns before committing.** For sources, think in normalised URLs and `/`-separated globs; for destinations, remember there is no separator. `argocd proj add-source`, `add-destination` (with `--name` for name entries), `allow-cluster-resource`, `deny-namespace-resource` and the other `argocd proj` subcommands go through the API server's validation.
- **Controller logs.** "Cannot remove project '<name>' finalizer as it is still referenced by application <app>"; "Removing project '<name>' finalizer: none of its N cached references exist on the API server"; "Failed to get global project settings: ..." when `globalProjects` cannot be parsed (the merge is then skipped).
- **API server logs and events.** Project changes through the API emit Kubernetes events on the AppProject ("<user> created project", "updated project", "deleted project", "created token"); `argocd proj` has no events command, but `kubectl get events -n argocd --field-selector involvedObject.name=team-asha` lists them.

## When to use a dedicated project

| Situation | Use | Why |
|---|---|---|
| Quick evaluation, single admin | `default` | Nothing to configure; lock it down before anyone else gets access |
| Each team or tenant | One project per team | Source, destination and kind limits per team; project roles for the team's people and CI |
| Platform components (CRDs, operators, cluster RBAC) | A separate platform project with cluster-scoped whitelists | Keeps cluster-scoped power out of tenant projects |
| Rules every tenant must follow | A global project with blacklists and sync windows | One place to tighten many projects; avoid whitelists, sources and destinations here |
| Teams that register their own repositories or clusters | Project-scoped repositories and clusters, optionally `permitOnlyProjectScopedClusters` | Self-service without editing the project |
| Applications created by tenants in their own namespaces | `sourceNamespaces` | See [[05 - Applications in Any Namespace]] |
| Least privilege on the cluster side, not just in Argo CD | `destinationServiceAccounts` (**Beta**) | See [[06 - Sync Impersonation and Multi-Tenant Designs]] |

## Sources

- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go`, `AppProject`, `ValidateProject`, `ProjectPoliciesString`, `IsGroupKindNamePermitted`, `IsLiveResourcePermitted`, `IsResourcePermitted`, `globMatch`, `IsSourcePermitted`, `IsDestinationPermitted`, `isDestinationMatched`, `IsAppNamespacePermitted`, `NormalizeJWTTokens`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `AppProjectSpec`, `ClusterResourceRestrictionItem`, `ProjectRole`, `JWTToken`, `validatePolicy`, `isValidObject`, `isValidAction`, `validateRoleName`, `validateGroupName`, `isResourceInList`, `isNamedResourceInList`, `ApplicationSpec.GetProject`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types_test.go`, `TestAppProject_IsGroupKindPermitted`, source permission tests, at v3.6.3
- `argo-cd` `util/argo/argo.go`, `ValidatePermissions`, `GetAppProjectWithScopedResources`, `GetAppProjectByName`, `GetAppProject`, `GetGlobalProjects`, `GetAppVirtualProject`, `mergeVirtualProject`, `GetPermittedRepos`, `GetPermittedReposCredentials`, `ErrProjectNotPermitted`, at v3.6.3
- `argo-cd` `util/glob/glob.go`, `Match`, `DefaultGlobCacheSize`; `util/glob/list.go`, `MatchStringInList`; `util/git/git.go`, `NormalizeGitURL`, at v3.6.3
- `argo-cd` `server/project/project.go`, `validateProject`, `Create`, `Update`, `Delete`, `GetDetailedProject`, `createToken`, `logEvent`, at v3.6.3
- `argo-cd` `server/server.go`, `initializeDefaultProject`; `server/application/application.go`, `validateAndNormalizeApp`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `getAppProj`, `InvalidateProjectsCache`, `refreshAppConditions`, `projectErrorToCondition`, `finalizeProjectDeletion`, `appReferencesProject`; `controller/state.go`, `CompareAppState`; `controller/sync.go`, `validateSyncPermissions`; `controller/hook.go`, at v3.6.3
- `argo-cd` `gitops-engine/pkg/sync/sync_context.go` (permission validator and "one or more synchronization tasks are not valid"), at v3.6.3
- `argo-cd` `reposerver/repository/repository.go`, `isSourcePermitted` (Helm dependency message), at v3.6.3
- `argo-cd` `util/settings/settings.go`, `GlobalProjectSettings`, `GetGlobalProjectsSettings`, `argoCDConfigMapEventHandler`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/project.go` (`add-destination --name`, `get`), at v3.6.3
- `argo-cd` `docs/user-guide/projects.md`, `docs/operator-manual/feature-maturity.md`, at v3.6.3
- GitHub security advisory GHSA-fmxq-cgp8-87wp (CVE-2026-77459), "AppProject restrictions bypassed by PreDelete/PostDelete resource hooks", https://github.com/argoproj/argo-cd/security/advisories/GHSA-fmxq-cgp8-87wp (read 2026-11-30)

## Key takeaways

- Every Application belongs to exactly one AppProject; an empty `spec.project` means `default`, which starts fully open and should be emptied.
- Sources match normalised URLs with `/`-separated globs; destinations match the resolved cluster's server or name and the namespace without separators; `sourceNamespaces` accepts globs or `/regex/`.
- Namespaced kinds are open unless listed; cluster-scoped kinds are closed unless whitelisted, optionally by name.
- Deny entries veto per entry; write tenant sources and destinations as narrow allow lists and use denies only to carve exceptions next to an allow entry.
- The enforced project is a virtual one: stored spec plus project-scoped repositories and clusters plus matching global projects, and appending can change meaning.
- The controller enforces on every refresh, filters live state, validates every sync task and every delete hook; the API server additionally validates project and Application writes. `kubectl` skips the API server's checks, so AppProject write access is admin-equivalent.

## Common misconceptions

- **"A project with no restrictions configured is locked down."** It may deploy any namespaced kind; only cluster-scoped kinds are closed. Sources and destinations are closed when empty.
- **"The `default` project is special-cased in enforcement."** It is an ordinary AppProject that the API server creates once and refuses to delete through its API.
- **"Project restrictions stop a tenant from getting cluster-admin."** They stop the tenant from *deploying* forbidden kinds and namespaces. A permitted `RoleBinding` can still bind powerful ClusterRoles inside an allowed namespace, and the controller's credentials are the real ceiling.
- **"Global projects add roles."** They add eight list fields only; roles are never inherited.
- **"If the UI refused the change, nobody can make it."** The UI and CLI go through the API server; `kubectl` and GitOps do not.
- **"Destinations by name are not matched."** At v3.6.3 both server and name are matched; the doc sentence is outdated.

## Self-check questions

1. A project has `sourceRepos: ["https://git.example.com/team-asha/*"]`. Which of these are permitted: `https://git.example.com/team-asha/guestbook.git`, `https://GIT.example.com/team-asha/Guestbook`, `https://git.example.com/team-asha/apps/guestbook`?
2. Why does a brand-new project with only `sourceRepos` and `destinations` refuse a `ClusterRole` but accept a `CronJob`?
3. Write `destinations` for `team-asha` on `staging` and `prod` that can never reach `kube-system` or `argocd`, without a single deny entry.
4. A global project with `namespaceResourceWhitelist: [{group: apps, kind: Deployment}]` matches `team-asha`, which had no whitelist. What can `team-asha` deploy now?
5. Name the four places in the controller where project restrictions are applied, and what each one protects against.
6. Why must AppProjects never be deployable by a tenant's Application?
7. What changed in GHSA-fmxq-cgp8-87wp, and why could the normal sync check not catch it?

> [!success]- Answers
> 1. The first two: URLs are lowercased and `.git` is stripped before matching, so both normalise to `https://git.example.com/team-asha/guestbook`. The third is refused because `*` does not cross `/`; it would need `team-asha/**` or `team-asha/*/*`.
> 2. `IsGroupKindNamePermitted` allows cluster-scoped kinds only when `clusterResourceWhitelist` is non-empty and lists them, and allows namespaced kinds when `namespaceResourceWhitelist` is nil and the blacklist does not list them.
> 3. `[{name: staging, namespace: team-asha-*}, {name: prod, namespace: team-asha-*}]`. Every object's own namespace must match an entry, and `team-asha-*` matches neither `kube-system` nor `argocd`. An allow list that names what the team owns is safer than a broad allow plus denies.
> 4. Only `apps/Deployment` among namespaced kinds (plus whatever its own lists allow for cluster-scoped kinds), because `mergeVirtualProject` appends the global whitelist to the empty one, turning "no whitelist, allow all" into "this whitelist".
> 5. `refreshAppConditions` (spec-level source, destination and namespace checks, before any comparison), live-state filtering in `CompareAppState` (forbidden live objects are not managed or pruned), `validateSyncPermissions` as gitops-engine's permission validator (every sync task, including hooks during sync), and the same validator in `hook.go` for PreDelete and PostDelete hooks created at deletion.
> 6. AppProjects define the boundary. An Application that can write an AppProject (in the Argo CD namespace) can widen its own or another project's sources, destinations and kinds; the API server's validation does not run for objects the controller applies.
> 7. Delete hooks were created by a separate path in `hook.go` that never called the project check, so a hook with a forbidden namespace or kind was created with the controller's credentials when the Application was deleted. The fix calls `validateSyncPermissions` there and decides scope from API discovery.

## Exercises

1. Read `isDestinationMatched` and trace the three-entry destinations example in `docs/user-guide/projects.md` (deny `kube-system`, deny `https://team1-*`, allow everything) for a request to `https://team1-a`/`default` and one to `https://prod`/`kube-system`. Note which entry decides each result.
2. Write the AppProject for a platform team that installs CRDs and operators: which cluster-scoped kinds, which namespaces, which roles. Then write the tenant project that must not be able to touch any of it.
3. Read `GetAppProjectByName` and `mergeVirtualProject`, and list every input that can change what the controller enforces for one project without anyone editing that project.
4. Take a tenant repository that contains an app-of-apps. List every object kind the child Applications may contain and decide, kind by kind, whether the tenant project should allow it.
5. Design a CI check that rejects AppProject changes in Git that the API server would reject: list which checks from `ValidateProject` and `validatePolicy` it must reimplement.

## What changed in your mental model?

Before: an AppProject is a list of allowed repos and clusters that the UI checks. After: it is a boundary enforced mostly by the controller on every refresh, every sync task and every delete hook, evaluated as a virtual object assembled from the stored spec, scoped Secrets and global projects, with matching rules that differ per field. The API server adds validation on top, but the real security property is who can write AppProjects at all.

## Can you explain this to a teammate?

A teammate asks why their new app shows `Unknown` everywhere and never syncs, although `kubectl get app` shows nothing obviously wrong. Explain in two minutes what `refreshAppConditions` checks, where the condition message appears, and how the normalised repository URL and the destination patterns are matched.

## Red-team this design

> Ravi creates one AppProject per team with `sourceRepos: ["https://git.example.com/<team>/*"]` and `destinations: [{server: "*", namespace: "<team>-*"}]`, whitelists `*/*` cluster-scoped resources "so teams can create their namespaces", leaves `default` as installed, lets each team's root Application sync its `apps/` folder (including the team's own AppProject manifest, "so teams own their config"), and registers clusters with the controller's default cluster-admin credentials.

What can go wrong?

> [!success]- Discussion
> - **`*/*` cluster-scoped whitelist:** any team can deploy `ClusterRoleBinding`, `CustomResourceDefinition`, `ValidatingWebhookConfiguration` or a `Namespace` with any name. Whitelist `Namespace` with `name: <team>-*` only.
> - **Teams manage their own AppProject through GitOps:** the controller applies whatever the team commits, without the API server's validation, so a team can add `server: "*"`, `namespace: "*"` or new roles. AppProjects must be managed by the platform team; blacklist `argoproj.io/AppProject` for tenants and deny the `argocd` namespace.
> - **`default` left open:** any user with `applications, create` on `default/*` can deploy anything anywhere. Empty it.
> - **`server: "*"`** includes `in-cluster`, where Argo CD itself runs. Combined with any write path into `argocd`, that is full control. Name the allowed clusters.
> - **Namespaced kinds unrestricted:** a team can create `RoleBinding`s binding any ClusterRole inside its namespaces, and `NetworkPolicy` objects that open or close traffic. Decide per kind.
> - **Cluster-admin controller credentials:** every gap above becomes cluster-admin. Narrow the controller's credentials per cluster or use impersonation ([[06 - Sync Impersonation and Multi-Tenant Designs]]).

## Common interview and system-design question

*"How would you isolate tenants in a shared GitOps control plane whose controller has admin rights on every cluster?"* A strong answer separates the control plane's own authorization (who may create or sync which applications: Argo CD RBAC and project roles) from the deployment boundary (what an application may deploy: AppProject sources, destinations, kind lists, application namespaces), and explains that the boundary must be enforced by the reconciler on every sync and every hook, not only by the API, because Git is an input the API never sees. It covers fail-closed defaults (empty `default`, cluster-scoped kinds closed), central guardrails (global projects with blacklists and sync windows, not whitelists or extra destinations), the meta-risk of tenants writing the boundary objects themselves, and reducing the blast radius on the cluster side with narrower credentials or impersonation. Strong candidates mention content-blind kind checks (RoleBindings) and cite a real bypass class such as delete hooks skipping the check.

## What to build next

Write the AppProjects for your own installation: an emptied `default`, a platform project, one tenant project, and a global project with blacklists and sync windows only. Then read [[02 - The RBAC Model and Policy Language]] to give people and CI exactly the permissions those projects need.

**Next:** [[02 - The RBAC Model and Policy Language]]
