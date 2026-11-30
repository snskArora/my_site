#argocd #operations #repo-layout #manifests

# Declarative setup and self-management

> [!abstract] What you will learn
> - What "declarative setup" means for Argo CD v3.6.3: every Application, AppProject, setting, repository and cluster expressed as a Kubernetes object in Git.
> - How to structure a configuration repository around the official Kustomize bases, and why you patch the shipped ConfigMaps instead of replacing them.
> - How to bootstrap once by hand and then hand Argo CD over to an Application that manages Argo CD itself.
> - Why `ServerSideApply=true` is mandatory for self-management, and what it changes in diffing and field ownership at v3.6.3.
> - What happens, in the source, when Argo CD syncs a new version of itself: the controller is replaced mid-sync and the new pod resumes the operation.
> - The guard rails: what cascade deletion and pruning of the self-managing Application can and cannot destroy, and which objects to keep out of Git.
> - How to tell drift from Argo CD's own writes, and how to debug a self-managed installation.

## The problem

Ravi installed Argo CD with `kubectl apply`, then configured SSO in the UI, added three repositories with `argocd repo add`, created projects by hand and tuned `argocd-cmd-params-cm` during an incident. Six months later nobody can say what the installation's configuration is, the staging instance differs from production in ways nobody chose, and rebuilding after a lost cluster means replaying a wiki page of commands. Argo CD exists to stop exactly this for applications. The same discipline applies to Argo CD itself: its configuration is Kubernetes objects, so it can live in Git and be reconciled. This chapter shows how to do that, and the specific traps of a controller that reconciles its own Deployment, its own CRDs and its own settings.

It builds on [[09 - Configuration Surfaces]], which maps every configuration object and its reload rules, and on [[10 - Installation Flavours]] for the choice of base manifests. Bootstrapping whole clusters with an app-of-apps is in [[02 - App of Apps and Cluster Bootstrapping]]; backups and restores are in [[05 - Argo CD Disaster Recovery and Backups]].

## Everything is a Kubernetes object

`docs/operator-manual/declarative-setup.md` at v3.6.3 opens with the premise: "Argo CD applications, projects and settings can be defined declaratively using Kubernetes manifests." There is no hidden database. Everything the UI and CLI change ends up in one of these objects in the Argo CD namespace:

| What | Object | Rule that bites |
|---|---|---|
| Applications | `Application` custom resource (CR) | Must be in the Argo CD namespace unless [[05 - Applications in Any Namespace]] is configured. The object name is the application name, so names are unique per installation |
| Projects | `AppProject` CR | Always in the Argo CD namespace. The `default` project is created by the API server at start-up if it is missing (`server/server.go`, `initializeDefaultProject`), with `sourceRepos: ["*"]`, destination `*`/`*` and every cluster-scoped kind allowed |
| ApplicationSets | `ApplicationSet` CR | See [[01 - ApplicationSet Controller Architecture]] |
| Settings | `argocd-cm`, `argocd-secret`, `argocd-rbac-cm`, `argocd-cmd-params-cm`, the certificate ConfigMaps | One fixed name each; ConfigMaps need the `app.kubernetes.io/part-of: argocd` label ([[09 - Configuration Surfaces]]) |
| Repositories and credential templates | Secrets labelled `argocd.argoproj.io/secret-type: repository`, `repo-creds` or `repository-write` | [[08 - Private Repositories and Credential Templates]] |
| Clusters | Secrets labelled `argocd.argoproj.io/secret-type: cluster` | [[01 - Cluster Management and Credentials]] |
| The installation itself | Deployments, StatefulSet, Services, RBAC, CRDs from `manifests/` | This chapter |

The doc states the uniqueness rule for settings plainly: "For each specific kind of ConfigMap and Secret resource, there is only a single supported resource name ... if you need to merge things you need to do it before creating them." That one sentence decides how a configuration repository must be built: you merge in Git (with Kustomize or Helm) and deliver one object per name.

> [!danger] A project that can deploy to the Argo CD namespace is an admin project
> `declarative-setup.md` warns: "If a Project's `destinations` configuration allows deploying to the namespace in which Argo CD is installed, then Applications under that project have admin-level access." An Application that can write `argocd-cm`, `argocd-rbac-cm` or cluster Secrets can rewrite RBAC, add SSO users or steal cluster credentials. The project that holds the self-managing Application must be restricted to platform admins, both in Argo CD RBAC and in who can push to its source repository. See [[01 - AppProjects]].

## The configuration repository

The documented approach is a Kustomize application on top of the official bases: "The suggested way is to create Kustomize based application which uses base Argo CD manifests from https://github.com/argoproj/argo-cd and apply required changes on top." Kustomize is the Kubernetes-native tool that builds manifests from a base plus patches without templating. The bases at v3.6.3 live under `manifests/`:

