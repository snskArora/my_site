#argocd #patterns #repo-layout #multi-cluster #multi-tenancy

# App of apps vs ApplicationSets

> [!abstract] What you will learn
> - The design question behind the two composition mechanisms: who decides which Applications exist, and who may change that decision.
> - A side-by-side comparison of app of apps and ApplicationSets on authorship, review surface, ordering, health, deletion, drift, preview and scale, each tied to the behaviour at v3.6.3.
> - The layered architecture most platforms end up with: one root Application, AppProjects and ApplicationSets under it, generated Applications below, and where each trust boundary sits.
> - Where each decision lives: which Applications exist, which project they use, where they deploy, in what order, and when they are deleted.
> - How to give teams self-service without making them Argo CD admins, using the "fixed fields, free fields" rule that the ApplicationSet docs describe.
> - Failure modes that only appear when the two mechanisms are combined, such as two writers fighting over one Application.
> - Implementation and security review checklists, and a decision table for choosing a shape.

## The problem

Ravi runs the platform at example.com: one Argo CD on `in-cluster`, workload clusters `staging` and `prod`, about 20 cluster add-ons, and a dozen product teams led by people like Asha. Every one of those deployments is an Argo CD `Application`. Writing each Application by hand does not scale and does not keep itself true as clusters and services come and go. Argo CD offers two ways to produce Applications from something else:

- **App of apps.** A parent Application whose manifests are Application objects. The controller applies them like any other resource ([[02 - App of Apps and Cluster Bootstrapping]]).
- **ApplicationSets.** A separate controller turns generators (lists, clusters, Git files and directories, SCM organisations, pull requests) and a template into Applications, and keeps the set in line with the generators' output ([[01 - ApplicationSet Controller Architecture]]).

Both chapters explain the mechanics. This pattern is about the design decision, which is not "which feature is nicer" but three questions:

1. **Who decides which Applications exist?** A reviewer reading a list of files, or a rule reading data (cluster labels, directories, repositories)?
2. **Who may change that decision, and what else does that power give them?** In both mechanisms the answer can quietly become "an Argo CD admin".
3. **What happens when the decision changes by mistake?** A deleted directory, a removed label, a bad merge: both mechanisms delete Applications, and finalizers decide whether workloads go too.

Upstream does not pick one for you. `docs/operator-manual/cluster-bootstrapping.md` at v3.6.3 says "There's no one particular pattern to solve this problem", recommends ApplicationSets with the cluster generator, and labels app of apps "(Alternative)". Real platforms combine them. The rest of this chapter shows where each one belongs.

## Architecture

```mermaid
flowchart TD
    subgraph Admin["Admin zone: platform-bootstrap repository, protected branch, admin review"]
        ROOT["root Application (applied once by hand), project bootstrap"]
        PROJ["AppProjects: one per team, platform-addons"]
        AS1["ApplicationSet addons: Git directories x cluster labels"]
        AS2["ApplicationSet team-shop: fixed project, cluster list, namespace"]
        CUR["Curated child Applications: Argo CD itself, ordered stacks"]
    end
    subgraph Data["Generator inputs (each has its own writers)"]
        CS["cluster Secrets and their labels"]
        AD["addons/ directories in platform-bootstrap"]
        TR["team repository shop-deploy: apps/* directories"]
    end
    subgraph Gen["Generated Applications (owned by an ApplicationSet)"]
        GA["cert-manager-staging, cert-manager-prod, ..."]
        GT["shop-cart-staging, shop-cart-prod, ..."]
    end
    ROOT -->|"sync applies, controller credential"| PROJ
    ROOT -->|"sync applies"| AS1
    ROOT -->|"sync applies"| AS2
    ROOT -->|"sync applies"| CUR
    CS -.->|"read by cluster generator"| AS1
    AD -.->|"read by Git generator"| AS1
    TR -.->|"read by Git generator"| AS2
    AS1 -->|"ApplicationSet controller creates, patches, deletes"| GA
    AS2 -->|"ApplicationSet controller creates, patches, deletes"| GT
    GA -->|"application controller syncs"| CL["staging and prod clusters"]
    GT -->|"application controller syncs, limited by project shop"| CL
```

Three layers, three writers:

| Layer | Objects | Written by | Driven by |
|---|---|---|---|
| 1. Root | One Application in project `bootstrap` | A human, once, with `kubectl apply` | Nothing; it is the entry point |
| 2. Platform objects | AppProjects, ApplicationSets, a few curated child Applications | The application controller, during the root's sync | Files in the admin-only repository (app of apps) |
| 3. Generated Applications | Everything else | The ApplicationSet controller | Generator inputs: cluster labels, directories, team repositories |

Layer 2 is app of apps; layer 3 is ApplicationSets. The root is unavoidable: before it exists, nothing is running that could read Git ([[02 - App of Apps and Cluster Bootstrapping]]). Everything below it is a design choice.

