#argocd #argocd-core #multi-cluster #repo-layout #sync

# App of apps and cluster bootstrapping

> [!abstract] What you will learn
> - The bootstrapping problem: a new cluster, or a new Argo CD, that needs dozens of Applications without anyone creating them by hand.
> - How the app-of-apps pattern works: a parent Application whose manifests are Application resources, and what the controller does with them.
> - Why upstream calls app of apps "an admin-only tool", and how the child's `project` field turns push access into admin access.
> - How health, sync waves, diffing, pruning and deletion behave for child Applications at v3.6.3, including the removed Application health check and the Lua check that restores it.
> - The recommended alternative for fleets: labelled cluster Secrets plus ApplicationSets with the cluster generator, and how ordering works across Applications.
> - How to bootstrap Argo CD itself with a root Application, and a repository layout that keeps every Application in Git.

## The problem

Ravi has just created a cluster called `staging`. Before any team can use it, it needs an ingress controller, cert-manager, external-dns, a metrics stack, policy agents, namespaces, quotas and the AppProjects the teams deploy through. In Argo CD each of those is an Application, so the new cluster needs fifteen or twenty Applications. Creating them with the CLI or the UI works once, but it puts the most important configuration of the platform, "what runs where", outside Git: nobody reviews it, nobody can rebuild it after a disaster, and nothing notices when someone edits it in the UI ([[01 - What GitOps Is]]).

`docs/operator-manual/cluster-bootstrapping.md` at v3.6.3 states the situation plainly: "There's no one particular pattern to solve this problem". It recommends ApplicationSets with the cluster generator and offers the app-of-apps pattern as the alternative. This chapter explains both from the source, how they interact with sync, health and deletion, and how to bootstrap the Argo CD instance itself. Which of the two to choose in a larger design is the subject of [[01 - App of Apps vs ApplicationSets]]; how clusters and their credentials are registered is in [[01 - Cluster Management and Credentials]].

## The app-of-apps pattern

An Application's source can render any Kubernetes object, including `argoproj.io/v1alpha1` `Application` objects. If the parent Application's destination is the Argo CD namespace on the cluster where Argo CD runs, syncing it creates child Applications, which the controller then reconciles like any other. The docs call it "one Argo CD app that consists only of other apps".

```mermaid
flowchart TD
    G["Git: apps/ directory of Application manifests"] --> RS["repo server renders the parent's manifests"]
    RS --> P["parent Application 'root' (destination: in-cluster, namespace argocd)"]
    P -->|"sync: kubectl apply with the controller's own ServiceAccount"| C1["child Application 'cert-manager'"]
    P -->|"sync"| C2["child Application 'ingress-nginx'"]
    P -->|"sync"| C3["child Application 'shop-projects'"]
    C1 -->|"informer AddFunc, refresh queue"| CTRL["application controller reconciles each child independently"]
    C2 --> CTRL
    C3 --> CTRL
    CTRL --> D1["resources on staging and prod"]
```

What makes this work is not a special feature but a property of the controller. A child Application is just a resource in the parent's manifests. When the parent syncs, gitops-engine applies it to the Argo CD namespace using the in-cluster credential (the controller's own ServiceAccount, see [[01 - Cluster Management and Credentials]]). The Application informer then sees a new object and queues it for reconciliation, exactly as if someone had run `kubectl apply` ([[02 - The Application Resource End to End]]). The parent knows nothing about the children's own resources; it tracks only the Application objects.