| Base | Contents |
|---|---|
| `manifests/cluster-install` | `namespace-install` plus `cluster-rbac` plus `crds` (its `kustomization.yaml` lists exactly these three) |
| `manifests/namespace-install` | Components with namespace-scoped RBAC only; CRDs are not included |
| `manifests/ha/cluster-install`, `manifests/ha/namespace-install` | The same with multiple replicas and Redis HA |
| `manifests/core-install` | The headless "core" install |
| `*-with-hydrator` variants | The same plus the commit server for the Source Hydrator (Beta) |

Which base fits is covered in [[10 - Installation Flavours]]. Every base pins the image through `manifests/base/kustomization.yaml` (`newTag: v3.6.3` at the tag), so the Git ref you choose for the base *is* the Argo CD version you run.

```mermaid
flowchart LR
    subgraph REPO["git.example.com/platform/argocd-config"]
        K["argocd/kustomization.yaml"]
        P["patches for argocd-cm, argocd-rbac-cm, argocd-cmd-params-cm"]
        PR["projects and repository Secrets"]
        SELF["apps/argocd.yaml (the self-managing Application)"]
    end
    UP["github.com/argoproj/argo-cd manifests at ref v3.6.3"] -->|"remote base"| K
    P --> K
    PR --> K
    SELF --> K
    K -->|"rendered by repo server"| CTRL["application-controller"]
    CTRL -->|"server-side apply"| NS["argocd namespace: workloads, CRDs, settings, the Application itself"]
    NS -.->|"reconciles"| CTRL
```

Four design rules follow from how Argo CD reads its configuration:

1. **Patch the shipped settings objects, never add a second copy.** The base already contains `argocd-cm`, `argocd-cmd-params-cm`, `argocd-rbac-cm`, `argocd-secret` and the certificate ConfigMaps (`manifests/base/config/kustomization.yaml`). Adding your own `argocd-cm` as a resource gives Kustomize two objects with the same name and the build fails. A full replacement also drops what the base ships in it: since 3.0 the base `argocd-cm` carries default `resource.exclusions` and `resource.customizations.ignoreResourceUpdates.*` entries ([[02 - Upgrades and Breaking Changes]]). A strategic merge patch on `data` adds and overrides keys and keeps the rest.
2. **Pin the base ref.** `?ref=stable` follows a moving branch; the getting-started guide itself says "Using a pinned version ... is recommended for production." Upgrading then becomes a one-line pull request that changes the ref ([[02 - Upgrades and Breaking Changes]]).
3. **Decide where the base comes from.** A remote base is fetched by `kustomize build` inside the repo server on every manifest generation that misses the cache, so the repo server needs network access to `github.com`. The alternative is to vendor the rendered `install.yaml` (or the `manifests/` tree) into your own repository and update it by pull request. Vendoring removes the external dependency and makes every upgrade diff reviewable; the remote base keeps the repository small.
4. **Keep secret values out of Git.** `argocd-secret` is shipped empty and filled by the API server at start-up (`InitializeSettings`, see [[09 - Configuration Surfaces]]). Put SSO client secrets and webhook secrets into separate labelled Secrets created by your secrets tooling, and reference them with `$name:key`. [[05 - Secrets in GitOps]] compares the tooling options.

## Bootstrapping once, then handing over

Argo CD cannot install itself from nothing: something has to create the first controller. The pattern is a single manual apply of the same Kustomize build that Argo CD will later manage, so the hand-over changes nothing.

```mermaid
sequenceDiagram
    participant R as Ravi
    participant K as kube-apiserver
    participant C as application-controller
    participant RS as repo-server
    R->>K: kubectl create namespace argocd
    R->>K: kustomize build argocd, then kubectl apply --server-side --force-conflicts
    Note over K: workloads, CRDs, settings and Application "argocd" now exist
    K-->>C: controller starts, sees Application "argocd"
    C->>RS: generate manifests for path argocd at main
    RS-->>C: rendered objects (same as what Ravi applied)
    C->>K: server-side diff, objects lack the tracking annotation, OutOfSync
    C->>K: automated sync, server-side apply as field manager argocd-controller
    Note over C,K: from now on a merged pull request is the only way to change Argo CD
```