## The two mechanisms side by side

| Property | App of apps | ApplicationSet |
|---|---|---|
| What produces the child Applications | Files rendered by the repo server (plain YAML, Helm or Kustomize) | Generators plus one template, rendered by the ApplicationSet controller (`template.GenerateApplications` in `applicationset/controllers/template/template.go`) |
| Who writes the child objects to Kubernetes | The application controller, as part of the parent's sync, with its in-cluster credential | The ApplicationSet controller, which sets a controller ownerReference to the ApplicationSet (`SetControllerReference` in `createOrUpdateInCluster`, `applicationset/controllers/applicationset_controller.go`) |
| How the child is linked to its creator | The parent's tracking annotation ([[04 - Resource Tracking]]) | Owner reference to the ApplicationSet |
| Review surface | Every child is a full Application file: reviewers see each `project`, `destination` and `source` | One template plus data: reviewers see the template once; the data (labels, directories, repositories) changes without touching the ApplicationSet |
| Argo CD API RBAC on child creation | None: children never go through the API server | None for the generated Applications; the ApplicationSet itself is checked only if created through the Argo CD API ([[08 - ApplicationSet Security]]) |
| Ordering between children | Sync waves on the children, meaningful only with the Lua health check for `argoproj.io/Application` restored | None between generated Applications, except RollingSync progressive syncs (Beta) ([[07 - Progressive Syncs]]) |
| Health of the parent | Ignores children unless the Application health check is restored (`setApplicationHealth` in `controller/health.go`) | The ApplicationSet's health reflects its own reconciliation (built-in `resource_customizations/argoproj.io/ApplicationSet/health.lua`), not its Applications' health |
| When a child is deleted | When its file disappears and the parent prunes, or the parent is deleted with cascade | When the generators stop producing it (policy permitting), or the ApplicationSet is deleted ([[06 - Controlling Resource Modification and Deletion]]) |
| A data-source error | A failed render leaves the parent's sync status `Unknown` (`CompareAppState` in `controller/state.go`), and `autoSync` in `controller/appcontroller.go` only acts on `OutOfSync`, so nothing is pruned. A render that succeeds with fewer files is a real change | A generator error stops the reconcile before any write; only a successful empty result deletes (lines 202 to 218 of `applicationset_controller.go`) |
| Manual edits to a child | Kept until the parent syncs again; reverted by the next self-heal sync if the parent self-heals ([[07 - Automated Sync, Self-Heal and Prune]]) | Reverted within seconds with the default `sync` policy, unless ignored or preserved |
| Per-child variation | Unlimited: each file can differ in any field | What the template exposes as parameters, plus `templatePatch`, which cannot change `project` (`applyTemplatePatch` in `template/patch.go`) |
| Preview before merge | `argocd app diff` on the parent shows changed Application objects | `argocd appset generate` renders the Applications without creating them ([[08 - CI Integration and the argocd CLI]]) |
| Scale | One file per child; adding a cluster means adding files | One rule; adding a cluster Secret or a directory adds Applications with no new manifest |
| Tenant self-service | Only with Applications in any namespace (team parent writes into a team namespace) | Fixed project and destination in an admin-written template, free fields from team data; or ApplicationSets in any namespace |

Two facts in this table drive most designs. First, in neither mechanism does Argo CD's API RBAC see the child Applications, so the power to change the input is the power to create Applications. Second, ApplicationSets move the decision from "files a reviewer reads" to "data a rule reads", which is exactly what you want for fleets and exactly what you must guard for tenants.

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Ravi (platform admin) | Owns the root, AppProjects and ApplicationSets | Everything in `platform-bootstrap` | Changing it without review |
| Asha (application developer) | Owns her team's services | The contents of her team's repository | Choosing her project, cluster list or namespace |
| Provisioning automation | Creates cluster Secrets with labels | The label vocabulary agreed with the platform team | Labels outside that vocabulary |
| Application controller | Applies the root's manifests, then reconciles every Application | Enforcing each Application's own project at reconcile time | Checking who wrote a child Application |
| ApplicationSet controller | Turns generator output into Applications | Validating that a generated project exists and the destination resolves | Checking that the project permits the source or destination (left to the application controller) |
| Mallory | A contributor to a team repository, or someone who can label a cluster Secret | Nothing | Everything she can write |

The boundaries:

1. **Push to the root's repository.** Anyone who can merge into `platform-bootstrap` can create an Application in any project. The docs: "The ability to create Applications in arbitrary Projects is an admin-level capability. Only admins should have push access to the parent Application's source repository" (`cluster-bootstrapping.md`). The root's project, which must permit `Application` objects in the Argo CD namespace, is effectively an admin project.
2. **Writing an ApplicationSet.** `docs/operator-manual/applicationset/Security.md`: "**only admins** may be given permission (via Kubernetes RBAC or any other mechanism) to create, update, or delete ApplicationSets." The author can create Applications in any project, read a Secret and send it to an SCM URL, use Argo CD's repository credentials, and list clusters ([[08 - ApplicationSet Security]]).
3. **Feeding a generator.** Security.md again: "Even if non-admins can't create ApplicationSet resources, they may be able to affect the behavior of ApplicationSets." Whoever writes the directories, files, repositories, pull requests or cluster labels a generator reads chooses how many Applications exist and the values of every templated field.
4. **The templated `project` field.** If the template builds `project` from parameters, boundary 3 collapses into boundary 2: "If the `project` field is not hard-coded in an ApplicationSet's template, then admins _must_ control all sources of truth for the ApplicationSet's generators."
5. **The child's project at reconcile time.** Whatever wrote it, each Application is limited by its own AppProject's `sourceRepos`, `destinations` and resource lists, enforced by the application controller ([[01 - AppProjects]]). This is the boundary that actually contains a team, which is why the project must be fixed by an admin.
6. **The Application's namespace.** With Applications in any namespace, an Application outside the Argo CD namespace is reconciled only if its project lists that namespace in `sourceNamespaces` (`AppProject.IsAppNamespacePermitted`, `pkg/apis/application/v1alpha1/app_project_types.go`). Generated Applications are always forced into the ApplicationSet's namespace (`template.go`, line 68, "to preserve the appsets-in-any-namespace security boundary"). This is the only boundary that limits which projects a team-written parent or ApplicationSet can reach ([[05 - Applications in Any Namespace]]).

## Data flow

The same intent, "deploy `cart` to `staging` and `prod`", flows differently through each mechanism.

```mermaid
sequenceDiagram
    participant A as "Asha"
    participant G as "Git"
    participant P as "parent Application (app of apps)"
    participant AS as "ApplicationSet controller"
    participant K as "argocd namespace"
    participant C as "application controller"
    Note over A,C: "App of apps: one reviewed file per Application"
    A->>G: "PR adds apps/cart-staging.yaml and apps/cart-prod.yaml"
    G-->>P: "Ravi reviews project, destination, source of each file, merges"
    P->>K: "sync applies two Application objects (controller credential)"
    K-->>C: "informer: new Applications, checked against project shop"
    Note over A,C: "ApplicationSet: one directory, the template does the rest"
    A->>G: "push apps/cart/ to shop-deploy (team review only)"
    G-->>AS: "Git generator sees a new directory (poll or webhook)"
    AS->>AS: "render template: project shop, clusters staging and prod fixed by admin"
    AS->>K: "create shop-cart-staging, shop-cart-prod with ownerReference"
    K-->>C: "informer: new Applications, checked against project shop"
```

In the first flow the platform team reviews every Application, which is safe and does not scale. In the second the platform team reviewed the template once; Asha's push alone creates Applications, and the template guarantees that whatever she pushes lands in project `shop`, on clusters Ravi listed, in namespace `shop`. That is the self-service design the ApplicationSet docs describe: administrators "may safely create an `ApplicationSet` resource containing a Git generator that restricts deployment of application resources to fixed values with the `template` field, while allowing customization of 'safe' fields by developers, at will" (`docs/operator-manual/applicationset/Use-Cases.md`). The same page names the weakness of the app-of-apps alternative: "a high degree of trust/scrutiny is needed to accept commits containing Argo CD `Application` spec changes".

## Where decisions live

| Decision | App of apps | ApplicationSet | Who should own it |
|---|---|---|---|
| Which Applications exist | The files in the parent's path | Generator output: labels, directories, repositories, PRs | Platform for add-ons and projects; teams for their own services, through data |
| Which project each uses | Each child's `spec.project` | The template's `project` | Always an admin. Hard-code it in templates |
| Which clusters | Each child's `destination` | The template, from cluster labels or an admin-written list | Platform, through the label vocabulary |
| Which namespace | Each child's `destination.namespace` | The template | Platform for tenants; may be a parameter only when the project's `destinations` bound it |
| Source repository and path | Each child's `source` | Template, often from parameters | Teams, within the project's `sourceRepos` |
| Order of rollout | Waves on children plus the Application health check | RollingSync steps (Beta), or none | Platform; prefer ordering inside one Application ([[06 - Sync Phases, Waves and Hooks]]) |
| When children are deleted | Parent's `prune` and each child's finalizer | ApplicationSet policy (`applicationsSync`, controller `--policy`), `preserveResourcesOnDeletion`, finalizers in the template | Platform, set conservatively |
| Who may hand-tune a child | Anyone with Application RBAC, until the parent re-syncs | Nobody, unless `ignoreApplicationDifferences` or `preservedFields` allow it | Explicitly decided per field |

## Composition shapes