The children can use any source type and any destination. In a hub-and-spoke setup the parent targets the hub's own namespace while each child targets a remote cluster. The parent's source can be a plain directory, a Helm chart (the docs' example templates the destination server from `values.yaml`), or Kustomize.

### Why it is an admin-only tool

The docs carry this warning, quoted in full because it is the most important fact about the pattern:

> The ability to create Applications in arbitrary Projects is an admin-level capability. Only admins should have push access to the parent Application's source repository. Admins should review pull requests to that repository, paying particular attention to the `project` field in each Application. Projects with access to the namespace in which Argo CD is installed effectively have admin-level privileges.

The reason is in where the checks happen. Argo CD's RBAC for creating an Application in a project runs in the API server ([[02 - The RBAC Model and Policy Language]]). A child Application created by a parent's sync never goes through the API server: the controller writes it with its own Kubernetes credentials. The only project check that applies is the parent's project, which must permit the destination "in-cluster, namespace argocd" and the `Application` kind. Once a project permits that, anyone who can push to the parent's repository can create a child in any project, including one that allows every cluster and every resource. That is why such a project is effectively an admin project.

Two ways to narrow it:

- Keep the parent in a dedicated project (for example `bootstrap`) that only platform admins can use, and require review on the repository.
- Use Applications in any namespace ([[05 - Applications in Any Namespace]]): a parent that writes children into a team namespace such as `shop-apps` instead of `argocd` can only produce children in projects whose `sourceNamespaces` include that namespace, because the controller refuses Applications whose project does not permit their namespace.

### How the parent sees its children

- **Tracking.** The child Application is a managed resource of the parent and carries the parent's tracking metadata. Since v3.0 the default is the `argocd.argoproj.io/tracking-id` annotation, not a label ([[04 - Resource Tracking]]). The bootstrapping doc's CLI example, `argocd app sync -l app.kubernetes.io/instance=apps`, relies on the instance label, which Argo CD writes only with `label` or `annotation+label` tracking. With the default, use the children's own labels or names instead.
- **App-of-apps flag.** `ApplicationTree.GetSummary` (`pkg/apis/application/v1alpha1/types.go`) sets `status.summary.isAppOfApps` when any node in the parent's resource tree is an `argoproj.io` `Application`. The UI uses it to mark the parent.
- **Diff.** By default Argo CD ignores `/status` on every resource when diffing (`ignoreResourceStatusField` unset means "all", `GetResourceOverrides` in `util/settings/settings.go`), so the child's ever-changing status never makes the parent `OutOfSync`. The stock `argocd-cm` also tells the controller to ignore updates to a child's `refresh`, `hydrate` and notification annotations and its `operation` field when deciding whether to refresh the parent (`resource.customizations.ignoreResourceUpdates.argoproj.io_Application` in `manifests/base/config/argocd-cm.yaml`, with the comment "this configuration is applied for apps of apps"). That only reduces refreshes; it does not hide those fields from the diff. The bootstrapping doc therefore suggests `ignoreDifferences` on kind `Application` for `/metadata/annotations/argocd.argoproj.io~1refresh` and `/operation`, plus `/spec/syncPolicy/automated` if you want to switch off a child's auto-sync by hand while debugging, with `RespectIgnoreDifferences=true` so a sync does not overwrite those fields ([[03 - Diff Customization and ignoreDifferences]]).
- **Toggle auto-sync.** The built-in `toggle-auto-sync` resource action on `argoproj.io/Application` (`resource_customizations/argoproj.io/Application/actions`) flips `spec.syncPolicy.automated.enabled` on a child from the parent's resource tree ([[10 - Resource Actions]]). With a parent that self-heals and no `ignoreDifferences` on that field, the parent puts it back.
- **Links to another instance.** If the children are managed by a different Argo CD instance than the parent (for example a central instance writes Applications into a spoke cluster that runs its own Argo CD), the `argocd.argoproj.io/managed-by-url` annotation on the child makes the parent's UI link to the right instance (`docs/operator-manual/managed-by-url.md`). This matters for [[03 - Hub-and-Spoke vs Instance per Cluster]].

### Health and sync waves for child Applications

The Application kind has no built-in health check. `GetHealthCheckFunc` in `gitops-engine/pkg/health/health.go` covers core kinds and, in the `argoproj.io` group, only `Workflow`; `docs/operator-manual/health.md` records that "The health assessment of `argoproj.io/Application` CRD has been removed in argocd 1.8". Two things follow:

- **Parent health ignores children.** `setApplicationHealth` (`controller/health.go`) skips resources whose health is nil, so a parent stays `Healthy` while every child is `Degraded`. Even with a health check restored, it skips a child whose health is `Missing` or `Unknown` ("Missing or Unknown health status of child Argo CD app should not affect parent").
- **Waves do not wait for children.** A sync wave is done when its resources are healthy, and a kind without a health check counts as healthy as soon as it is applied ([[06 - Sync Phases, Waves and Hooks]]). Putting `argocd.argoproj.io/sync-wave: "-1"` on the cert-manager child and `"0"` on the ingress child only orders their creation, not their readiness.

To make waves meaningful, the docs give a Lua health check to add to `argocd-cm` as `resource.customizations.health.argoproj.io_Application`. It copies the child's `status.health.status` and message, and returns `Progressing` while the child has no health yet ([[09 - Health Assessment and Lua Health Checks]]). With it, the parent's wave `0` starts only after every wave `-1` child reports `Healthy`. It applies to every app of apps in the instance, and any child that never becomes healthy blocks its parent's sync. The same function has one more guard: `isSelfReferencedApp` skips an Application that appears in its own resource list, so a root Application that also manages its own manifest does not judge its own health.

### Pruning and deletion

Deletion is where the pattern bites hardest. The rules come from [[11 - Orphaned Resources, Finalizers and Application Deletion]] and [[07 - Automated Sync, Self-Heal and Prune]]:

| Event | What happens to the child Application | What happens to the child's resources |
|---|---|---|
| A child manifest is removed from Git, parent has `prune: true` | The parent prunes the child Application object | Deleted only if the child has `resources-finalizer.argocd.argoproj.io`; otherwise left running, unmanaged |
| Same, with `argocd.argoproj.io/sync-options: Prune=false` on the child | Kept, shown as requiring pruning | Untouched |
| The parent is deleted with cascade (it has the finalizer) | Children are deleted as its resources | Deleted only for children that carry the finalizer |
| The parent is deleted without cascade | Children stay, now unmanaged by any parent | Untouched |
| The child's destination cluster Secret was removed first | The controller cannot resolve the cluster and drops the child's finalizers | Left running on that cluster |

The docs' example puts the finalizer on every child and sets the parent to automated sync with prune, so that "child apps are automatically created, synced, and deleted when the parent app's manifest changes". That is convenient and dangerous in equal measure: a bad merge that empties the `apps/` directory deletes every child and everything they deploy. Since v3.2, deleting a child from the parent's resource tree in the UI uses the same Application deletion API and propagation choices as the Applications list, and the dialog says "Delete child application" when the child has a non-empty `app.kubernetes.io/part-of` label (`docs/user-guide/app_deletion.md`).

## Cluster bootstrapping with ApplicationSets and cluster labels

The recommended approach turns the question around. Instead of listing Applications per cluster, you describe each cluster with labels and let ApplicationSets decide what every cluster with those labels should run. The docs: "as soon as you add the cluster to Argo CD, any application set that uses these labels will deploy the respective applications."

```mermaid
sequenceDiagram
    participant T as "provisioning (Terraform, Crossplane, a pipeline)"
    participant K as "argocd namespace"
    participant AS as "ApplicationSet controller"
    participant C as "application controller"
    participant S as "new cluster staging"
    T->>K: "create cluster Secret staging with labels env=staging, tier=workload"
    K-->>AS: "cluster Secret event"
    AS->>AS: "cluster generator: selector matches staging"
    AS->>K: "create Applications addons-cert-manager-staging, addons-ingress-staging"
    K-->>C: "Application informer events"
    C->>S: "sync each Application with the staging credential"
```

The mechanics of the cluster generator are in [[02 - List, Cluster and Git Generators]]. The parts that matter for bootstrapping:

- **Labels are the contract.** The cluster generator passes `name`, `nameNormalized`, `server`, `project` and the Secret's labels and annotations to templates (`applicationset/generators/cluster.go`). Choose a small, stable label vocabulary (environment, tier, region, cloud) and treat it as an API between whoever provisions clusters and whoever writes ApplicationSets. `argocd.argoproj.io/auto-label-cluster-info: "true"` adds a `argocd.argoproj.io/kubernetes-version` label that you can select on for version-dependent add-ons ([[01 - Cluster Management and Credentials]]).
- **The local cluster.** In-cluster has no Secret unless you create one, so it has no labels. The generator includes it only when the selector is empty: with any `matchLabels` or `matchExpressions`, `ignoreLocalClusters` is true. To give in-cluster labels, create a cluster Secret for `https://kubernetes.default.svc`.
- **Removing a cluster or a label** makes the generator stop producing that cluster's Applications, and by default the ApplicationSet deletes them ([[06 - Controlling Resource Modification and Deletion]]). The ApplicationSet controller adds `resources-finalizer.argocd.argoproj.io` to every generated Application whose template has no finalizers, unless `syncPolicy.preserveResourcesOnDeletion` is true (`argo-cd` `applicationset/utils/utils.go`, `RenderTemplateParams`), so by default that deletion cascades and removes the add-ons from the cluster.
- **Ordering across Applications.** Each generated Application syncs independently. There is no wave between two Applications of an ApplicationSet. If ingress must wait for cert-manager, either deploy both from one Application with sync waves inside it, use an app of apps with the Application health check, or use ApplicationSet progressive syncs (Beta), which roll out Applications in steps selected by label ([[07 - Progressive Syncs]]). For CRDs and their custom resources in different Applications, `SkipDryRunOnMissingResource=true` lets the custom resources' Application sync before the CRD exists, failing and retrying instead of refusing the dry run ([[05 - Sync Options]]).

The ApplicationSet itself still has to come from somewhere. In practice the two patterns combine: one root Application (app of apps) holds the AppProjects and the ApplicationSets, and the ApplicationSets generate the per-cluster Applications.

> [!warning] ApplicationSets that write into arbitrary projects carry the same risk
> An ApplicationSet whose template sets `project` from a parameter can create Applications in any project its author names. Whoever can change the ApplicationSet, or the Git files and cluster labels that feed its generators, holds the same admin-level power as an app-of-apps repository. [[08 - ApplicationSet Security]] covers the controls.

## Bootstrapping Argo CD itself

When every cluster runs its own Argo CD ([[03 - Hub-and-Spoke vs Instance per Cluster]]), or when you rebuild a hub after a disaster, the very first step cannot be GitOps, because nothing is running yet to apply Git. The usual sequence:

1. Install Argo CD with the upstream manifests or the Helm chart ([[10 - Installation Flavours]]).
2. Create the repository credentials the root needs ([[08 - Private Repositories and Credential Templates]]).
3. Apply one root Application with `kubectl apply`. This is the only object created by hand.
4. The root's path contains an Application for Argo CD itself (so later upgrades and configuration changes go through Git), the AppProjects, the ApplicationSets, and possibly the root's own manifest, which `isSelfReferencedApp` keeps from affecting its own health.

Argo CD managing its own installation has its own traps (server-side apply requirements, upgrades that change CRDs, not pruning itself) and is covered in [[01 - Declarative Setup and Self-Management]]. Restoring a whole instance is in [[05 - Argo CD Disaster Recovery and Backups]].

## A repository layout for bootstrapping

One layout that keeps every Application in Git, separates admin-only content from team content, and uses each pattern for what it does well:

```text
platform-bootstrap/            # admin-only repository, protected branch, required review
├── root.yaml                  # the root Application; applied once by hand
├── apps/                      # the root's path: rendered as plain YAML
│   ├── 00-argocd.yaml         # Argo CD manages its own installation (wave -2)
│   ├── 01-projects.yaml       # Application for projects/ (wave -1)
│   └── 02-cluster-addons.yaml # ApplicationSets for add-ons, by cluster label (wave 0)
├── projects/                  # AppProjects, one file per team
├── addons/                    # one directory per add-on, with per-environment values
└── clusters/                  # cluster Secrets without secrets (cloud identity), or ExternalSecrets that produce them
```

Teams then get their own repositories and ApplicationSets or Applications in their own projects, never write access to `platform-bootstrap` ([[05 - Repository Layouts]]).

## Example

Ravi bootstraps the hub. The root Application lives in a `bootstrap` project only platform admins can use, syncs automatically, and does **not** prune, so a bad merge cannot delete the platform:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: root
  namespace: argocd
spec:
  project: bootstrap
  source:
    repoURL: https://git.example.com/platform/platform-bootstrap.git
    targetRevision: main
    path: apps
  destination:
    name: in-cluster
    namespace: argocd
  syncPolicy:
    automated:
      enabled: true
      prune: false
      selfHeal: true
  ignoreDifferences:
    - group: argoproj.io
      kind: Application
      jsonPointers:
        - /spec/syncPolicy/automated
        - /metadata/annotations/argocd.argoproj.io~1refresh
        - /operation
```

The `bootstrap` project may write only Applications, AppProjects and ApplicationSets, only into the `argocd` namespace of the local cluster:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: bootstrap
  namespace: argocd
spec:
  description: Platform bootstrap. Admin only; children may target any project.
  sourceRepos:
    - https://git.example.com/platform/platform-bootstrap.git
  destinations:
    - name: in-cluster
      namespace: argocd
  clusterResourceWhitelist: []
  namespaceResourceWhitelist:
    - group: argoproj.io
      kind: Application
    - group: argoproj.io
      kind: AppProject
    - group: argoproj.io
      kind: ApplicationSet
```

`apps/01-projects.yaml`, a child Application in wave `-1`, with the finalizer deliberately absent so that pruning or deleting it never deletes the AppProjects:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: projects
  namespace: argocd
  annotations:
    argocd.argoproj.io/sync-wave: "-1"
    argocd.argoproj.io/sync-options: Prune=false
spec:
  project: bootstrap
  source:
    repoURL: https://git.example.com/platform/platform-bootstrap.git
    targetRevision: main
    path: projects
  destination:
    name: in-cluster
    namespace: argocd
  syncPolicy:
    automated:
      enabled: true
      prune: false
      selfHeal: true
```

`apps/02-cluster-addons.yaml`, an ApplicationSet in wave `0` that gives every workload cluster cert-manager, with per-environment values taken from cluster labels. The local cluster is excluded automatically because the selector is not empty:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: addon-cert-manager
  namespace: argocd
  annotations:
    argocd.argoproj.io/sync-wave: "0"
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - clusters:
        selector:
          matchLabels:
            tier: workload
  template:
    metadata:
      name: 'cert-manager-{{.name}}'
      finalizers:
        - resources-finalizer.argocd.argoproj.io
    spec:
      project: platform-addons
      source:
        repoURL: https://git.example.com/platform/platform-bootstrap.git
        targetRevision: main
        path: 'addons/cert-manager/{{index .metadata.labels "env"}}'
      destination:
        server: '{{.server}}'
        namespace: cert-manager
      syncPolicy:
        automated:
          enabled: true
          prune: true
          selfHeal: true
        syncOptions:
          - CreateNamespace=true
```

For the waves between `projects` and the ApplicationSet to mean "after the projects child is healthy", Ravi restores the Application health check from `docs/operator-manual/health.md` in `argocd-cm`:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cm
    app.kubernetes.io/part-of: argocd
data:
  resource.customizations.health.argoproj.io_Application: |
    hs = {}
    hs.status = "Progressing"
    hs.message = ""
    if obj.status ~= nil then
      if obj.status.health ~= nil then
        hs.status = obj.status.health.status
        if obj.status.health.message ~= nil then
          hs.message = obj.status.health.message
        end
      end
    end
    return hs
```

Bringing a new cluster online is now a single change in `clusters/`: a cluster Secret for `staging` with the labels `tier: workload` and `env: staging` (credentials as in [[01 - Cluster Management and Credentials]]). The cluster generator matches it, the ApplicationSet creates `cert-manager-staging`, and that Application syncs `addons/cert-manager/staging` to the new cluster. Note what the wave does and does not do here: it orders `projects` before the ApplicationSet inside the root's sync, but the generated `cert-manager-staging` is not part of the root, so nothing in the root waits for it.

> [!info] Built from
> `argo-cd` `docs/operator-manual/cluster-bootstrapping.md`, `docs/operator-manual/health.md` ("Argocd App"), `docs/operator-manual/applicationset/Generators-Cluster.md`, `docs/user-guide/sync-options.md` and the Application, AppProject and ApplicationSet CRD schemas at v3.6.3 (validated by this book's checker). Repository names, labels and project names are illustrative.

## Under the hood

What happens when the root syncs, in the order the code runs (all `argo-cd` at v3.6.3):

1. **Manifest generation.** The repo server renders the root's path; the Application, AppProject and ApplicationSet manifests are ordinary unstructured objects to it ([[04 - The Repo Server]]).
2. **Comparison** (`controller/state.go`, `CompareAppState`). The child Applications are compared like any resource. `GetResourceOverrides` (`util/settings/settings.go`) has added `/status` to the ignore list for all kinds unless `ignoreResourceStatusField` says otherwise, so the children's status never shows as a diff.
3. **Sync** (`controller/sync.go`, `SyncAppState`, then gitops-engine `sync.NewSyncContext`). The destination is in-cluster, so `rawRestConfig` uses `rest.InClusterConfig` with the controller's ServiceAccount. Resources are grouped by phase and wave; the tracking annotation is set on each child ([[06 - Sync Phases, Waves and Hooks]]).
4. **Wave completion.** Between waves, gitops-engine asks for each resource's health. For `argoproj.io/Application`, `health.GetResourceHealth` (`gitops-engine/pkg/health/health.go`) finds no built-in check and returns nil unless a Lua override from `resource.customizations.health.argoproj.io_Application` exists, so without it the wave is considered done as soon as the objects are applied.
5. **Child reconciliation.** The controller's Application informer (`controller/appcontroller.go`, `newApplicationInformerAndLister`) receives the new child, and `canProcessApp` checks that the child's namespace and project are allowed (`isAppNamespaceAllowed`, `IsAppNamespacePermitted`), then the child goes through its own refresh and sync ([[05 - The Application Controller]]).
6. **Parent health** (`controller/health.go`, `setApplicationHealth`). Skips hooks and ignored resources, skips the parent itself (`isSelfReferencedApp`), skips children whose health is nil, `Missing` or `Unknown`, and aggregates the rest.
7. **Parent refresh on child changes** (`controller/cache/cache.go`). Updates to a child Application arrive as resource events for the parent; the `ignoreResourceUpdates` rules for `argoproj.io_Application` in the stock `argocd-cm` filter out refresh, hydrate and notification annotations and `operation`, and `shouldHashManifest` always hashes Application objects so the filter can work.
8. **Summary** (`pkg/apis/application/v1alpha1/types.go`, `ApplicationTree.GetSummary`). Sets `isAppOfApps` when the tree contains an Application node.

For the ApplicationSet route the order is: cluster Secret event, `ClusterGenerator.GenerateParams` (`applicationset/generators/cluster.go`, label selector, local-cluster rule, labels and annotations as parameters), template rendering, and create, update or delete of Applications by the ApplicationSet controller ([[01 - ApplicationSet Controller Architecture]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A team created an Application in the `admin` project through a pull request | Push access to the app-of-apps repository is admin access; the child's `project` is not checked by API RBAC | Protect the repository; keep the parent in an admin-only project; use Applications in any namespace for team-owned parents |
| Parent shows `Healthy` while children are `Degraded` | No health check for `argoproj.io/Application` since v1.8 | Add the Lua check from `health.md`; alert on child health directly ([[03 - Argo CD Metrics and Alerting]]) |
| Sync waves on child Applications do not wait | Same: without a health check a child is "done" when applied | Restore the health check, or put ordered components in one Application |
| After restoring the health check, the parent's sync hangs | A child in an earlier wave never becomes `Healthy` (or stays `Progressing`) | Fix the child; the parent waits by design |
| Removing a child from Git deleted a whole stack | Parent with `prune: true` pruned the child; the child had the resources finalizer | `Prune=false` on critical children, `prune: false` on the root, review on the repository |
| Removing a child left its workloads running unmanaged | The child had no finalizer | Add the finalizer where cascade is intended, or delete the resources by hand |
| Parent `OutOfSync` on children's `operation` or refresh annotation | Fields written at runtime by syncs and refreshes | `ignoreDifferences` on kind `Application` with `RespectIgnoreDifferences=true` |
| Manual change to a child (disable auto-sync) is reverted immediately | Parent has self-heal and the field is not ignored | Ignore `/spec/syncPolicy/automated` in the parent, or make the change in Git |
| `argocd app sync -l app.kubernetes.io/instance=root` matches nothing | Default tracking is annotation since v3.0; the instance label is not written | Select by the children's own labels, or by name |
| Child created but never reconciled | The child's namespace is not the Argo CD namespace and not in `application.namespaces`, or its project does not list that namespace in `sourceNamespaces` | Fix the namespace or the project ([[05 - Applications in Any Namespace]]) |
| The local cluster gets no add-ons from a cluster-generator ApplicationSet | Any selector excludes in-cluster, which has no Secret and no labels | Create a labelled cluster Secret for `https://kubernetes.default.svc` |
| Removing a label from a cluster Secret deleted its add-ons | The generator stopped producing those Applications and the ApplicationSet deleted them; the controller-added resources finalizer cascaded | Use an ApplicationSet policy that does not delete, or preserve resources on deletion ([[06 - Controlling Resource Modification and Deletion]]) |
| Custom resources fail on a new cluster because their CRD is installed by another Application | No ordering between Applications | `SkipDryRunOnMissingResource=true` and retry, progressive syncs, or install CRD and resources in one Application with waves |

## Debugging

- **Which Applications are parents?** `argocd app list -o json` and look at `status.summary.isAppOfApps`, or `argocd app get <app> -o tree` for the resource tree with child Applications.
- **Who created this Application?** Read its `argocd.argoproj.io/tracking-id` annotation: its first segment identifies the parent Application ([[04 - Resource Tracking]]). ApplicationSet-generated Applications have an owner reference to the ApplicationSet.
- **Why did the parent not wait?** `kubectl -n argocd get cm argocd-cm -o yaml` and check for `resource.customizations.health.argoproj.io_Application`; `argocd app get <child>` for the child's health.
- **What would a prune delete?** `argocd app diff root` and `argocd app sync root --dry-run --prune` before merging a change to `apps/`, and the parent's resource list for children marked as requiring pruning.
- **Why does a cluster not get its add-ons?** Check the cluster Secret's labels (`kubectl -n argocd get secret -l argocd.argoproj.io/secret-type=cluster --show-labels`), then the ApplicationSet's status conditions (`kubectl -n argocd get applicationset <name> -o yaml`) and the ApplicationSet controller log for `matched cluster secret` and `matched local cluster` (debug and info level).
- **Child stuck after deletion of its cluster.** The controller logs "Unable to get destination cluster" and removes finalizers ([[11 - Orphaned Resources, Finalizers and Application Deletion]]).

## When to use which bootstrapping approach

| Situation | Use | Trade-off |
|---|---|---|
| The same add-ons on many clusters, selected by environment or tier | ApplicationSet with the cluster generator, driven by cluster labels | New clusters need no new manifests; no ordering between generated Applications |
| A small, hand-curated set of Applications with dependencies between them | App of apps with the Application health check and waves | Explicit and reviewable; the health check affects every app of apps in the instance |
| The entry point for everything else (projects, ApplicationSets, Argo CD itself) | One root Application, applied once by hand | One object outside Git; admin-only by nature |
| Teams manage their own Applications | Applications or ApplicationSets in team namespaces, team repositories, team projects | Teams cannot create Applications in other projects; needs Applications in any namespace |
| Components with a hard order (CRD before resources, operator before its custom resources) | One Application with sync waves, or progressive syncs | Splitting across Applications loses ordering |
| Several Argo CD instances, one parent writing Applications into each | App of apps from a central instance with `managed-by-url` on children | Central control of decentralised instances; covered in [[03 - Hub-and-Spoke vs Instance per Cluster]] |

## Sources

- `argo-cd` `docs/operator-manual/cluster-bootstrapping.md` at v3.6.3
- `argo-cd` `docs/operator-manual/declarative-setup.md` ("App of Apps") at v3.6.3
- `argo-cd` `docs/operator-manual/health.md` ("Argocd App") at v3.6.3
- `argo-cd` `docs/operator-manual/managed-by-url.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Cluster.md` and `docs/operator-manual/applicationset/Progressive-Syncs.md` at v3.6.3
- `argo-cd` `docs/user-guide/app_deletion.md` ("Deleting Applications in the UI") at v3.6.3
- `argo-cd` `docs/user-guide/sync-options.md` (`Prune=false`, `SkipDryRunOnMissingResource`, `RespectIgnoreDifferences`) at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `controller/health.go` (`setApplicationHealth`) and `controller/appcontroller.go` (`isSelfReferencedApp`, `canProcessApp`, `isAppNamespaceAllowed`) at v3.6.3
- `argo-cd` `gitops-engine/pkg/health/health.go` (`GetResourceHealth`, `GetHealthCheckFunc`) at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` (`ApplicationSummary`, `ApplicationTree.GetSummary`) and `application_annotations.go` (`AnnotationKeyManagedByURL`) at v3.6.3
- `argo-cd` `util/settings/settings.go` (`GetResourceOverrides`, `addStatusOverrideToGK`) and `manifests/base/config/argocd-cm.yaml` (default `ignoreResourceUpdates`) at v3.6.3
- `argo-cd` `controller/cache/cache.go` (`shouldHashManifest`) at v3.6.3
- `argo-cd` `resource_customizations/argoproj.io/Application/actions` (`toggle-auto-sync`) at v3.6.3
- `argo-cd` `applicationset/generators/cluster.go` (`GenerateParams`, `getClusterParameters`) at v3.6.3

## Key takeaways

- There is no single bootstrapping mechanism; upstream recommends ApplicationSets with the cluster generator and offers app of apps as the alternative, and real setups combine them under one root Application.
- App of apps is just a parent whose manifests are Applications, applied by the controller with its own credentials; children are then ordinary Applications.
- Child Applications bypass API RBAC, so push access to the parent's repository is admin access. Keep the parent in an admin-only project, or put team parents in team namespaces with Applications in any namespace.
- Applications have no built-in health check since v1.8: parents ignore children's health and waves do not wait for children unless you add the Lua check from `health.md`.
- Children are pruned and deleted like any resource; whether their own resources go too depends on the child's finalizer. Prefer `prune: false` on the root and `Prune=false` on critical children.
- With cluster labels as the contract, adding a cluster Secret is the whole bootstrap. Removing a label deletes the add-ons, and any selector excludes the unlabelled local cluster.
- Ordering between separate Applications needs the Application health check, progressive syncs, or putting ordered components in one Application.

## Common misconceptions

- **"App of apps is a feature Argo CD has to support."** It is a consequence of Applications being Kubernetes resources; the controller treats children like any object until they exist.
- **"The parent's project limits what children can do."** It limits only where the parent may write the child objects. The child's `project` decides its own permissions.
- **"Sync waves on child Applications deploy the children in order."** They order creation; readiness needs the Application health check.
- **"A parent shows Healthy, so everything is fine."** Without the health check, the parent's health says nothing about its children.
- **"Deleting the parent cleans up the cluster."** Only if the parent and each child carry the resources finalizer.
- **"The cluster generator always includes the local cluster."** Only when the selector is empty.
- **"`argocd app sync -l app.kubernetes.io/instance=<parent>` selects the children."** Only with label-based tracking, which is no longer the default.

## Self-check questions

1. Why can a pull request to an app-of-apps repository create an Application in a project its author has no Argo CD RBAC for?
2. A parent has children in waves `-1` and `0`. The wave `-1` child is still `Progressing` when the wave `0` child is created. Why, and what one configuration change alters this?
3. What happens to a child's Deployments when the child's manifest is removed from Git and the parent has `prune: true`, with and without the resources finalizer on the child?
4. A cluster-generator ApplicationSet uses `matchLabels: {tier: workload}`. Does the local cluster get the add-on? How do you include it?
5. Why does the child's status never make the parent `OutOfSync`, but its `operation` field might?
6. What does `isSelfReferencedApp` protect against?
7. Ingress must start after cert-manager is healthy, and both are generated by separate ApplicationSets. List two ways to get that order.
8. Which object in a fully GitOps-managed Argo CD is created by hand, and why can it not be avoided?

> [!success]- Answers
> 1. The child is created by the controller during the parent's sync, using the controller's Kubernetes credentials, not through the API server where Argo CD RBAC for Applications is enforced. Only the parent's project is checked, and it only needs to permit Applications in the Argo CD namespace.
> 2. `argoproj.io/Application` has no built-in health check, so gitops-engine treats the wave `-1` child as done once applied. Adding `resource.customizations.health.argoproj.io_Application` from `health.md` to `argocd-cm` makes the parent wait until the child reports `Healthy`.
> 3. The parent prunes the child Application. With the finalizer, the controller cascades and deletes the child's Deployments. Without it, the Application disappears and the Deployments keep running, unmanaged.
> 4. No. Any non-empty selector sets `ignoreLocalClusters` in `applicationset/generators/cluster.go`, because in-cluster has no Secret and no labels. Create a cluster Secret for `https://kubernetes.default.svc` with `tier: workload`.
> 5. `/status` is ignored for all kinds by default (`GetResourceOverrides` adds it unless `ignoreResourceStatusField` is changed). `operation` is a top-level field outside `status`, written when someone syncs the child, so the docs suggest ignoring it with `ignoreDifferences`. The default `ignoreResourceUpdates` rule for Applications only avoids extra refreshes, it does not affect the diff.
> 6. A root Application that also manages its own manifest would otherwise include itself in its own health aggregation. `setApplicationHealth` skips the resource whose UID, name, namespace and kind match the Application itself.
> 7. Use ApplicationSet progressive syncs (Beta) with steps by label; or replace the two ApplicationSets with one Application (or app of apps with the Application health check and waves); or put cert-manager and ingress in one Application with sync waves. Separate ApplicationSets have no ordering between them.
> 8. The root Application (and the initial Argo CD installation and its repository credentials). Before it exists, nothing is running that could apply Git, so the first apply has to come from outside.

## Exercises

1. Read `setApplicationHealth` in `controller/health.go`. Write down the parent's health for a parent with three children reporting `Healthy`, `Degraded` and `Unknown`, first without and then with the Application health check.
2. Design the deletion safety of a root app of apps for 30 add-ons: which children get the finalizer, which get `Prune=false`, whether the root prunes, and what review rule protects `apps/`.
3. Read `applicationset/generators/cluster.go` and list every parameter a template can use for a cluster Secret with two labels and one annotation, including what `nameNormalized` does.
4. Convert the docs' Helm-based app-of-apps example into the layout in this chapter, keeping the destination server templated, and decide whether Helm is still needed.
5. A colleague proposes letting teams add child Applications to the platform's root repository through pull requests "because we review them". List what a reviewer would have to check in each pull request, and propose a design that removes the need.

## What changed in your mental model?

Before: app of apps is a pattern for grouping Applications, and bootstrapping means "create the Applications for a new cluster". After: a child Application is an ordinary object applied with the controller's own credentials, so the parent's repository is an admin control surface; the parent knows nothing about its children's health unless you give the Application kind a health check, and its pruning decides whether whole stacks disappear. For fleets, the cluster Secret's labels are the bootstrap: the ApplicationSets decide what every labelled cluster runs, and a single hand-applied root holds the ApplicationSets themselves.

## Can you explain this to a teammate?

A teammate wants to give every team a folder in the platform's app-of-apps repository so they can add their own Applications. In two minutes, explain why that makes every team an Argo CD admin, what the parent's project does and does not limit, and what you would offer instead (team namespaces with Applications in any namespace, team projects, team repositories, or ApplicationSets per team).

## Red-team this design

> Ravi's platform repository has a root Application in the `default` project, with automated sync, `prune: true` and self-heal. Its `apps/` directory holds 40 child Applications, all with the resources finalizer, including `projects`, `argocd` (Argo CD itself) and the ingress controller. Team leads have push access to `apps/` so they can add their own services. Child Applications use sync waves to order cert-manager, ingress and the service mesh. The default project allows all sources, all destinations and all resources. A cluster-generator ApplicationSet adds monitoring to every cluster with `monitoring: "true"`, and the label is set by a provisioning script.

What can go wrong?

> [!success]- Discussion
> - **Team leads are admins.** Push access to `apps/` lets them create Applications in any project, and the parent's project is `default` with no restrictions. Move the root into an admin-only `bootstrap` project and give teams their own namespaces and repositories.
> - **One bad merge deletes the platform.** With `prune: true` and finalizers on all children, an accidental deletion of `apps/` or a bad rename prunes `argocd`, `projects` and the ingress controller, and cascades into their resources. Turn off prune on the root, add `Prune=false` to critical children, and drop the finalizer from `argocd` and `projects`.
> - **Waves give a false sense of order.** Without the Application health check, cert-manager, ingress and the mesh are created back to back and race. Restore the health check or merge the ordered components into one Application.
> - **The `default` project.** Everything in the root runs in a project that allows everything, so any mistake in a child's spec has no guardrail.
> - **Label-driven deletion.** If the provisioning script ever rewrites labels and drops `monitoring: "true"`, the ApplicationSet deletes the monitoring Applications on those clusters, during the incident when you need monitoring most. Use a non-deleting ApplicationSet policy or preserve resources on deletion.
> - **Fix:** admin-only root in a restricted project, no pruning at the root, finalizers only where cascade is wanted, the Application health check, team self-service through Applications in any namespace, and a reviewed label vocabulary for clusters.

## Common interview and system-design question

*"You need to bring up a new Kubernetes cluster with 20 platform add-ons, fully GitOps, and do it again for the next 50 clusters. How do you design it with Argo CD?"* A strong answer describes the entry point (install Argo CD, apply one root Application that manages Argo CD itself, the AppProjects and the ApplicationSets), the fleet mechanism (cluster Secrets with a defined label vocabulary, produced by provisioning or from Git with cloud identity, and cluster-generator ApplicationSets that select on those labels), ordering (one Application with waves for hard dependencies, the Application health check for app of apps, progressive syncs for staged rollout across clusters), safety (admin-only root project and repository, no pruning at the root, deliberate finalizers, ApplicationSet deletion policies), and team boundaries (teams never write to the platform repository; they use their own projects and Applications in any namespace). Strong candidates explain why child Applications bypass API RBAC and why the Application kind needs a restored health check for waves to mean anything.

## What to build next

Read [[03 - Hub-and-Spoke vs Instance per Cluster]] to decide where the root and the ApplicationSets should live when you have many clusters, then [[01 - App of Apps vs ApplicationSets]] for the full comparison and [[04 - Fleet Management Across Many Clusters]] for fleet-scale designs. If you run an instance, find every Application whose `status.summary.isAppOfApps` is true, check which project each parent uses and who can push to its repository, and check whether `argocd-cm` has the Application health check your sync waves assume.

**Next:** [[03 - Hub-and-Spoke vs Instance per Cluster]]