- **Use server-side apply for the manual step too.** The getting-started guide and `upgrading/overview.md` both use `kubectl apply --server-side --force-conflicts`. The reason is size: "some Argo CD CRDs (like ApplicationSet) exceed the 262KB annotation size limit imposed by client-side `kubectl apply`." At v3.6.3 `manifests/crds/application-crd.yaml` is about 416 KB and `applicationset-crd.yaml` about 1.6 MB, while the Kubernetes limit on all annotations of an object is 262144 bytes. Client-side apply stores the whole object in the `kubectl.kubernetes.io/last-applied-configuration` annotation, so it cannot apply these CRDs at all.
- **Expect one adoption sync.** Before the first sync, the live objects carry no Argo CD tracking annotation, while the controller adds one to every target object before diffing (`controller/state.go`, `NormalizeTargetObjects` with `SetAppInstance`). Everything is `OutOfSync` until the first sync writes the annotations ([[04 - Resource Tracking]]).
- **Do not configure anything in the UI afterwards.** With self-heal on, changes to tracked objects are reverted. Objects created through the UI or CLI (a repository Secret from `argocd repo add`) carry no tracking annotation, so they are neither pruned nor in Git: they become invisible configuration again. Make Git the only path.

## Why `ServerSideApply=true` is mandatory

`declarative-setup.md` is explicit: "When managing Argo CD with Argo CD, you **must** enable the `ServerSideApply=true` sync option." The same size limit applies, because Argo CD's default sync is a client-side `kubectl apply`. The 3.2 to 3.3 upgrade notes record when this became unavoidable: from 3.3 the ApplicationSet CRD exceeds the limit, and a client-side apply fails with `metadata.annotations: Too long: may not be more than 262144 bytes`.

Server-side apply (SSA) is the Kubernetes mechanism where the API server merges the applied fields and records which "field manager" owns each field in `metadata.managedFields`. Turning it on changes three things for a self-managed Argo CD at v3.6.3:

| Effect | Source | Why it matters here |
|---|---|---|
| Conflicts are forced | `gitops-engine/pkg/utils/kube/resource_ops.go`: `o.ForceConflicts = serverSideApply` | Argo CD takes ownership of every field it declares, like `--force-conflicts`. The 3.3 notes: "Argo CD will add the `resolve conflicts` option automatically." |
| The field manager is `argocd-controller` | `common/common.go`, `ArgoCDSSAManager` | `kubectl get ... --show-managed-fields` shows exactly which fields Git owns |
| Diffing switches to server-side diff | `controller/state.go`, `shouldUseServerSideDiff` returns true when the sync options contain `ServerSideApply=true` (new in 3.6) | The diff is an SSA dry-run, so fields owned by other managers are not reported as drift ([[02 - How Diffing Works]]) |

There is also a one-time migration. Objects first created by `kubectl apply` (client-side) have their fields owned by the manager `kubectl-client-side-apply` with operation `Update`. On the first SSA sync, gitops-engine's client-side apply migration (`gitops-engine/pkg/sync/sync_context.go`, `needsClientSideApplyMigration` and the csaupgrade-based migration after it) moves that ownership to `argocd-controller` by patching `managedFields` directly, "avoiding the need to write the last-applied-configuration annotation (which has a 262KB size limit)". It is on by default; `ClientSideApplyMigration=false` disables it, and the 3.3 notes warn that disabling it "imposes a risk to encounter conflicts between K8s field managers in the future." The annotation `argocd.argoproj.io/client-side-apply-migration-manager` names a different source manager if your objects were created by another tool. [[05 - Sync Options]] covers both options.

### Field ownership and the objects Argo CD writes itself

SSA is what makes self-management of the settings objects workable. The API server writes keys into `argocd-secret` (`server.secretkey`, `admin.password`, token lists) and into `argocd-cm` (account settings), and writes the certificate ConfigMaps when someone uses `argocd cert` ([[09 - Configuration Surfaces]] has the full list). Under SSA, map entries such as `data` keys are owned individually:

- **Keys you never declare** (for example `server.secretkey` in the empty `argocd-secret` from the base) are owned by the API server's manager. The server-side diff does not report them and the sync does not remove them.
- **Keys you declare** are owned by `argocd-controller`. If the API server or a person changes one (for example `ssh_known_hosts` through `argocd cert add-ssh`), the next comparison shows drift and self-heal puts the Git value back.
- **Keys you remove from Git** after declaring them are removed from the live object by SSA, because the manager no longer applies a field it used to own.

So the rule is simple: declare in Git only the keys you want Git to own, and never use the CLI or UI to change keys that Git owns.

## Guard rails for an Application that manages Argo CD

An Application that manages the namespace it runs in has a blast radius no other Application has. Three behaviours of the controller decide what can go wrong.