| Shape | Description | Pros | Cons |
|---|---|---|---|
| A. Pure app of apps | Root with one file per Application, everywhere | Every Application is reviewed in full; arbitrary per-Application differences; ordering with waves | Does not scale with clusters; every team change needs a platform review; push access is admin access |
| B. Root plus ApplicationSets | Root holds AppProjects and ApplicationSets only; everything else is generated | Clusters and services join by data; small review surface; upstream's recommendation for add-ons | No ordering between generated Applications; label and directory mistakes delete at scale; template limits per-Application differences |
| C. Hybrid (the architecture above) | Shape B plus a few curated children for things that need full review or ordering (Argo CD itself, a CRD-then-operator stack) | Each mechanism where it is strongest | Two mechanisms to understand; risk of both writing the same Application |
| D. Tenant-owned composition | Teams keep parents or ApplicationSets in their own namespaces, with Applications in any namespace | Real self-service; `sourceNamespaces` is a second check behind the author | Needs any-namespace configured on both controllers; tenant ApplicationSets need the SCM controls from [[08 - ApplicationSet Security]]; cluster generator still sees every cluster |

The rest of this book assumes shape C at the platform layer, with shape D or admin-written per-team ApplicationSets for teams. [[03 - Platform-Team Multi-Tenancy]] builds the tenant side in full.

## Example

Ravi's `platform-bootstrap` repository follows the layout in [[02 - App of Apps and Cluster Bootstrapping]], which already shows the root, the `bootstrap` project and a cluster-generator add-on. This example adds the two pieces that make shape C work: an add-on ApplicationSet that scales over both directories and clusters, and a per-team ApplicationSet that gives the `shop` team self-service with fixed fields.

