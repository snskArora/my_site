#argocd #gitops #sync #multi-cluster #promotion

# The GitOps tool landscape

> [!abstract] What you will learn
> - The layers of a GitOps platform (reconciliation agent, promotion, user interface, distribution) and which tools sit in which layer.
> - What Argo CD is in that landscape, stated precisely enough to compare: its model, its unit of deployment and the decisions it makes for you.
> - How Flux, the other graduated CNCF GitOps project, differs in architecture, multi-tenancy, drift handling and user interface, without a deep dive (a later part of the book covers Flux at v2.10.1).
> - Where Rancher Fleet and PipeCD fit, and what each one's own documentation says it is for.
> - Where promotion tools such as Kargo and the image-update automations sit, and why they sit on top of an agent rather than replace it.
> - The questions that decide between tools, and the failure that comes from running two agents on the same objects.

## The problem

Ravi has to justify Argo CD to an architecture board. One member asks why not Flux, which "the other team already runs". Another says Rancher, which the company uses for cluster management, "already does GitOps". A third has read about a promotion tool and wonders whether it replaces Argo CD. Ravi realises he cannot answer without knowing what each tool actually is, and that most comparisons he finds online compare features rather than models.

The first seven chapters of this book defined GitOps without naming a tool, on purpose: the OpenGitOps principles "do not mention Kubernetes, pull requests, Argo CD or Flux" ([[01 - What GitOps Is]]). This chapter does the opposite. It places the tools that implement those principles, briefly and from each tool's own repository and documentation, so that the rest of the book can concentrate on Argo CD while you know what you are choosing it over. It is a map, not a review. Versions are given only where they were read from the tool's own release.

## Layers, not competitors

Most "Argo CD versus X" arguments compare things that live in different layers. A GitOps platform has four:

```mermaid
flowchart TB
    UI["User interface and platform<br/>dashboards, portals, hosted offerings"]
    PR["Promotion<br/>moves artifacts and versions between environments by writing desired state"]
    AG["Reconciliation agent<br/>pulls desired state, compares, applies, reports drift"]
    K["Kubernetes clusters (and, for some tools, other platforms)"]
    UI --> AG
    PR -->|"commits or edits desired state"| AG
    AG -->|"applies"| K
```

| Layer | Job | Examples in this chapter |
|---|---|---|
| Reconciliation agent | The loop of [[02 - Desired State and Reconciliation Loops]]: fetch, render, compare, apply, report | Argo CD, Flux, Fleet, PipeCD |
| Promotion | Decide what the next environment's desired state should be, and write it ([[06 - Environments and Promotion Models]]) | Argo CD Image Updater, Flux's image automation controllers, Kargo |
| User interface and platform | Show and operate the agents | Argo CD's built-in UI; the "Flux UIs" listed by the Flux project; Rancher, which embeds Fleet |
| Distribution | Package, install and support an agent | OpenShift GitOps, an operator that installs Argo CD on OpenShift |

Two tools in the same layer are real alternatives. Two tools in different layers usually combine.

## Argo CD