**Cascade deletion.** If the self-managing Application carries the `resources-finalizer.argocd.argoproj.io` finalizer and is deleted, the controller deletes every managed object for which `shouldBeDeleted` (`controller/appcontroller.go`) returns true. That function never deletes CRDs (`!kube.IsCRD(obj)`), never deletes the Application itself when it manages its own definition (`isSelfReferencedApp`), and skips objects with `Delete=false` or Helm's `helm.sh/resource-policy: keep`. Everything else goes, including the controller's own StatefulSet, the API server and the repo server: the controller would be deleting the process that performs the deletion and that must later remove the finalizer. Leave the finalizer off this one Application, so that deleting it is non-cascading ([[11 - Orphaned Resources, Finalizers and Application Deletion]]).

**Pruning.** Pruning during a sync has no CRD exception: `isPruningDisabled` (`gitops-engine/pkg/sync/sync_context.go`) only looks at the `Prune` sync option. If a bad commit drops `crds` from the build and `prune: true` is on, the sync deletes the Argo CD CRDs, and Kubernetes deletes every `Application`, `AppProject` and `ApplicationSet` with them. Annotate the Argo CD CRDs with `argocd.argoproj.io/sync-options: Prune=false` through a Kustomize patch. They then show `PruneSkipped` instead of disappearing. `allowEmpty: false` (the default) adds a second guard: an automated sync refuses to prune when every resource would be pruned ([[07 - Automated Sync, Self-Heal and Prune]]).

**Syncing a new version of itself.** An upgrade sync replaces the controller pod that runs it. That is safe because the operation lives in the Application's `status.operationState`, not in the pod. When the new controller picks up the Application, `processRequestedAppOperation` sees an operation in progress (`isOperationInProgress`), logs `Resuming in-progress operation. phase: ...` and continues the sync where the status says it was. The repo server and API server restart during the same sync, so expect transient errors; a `retry` block on the sync policy turns them into retries rather than a failed operation.

## Example

The configuration repository `git.example.com/platform/argocd-config`, path `argocd/`, for an HA cluster-wide installation at v3.6.3. The Kustomize build (not an Argo resource, so not schema-checked):

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  # The pinned base is the Argo CD version. Upgrading means changing this ref.
  - https://github.com/argoproj/argo-cd//manifests/ha/cluster-install?ref=v3.6.3
  - projects/platform.yaml
  - apps/argocd.yaml
  - sso-secret-external.yaml   # created by your secrets operator, carries the part-of label
patches:
  # Strategic merge patches: they add keys to the shipped objects and keep the base defaults.
  - path: patches/argocd-cm.yaml
  - path: patches/argocd-rbac-cm.yaml
  - path: patches/argocd-cmd-params-cm.yaml
  # Never prune the Argo CD CRDs, whatever happens to the build.
  - target:
      group: apiextensions.k8s.io
      kind: CustomResourceDefinition
    patch: |-
      apiVersion: apiextensions.k8s.io/v1
      kind: CustomResourceDefinition
      metadata:
        name: not-used
        annotations:
          argocd.argoproj.io/sync-options: Prune=false
```

A settings patch only names the keys it changes:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
data:
  url: https://argocd.example.com
  oidc.config: |
    name: Example SSO
    issuer: https://sso.example.com
    clientID: argocd
    clientSecret: $sso-secret:clientSecret
```