`apps/10-addons.yaml`, applied by the root. Every directory under `addons/` becomes an add-on on every cluster labelled `tier: workload`. The project is fixed; nothing from the data can change it:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: addons
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - matrix:
        generators:
          - git:
              repoURL: https://git.example.com/platform/platform-bootstrap.git
              revision: main
              directories:
                - path: addons/*
                - path: addons/experimental-*
                  exclude: true
          - clusters:
              selector:
                matchLabels:
                  tier: workload
  syncPolicy:
    applicationsSync: create-update
    preserveResourcesOnDeletion: true
  template:
    metadata:
      name: '{{.path.basename}}-{{.name}}'
      labels:
        platform.example.com/kind: addon
    spec:
      project: platform-addons
      source:
        repoURL: https://git.example.com/platform/platform-bootstrap.git
        targetRevision: main
        path: '{{.path.path}}/{{index .metadata.labels "env"}}'
      destination:
        server: '{{.server}}'
        namespace: '{{.path.basename}}'
      syncPolicy:
        automated:
          enabled: true
          prune: true
          selfHeal: true
        syncOptions:
          - CreateNamespace=true
```

`applicationsSync: create-update` means a removed directory or label never deletes an add-on's Application; removal is a deliberate act. `preserveResourcesOnDeletion: true` means that if an Application is deleted anyway (for example the ApplicationSet itself is deleted), its workloads stay. Both are the conservative settings from [[06 - Controlling Resource Modification and Deletion]]. In a multi-tenant instance Ravi sets the policy controller-wide instead, so a tenant cannot loosen it (`applicationsetcontroller.policy` in `argocd-cmd-params-cm`).

`apps/20-team-shop.yaml`, also applied by the root. The `shop` team decides which services exist by creating directories in its own repository; Ravi decides the project, the clusters and the namespace:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: team-shop
  namespace: argocd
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
                  cluster: staging
                - env: prod
                  cluster: prod
  template:
    metadata:
      name: 'shop-{{.path.basename}}-{{.env}}'
      labels:
        team: shop
        env: '{{.env}}'
    spec:
      project: shop
      source:
        repoURL: https://git.example.com/shop/shop-deploy.git
        targetRevision: main
        path: '{{.path.path}}/envs/{{.env}}'
      destination:
        name: '{{.cluster}}'
        namespace: shop
      syncPolicy:
        automated:
          enabled: true
          prune: true
          selfHeal: true
```

What Asha controls and what she does not:

| Field | Set by | Why it is safe |
|---|---|---|
| Which Applications exist (directory names) | Asha | Every one lands in project `shop`; the name prefix `shop-` keeps it from colliding with other teams' Applications |
| Manifests under each directory | Asha | Limited by project `shop`'s `destinations` and resource allow-lists at sync time ([[01 - AppProjects]]) |
| `project`, `destination.name`, `destination.namespace`, `repoURL` | Ravi, in the template | Not reachable from directory names |
| Number of directories | Asha | Not limited by Argo CD; the docs warn of "an excessively high number of Applications". Review and repository size limits are the control |

Deleting `apps/cart/` deletes `shop-cart-staging` and `shop-cart-prod`, because this ApplicationSet uses the default policy. Their workloads go too: when a template lists no finalizers and `preserveResourcesOnDeletion` is not true, the controller adds `resources-finalizer.argocd.argoproj.io` to every generated Application (`RenderTemplateParams` in `applicationset/utils/utils.go`, lines 294 to 302), so the deletion cascades ([[11 - Orphaned Resources, Finalizers and Application Deletion]]). For a team's own services that is usually the intent: removing the directory removes the service. The `addons` ApplicationSet sets `preserveResourcesOnDeletion: true` precisely to stop that default finalizer.

> [!info] Built from
> `argo-cd` `docs/operator-manual/cluster-bootstrapping.md`, `docs/operator-manual/applicationset/Use-Cases.md` ("self-service of Argo CD Applications on multitenant clusters"), `Generators-Matrix.md`, `Generators-Git.md` (directories and `exclude`), `Controlling-Resource-Modification.md`, `Security.md`, and the ApplicationSet CRD schema at v3.6.3 (validated by this book's checker). Repository, project and label names are illustrative.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A team created an Application in the `default` project | A team could push to the root's repository, or an ApplicationSet template takes `project` from data the team controls | Hard-code `project`; admin-only root repository; team parents only in team namespaces with `sourceNamespaces` |
| One Application's spec flips back and forth | The same name is produced by an app-of-apps parent and an ApplicationSet. The ApplicationSet takes over an Application that no other object controls (`SetControllerReference`), and the parent re-applies its own version on sync or self-heal | One writer per Application; prefix generated names per ApplicationSet; check owner references and tracking annotations |
| `ErrorOccurred=True` with reason `UpdateApplicationError`, and Applications that should be gone are not deleted | A generated name is already controlled by another ApplicationSet, so `SetControllerReference` refuses a second controller. `createOrUpdateInCluster` records the error, and `Reconcile` returns before the delete step | Unique name prefixes per ApplicationSet |
| Renaming a directory in a team repository redeployed a service | The Git generator produced a new name; the old Application was deleted and a new one created | Treat directory names as an API ([[05 - Repository Layouts]]); `create-update` policy where renames are risky |
| Removing a label from a cluster Secret removed its add-ons | The cluster generator stopped producing those Applications and the default policy deleted them | `create-update` controller-wide, `preserveResourcesOnDeletion`, a reviewed label vocabulary |
| The root's wave `0` started while generated add-ons were still deploying | The root waits for the ApplicationSet's own health (`ResourcesUpToDate=True` in its built-in Lua check), not for the Applications it generated | Order inside one Application, or use RollingSync for generated Applications |
| Child sync waves under a parent do not wait | No built-in health check for `argoproj.io/Application` | Restore the Lua check from `docs/operator-manual/health.md` |
| Hand-tuned values on a generated Application vanish | The ApplicationSet owns the whole spec with the default `sync` policy | `ignoreApplicationDifferences` for the field, or move the change into the data |
| A team's directory explosion slows every ApplicationSet | Many Applications from one input; the controller has no per-ApplicationSet quota | Review on team repositories; split heavy teams; watch `argocd_appset_*` metrics ([[03 - Argo CD Metrics and Alerting]]) |
| Template becomes a maze of conditionals to support one special Application | The Application does not belong in the set | Take it out with an `exclude` or a post selector and make it a curated child ([[04 - Matrix, Merge and Post Selectors]]) |

## Implementation checklist

- [ ] One root Application, applied once by hand, in an admin-only project that permits only `Application`, `AppProject` and `ApplicationSet` in the Argo CD namespace of `in-cluster`.
- [ ] The root's repository has a protected branch, required admin review, and no team write access.
- [ ] The root does not prune, or prunes with `Prune=false` on critical children; finalizers are placed deliberately ([[02 - App of Apps and Cluster Bootstrapping]]).
- [ ] Every ApplicationSet template hard-codes `project`; destinations and namespaces are fixed or bounded by the project.
- [ ] Generated names carry a prefix unique to the ApplicationSet (`<team>-` or `<addon>-`) so no two writers produce the same name.
- [ ] Each Application has exactly one writer: a parent, an ApplicationSet, or a person. Nothing produced by an ApplicationSet also appears as a file under a parent.
- [ ] The ApplicationSet deletion policy is chosen per layer: `create-update` controller-wide for add-ons in multi-tenant instances, default `sync` only where automatic removal is wanted.
- [ ] A cluster label vocabulary is written down and owned; provisioning writes only those labels.
- [ ] Ordering needs are listed. Hard dependencies live inside one Application with waves; dependencies between Applications use the Application health check or RollingSync (Beta), and each choice is recorded.
- [ ] CI runs `argocd app diff` on the root for changes to the platform repository and `argocd appset generate` for changes to ApplicationSets or their inputs, and shows the result in the pull request.
- [ ] Applications that need hand-tuning have that field in `ignoreApplicationDifferences`, documented.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Only admins can change the root's repository | Repository settings: branch protection, required reviewers, push rights | Boundary 1: push is admin |
| No ApplicationSet has a templated `project` unless admins own every input | `kubectl get applicationsets -A -o yaml` and search templates for `project:` containing `{{` | Boundary 4, Security.md |
| Only admins can write ApplicationSets in the Argo CD namespace | `kubectl auth can-i create applicationsets.argoproj.io -n argocd --as <user>` for team identities; Argo CD RBAC lines for `applicationsets` | Boundary 2; `rbac.md`: `applicationsets, create` "effectively grants the ability to create Applications" |
| The root's project cannot deploy workloads | Read its `destinations` and resource allow-lists | Keeps the admin surface to Argo CD objects |
| No AppProject except admin ones lists the Argo CD namespace in `destinations` or `sourceNamespaces` | Read every AppProject | "Projects with access to the namespace in which Argo CD is installed effectively have admin-level privileges" |
| Every generator input has a known owner | For each ApplicationSet, list its repositories, SCM organisations and label selectors, and who can write each | Boundary 3 |
| No Application is written by two mechanisms | Compare ApplicationSet-owned Application names with files under every parent path | Two writers revert each other and hide intent |
| Deletion settings match intent | Effective controller `--policy`, `enable-policy-override`, finalizers in templates and children | Mistakes delete at scale |
| SCM and pull request generators follow the controls in [[08 - ApplicationSet Security]] | `argocd-cmd-params-cm` allow-list and strict mode | Secret-to-URL channel |

## When to use each mechanism

| Situation | Use | Why |
|---|---|---|
| Entry point for a cluster or an Argo CD instance | One root Application (app of apps) | Something must be applied by hand; keep it to one object |
| Argo CD managing itself, AppProjects, the ApplicationSets | Curated children of the root | Each needs full review; there are few of them |
| The same add-ons on many clusters, chosen by environment or tier | ApplicationSet with cluster (or matrix Git × cluster) generator | Upstream's recommendation; clusters join by labels |
| A small set of components with hard ordering between them | One Application with waves, or app of apps with the Application health check | ApplicationSets have no ordering between Applications outside RollingSync |
| Teams add services without platform review | Admin-written per-team ApplicationSet with fixed project and destinations, or ApplicationSets in any namespace | The template fixes the sensitive fields; teams change only data |
| Teams want full freedom over each Application spec | Team parents in team namespaces with Applications in any namespace | `sourceNamespaces` limits the projects they can reach |
| One Application per open pull request | Pull request generator ([[03 - SCM Provider, Pull Request and Other Generators]]) | App of apps cannot react to SCM state |
| Each Application genuinely different from the others | Plain Applications or app of apps | A template full of placeholders is harder to review than the files |
| Staged rollout of one change across clusters | RollingSync (Beta), or per-environment pins ([[02 - Environment Promotion Patterns]]) | Neither mechanism alone stages a change |

## Sources

- `argo-cd` `docs/operator-manual/cluster-bootstrapping.md` ("App of Apps is an admin-only tool", recommendation of ApplicationSets) at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Use-Cases.md` (cluster add-ons, monorepos, self-service on multitenant clusters) at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Security.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Matrix.md`, `Generators-Git.md`, `Generators-Cluster.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Controlling-Resource-Modification.md` at v3.6.3
- `argo-cd` `docs/operator-manual/rbac.md` (`applicationsets` resource) at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` (`applicationsetcontroller.policy`, `applicationsetcontroller.enable.policy.override`) at v3.6.3
- `argo-cd` `docs/operator-manual/health.md` ("Argocd App") at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` (AppSet Progressive Syncs: Beta) at v3.6.3
- `argo-cd` `applicationset/controllers/applicationset_controller.go` (`Reconcile`, `createOrUpdateInCluster`, `deleteInCluster`, `ReconcileRequeueOnValidationError`) at v3.6.3
- `argo-cd` `applicationset/controllers/template/template.go` (`GenerateApplications`) and `template/patch.go` (`applyTemplatePatch`) at v3.6.3
- `argo-cd` `resource_customizations/argoproj.io/ApplicationSet/health.lua` at v3.6.3
- `argo-cd` `controller/health.go` (`setApplicationHealth`) at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/app_project_types.go` (`IsAppNamespacePermitted`) at v3.6.3
- `argo-cd` `cmd/argocd/commands/applicationset.go` (`NewApplicationSetGenerateCommand`) at v3.6.3

## Key takeaways

- The real question is who decides which Applications exist and who may change that decision. App of apps puts the decision in reviewed files; ApplicationSets put it in data read by a rule.
- In neither mechanism does Argo CD's API RBAC see the child Applications. Push access to a parent's repository, authorship of an ApplicationSet, and control of a generator input feeding a templated `project` are all admin power.
- The boundary that contains a team is the child's own AppProject, so the project must be fixed by an admin: hard-coded in templates, or bounded by `sourceNamespaces` for Applications in any namespace.
- Most platforms use a hybrid: one hand-applied root, curated children for Argo CD itself, AppProjects and ApplicationSets, and generated Applications for add-ons and team services.
- Give every Application exactly one writer and every ApplicationSet a unique name prefix; two writers revert each other.
- Ordering is weak in both: waves on children need the Application health check, and ApplicationSets order nothing except through RollingSync (Beta). The root waits only for an ApplicationSet's own health.
- Both mechanisms delete at scale when their input shrinks. Choose deletion policy, `preserveResourcesOnDeletion` and finalizers deliberately, controller-wide in multi-tenant instances.

## Common misconceptions

- **"ApplicationSets replace app of apps."** Something still has to create the ApplicationSets, and that is almost always a root Application.
- **"The parent's project limits what its children can do."** It limits where the parent may write the child objects. Each child is limited by its own project.
- **"An ApplicationSet is safe because only admins write it."** Whoever writes its generator inputs is a second author; with a templated `project` they control Argo CD.
- **"Project-scoped `applicationsets` RBAC isolates tenants."** It is keyed on the template's project; the code itself notes there is no project-level isolation for ApplicationSets ([[08 - ApplicationSet Security]]).
- **"A root wave containing an ApplicationSet waits for its Applications to be healthy."** It waits for the ApplicationSet's own health, which is `Healthy` once all Applications were generated.
- **"A Git outage will delete my generated Applications."** A generator error stops the reconcile before any write. A successful empty result does delete.
- **"App of apps is the self-service pattern."** The ApplicationSet docs call out its weakness for self-service: every Application spec change needs high scrutiny.

## Self-check questions

1. Why does neither mechanism give Argo CD's API RBAC a chance to check the child Applications?
2. In the `team-shop` example, list the fields Asha can influence and the fields she cannot. Which boundary contains a malicious manifest in her repository?
3. A root Application has an ApplicationSet in wave `0` and an Application in wave `1` that needs the add-ons to be running. Does wave `1` wait for the add-ons? Why?
4. An app-of-apps parent and an ApplicationSet both produce an Application called `monitoring-prod`. What happens?
5. What changes, in terms of who can reach which project, when a team keeps its ApplicationSet in a team namespace instead of the Argo CD namespace?
6. A cluster's `tier: workload` label is removed by a provisioning bug. What happens to its add-ons under the `addons` ApplicationSet in the example, and under the default policy?
7. When is app of apps the better choice for a set of Applications, even at a platform with hundreds of clusters?

> [!success]- Answers
> 1. App-of-apps children are applied by the application controller during the parent's sync, with its own Kubernetes credential. Generated Applications are written by the ApplicationSet controller. Neither path goes through the API server's `applications, create` check.
> 2. She controls which directories exist (so which Applications exist and their names after the `shop-` prefix) and the manifests in them. She cannot change `project`, the cluster list, the namespace or the repository URL, which the template fixes. A malicious manifest is contained by project `shop`'s destinations and resource allow-lists, enforced by the application controller at sync time.
> 3. No. The root waits for the ApplicationSet's own health, which the built-in Lua check reports `Healthy` when `ResourcesUpToDate=True`, meaning the Applications were generated. The generated Applications are not resources of the root, so their health never enters the root's wave logic.
> 4. They fight. The ApplicationSet takes over an Application that no other object controls by adding its controller ownerReference and overwriting the spec; the parent re-applies its own manifest on sync or self-heal. The spec flips between the two, and each change triggers the other.
> 5. The generated Applications are forced into the team namespace, so the application controller reconciles them only in projects whose `sourceNamespaces` include that namespace. A templated or mistaken `project` pointing elsewhere is then rejected, which gives a second check behind the author.
> 6. In the example, nothing is deleted: `applicationsSync: create-update` forbids deletes, so the Applications stay. Under the default `sync` policy the ApplicationSet deletes those Applications. Whether the add-ons leave the cluster then depends on the finalizer: the example sets `preserveResourcesOnDeletion: true`, so the workloads stay; without it the controller adds the resources finalizer by default and the deletion cascades.
> 7. When the Applications are few, each different, need full review of every field, or need ordering between them with waves and the Application health check. Argo CD's own installation, the AppProjects and a CRD-then-operator stack are typical.

## Exercises

1. Read `GenerateApplications` in `applicationset/controllers/template/template.go` and `applyTemplatePatch` in `template/patch.go`. Write down every field of a generated Application that a generator input can reach, and every field it cannot.
2. Take a 40-file app-of-apps directory from your own setup (or invent one) and sort each child into "stays curated" or "becomes generated". For each generated group, design the ApplicationSet, its name prefix and its deletion policy.
3. Design CI for `platform-bootstrap` that runs `argocd app diff root` and `argocd appset generate` on every pull request and fails if a generated name collides with a curated child.
4. Read `resource_customizations/argoproj.io/ApplicationSet/health.lua` and predict the ApplicationSet's health for these condition sets: `ErrorOccurred=True`; `ResourcesUpToDate=True` with `RolloutProgressing=True`; no conditions yet.
5. A team asks to set its own cluster and namespace per service. Design two ways to allow it (project-bounded parameters, Applications in any namespace) and list what each needs in the AppProject.

## What changed in your mental model?

Before: app of apps and ApplicationSets are two syntaxes for creating many Applications, and ApplicationSets are the modern one. After: they place the "which Applications exist" decision in different hands. App of apps puts it in files a reviewer reads; ApplicationSets put it in data a rule reads. Both bypass Argo CD's API RBAC, so the design work is deciding who writes each input, fixing the sensitive fields (above all `project`) where only admins can change them, giving every Application one writer, and choosing deletion behaviour before a bad merge chooses it for you.

## Can you explain this to a teammate?

A teammate proposes replacing the platform's root Application and all its children with one large ApplicationSet that reads a `apps.yaml` file listing every Application with its project, cluster and namespace, "so everything is generated". In two minutes, explain what that does to the trust boundaries (who now chooses `project`), what it does to ordering and review, and which objects should stay curated children of a root.

## Red-team this design

> Ravi's platform has one ApplicationSet, `everything`, in the `argocd` namespace. Its Git files generator reads `teams/*/apps.json` from a shared repository where each team owns its folder through CODEOWNERS. Each JSON entry has `name`, `project`, `cluster`, `namespace` and `path`, and the template uses all five. The default `sync` policy applies and the template includes the resources finalizer. A separate root Application also contains `apps/monitoring-prod.yaml` because monitoring needed custom Helm values. Team leads have `applicationsets, create` on their own project in Argo CD RBAC so they can preview with `argocd appset generate`.

What can go wrong?

> [!success]- Discussion
> - **Templated `project` from team data:** any team can name `default` or `platform-addons` and deploy anything anywhere; CODEOWNERS on folders does not stop a team from writing that value in its own folder. Security.md: admins "_must_ control all sources of truth". Hard-code the project per team: one ApplicationSet per team.
> - **Templated cluster and namespace:** even with a fixed project, these should be fixed or bounded by the project's `destinations`.
> - **Shared names:** nothing stops two teams from using the same `name`; there is no prefix. Use `<team>-` prefixes from the folder, not from the JSON.
> - **Two writers:** if any entry is called `monitoring-prod`, the ApplicationSet takes over the root's child and the two revert each other.
> - **Blast radius:** one malformed edit that empties `apps.json` in a folder is a successful empty result for that folder; with `sync` and finalizers, that team's workloads are deleted. A repository-wide mistake deletes everything. Use `create-update` controller-wide and `preserveResourcesOnDeletion`.
> - **RBAC for preview:** `applicationsets, create` "effectively grants the ability to create Applications" (`rbac.md`); team leads can create their own ApplicationSets through the API. Previews belong in CI with an admin-scoped token, or in team namespaces with any-namespace controls.
> - **Fix:** a root with curated children (Argo CD, projects, monitoring), one ApplicationSet per team with fixed project and destinations and a team prefix, conservative deletion controller-wide, and CI previews.

## Common interview and system-design question

*"You have 200 clusters and 50 teams on one Argo CD. How do you decide what is app of apps and what is ApplicationSets, and how do you stop a team from escalating to admin?"* A strong answer names the layering (one hand-applied root; curated children for Argo CD itself, AppProjects and ApplicationSets; generated Applications for add-ons by cluster label and for team services by repository or directory), explains that both mechanisms bypass API RBAC so the inputs are the control surface, hard-codes `project` and fixes destinations in templates, mentions Applications and ApplicationSets in any namespace with `sourceNamespaces` as the second check for real self-service, chooses deletion policy and finalizers deliberately (controller-wide `create-update` for add-ons), handles ordering inside one Application or with RollingSync, and adds CI previews with `argocd appset generate`. Strong candidates also mention name prefixes and the one-writer rule.

## What to build next

Read [[02 - Environment Promotion Patterns]] to decide how a change moves from `staging` to `prod` once the Applications exist, then [[03 - Platform-Team Multi-Tenancy]] for the full tenant design built on the per-team ApplicationSet shown here. If you run an instance, list every Application and mark its writer (a parent, an ApplicationSet, or a person); any Application with two writers, and any ApplicationSet with a templated `project`, is the first thing to fix.

**Next:** [[02 - Environment Promotion Patterns]]