Argo CD is the subject of this book, so here it is described only as much as a comparison needs. Its docs describe it as "a declarative, GitOps continuous delivery tool for Kubernetes" (`docs/index.md` at v3.6.3). It is part of the Argo project, which the CNCF lists as Graduated since 6 December 2022 ([CNCF, Argo](https://www.cncf.io/projects/argo/), read 2026-11-30).

The properties that matter when comparing:

- **One central control plane with its own API.** An API server, a repo server that renders manifests, and an application controller that reconciles ([[01 - Argo CD Architecture Overview]]). The usual shape is hub-and-spoke: one instance reaching out to many clusters, though an instance per cluster is also common ([[03 - Hub-and-Spoke vs Instance per Cluster]]).
- **The `Application` is the unit.** One resource names a source and a destination. ApplicationSets generate many Applications from one template ([[01 - ApplicationSet Controller Architecture]]).
- **Its own RBAC and tenancy model.** Users, SSO, a Casbin-based policy language and AppProjects decide who may deploy what where, on top of the controller's own Kubernetes permissions ([[02 - The RBAC Model and Policy Language]]). Running syncs as a per-project service account exists but is Beta ([[06 - Sync Impersonation and Multi-Tenant Designs]]).
- **A built-in web UI** that shows the live resource tree, diffs and health.
- **Watch-driven drift detection, opt-in self-heal.** Live changes are seen within seconds through the cluster cache; automated sync and self-heal are switched on per Application ([[07 - Drift and Self-Healing]]).
- **Manifest generation inside Argo CD.** Plain YAML, Kustomize, Helm, Jsonnet, OCI artifacts and plugins are rendered by the repo server ([[01 - Application Sources and Tool Detection]]).

The Argo family adds the other layers: Argo Rollouts for progressive delivery, Argo CD Image Updater for promotion of image versions, and the Argo CD Agent (pre-1.0 at v0.11.0) for a pull-based spoke model ([[07 - The Argo CD Agent]]).

## Flux

Flux is the other graduated CNCF GitOps project: the CNCF lists it as accepted in July 2019 and Graduated since 30 November 2022 ([CNCF, Flux](https://www.cncf.io/projects/flux/), read 2026-11-30). This book covers Flux in depth in a later part, pinned at v2.10.1 (released 2026-11-20). What follows is only enough to position it.

The Flux README at v2.10.1 describes it as "a tool for keeping Kubernetes clusters in sync with sources of configuration (like Git repositories and OCI artifacts), and automating updates to configuration when there is new code to deploy". It is "constructed with the GitOps Toolkit, a set of composable APIs and specialized tools for building Continuous Delivery on top of Kubernetes".

| Aspect | Flux v2.10.1, from its own docs | Argo CD v3.6.3, for contrast |
|---|---|---|
| Architecture | A set of controllers, each with its own custom resources: source controllers (`GitRepository`, `OCIRepository`, `HelmRepository`, `HelmChart`, `Bucket` and others), the Kustomize controller (`Kustomization`), the Helm controller (`HelmRelease`), the notification controller and the image automation controllers | Three main components behind one API server, with the `Application` as the central resource |
| Unit of deployment | A `Kustomization` (a Flux resource, not the Kustomize file of the same name) or a `HelmRelease`, pointing at a source | An `Application` |
| Where it usually runs | The Flux site says it "can use one Kubernetes cluster to manage apps in either the same or other clusters"; a `Kustomization` reaches a remote cluster through `.spec.kubeConfig` | Commonly hub-and-spoke |
| Tenancy | "Flux uses true Kubernetes RBAC via impersonation": a `Kustomization` can name a `serviceAccountName` to impersonate while it applies | Argo CD's own RBAC and AppProjects; impersonation is Beta |
| Drift | The Kustomize controller re-applies on every `.spec.interval`: "every ten minutes, the Kustomization runs a server-side apply dry-run to detect and correct drift inside the cluster" in the docs' example. The Helm controller's drift detection is optional (`.spec.driftDetection.mode` `warn` or `enabled`) | Detected through watches within seconds; corrected only with `selfHeal` |
| Secrets | The Kustomize controller can decrypt secrets during apply; "The only supported encryption provider is SOPS" | No built-in decryption; the docs "strongly recommend" populating secrets on the destination cluster (`docs/operator-manual/secret-management.md`) |
| Image updates | Built-in image automation controllers write new tags to Git | A separate project, Argo CD Image Updater |
| User interface | No built-in web UI in the components list; the Flux site points to "the Flux UIs" in its ecosystem and to vendor dashboards | Built-in web UI |

Two ideas from Flux's documentation are useful even for Argo CD users. First, the split of "where desired state comes from" (sources) from "what to do with it" (Kustomizations, HelmReleases) as separate resources. Second, what Flux calls *Gitless GitOps*: the controllers read desired state only from OCI registries, while "From a user perspective, Git remains the primary interface for managing the desired state" (Flux docs, Core Concepts, read 2026-11-30). Argo CD can deploy from OCI artifacts too ([[05 - OCI Sources]]).

> [!info] Why Flux is not compared further here
> Comparing Flux's drift, health, multi-tenancy and scaling behaviour properly needs the same source-level treatment this book gives Argo CD. That comparison belongs in the Flux part, after both tools have been read at their pinned tags. Treat the table above as a map of where they differ, not as a verdict.

## Rancher Fleet

Fleet is Rancher's GitOps engine. Its README at v0.17.0 (released 2026-11-20) says: "Fleet is GitOps and HelmOps at scale. Fleet is designed to manage multiple clusters." It renders every source into Helm: "Regardless of the source all resources are dynamically turned into Helm charts and Helm is used as the engine to deploy everything in the cluster." The Fleet docs note that "Continuous Delivery in Rancher is powered by Fleet" (Fleet docs, Generating Diffs, read 2026-11-30).

Its architecture is a pull model in two stages: "The Fleet controller will pull from git and the cluster agents will pull from the Fleet controller." Agents connect outward, and "The fleet manager does not initiate connections to downstream clusters", so managed clusters can sit behind NAT (Fleet docs, Architecture, read 2026-11-30). That is the same network shape the Argo CD Agent provides for Argo CD ([[03 - Push vs Pull Delivery]]). Drift correction is opt-in per `GitRepo` (`correctDrift.enabled`, shown as `false` in the reference) and works by performing "a helm rollback" (Fleet docs, `GitRepo` resource reference, read 2026-11-30).

Fleet's natural home is a Rancher-managed estate with many clusters, where its cluster registration and grouping come with the platform.

## PipeCD

PipeCD describes itself as "A GitOps style continuous delivery platform that provides consistent deployment and operations experience for any applications" (README at v0.58.0, released 2026-08-23). It is a CNCF Sandbox project, accepted on 17 May 2023 ([CNCF, PipeCD](https://www.cncf.io/projects/pipecd/), read 2026-11-30).

It differs from the Kubernetes-only agents in scope and shape. Its README lists the "Same deployment interface to deploy applications of any platform, including Kubernetes, Terraform, GCP Cloud Run, AWS Lambda, AWS ECS", and says "No CRD or applications' manifest changes are required; Only need a pipeline definition along with your application manifests". Its concepts page splits it into a control plane, "A centralized component managing deployment data" with the web UI, and `piped`, "a single binary component you run as an agent in your cluster, your local network to handle the deployment tasks" (`docs/content/en/docs-v0.58.x/concepts/_index.md` at v0.58.0).

Its drift handling is report-first. Configuration drift detection "periodically compares running resources/configurations with the definitions in Git" and notifies; it is enabled for all applications, and redeploying automatically on `OUT_OF_SYNC` is a separate trigger setting (`docs/content/en/docs-v0.58.x/user-guide/managing-application/configuration-drift-detection.md` at v0.58.0). In the terms of [[07 - Drift and Self-Healing]], its default policy is report, with revert available.

## Promotion tools on top of an agent

Promotion tools write desired state; they need an agent to apply it.

- **Argo CD Image Updater** (v1.5.1, `argoproj-labs`) watches registries and updates image versions for Argo CD Applications, writing back to Git or to the Application. It is covered in Module 06 ([[01 - Image Updater Architecture]]).
- **Flux's image automation controllers** (`ImageRepository`, `ImagePolicy`, `ImageUpdateAutomation`) do the same job inside Flux, writing to Git.
- **Kargo**, from Akuity, is not an Argo project. This book cites v1.11.12, whose README says it "builds upon GitOps principles to manage and automate the promotion of software artifacts through the many stages of their lifecycle". It packages new artifact versions into *freight* that moves through *stages*, while Argo CD remains the agent that deploys each stage's desired state ([[06 - Environments and Promotion Models]], [[04 - Promotion Pipelines]]).

Kargo does not replace Argo CD, and Image Updater does not replace a promotion process. Both answer "what should the next environment run?"; the agent answers "make it so, and keep it so".

## Example

The same deployment, Asha's `guestbook` from `git.example.com/shop/deploy.git` path `guestbook/overlays/staging`, expressed for the two graduated agents. The point is the shape of each model, not the details.

Argo CD: one resource that names source, destination and policy.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook-staging
  namespace: argocd
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: guestbook/overlays/staging
  destination:
    name: staging
    namespace: guestbook
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

Flux: a source resource and a separate reconciliation resource that consumes it, running in the cluster it deploys to.

```yaml
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: shop-deploy
  namespace: flux-system
spec:
  interval: 5m
  url: https://git.example.com/shop/deploy.git
  ref:
    branch: main
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: guestbook
  namespace: flux-system
spec:
  interval: 10m
  sourceRef:
    kind: GitRepository
    name: shop-deploy
  path: ./guestbook/overlays/staging
  targetNamespace: guestbook
  prune: true
```

What the shapes tell you:

| Question | Argo CD | Flux |
|---|---|---|
| Where is the target cluster named? | In the Application (`destination.name: staging`), resolved by the central instance | Implicitly the cluster Flux runs in, unless `.spec.kubeConfig` points elsewhere |
| How often is Git checked? | 120 to 300 seconds apart with defaults, or on webhook ([[12 - Reconciliation Timing and Webhooks]]) | The `GitRepository` `interval` (5 minutes here), or on a webhook through the notification controller's `Receiver` |
| When is drift corrected? | Seconds after a live change, because `selfHeal: true` | At the next `Kustomization` `interval` (10 minutes here) |
| Who may create this? | Anyone with Argo CD RBAC rights to create Applications in project `shop` | Anyone with Kubernetes RBAC rights to create these resources in `flux-system` |

> [!info] Built from `docs/user-guide/application-specification.md` and `docs/user-guide/auto_sync.md` in argo-cd v3.6.3 (the Application was validated against the v3.6.3 CRD), and from the `GitRepository` and `Kustomization` example in kustomize-controller v1.10.2 `docs/spec/v1/kustomizations.md`, the version that Flux v2.10.1 ships (`manifests/bases/kustomize-controller/kustomization.yaml` in flux2 v2.10.1). The Flux resources follow that documented example; this book's checker validates only Argo resources, so they were not schema-checked.

## Under the hood

Every agent in this chapter runs the same loop. They differ in *where* each step runs and *what* triggers it. For Argo CD the steps are in the source at v3.6.3; for the others, in their documentation at the versions above.

| Step | Argo CD v3.6.3 | Flux v2.10.1 | Fleet v0.17.0 | PipeCD v0.58.0 |
|---|---|---|---|---|
| Fetch desired state | Repo server resolves the revision and clones (`reposerver/repository/repository.go`, `GenerateManifest`) | Source controllers produce an artifact from Git, OCI, Helm or a bucket | Fleet controller pulls from Git into bundles | `piped` |
| Render | Repo server (Kustomize, Helm, Jsonnet, plugins) | Kustomize controller or Helm controller | Everything becomes a Helm chart | `piped`, per platform |
| Compare | Application controller, `CompareAppState` in `controller/state.go`, on watch events and periodically | Server-side apply dry run at each interval | Per bundle deployment | Periodic drift detection |
| Apply | Application controller's operation loop, gitops-engine sync (`controller/sync.go`, `SyncAppState`) | Server-side apply by the Kustomize controller; Helm actions by the Helm controller | Agent in each cluster, through Helm | `piped` |
| Who connects to the cluster | Central controller connects out to each cluster API (hub-and-spoke) | Controllers inside the target cluster, or through `kubeConfig` | Agent connects out to the Fleet controller | `piped` runs next to the target |

Argo CD's path is traced in full in [[02 - The Application Resource End to End]].

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Resources flip between two states forever, and both tools report repairs | Two agents (Argo CD and Flux, or two Argo CD instances) manage the same objects | Give every object exactly one agent. Argo CD's `SharedResourceWarning` only detects other Argo CD Applications ([[04 - Resource Tracking]]) |
| Team expected drift to be reverted, but it persisted | Drift correction is opt-in in the chosen tool: `selfHeal` in Argo CD, `driftDetection.mode` in Flux's Helm controller, `correctDrift` in Fleet, an auto-trigger in PipeCD | Read each tool's drift policy and set it deliberately ([[07 - Drift and Self-Healing]]) |
| Drift is reverted "late" after migrating from Argo CD to Flux | Flux's Kustomize controller corrects drift at its interval, not on watch events | Shorten the interval where it matters, or accept the window |
| A promotion tool was adopted "instead of" the agent, and nothing deploys | Promotion writes desired state; it does not apply it | Run an agent underneath (Argo CD for Kargo and Image Updater) |
| A platform distribution behaves differently from the upstream docs | The distribution ships its own Argo CD version and defaults | Check which Argo CD version the distribution ships, and read the docs at that version |
| The tool chosen for "the UI" turns out to have none | Flux ships controllers and a CLI; UIs are separate projects | Choose the UI as a separate decision, or choose a tool with a built-in one |

## Debugging

These checks answer "which tool is managing this object, and how?" without running anything against the tools themselves.

- **Who writes this field?** `kubectl get deployment guestbook -n guestbook -o yaml --show-managed-fields` lists every field manager that has set fields on the object, with the operation and time ([Server-Side Apply](https://kubernetes.io/docs/reference/using-api/server-side-apply/), read 2026-11-30). Two GitOps agents in that list are a warning sign. Argo CD's server-side apply and server-side diff use the manager name `argocd-controller` ([[02 - How Diffing Works]]).
- **Is it an Argo CD resource?** With the default annotation tracking, Argo CD marks the objects it manages with `argocd.argoproj.io/tracking-id` ([[04 - Resource Tracking]]).
- **Is Argo CD seeing a second writer?** A steadily rising `argocd_app_sync_total` for one Application with no new commits, or an Application that flips to `OutOfSync` seconds after every sync, is the signature of another agent or controller fighting it ([[07 - Automated Sync, Self-Heal and Prune]]).
- **Which version does the documentation describe?** For every tool in this chapter, read the docs at the release you run: the tag of the repository (Argo CD, Flux controllers, PipeCD's versioned docs directories) rather than the website's current page.

## When to use which

| Situation | Leaning | Why |
|---|---|---|
| Many teams sharing a central platform, who want a UI, SSO and per-team projects | Argo CD | Built-in UI, its own RBAC and AppProjects, ApplicationSets for fleets |
| Each cluster should be self-contained, with access control only through Kubernetes RBAC | Flux | Controllers in each cluster; tenancy by impersonation; no central API to secure |
| An estate already managed with Rancher, with many registered clusters | Fleet | Comes with the platform; agents connect outward |
| Deployments span Kubernetes and non-Kubernetes targets (serverless, ECS, Terraform) under one pipeline model | PipeCD | One deployment interface across platforms |
| Multi-stage promotion with approvals and artifacts that move together | A promotion tool such as Kargo, on top of Argo CD | Promotion is a separate layer ([[06 - Environments and Promotion Models]]) |
| Only image versions need to move automatically | Argo CD Image Updater, or Flux's image automation | The lightest promotion layer for each agent |
| Learning GitOps deeply from source | Any one agent, read at its pinned tag | The principles are the same; this book uses Argo CD and later Flux |

## Sources

- OpenGitOps, GitOps Principles v1.0.0: https://github.com/open-gitops/documents/blob/v1.0.0/PRINCIPLES.md (read 2026-11-30)
- `argo-cd` `docs/index.md`, `docs/user-guide/application-specification.md`, `docs/user-guide/auto_sync.md`, `docs/operator-manual/secret-management.md`, `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `reposerver/repository/repository.go` (`GenerateManifest`), `controller/state.go` (`CompareAppState`), `controller/sync.go` (`SyncAppState`) at v3.6.3
- CNCF project pages for Argo, Flux and PipeCD (maturity levels and dates): https://www.cncf.io/projects/argo/, https://www.cncf.io/projects/flux/, https://www.cncf.io/projects/pipecd/ (read 2026-11-30)
- Flux v2.10.1: https://github.com/fluxcd/flux2/releases/tag/v2.10.1 (read 2026-11-30); `README.md` and `manifests/bases/kustomize-controller/kustomization.yaml` at v2.10.1
- Flux kustomize-controller v1.10.2, `docs/spec/v1/kustomizations.md` (Interval, Service Account reference, KubeConfig, Decryption): https://github.com/fluxcd/kustomize-controller/blob/v1.10.2/docs/spec/v1/kustomizations.md (read 2026-11-30)
- Flux helm-controller v1.7.2, `docs/spec/v2/helmreleases.md` (Drift detection): https://github.com/fluxcd/helm-controller/blob/v1.7.2/docs/spec/v2/helmreleases.md (read 2026-11-30)
- Flux documentation, Flux overview and Core Concepts (fluxcd/website `content/en/flux/_index.md` and `content/en/flux/concepts.md`, `main`): https://fluxcd.io/flux/ and https://fluxcd.io/flux/concepts/ (read 2026-11-30)
- Rancher Fleet v0.17.0, `README.md`: https://github.com/rancher/fleet/blob/v0.17.0/README.md (read 2026-11-30)
- Fleet documentation, Architecture, `GitRepo` resource reference and Generating Diffs (rancher/fleet-docs `docs/architecture.md`, `docs/ref-gitrepo.md`, `docs/bundle-diffs.md`, `main`): https://fleet.rancher.io/ (read 2026-11-30)
- PipeCD v0.58.0, `README.md`, `docs/content/en/docs-v0.58.x/concepts/_index.md` and `docs/content/en/docs-v0.58.x/user-guide/managing-application/configuration-drift-detection.md`: https://github.com/pipe-cd/pipecd/tree/v0.58.0 (read 2026-11-30)
- Kargo v1.11.12, `README.md`: https://github.com/akuity/kargo/blob/v1.11.12/README.md (read 2026-11-30)
- OpenShift GitOps Operator, `README.md`: https://github.com/redhat-developer/gitops-operator (`master`, read 2026-11-30)
- Kubernetes documentation, Server-Side Apply: https://kubernetes.io/docs/reference/using-api/server-side-apply/ (read 2026-11-30)

## Key takeaways

- A GitOps platform has layers: reconciliation agent, promotion, user interface, distribution. Tools in the same layer compete; tools in different layers combine.
- Argo CD is a central control plane with its own API, RBAC, UI and the `Application` as its unit, with watch-driven drift detection and opt-in self-heal.
- Flux is a set of controllers and custom resources, usually inside each cluster, with tenancy through Kubernetes impersonation, drift correction at each interval, built-in SOPS decryption and image automation, and no built-in web UI.
- Fleet renders everything into Helm and uses a two-stage pull with outbound agents, aimed at large Rancher estates. PipeCD spans Kubernetes and other platforms with a control plane and `piped` agents, and reports drift by default.
- Promotion tools such as Kargo and the image updaters write desired state and need an agent underneath.
- Never let two agents manage the same object.

## Common misconceptions

- **"Argo CD and Flux are interchangeable."** They implement the same principles with different models: central control plane with its own RBAC versus in-cluster controllers with Kubernetes RBAC.
- **"Every GitOps tool reverts drift by default."** Argo CD, Fleet and PipeCD all need it switched on; Flux's Kustomize controller corrects at each interval, while its Helm controller needs drift detection enabled.
- **"Kargo replaces Argo CD."** Kargo decides what each stage should run; Argo CD deploys it.
- **"GitOps tools only differ in features."** They differ in where the loop runs, who connects to whom, and which RBAC model guards them, which matters more than any feature list.
- **"A tool's website describes the version I run."** Read the docs at your release tag.

## Self-check questions

1. Name the four layers of a GitOps platform and put Argo CD, Flux, Kargo and OpenShift GitOps in them.
2. Asha edits a Deployment by hand. How soon is the edit reverted under Argo CD with `selfHeal: true`, and under a Flux `Kustomization` with `interval: 10m`? Explain the difference.
3. How does each of Argo CD and Flux decide whether a team may deploy to a namespace?
4. Why can Fleet manage clusters behind NAT, and which Argo CD component gives Argo CD the same property?
5. What is PipeCD's default response to drift, in the terms of the previous chapter?
6. A team runs Flux for cluster add-ons and Argo CD for applications on the same cluster. What rule keeps this safe, and how would you check it?

> [!success]- Answers
> 1. Reconciliation agent: Argo CD, Flux. Promotion: Kargo (also Argo CD Image Updater, Flux image automation). User interface: Argo CD's built-in UI is part of Argo CD; Flux relies on separate UIs. Distribution: OpenShift GitOps, which installs Argo CD on OpenShift.
> 2. Argo CD sees the change through its cluster watch within seconds and self-heals immediately for the first repair. Flux's Kustomize controller runs its server-side apply dry run and corrects drift at each interval, so the edit can survive up to about ten minutes. Argo CD is watch-driven for drift; Flux's Kustomize controller is interval-driven.
> 3. Argo CD: its own RBAC policy and the AppProject's allowed sources and destinations, enforced by Argo CD itself (sync impersonation is Beta). Flux: Kubernetes RBAC, by having the `Kustomization` impersonate a service account whose permissions decide what the apply may change.
> 4. Fleet's agents connect outward to the Fleet controller, and the manager does not initiate connections to downstream clusters. The Argo CD Agent (pre-1.0) gives Argo CD a similar pull-based spoke model.
> 5. Report: its drift detection periodically compares and notifies, and automatic redeployment on `OUT_OF_SYNC` is a separate trigger setting (revert available, not default).
> 6. Every object has exactly one agent: split by namespace or by object set, and never point both at the same paths. Check with `--show-managed-fields` that only one agent's manager appears, and watch for Applications that go `OutOfSync` right after each sync.

## Exercises

1. Draw the four-layer diagram for your organisation (or one you know). Put every deployment-related tool in a layer and mark the places where two tools compete in the same layer.
2. Read the "Interval" and "Ignore Rules" sections of kustomize-controller v1.10.2 `docs/spec/v1/kustomizations.md`. Write down how Flux would handle the HPA-versus-`replicas` fight from [[07 - Drift and Self-Healing]], and compare with Argo CD's `ignoreDifferences` plus `RespectIgnoreDifferences=true`.
3. Read the Fleet architecture page and the Argo CD Agent chapter. Compare which credentials each spoke holds and what an attacker who compromises one spoke can reach.
4. Write a one-page decision record for Ravi's board: requirements, the two strongest candidates, and the deciding factors. Use only facts you can cite from each tool's own docs at a release tag.

## What changed in your mental model?

Before: GitOps tools are competing products with feature lists, and the choice is about features. After: the tools share one loop and differ in where it runs, who connects to whom, which RBAC model guards it, and how they respond to drift. A platform is assembled from layers (agent, promotion, interface, distribution), and most "versus" questions dissolve once each tool is placed in its layer. The one hard rule across all of them is a single agent per object.

## Can you explain this to a teammate?

A teammate says: "We should replace Argo CD with Kargo, it is the newer tool." In two minutes, explain the layers, what Kargo does and does not do, and what would stop working if Argo CD were removed.

## Red-team this design

> To "get the best of both", the platform team installs Flux in every cluster for infrastructure and Argo CD centrally for applications. Both point at the same repository root, `git.example.com/platform/deploy.git` path `/`, "so nothing is missed". Self-heal is on in Argo CD; Flux's interval is 1 minute. The team picks Flux for its "great UI". Kargo is installed as a replacement for the Argo CD automated sync, which is turned off.

What can go wrong?

> [!success]- Discussion
> - **Both agents on the same paths:** every object is managed twice. Any difference in rendering (Kustomize versions, Helm values, labels each tool adds) makes them overwrite each other, every minute from Flux and within seconds from Argo CD. Split the repository paths so each object has one agent.
> - **No ownership signal across tools:** Argo CD's shared-resource warning only sees other Argo CD Applications, so it will not flag Flux. Check field managers and sync counts.
> - **"Great UI":** Flux has no built-in web UI; the UI is a separate choice to make and operate.
> - **Kargo replacing automated sync:** Kargo promotes by writing desired state and relies on Argo CD to deploy; with sync turned off and no other mechanism, promotions may never reach the clusters. Keep Argo CD as the agent and let Kargo drive what it deploys.
> - **Better design:** one agent per object set (for example Flux for cluster add-ons in their own paths, Argo CD for applications in theirs), a UI chosen deliberately, and a promotion layer on top of the agent rather than instead of it.

## Common interview and system-design question

*"Argo CD or Flux, and why?"* A strong answer refuses a feature-list comparison and starts from the models: Argo CD is a central control plane with its own API, UI, RBAC and AppProjects, usually hub-and-spoke; Flux is a set of in-cluster controllers whose tenancy is Kubernetes RBAC through impersonation. It compares drift handling (watch-driven with opt-in self-heal versus correction at each interval), secrets (Flux's built-in SOPS decryption versus Argo CD's recommendation to resolve secrets on the destination cluster) and the promotion story (Image Updater or Kargo on Argo CD, image automation in Flux). It then ties the choice to the organisation: a central platform team serving many tenants who want a UI favours Argo CD; self-contained clusters managed purely through Kubernetes RBAC favour Flux. Strong candidates add that the two can coexist only with strictly separate object sets, and that both are CNCF Graduated projects.

## What to build next

Write the decision record from exercise 4 for your own environment. Then start the Argo CD part with [[02 Argo CD/_landing]], which opens the control plane this chapter described from the outside.

**Next:** [[02 Argo CD/_landing]]