The project and the self-managing Application:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: platform
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  description: Argo CD itself and cluster add-ons. Admin-equivalent, platform team only.
  sourceRepos:
    - https://git.example.com/platform/argocd-config.git
  destinations:
    - server: https://kubernetes.default.svc
      namespace: argocd
  clusterResourceWhitelist:
    - group: apiextensions.k8s.io
      kind: CustomResourceDefinition
    - group: rbac.authorization.k8s.io
      kind: ClusterRole
    - group: rbac.authorization.k8s.io
      kind: ClusterRoleBinding
  roles:
    - name: admins
      description: Platform admins may sync and override this project
      policies:
        - p, proj:platform:admins, applications, *, platform/*, allow
      groups:
        - platform-admins
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: argocd
  namespace: argocd
  # Deliberately no resources-finalizer: deleting this Application must never delete Argo CD.
spec:
  project: platform
  source:
    repoURL: https://git.example.com/platform/argocd-config.git
    targetRevision: main
    path: argocd
  destination:
    server: https://kubernetes.default.svc
    namespace: argocd
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - ServerSideApply=true
    retry:
      limit: 5
      backoff:
        duration: 10s
        factor: 2
        maxDuration: 3m
```

Bootstrap, once, from a workstation with cluster-admin rights:

```bash
kubectl create namespace argocd
kustomize build argocd | kubectl apply -n argocd --server-side --force-conflicts -f -
```

> [!info] Built from
> `docs/operator-manual/declarative-setup.md` ("Manage Argo CD Using Argo CD", "Server-Side Apply Requirement", "Projects"), `docs/getting_started.md`, `docs/operator-manual/upgrading/overview.md` and `upgrading/3.2-3.3.md`, `manifests/cluster-install/kustomization.yaml`, `manifests/base/config/*` and `manifests/base/kustomization.yaml` at v3.6.3. The Application deliberately manages its own definition (it is listed in the kustomization), so a change to `apps/argocd.yaml` also goes through Git. The `platform` project omits the `Namespace` kind from `clusterResourceWhitelist` because the bootstrap creates the namespace; add it if your build manages the namespace.

## Under the hood

What happens between a merged pull request that changes `?ref=v3.6.2` to `?ref=v3.6.3` and a running v3.6.3, in the order the code runs:

1. **Refresh.** A webhook or the polling interval marks the Application for refresh ([[12 - Reconciliation Timing and Webhooks]]). The controller's `CompareAppState` (`controller/state.go`) asks the repo server for manifests.
2. **Render.** The repo server detects Kustomize from `kustomization.yaml` and runs `kustomize build`, which fetches the remote base at the new ref ([[03 - Kustomize in Argo CD]]). A fetch failure here shows up as a `ComparisonError` condition, and the running v3.6.2 keeps working.
3. **Normalize.** `NormalizeTargetObjects` sets the tracking annotation on every rendered object (`SetAppInstance`).
4. **Diff.** `shouldUseServerSideDiff` returns true because the sync options contain `ServerSideApply=true`, so the controller builds a dry-run applier (`getServerSideDiffDryRunApplier`) and diffs each object against the result of an SSA dry-run. The new image tag appears as a diff on every Deployment and the StatefulSet; changed CRD schemas appear as diffs on the CRDs.
5. **Automated sync.** The auto-sync checks pass (new revision, not already attempted) and the controller writes an `operation` to the Application ([[07 - Automated Sync, Self-Heal and Prune]]).
6. **Apply.** `controller/sync.go` configures the gitops-engine sync context with SSA, field manager `argocd-controller`, and client-side apply migration enabled unless `ClientSideApplyMigration=false` is set (`sync.WithClientSideApplyMigration`). gitops-engine applies CRDs before the objects that may depend on them, using `kubectl apply --server-side` semantics with `ForceConflicts`.
7. **Self-replacement.** Kubernetes rolls the controller StatefulSet. The old pod stops mid-operation; the new pod starts, its informers list the Application, and `processRequestedAppOperation` finds `status.operationState` still `Running`. It logs `Resuming in-progress operation`, re-reads the sync result already recorded in the status, and carries on with the remaining tasks and health checks.
8. **Settings initialisation.** The new API server pods run `InitializeSettings` (which only fills missing keys) and `initializeDefaultProject` (which only creates `default` if it is missing), so neither overwrites configuration you manage.
9. **Settle.** Once every workload is healthy the operation ends `Succeeded`, `argocd_app_sync_total{phase="Succeeded"}` increments for the Application `argocd` ([[03 - Argo CD Metrics and Alerting]]), and the next comparison is `Synced`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Sync of the self-managing Application fails with `metadata.annotations: Too long: may not be more than 262144 bytes` | `ServerSideApply=true` missing, so the CRDs are applied client-side | Add the sync option ([[05 - Sync Options]]) |
| `kustomize build` fails with an error about an ID conflict for `argocd-cm` | A full `argocd-cm` was added as a resource next to the base copy | Turn it into a patch |
| After moving to Git, resource exclusions and ignore-update defaults disappear | `argocd-cm` replaced wholesale instead of patched, dropping the base defaults | Patch, or copy the base keys deliberately |
| A repository or cluster added in the UI keeps working but is missing after a rebuild | Objects created through the API are not in Git and carry no tracking annotation | Declare them as labelled Secrets in Git; stop using the UI for configuration |
| `argocd cert add-ssh` changes revert minutes later | `ssh_known_hosts` is declared in Git and owned by `argocd-controller`; self-heal restores it | Change the ConfigMap in Git |
| Every Application, AppProject and ApplicationSet vanished after a sync | The CRDs were pruned (a commit removed them from the build, `prune: true`) | Restore from backup ([[05 - Argo CD Disaster Recovery and Backups]]); add `Prune=false` to the CRDs |
| Deleting the Application `argocd` started deleting the Argo CD workloads and then hung with the finalizer present | The finalizer made the deletion cascade, and the controller deleted itself | Never put the finalizer on the self-managing Application; recover by reinstalling with the bootstrap command and removing the finalizer by hand |
| Upgrade sync ends `Failed` with connection errors to the repo server | Components restarted during the sync and no retry policy was set | Add `syncPolicy.retry`; re-sync |
| An admin of a tenant project could edit `argocd-rbac-cm` | Their project's destinations include the Argo CD namespace | Restrict destinations; only `platform` may target `argocd` |
| The repo server cannot render the self-managing Application in an air-gapped cluster | Remote Kustomize base on `github.com` | Vendor the manifests into your repository |

## Debugging

- **Status and conditions.** `argocd app get argocd` shows sync and health per resource and any `ComparisonError` or `SyncError` condition. `argocd app diff argocd` shows what the next sync would change.
- **Who owns a field.** `kubectl -n argocd get cm argocd-cm -o yaml --show-managed-fields` lists the managers. `argocd-controller` with operation `Apply` owns what Git declares; `kubectl-client-side-apply` with operation `Update` means the migration has not run yet; an API server manager owns keys written through the UI or CLI.
- **Render locally exactly what Argo CD renders.** `kustomize build argocd` with the Kustomize version bundled at the tag (5.8.3 in `hack/tool-versions.sh`), then `argocd admin settings validate --argocd-cm-path <file>` on the resulting `argocd-cm` ([[09 - Configuration Surfaces]]).
- **Controller logs during a self-upgrade.** Look for `Initialized new operation`, then after the pod replacement `Resuming in-progress operation. phase: Running`, then `Finished processing requested app operation` with the final `phase` field (`controller/appcontroller.go`).
- **Was something pruned?** The sync result in `argocd app get argocd --show-operation` lists every task with its message (`pruned`, `ignored (no prune)` for `Prune=false`).
- **Metrics.** `argocd_app_info{name="argocd"}` carries `sync_status`, `health_status` and `operation`; alert on it like any other Application ([[03 - Argo CD Metrics and Alerting]]).

## When to use which setup

| Situation | Choose | Not |
|---|---|---|
| One Argo CD per cluster, platform team owns it | Self-managing Application on a pinned Kustomize base, `ServerSideApply=true`, no finalizer | Hand-edited live objects |
| A central Argo CD that manages other Argo CD instances | The central instance manages the others ([[03 - Hub-and-Spoke vs Instance per Cluster]]); keep the central one self-managed or managed by a pipeline | Instances managing each other in a cycle |
| Air-gapped or strict change review | Vendored manifests in your repository, upgrades as reviewed diffs | Remote bases |
| You already standardise on Helm for platform components | The community Helm chart or an operator can deliver the same objects; the rules in this chapter (one object per name, SSA, no finalizer, keep secrets out) still apply | Mixing Helm-managed and Kustomize-managed copies of the same objects |
| Short-lived test or demo cluster | `kubectl apply` of `install.yaml` with `--server-side --force-conflicts` | Building a configuration repository you will throw away |
| Settings that must change during an incident | A Git commit, merged fast; `argocd-cmd-params-cm` changes still need a pod restart ([[09 - Configuration Surfaces]]) | Live edits that self-heal reverts or that drift silently |

> [!question] Verify against current documentation
> The community Helm chart (`argoproj/argo-helm`) and the Argo CD Operator (`argoproj-labs/argocd-operator`) are separate projects with their own release cycles and defaults. This book does not cover them; check their documentation for how they map to the objects above.

## Sources

- `argo-cd` `docs/operator-manual/declarative-setup.md` at v3.6.3 (Quick Reference, Projects, Manage Argo CD Using Argo CD, Server-Side Apply Requirement)
- `argo-cd` `docs/getting_started.md` at v3.6.3 (why `--server-side --force-conflicts`)
- `argo-cd` `docs/operator-manual/upgrading/overview.md` and `upgrading/3.2-3.3.md` at v3.6.3
- `argo-cd` `manifests/README.md`, `manifests/cluster-install/kustomization.yaml`, `manifests/base/kustomization.yaml`, `manifests/base/config/*`, `manifests/crds/*` (file sizes) at v3.6.3
- `argo-cd` `server/server.go`, `initializeDefaultProject`, at v3.6.3
- `argo-cd` `controller/state.go`, `CompareAppState`, `NormalizeTargetObjects` call with `SetAppInstance`, `shouldUseServerSideDiff`, `getServerSideDiffDryRunApplier`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `processRequestedAppOperation`, `isOperationInProgress`, `shouldBeDeleted`, `isSelfReferencedApp`, at v3.6.3
- `argo-cd` `controller/sync.go` (client-side apply migration options), at v3.6.3
- `argo-cd` `gitops-engine/pkg/utils/kube/resource_ops.go` (`ForceConflicts`), `gitops-engine/pkg/sync/sync_context.go` (`isPruningDisabled`, `needsClientSideApplyMigration`), `gitops-engine/pkg/sync/common/types.go` (sync option constants), at v3.6.3
- `argo-cd` `common/common.go` (`ArgoCDSSAManager`, `AnnotationClientSideApplyMigrationManager`), at v3.6.3
- `argo-cd` `hack/tool-versions.sh` (bundled Kustomize version), at v3.6.3
- Kubernetes documentation, Server-Side Apply (field management, merge strategy for maps)

## Key takeaways

- All of Argo CD's state is Kubernetes objects in its namespace: Applications, AppProjects, fixed-name settings objects, labelled credential Secrets and the installation manifests. Put all of them in Git.
- Build the configuration as a Kustomize overlay on a pinned official base. Patch the shipped settings objects; never add second copies.
- Bootstrap once with `kubectl apply --server-side --force-conflicts`, then let an Application that manages Argo CD take over.
- `ServerSideApply=true` is mandatory because the CRDs exceed the annotation size limit. At v3.6.3 it also forces conflicts, sets the field manager `argocd-controller` and switches the Application to server-side diff.
- Under SSA, Git owns only the keys it declares; keys the API server writes and you do not declare are left alone.
- No finalizer on the self-managing Application, `Prune=false` on the Argo CD CRDs, and a project that only platform admins can use.
- An upgrade sync survives the replacement of its own controller because the operation state lives in the Application status.

## Common misconceptions

- **"Argo CD keeps its configuration in an internal database."** Everything is Kubernetes objects; Redis is only a cache ([[07 - Redis and the Caching Layers]]).
- **"I can split settings over several ConfigMaps and Argo CD will merge them."** Only the fixed names are read; merge in Git.
- **"Cascade-deleting the self-managing Application removes the CRDs and all Applications."** `shouldBeDeleted` never deletes CRDs; it does delete the workloads, which is bad enough.
- **"Pruning never touches CRDs."** Cascade deletion skips CRDs; pruning during a sync does not, unless `Prune=false` is set.
- **"A controller cannot upgrade itself because it dies mid-sync."** The new pod resumes the operation from the Application status.
- **"With self-heal, anything the API server writes into `argocd-secret` gets wiped."** Under SSA only fields Git owns are enforced; undeclared keys written by the API server stay.

## Self-check questions

1. Why does Kustomize fail when you add your own `argocd-cm.yaml` to `resources:` next to the official base, and what is the correct way to set `url`?
2. Give two independent reasons why the self-managing Application needs `ServerSideApply=true` at v3.6.3.
3. The self-managing Application has `prune: true`. A commit accidentally deletes the `../crds` line from a vendored kustomization. What happens on the next sync, and what one annotation would have prevented it?
4. Someone deletes the Application `argocd`, which carries the resources finalizer. List what is deleted and what survives, citing the function that decides.
5. During an upgrade sync the controller pod is replaced. How does the new pod know what to do?
6. You declared `admin.password` in a Git-managed `argocd-secret` and a user changes the admin password in the UI. What happens, and why does the same not happen to `server.secretkey`?

> [!success]- Answers
> 1. The base already contains an `argocd-cm`, so Kustomize sees two resources with the same ID. Set `url` with a strategic merge patch that names `argocd-cm` and only the keys you change; the base keys (default exclusions, ignore-update customizations) are kept.
> 2. The Application and ApplicationSet CRDs exceed the 262144-byte annotation limit that client-side apply runs into with `last-applied-configuration` (documented in `declarative-setup.md` and the 3.2 to 3.3 notes). And SSA gives per-field ownership, so keys the API server writes into settings objects are not treated as drift; at v3.6.3 it also turns on server-side diff for the Application (`shouldUseServerSideDiff`).
> 3. The CRDs are now extraneous, and pruning has no CRD exception (`isPruningDisabled` only checks the `Prune` option), so they are deleted and Kubernetes deletes every Application, AppProject and ApplicationSet. `argocd.argoproj.io/sync-options: Prune=false` on the CRDs would have left them in place with `PruneSkipped`. (`allowEmpty: false` would not help here because not every resource was extraneous.)
> 4. `shouldBeDeleted` in `controller/appcontroller.go` deletes everything managed except CRDs, the Application itself (`isSelfReferencedApp`), objects with `Delete=false` and objects with `helm.sh/resource-policy: keep`. So the Argo CD Deployments, StatefulSet, Services, RBAC and settings objects are deleted, including the controller doing the deletion; CRDs and therefore other Applications survive, but nothing reconciles them until Argo CD is reinstalled.
> 5. The operation is stored in `status.operationState` of the Application. `processRequestedAppOperation` sees it in progress, logs `Resuming in-progress operation`, and continues from the recorded sync result.
> 6. `admin.password` is declared, so `argocd-controller` owns that key. The API server's write changes it, the server-side diff reports drift and self-heal restores the Git value, undoing the password change. `server.secretkey` is not declared in Git, so it is owned by the API server's manager and is neither diffed nor removed.

## Exercises

1. Read `shouldBeDeleted` and `isSelfReferencedApp` in `controller/appcontroller.go` and `isPruningDisabled` in `gitops-engine/pkg/sync/sync_context.go`. Write a table of object types in the Argo CD namespace and, for each, whether it survives cascade deletion and whether it survives a prune.
2. Design the repository layout for three Argo CD instances (staging, prod, and a central instance) that share one base and differ only in patches. Show the directory tree and the kustomization files.
3. Take `manifests/ha/install.yaml` at v3.6.3 and find every object that a self-managing Application would own. Which of them would you annotate with `Prune=false`, and why?
4. On a test cluster of your own, install with client-side `kubectl apply`, then switch to a self-managing Application with `ServerSideApply=true` and inspect `managedFields` on `argocd-cm` before and after the first sync. Explain what the migration changed.

## What changed in your mental model?

Before: Argo CD is a tool you install and then configure through its UI, and managing it with itself is a neat trick. After: Argo CD is a set of Kubernetes objects like any other workload; its configuration repository is a Kustomize overlay on a pinned base; server-side apply is what makes the settings objects shareable between Git and the API server; and the self-managing Application has specific guard rails (no finalizer, CRDs protected from prune, an admin-only project) because it can delete the controller that runs it.

## Can you explain this to a teammate?

A teammate proposes "let's just enable self-heal on an Application pointing at `install.yaml` from the stable branch, it's what the docs show." In two minutes, explain what you would change before agreeing: the pinned ref, server-side apply, the finalizer, the CRD prune guard, the project, and where SSO secrets live.

## Red-team this design

> The platform team manages Argo CD with an Application named `argocd` in the `default` project. Its source is `github.com/argoproj/argo-cd//manifests/cluster-install?ref=stable` plus a full `argocd-cm.yaml` and a full `argocd-secret.yaml` that contains the bcrypt admin password and the GitHub webhook secret in plain base64. The Application was created from the UI, which added the resources finalizer. Sync options are empty; automated sync has `prune: true` and `selfHeal: true`. Repositories are still added by developers with `argocd repo add`.

What can go wrong?

> [!success]- Discussion
> - **`ref=stable`**: the version changes whenever upstream moves the branch, so upgrades happen unreviewed and without reading the upgrade notes ([[02 - Upgrades and Breaking Changes]]).
> - **No `ServerSideApply=true`**: since 3.3 the CRDs cannot be applied client-side; syncs fail with the annotation-size error, so the "self-managed" installation silently stops being managed.
> - **Full `argocd-cm`**: Kustomize rejects the duplicate, or, if the base copy is removed, the default exclusions and ignore-update customizations disappear.
> - **`argocd-secret` in Git**: secret values in plain base64 in a repository; and declared keys such as the admin password are owned by Git, so a password change in the UI is reverted.
> - **`default` project**: `default` allows every source and destination, so any Application in it, created by anyone with create rights on `default`, can rewrite Argo CD's RBAC and settings. Self-management belongs in an admin-only project.
> - **Finalizer**: deleting the Application by mistake cascades into the Argo CD workloads, including the controller.
> - **`prune: true` without CRD protection**: one bad commit can delete the CRDs and with them every Application.
> - **`argocd repo add`**: repositories created through the API are not in Git and are lost on rebuild.
> - **Better**: pinned base ref, a dedicated `platform` project, `ServerSideApply=true`, no finalizer on this Application, `Prune=false` on CRDs, settings as patches, secret values in labelled Secrets from a secrets operator, repositories declared as Secrets in Git.

## Common interview and system-design question

*"How would you manage Argo CD's own installation and configuration with GitOps, and what are the risks?"* A strong answer describes the configuration as Kubernetes objects (CRs, fixed-name settings objects, labelled credential Secrets, the installation manifests), a Kustomize overlay on a pinned official base with patches rather than copies, a one-time bootstrap with server-side apply, and a self-managing Application with `ServerSideApply=true`. It explains why SSA is required (CRD size, field ownership with the API server's own writes, server-side diff at v3.6.3), names the guard rails (no finalizer, `Prune=false` on CRDs, an admin-only project because a project that can deploy to the Argo CD namespace is admin-equivalent), explains how an upgrade survives the controller replacing itself (operation state in the Application status), and keeps secret values out of Git with labelled Secrets and `$name:key` references.

## What to build next

Do exercise 2 for your own environments and add `kustomize build` plus `argocd admin settings validate` to the configuration repository's CI. Then read [[02 - Upgrades and Breaking Changes]]: with a pinned base, every upgrade is now a pull request, and that chapter covers what to check before you merge it.

**Next:** [[02 - Upgrades and Breaking Changes]]
