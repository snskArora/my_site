#argocd #patterns #multi-cluster #scaling

# Fleet management across many clusters

> [!abstract] What you will learn
> - How to run Argo CD for a fleet of dozens to thousands of clusters as one system: a cluster inventory, a label contract, add-ons delivered by label, ordered releases, capacity, upgrades and decommissioning.
> - How to split a real fleet into segments and give each segment the topology that fits it: a sharded hub, several hubs by blast radius, an instance per cluster, or the Argo CD Agent.
> - The trust boundaries of a fleet, and why writing a cluster Secret, a cluster label or a ring revision is a deployment to production.
> - Three flows end to end: onboarding a cluster, releasing an add-on ring by ring, and retiring a cluster without deleting the wrong things.
> - Where each fleet decision lives, from "which clusters exist" to "which revision ring 2 runs".
> - A complete example: a cluster Secret with no secret in it, and an add-on ApplicationSet that pins one revision per ring.
> - Implementation and security review checklists, and when each fleet shape is the right one.

## The problem

Ravi's company now runs about forty Kubernetes clusters in clouds and data centres, plus 300 small clusters in its stores. [[03 - Hub-and-Spoke vs Instance per Cluster]] helped him pick topologies: two hubs (`argocd-nonprod` for `staging` and team clusters, `argocd-prod` for `prod`, `prod-eu` and `prod-us`), a management Argo CD on `in-cluster` that installs and configures those hubs, and, from [[07 - The Argo CD Agent]], an agent control plane for the stores. Each of those chapters answers "how does one Argo CD reach one cluster". None answers the questions Ravi now gets every week:

- A new cluster was provisioned. How does it get its credentials, its add-ons (cert-manager, ingress, monitoring) and its tenants' namespaces without anyone clicking anything?
- A new ingress controller version must reach all forty clusters. How does it reach `staging` first, then one production region, then the rest, and stop if something breaks?
- The `argocd-prod` controller is running out of memory. Which knob grows with what?
- A cluster is being retired. What must happen, in which order, so that Argo CD neither leaves a stuck Application behind nor deletes add-ons on a cluster that is still serving traffic?
- Argo CD itself needs an upgrade on four control planes and 300 stores. In which order?

Fleet management is the system that answers those questions. It is mostly not new Argo CD features. It is a small set of mechanisms from Module 02 (cluster Secrets, the cluster generator, ApplicationSet deletion policy, sharding, progressive syncs, the agent) combined with a few rules about who may write what. This pattern assembles them and links each mechanism to the chapter that explains it.

## Architecture

```mermaid
flowchart TB
    subgraph Prov["Provisioning"]
        TF["cluster pipeline (Terraform, Crossplane or similar)"]
    end
    subgraph Git["git.example.com"]
        FL["fleet: clusters/*.yaml (cluster Secrets without secrets, labels)"]
        AD["platform-addons: one directory per add-on"]
        HB["platform-bootstrap: hub installs, AppProjects, add-on ApplicationSets with ring revisions"]
        ST["fleet-stores: per-ring roots for store clusters"]
    end
    subgraph Mgmt["in-cluster"]
        M["management Argo CD: installs and configures hubs and the principal"]
    end
    subgraph NP["argocd-nonprod hub"]
        NPC["controller (sharded), ApplicationSet controller, repo server"]
    end
    subgraph PR["argocd-prod hub"]
        PRC["controller (sharded), ApplicationSet controller, repo server"]
    end
    subgraph SP["stores control plane"]
        PRIN["Argo CD UI and API plus agent principal"]
    end
    TF -->|"PR adds clusters/staging-2.yaml"| FL
    HB -->|"pulled by"| M
    M -->|"Argo CD install, root, AppProjects, ApplicationSets"| NPC
    M -->|"same, prod values"| PRC
    M -->|"principal install"| PRIN
    FL -->|"cluster Secrets synced into each hub"| NPC
    FL -->|"cluster Secrets synced into each hub"| PRC
    NPC -->|"watch and apply"| W1["staging, team clusters (ring 0)"]
    PRC -->|"watch and apply"| W2["prod-eu (ring 1)"]
    PRC -->|"watch and apply"| W3["prod, prod-us (ring 2)"]
    S1["300 store clusters: local Argo CD plus autonomous agent"] -->|"outbound mTLS stream"| PRIN
    S1 -.->|"pull own root and add-ons"| ST
    W1 -.->|"add-on manifests rendered from"| AD
```

Four repositories, each with a different writer. `fleet` is the cluster inventory: one file per cluster, each a cluster Secret that carries labels and an identity reference but no secret. `platform-addons` holds what runs on clusters. `platform-bootstrap` holds what runs Argo CD: hub installations, AppProjects, and the add-on ApplicationSets that decide which revision each ring runs. `fleet-stores` holds what the store clusters pull for themselves. The management instance is the only thing that writes Argo CD's own configuration on the hubs; the hubs are the only things that write to workload clusters; store clusters write only to themselves.

### Segment the fleet first

A fleet of forty heterogeneous clusters is not one design problem. Split it into segments that share network, trust and change cadence, and pick a topology per segment. The mechanics of each topology are in [[03 - Hub-and-Spoke vs Instance per Cluster]] and [[07 - The Argo CD Agent]]; this table is only the fleet-level mapping.

| Segment | Typical members | Topology | Why | What it costs |
|---|---|---|---|---|
| Non-production | `staging`, team and test clusters | One hub, sharded | Fleet-wide ApplicationSets and one UI; an outage hurts no customer | Its credentials reach every non-production cluster |
| Production | `prod`, `prod-eu`, `prod-us` | A separate hub | A bad Argo CD upgrade or a stolen hub credential stays out of non-production, and the reverse | Promotion from non-production happens in Git, not inside one ApplicationSet |
| Edge or intermittent | Stores, factories, vehicles | Argo CD Agent, autonomous mode | Outbound-only connections, local reconciliation, no hub credential; the agent docs say the control plane is then "neither be a single point of failure nor of compromise" (`docs/user-guide/autonomous-agent/index.md`) | Argo CD runs in every cluster; pre-1.0 project; central rollouts limited |
| Isolated or regulated | Partner clusters, air-gapped sites | Instance per cluster, often Argo CD Core | Nothing outside can reach or configure the cluster | No shared view; per-instance upgrades |
| Argo CD itself | Hubs, the principal | A management instance | One place that installs and upgrades every control plane | That instance holds a credential to every cluster it installs into |

The rest of this chapter uses Ravi's five segments, but the pattern does not depend on them. What it depends on is the next section.

### The label contract

Every fleet decision Argo CD can make by itself is made from cluster Secret labels. The cluster generator passes each Secret's `name`, `nameNormalized`, `server` and every label as `metadata.labels.<key>` to templates, and its selector supports `matchLabels` and set-based `matchExpressions` (`docs/operator-manual/applicationset/Generators-Cluster.md`; [[02 - List, Cluster and Git Generators]]). Labels are therefore an API between whoever provisions clusters and whoever writes ApplicationSets. Ravi's vocabulary is small and stable:

| Label | Values | Used for |
|---|---|---|
| `fleet.example.com/env` | `staging`, `prod` | Values files per environment, tenant namespace bundles |
| `fleet.example.com/tier` | `workload`, `platform` | Whether tenant workloads run there |
| `fleet.example.com/region` | `eu`, `us` | Region-specific add-on settings |
| `fleet.example.com/ring` | `0`, `1`, `2` | Release order for add-ons |
| `fleet.example.com/addons` | `standard`, `minimal` | Which add-on bundle a cluster gets |

Three rules keep the contract safe. A label value is never free text, because templates turn it into paths and names. Removing or changing a label is a deployment, because generators stop or start producing Applications for that cluster at once. And `argocd.argoproj.io/auto-label-cluster-info: "true"` is not a substitute for a provisioning label: the controller sets the `argocd.argoproj.io/kubernetes-version` label only for clusters it already holds a cache for (`updateClusterLabels` in `controller/clusterinfoupdater.go` receives information only from `liveStateCache.GetClustersInfo`, which lists cached clusters), and it caches a cluster only once some Application targets it. A brand-new cluster with no Applications never gets the version label, so an add-on selected only by Kubernetes version never arrives on it.

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Ravi and the platform team | Own `fleet`, `platform-bootstrap`, `platform-addons`, the management instance | Everything in the fleet, through review | Unreviewed changes to production |
| Cluster pipeline | Creates clusters and opens the inventory pull request | Proposing a new cluster and its labels | Merging its own pull request; holding hub credentials |
| Management Argo CD | Installs and configures hubs and the principal | Argo CD's own configuration on each control plane | Reconciling tenant or add-on workloads |
| Hubs (`argocd-nonprod`, `argocd-prod`) | Reconcile add-ons and tenant Applications on their segment | Their own segment only | Clusters of another segment |
| Store clusters | Reconcile themselves from `fleet-stores` | Their own state | Anything beyond one store |
| Asha and the product teams | Deploy their services as tenants ([[03 - Platform-Team Multi-Tenancy]]) | Their projects | Cluster Secrets, labels, add-ons, ring revisions |
| Mallory | Anyone who gains write access to one of the repositories, or to one control plane | Nothing | Everything |

The boundaries:

1. **Inventory to hub.** A cluster Secret decides where a hub connects, with which identity, through which proxy and whether TLS is verified ([[01 - Cluster Management and Credentials]]). Its labels decide what every ApplicationSet deploys there. Writing a cluster Secret or a label is therefore an administrator action, whether it happens through `argocd cluster add`, `kubectl` or a merge to `fleet`. The pipeline proposes; a person reviews.
2. **Hub to segment.** Each hub holds credentials only for its segment. `argocd-nonprod` cannot reach `prod` because no Secret for `prod` exists there, which is a stronger guarantee than any AppProject rule inside one instance.
3. **Management instance to control planes.** The management instance writes Argo CD installations, roots, AppProjects and ApplicationSets on every hub. Compromising it compromises the fleet, so it has no tenants, no UI users beyond the platform team, and an AppProject limited to the `argocd` namespace of each control plane ([[03 - Hub-and-Spoke vs Instance per Cluster]]).
4. **Ring revision to production.** Whoever can change the revision that ring 2 runs can change every production cluster in one merge. That value lives in `platform-bootstrap`, under branch protection and required review.
5. **Store to control plane.** Store agents connect out with mTLS (mutual TLS: both sides present certificates) client certificates from a dedicated authority. In autonomous mode the stores own their Application specs, so a compromised principal can trigger syncs but cannot change what a store runs ([[07 - The Argo CD Agent]]).
6. **Generators to Applications.** The cluster generator lists every cluster Secret in the hub, so every ApplicationSet author on a hub can target every cluster of that hub. Fleet ApplicationSets are platform-owned and hard-code their project ([[08 - ApplicationSet Security]]).

## Request and data flow

### Onboarding a cluster

```mermaid
sequenceDiagram
    participant P as "cluster pipeline"
    participant F as "fleet repository"
    participant R as "Ravi"
    participant H as "argocd-nonprod hub"
    participant AS as "ApplicationSet controller"
    participant W as "staging-2"
    P->>W: "create cluster, grant the hub's cloud role access"
    P->>F: "PR: clusters/staging-2.yaml (env=staging, ring=0, addons=standard)"
    R->>F: "review labels and identity, merge"
    F-->>H: "fleet Application syncs the cluster Secret into argocd"
    H-->>AS: "cluster Secret event"
    AS->>H: "create Applications addon-cert-manager-staging-2, addon-ingress-staging-2, ..."
    H->>W: "sync add-ons with the cloud identity"
    AS->>H: "tenant namespace bundles for staging-2"
    Note over R,W: "No one ran argocd cluster add or clicked in the UI"
```

The cluster Secret contains no secret: with cloud identity, `config` names a role and a certificate authority, and `argocd-k8s-auth` obtains short-lived tokens at run time ([[01 - Cluster Management and Credentials]]). That is what makes keeping cluster Secrets in Git acceptable; where a static token is unavoidable, the Secret is produced from a secret store instead ([[05 - Secrets in GitOps]]). The documented behaviour that drives the rest of the flow: with the cluster generator, adding a cluster to Argo CD "will automatically cause Argo CD Application resources (for each application) to be created by the ApplicationSet controller" (`docs/operator-manual/applicationset/Use-Cases.md`).

Ordering between add-ons on a new cluster (CRDs before custom resources, cert-manager before ingress; a CRD, or custom resource definition, teaches Kubernetes a new kind) is not provided by ApplicationSets: each generated Application syncs independently ([[02 - App of Apps and Cluster Bootstrapping]]). Bundle tightly coupled add-ons into one Application with sync waves, or make dependent ones tolerate a missing CRD and retry.

### Releasing an add-on ring by ring

There are two ways to order one change across a fleet. Both are described in [[06 - Environments and Promotion Models]] as promotion models; here is how they look for add-ons.

| | Revision per ring (this chapter's choice) | RollingSync (Beta) |
|---|---|---|
| What changes in Git | The revision pinned for one ring, one pull request per ring | The add-on's source once; every cluster sees it |
| What orders the rollout | People merging ring pull requests, after looking at the previous ring | The ApplicationSet controller, step by step, waiting for `Healthy` ([[07 - Progressive Syncs]]) |
| Self-heal | Kept: every Application keeps automated sync | Lost: RollingSync "will force all generated Applications to have autosync disabled" (`Progressive-Syncs.md`) |
| Gate | Review plus whatever evidence the reviewer checks | Application health only |
| Works across hubs | Yes: each hub's ApplicationSet carries its own rings | No: one ApplicationSet runs in one hub |
| Works for autonomous agents | Yes, if the store roots also pin a ring revision | No: the agent docs list "limited possibilities for advanced multi-cluster rollouts of Applications (for example, progressive syncs)" as an autonomous-mode trade-off |
| Feature maturity | Stable features only | Progressive syncs are **Beta** at v3.6.3 (`docs/operator-manual/feature-maturity.md`) |

```mermaid
sequenceDiagram
    participant R as "Ravi"
    participant B as "platform-bootstrap"
    participant NP as "argocd-nonprod"
    participant PR as "argocd-prod"
    R->>B: "PR: ring 0 revision addons-v1.15.0 (nonprod ApplicationSet)"
    B-->>NP: "ring 0 Applications now target addons-v1.15.0"
    NP->>NP: "sync staging, team clusters, observe health and alerts"
    R->>B: "PR: ring 1 revision addons-v1.15.0 (prod ApplicationSet)"
    B-->>PR: "prod-eu syncs"
    R->>B: "PR: ring 2 revision addons-v1.15.0"
    B-->>PR: "prod, prod-us sync"
    Note over R,PR: "Rollback is a revert of the ring's PR#59; every Application keeps self-heal"
```

The revision is an immutable tag in `platform-addons`, so "ring 1 runs `addons-v1.15.0`" means the same bytes on every cluster in ring 1. The cluster generator's `values` field makes this one ApplicationSet per add-on per hub: each ring is a generator with its own selector and its own `values.revision`, the shape the cluster generator docs show for "a `revision` parameter value ... passed, based on matching labels on the cluster secret" (`Generators-Cluster.md`).

### Retiring a cluster

The order of operations decides what happens to the workloads, because of how the controller deletes an Application whose cluster is gone. In `finalizeApplicationDeletion` (`controller/appcontroller.go`), if `GetDestinationCluster` fails, the controller logs "Unable to get destination cluster", removes the cascade and hook finalizers, logs "Resource entries removed from undefined cluster" and lets the Application go, leaving whatever runs on that cluster untouched ([[11 - Orphaned Resources, Finalizers and Application Deletion]]).

| Goal | Order | Result |
|---|---|---|
| Cluster will be destroyed anyway | Drain tenants, then remove `clusters/<name>.yaml` from `fleet`, then destroy the cluster | Generators drop the cluster, the generated Applications are deleted, the controller finds no destination and removes them without touching the cluster |
| Cluster stays, but leaves Argo CD | Remove `clusters/<name>.yaml` | Same: Applications disappear, workloads keep running unmanaged |
| Cluster stays and must be cleaned | Remove the ring or add-on label first, wait until the Applications have deleted their resources, then remove the Secret | Only works for Applications that carry the resources finalizer; `preserveResourcesOnDeletion: true` keeps the add-ons in place by design |
| Pause a cluster without removing anything | Annotate its cluster Secret `argocd.argoproj.io/skip-reconcile: "true"` | "The controller treats it as unmanaged" (`docs/operator-manual/declarative-setup.md`, "Skipping Cluster Reconciliation"); `isManagedShard` in `controller/sharding/cache.go` returns false on every shard. The annotation is the one used by Skip Application Reconcile, which is **Alpha** |

The skip-reconcile annotation is also the safe first step when moving a cluster between segments, for example from a hub to an agent: freeze it on the old control plane, bring it up on the new one, then remove the old Secret.

## Where decisions live

| Decision | Lives in | Mechanism | Owner |
|---|---|---|---|
| Which segment and topology a cluster belongs to | Architecture decision, then which hub's `fleet` path holds its Secret | One Secret per cluster per control plane | Platform |
| Which clusters exist for a hub | `fleet/clusters/*.yaml` synced into that hub | Cluster Secrets ([[01 - Cluster Management and Credentials]]) | Platform, proposed by the pipeline |
| How the hub authenticates | `config` in the cluster Secret, cloud role bindings | `argocd-k8s-auth`, cloud identity | Platform and cloud team |
| What a cluster runs as add-ons | Cluster labels and add-on ApplicationSets | Cluster generator selectors | Platform |
| Which revision each ring runs | Ring generators' `values.revision` in `platform-bootstrap` | One reviewed pull request per ring | Platform, with branch protection |
| Release order within one hub, when automated | ApplicationSet `strategy` | RollingSync steps (**Beta**) | Platform |
| Which controller replica owns a cluster | Sharding algorithm, optional `shard` key in the cluster Secret | `controller/sharding` ([[04 - Controller Sharding and Dynamic Cluster Distribution]]) | Platform |
| What happens when a cluster leaves | `applicationsSync` policy, `preserveResourcesOnDeletion`, the retirement runbook | ApplicationSet deletion rules ([[06 - Controlling Resource Modification and Deletion]]) | Platform |
| Which Argo CD version each control plane runs | Management instance, per-hub paths in `platform-bootstrap` | Staged upgrades ([[02 - Upgrades and Breaking Changes]]) | Platform |
| What a store cluster runs | `fleet-stores`, the store's own root | Autonomous agent, local reconciliation | Platform |
| What a tenant runs on a cluster | Tenant repositories and projects | [[03 - Platform-Team Multi-Tenancy]] | Tenant |

## Capacity: what grows with what

A fleet grows in three directions at once: more clusters, more Applications per cluster, more objects per cluster. Each stresses a different component, and the fix for one does nothing for the others.

| Grows with | Component under pressure | Lever | Chapter |
|---|---|---|---|
| Objects across all clusters of a hub | Application controller memory (one cache per cluster) | Shard by cluster; pin each very large cluster to its own shard with the `shard` key (`docs/operator-manual/high_availability.md`); trim the cache | [[04 - Controller Sharding and Dynamic Cluster Distribution]], [[06 - The Cluster Cache]] |
| One very large cluster | One controller replica, always (the cluster is the unit of sharding) | Cache exclusions, namespaced cluster Secrets, processor tuning | [[06 - The Cluster Cache]], [[06 - Performance Tuning]] |
| Clusters × add-ons (Applications) | Repo server renders, Git server traffic | Webhooks instead of polling, `manifest-generate-paths`, repo server replicas | [[05 - Manifest Generation at Scale]] |
| Cluster count on a WAN (wide-area network) | Watches and cluster info updates | Regional hubs, the agent, `ARGO_CD_UPDATE_CLUSTER_INFO_TIMEOUT` | [[03 - Hub-and-Spoke vs Instance per Cluster]] |
| Edge clusters | Per-cluster Argo CD footprint, each pulling from Git | The agent docs estimate "an additional 1-2 CPU cores and 2-4GB RAM" per workload cluster (`docs/concepts/argocd-integration.md`); a Git mirror near the sites | [[07 - The Argo CD Agent]] |
| Users and UI traffic | API server | API server replicas | [[06 - Argo CD High Availability]] |

Forty clusters times eight add-ons is 320 Applications before any tenant deploys anything. That number, not the cluster count, is what the repo server and the Git server see.

## Upgrading Argo CD across the fleet

The management instance makes the control planes ordinary Applications, so an Argo CD upgrade is a ring rollout of its own:

1. `argocd-nonprod` first, from its path in `platform-bootstrap`. It has the same add-on ApplicationSets as production, so most regressions show here.
2. The stores' control plane and a few store clusters next. The agent pins its own Argo CD dependency (the v0.11.0 module is built against Argo CD v3.6.1, `go.mod` in `argoproj-labs/argocd-agent`), so read its release notes for the supported Argo CD versions before moving store clusters to a newer Argo CD.
3. `argocd-prod` last, after the release notes' upgrade steps were rehearsed on non-production ([[02 - Upgrades and Breaking Changes]]).

The management instance itself is upgraded by hand or by another, smaller instance; nothing in the fleet depends on it for day-to-day reconciliation, so its upgrade can wait for a quiet window. Disaster recovery follows the same split: a hub is restored from Git and re-attaches to its segment ([[05 - Argo CD Disaster Recovery and Backups]]); a store cluster rebuilds itself from its root.

## Example

The inventory file for a new non-production cluster, merged into `fleet` after review. It is a cluster Secret with no secret material: the hub's pods obtain short-lived EKS (Amazon Elastic Kubernetes Service) tokens with the role named here, and the certificate authority data is public.

```yaml
# not-validated: core Secret; fleet/clusters/staging-2.yaml, synced into argocd-nonprod
apiVersion: v1
kind: Secret
metadata:
  name: cluster-staging-2
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: cluster
    fleet.example.com/env: staging
    fleet.example.com/tier: workload
    fleet.example.com/region: eu
    fleet.example.com/ring: "0"
    fleet.example.com/addons: standard
type: Opaque
stringData:
  name: staging-2
  server: https://ABCD1234.gr7.eu-west-1.eks.amazonaws.com
  config: |
    {
      "awsAuthConfig": {
        "clusterName": "staging-2",
        "roleARN": "arn:aws:iam::111122223333:role/argocd-nonprod-deployer"
      },
      "tlsClientConfig": {
        "insecure": false,
        "caData": "<base64 encoded certificate>"
      }
    }
```

The ingress add-on's ApplicationSet on `argocd-prod`, rendered by the management instance from `platform-bootstrap/hubs/argocd-prod/addons/ingress.yaml`. Each ring is one cluster generator with its own selector and its own pinned revision. Promoting ring 2 is a pull request that changes one line.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: addon-ingress
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - clusters:
        selector:
          matchLabels:
            fleet.example.com/ring: "1"
            fleet.example.com/addons: standard
        values:
          revision: addons-v1.15.0
    - clusters:
        selector:
          matchLabels:
            fleet.example.com/ring: "2"
            fleet.example.com/addons: standard
        values:
          revision: addons-v1.14.2
  syncPolicy:
    applicationsSync: create-delete
    preserveResourcesOnDeletion: true
  template:
    metadata:
      name: 'addon-ingress-{{.nameNormalized}}'
      labels:
        fleet.example.com/addon: ingress
        fleet.example.com/ring: '{{index .metadata.labels "fleet.example.com/ring"}}'
    spec:
      project: platform-addons
      source:
        repoURL: https://git.example.com/platform/platform-addons.git
        targetRevision: '{{.values.revision}}'
        path: ingress
        helm:
          valueFiles:
            - 'values-{{index .metadata.labels "fleet.example.com/env"}}.yaml'
            - 'values-{{index .metadata.labels "fleet.example.com/region"}}.yaml'
      destination:
        server: '{{.server}}'
        namespace: ingress-system
      syncPolicy:
        automated:
          enabled: true
          prune: true
          selfHeal: true
        syncOptions:
          - CreateNamespace=true
```

Points to notice:

- Rings are disjoint because one label has one value, so no cluster is generated twice. `argocd-nonprod` has the same file with a single ring 0 generator.
- Neither selector is empty, so the local cluster is never selected ([[02 - App of Apps and Cluster Bootstrapping]]).
- `applicationsSync: create-delete` lets the ApplicationSet remove a cluster's Application when the cluster leaves; `preserveResourcesOnDeletion: true` stops that deletion from cascading into the cluster, which "prevents the finalizer from being added to the Application" (`docs/operator-manual/applicationset/Application-Deletion.md`). Losing a label never uninstalls ingress from a live production cluster. If the hub's controller-wide `applicationsetcontroller.policy` is set, it wins over this field unless policy override is enabled ([[06 - Controlling Resource Modification and Deletion]]).
- Every Application keeps automated sync and self-heal; nothing here depends on a Beta feature.
- The `fleet.example.com/ring` label copied onto each Application lets `argocd app list -l fleet.example.com/ring=1` show a ring's status, and lets RollingSync select rings later if Ravi adopts it.
- `project: platform-addons` is fixed in the template. That project allows `platform-addons` as the only source and the add-on namespaces on the hub's clusters as destinations.

> [!info] Built from
> `argo-cd` `docs/operator-manual/declarative-setup.md` ("Clusters", "EKS", "Skipping Cluster Reconciliation"), `docs/operator-manual/applicationset/Generators-Cluster.md` (label selectors, `values`, `nameNormalized`), `Controlling-Resource-Modification.md`, `Application-Deletion.md`, `Progressive-Syncs.md`, `Use-Cases.md` (cluster add-ons), and the ApplicationSet CRD schema at v3.6.3 (validated by this book's checker). The cluster Secret is a core Kubernetes Secret, not checked against a CRD. Account number, endpoint, label keys, tag names and repository names are illustrative.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A new cluster gets none of its add-ons | Missing or misspelt label; or the add-on selects only on `argocd.argoproj.io/kubernetes-version`, which is never set for a cluster without Applications | Validate labels against the vocabulary in CI (continuous integration) on the `fleet` repository; select on provisioning labels |
| A label edit removed add-ons from a production cluster | Generator stopped matching, default deletion with the resources finalizer cascaded | `preserveResourcesOnDeletion: true` on add-on ApplicationSets, or a `create-update` policy; review label changes like deployments |
| An add-on change hit every cluster at once | One revision for all clusters, automated sync everywhere | Pin a revision per ring, or RollingSync (**Beta**) within a hub |
| After enabling RollingSync, drift on clusters is no longer corrected | RollingSync disables automated sync, so self-heal stops | Accept it for that ApplicationSet, or use per-ring revisions instead |
| A retired cluster's Applications are gone but its workloads still run | The Secret was removed first, so deletion skipped the cluster | Intended when the cluster is destroyed; if it must be cleaned, remove labels before the Secret |
| Applications stuck deleting for a cluster being torn down | The cluster is unreachable but its Secret still exists, so the controller keeps trying to delete resources | Remove the cluster Secret (deletion then skips the cluster), or pause it with `skip-reconcile` first |
| One hub replica is OOM-killed (killed for exceeding its memory limit) while others idle | A few large clusters hashed onto the same shard | Pin large clusters with the `shard` key; balance by object count, not cluster count |
| Repo server saturated after adding ten clusters | Applications grew by clusters × add-ons | Webhooks, `manifest-generate-paths`, more repo server replicas ([[05 - Manifest Generation at Scale]]) |
| A non-production incident reached production | One hub for both, or production cluster Secrets present in the non-production hub | Separate hubs; each hub's `fleet` path contains only its segment |
| Two hubs fight over the same objects | The same cluster registered in two hubs for the same namespaces, with no `installationID` | One owner per cluster and namespace; distinct `installationID` values where sharing is unavoidable ([[03 - Hub-and-Spoke vs Instance per Cluster]]) |
| Store clusters drift between Argo CD versions | Per-cluster Argo CD upgraded by hand | Store roots pin the Argo CD version per ring, like add-ons |

## Implementation checklist

- [ ] The fleet is split into segments by network, trust and change cadence, and each segment has one topology and one control plane.
- [ ] Every cluster is one file in the `fleet` repository: a cluster Secret with cloud identity and no secret material, or a Secret produced from a secret store when a static credential is unavoidable.
- [ ] Each hub receives only the cluster Secrets of its segment.
- [ ] A written label vocabulary exists; CI rejects unknown keys and values in `fleet`; `CODEOWNERS` (a Git server file that names required reviewers per path) requires platform review for every change.
- [ ] Add-ons are delivered by platform-owned ApplicationSets with the cluster generator, a hard-coded project, non-empty selectors and `missingkey=error`.
- [ ] Add-on ApplicationSets use `preserveResourcesOnDeletion: true` (or a `create-update` policy) so a label or inventory mistake never uninstalls add-ons from a live cluster.
- [ ] Release order is explicit: per-ring revisions as immutable tags, or RollingSync (**Beta**) with its loss of self-heal accepted in writing.
- [ ] Coupled add-ons are bundled into one Application with sync waves; independent ones tolerate a missing CRD and retry.
- [ ] The controller is sharded with large clusters pinned; per-replica object counts are watched ([[04 - Controller Sharding and Dynamic Cluster Distribution]]).
- [ ] Repo server and Git server capacity are sized for clusters × add-ons Applications, with webhooks.
- [ ] The management instance has no tenants, an AppProject limited to the `argocd` namespace of each control plane, and its own upgrade path.
- [ ] Argo CD upgrades roll through control planes in ring order: non-production, stores, production.
- [ ] A retirement runbook states the order (drain, labels, Secret, destroy) and when `skip-reconcile` is used.
- [ ] Fleet dashboards show connection status and cache age per cluster for every control plane ([[03 - Argo CD Metrics and Alerting]]).

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| No one can add or relabel clusters without review | Branch protection and `CODEOWNERS` on `fleet`; Kubernetes RBAC on Secrets in each hub's `argocd` namespace; `clusters, create` and `clusters, update` in `argocd-rbac-cm` | Boundary 1: a cluster Secret or label is a deployment |
| Hubs hold only their segment | List cluster Secrets in each hub; no production server in `argocd-nonprod` | Boundary 2 |
| Cluster credentials are short-lived and least-privilege | Read each Secret's `config`: cloud identity, no `bearerToken`; inspect the role's Kubernetes permissions | A stolen hub Secret dump should not yield fleet-admin tokens ([[01 - Cluster Management and Credentials]]) |
| Ring revisions are protected | Who can merge to `platform-bootstrap`; required reviewers on `hubs/argocd-prod/` | Boundary 4: one merge reaches every production cluster |
| The management instance is isolated | Its users, its AppProjects' destinations, its network exposure | Boundary 3: it can configure every control plane |
| Fleet ApplicationSets cannot be steered by tenants | Project hard-coded in templates; ApplicationSets only in `argocd`; tenants cannot write cluster Secrets | Boundary 6 ([[08 - ApplicationSet Security]]) |
| Store agents use strong identity | Dedicated certificate authority, required client certificates, subject matching, self-registration off, blocklist runbook | Boundary 5 ([[07 - The Argo CD Agent]]) |
| Store credentials are narrow | Repository credentials distributed to stores are read-only and limited to `fleet-stores` | Store clusters are physically exposed |
| Hub API endpoints are not open | Spoke API servers reachable only from the hub's egress or private paths | [[03 - Hub-and-Spoke vs Instance per Cluster]] |

The attacker's view of a hub is in [[03 - Threat Model - Argo CD Control Plane]].

## When to use this pattern

| Situation | Use | Why |
|---|---|---|
| A handful of clusters, one team | One hub, cluster labels, add-on ApplicationSets; skip rings | The pattern's inventory and label contract still pay off; the rest is overhead |
| Tens of clusters, production and non-production | This pattern with two hubs and per-ring revisions | Blast radius split, ordered add-on releases, self-heal kept |
| One hub, many similar clusters, health is enough as a gate | RollingSync (**Beta**) per add-on ApplicationSet | Automated ordering without per-ring pull requests; self-heal lost |
| Hundreds of edge clusters with poor links | Argo CD Agent in autonomous mode, roots pinned per ring in Git | Outbound-only, local reconciliation, no hub credential |
| A central team must define applications for remote clusters it cannot reach | Agent in managed mode | Central definition; a control plane compromise reaches those clusters |
| Clusters that must share nothing with the rest | Instance per cluster, managed from Git | Strongest isolation; no fleet view |
| A placement system (for example Open Cluster Management) already decides where things run | The cluster decision resource generator instead of cluster labels | Placement stays in one system ([[03 - SCM Provider, Pull Request and Other Generators]]) |

## Sources

- `argo-cd` `docs/operator-manual/declarative-setup.md` ("Clusters", "EKS", "Skipping Cluster Reconciliation") at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Cluster.md` (label selectors, local cluster, `argocd.argoproj.io/auto-label-cluster-info`, `values`) at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Use-Cases.md` ("Use case: cluster add-ons") at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Progressive-Syncs.md` and `docs/operator-manual/feature-maturity.md` (AppSet Progressive Syncs: Beta; Skip Application Reconcile: Alpha) at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Controlling-Resource-Modification.md` and `Application-Deletion.md` at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md` (manual `shard` assignment) at v3.6.3
- `argo-cd` `controller/clusterinfoupdater.go` (`updateClusters`, `updateClusterLabels`) and `controller/cache/cache.go` (`GetClustersInfo`) at v3.6.3
- `argo-cd` `controller/appcontroller.go` (`finalizeApplicationDeletion`, undefined destination branch) at v3.6.3
- `argo-cd` `controller/sharding/cache.go` (`isManagedShard`, skip-reconcile annotation) at v3.6.3
- `argo-cd` `applicationset/generators/cluster.go` (`GenerateParams`, `ignoreLocalClusters`) at v3.6.3
- `argoproj-labs/argocd-agent` v0.11.0: `docs/user-guide/autonomous-agent/index.md`, `docs/user-guide/managed-agent/index.md`, `docs/concepts/argocd-integration.md`, `go.mod`

## Key takeaways

- Fleet management is a system around Argo CD: an inventory of clusters in Git, a label contract, platform-owned add-on ApplicationSets, an explicit release order, capacity planning, staged upgrades and a retirement runbook.
- Segment the fleet by network, trust and change cadence, and give each segment one topology. Separate hubs give a blast-radius guarantee no AppProject can.
- Cluster Secrets and their labels are deployments. Keep them in reviewed Git, without secret material where cloud identity allows.
- Order add-on releases with per-ring revisions (stable features, self-heal kept, works across hubs and agents) or RollingSync (**Beta**, health-gated, self-heal off, one hub).
- Make deletion conservative: `preserveResourcesOnDeletion` on add-ons, and a retirement order chosen on purpose, because removing a Secret first makes deletion skip the cluster.
- Capacity grows in three directions: objects per hub (sharding), Applications as clusters × add-ons (repo server and Git), and clusters on a WAN (topology).

## Common misconceptions

- **"Fleet management means one Argo CD that sees everything."** Most large fleets use several control planes; what unifies them is Git and a label contract, not one UI.
- **"Removing a cluster from Argo CD cleans it up."** Removing the Secret first makes deletion skip the cluster entirely; workloads keep running.
- **"Progressive syncs are the way to roll out across a fleet."** They are one way, Beta, within one ApplicationSet on one hub, and they switch off self-heal. Per-ring revisions work everywhere.
- **"The Kubernetes version label is set for every cluster."** Only for clusters the controller caches, which means clusters some Application already targets.
- **"Sharding fixes a slow hub."** It divides clusters among replicas. It does nothing for one very large cluster, for repo server load, or for a poor network.
- **"The management instance is low risk because it runs few Applications."** It holds a credential to every control plane it installs; its blast radius is the fleet.

## Self-check questions

1. Why is merging a label change in the `fleet` repository a deployment, and which setting keeps it from uninstalling add-ons?
2. A new cluster is selected by an add-on ApplicationSet only through `argocd.argoproj.io/kubernetes-version`. Why does it never get the add-on?
3. Compare per-ring revisions with RollingSync on self-heal, cross-hub use and maturity.
4. A cluster is retired by deleting its Secret, then destroying it. What happens to its generated Applications, and why do they not get stuck?
5. The same cluster must be cleaned of add-ons but stay in service. What order works, and what in the example ApplicationSet prevents it?
6. Which component is stressed by adding ten clusters with eight add-ons each, and which by adding one cluster with 200,000 objects?
7. Why does Ravi upgrade `argocd-nonprod` before `argocd-prod`, and where do the stores fit?

> [!success]- Answers
> 1. Cluster labels feed every cluster generator selector, so a changed label immediately starts or stops Applications for that cluster on every ApplicationSet that selects on it. `preserveResourcesOnDeletion: true` (or a `create-update` policy) keeps a lost label from deleting the add-ons' resources on the cluster.
> 2. The controller sets that label in `updateClusterLabels` only for clusters it holds a cache for (`GetClustersInfo` lists cached clusters), and it caches a cluster only once an Application targets it. With no Applications, the label never appears, so the selector never matches.
> 3. Per-ring revisions keep automated sync and self-heal, work across hubs and for autonomous agents, and use only stable features. RollingSync (Beta) disables automated sync on generated Applications, works within one ApplicationSet on one hub, and gates on health only.
> 4. The cluster generator stops producing them and the ApplicationSet deletes them. In `finalizeApplicationDeletion`, `GetDestinationCluster` fails, so the controller removes the cascade and hook finalizers ("Resource entries removed from undefined cluster") and the Applications are deleted without contacting the cluster.
> 5. Remove the add-on or ring label while the Secret still exists, let the Applications delete their resources, then remove the Secret. The example uses `preserveResourcesOnDeletion: true`, so the generated Applications have no resources finalizer and their deletion leaves the add-ons in place; cleaning would need a different setting or a manual step.
> 6. Eighty new Applications stress the repo server and the Git server (renders and fetches). One huge cluster stresses one controller replica's cache, which sharding cannot split; trim the cache instead.
> 7. Non-production runs the same add-on ApplicationSets and catches most regressions without customer impact. The stores' control plane and a few store clusters come next, after checking the agent's supported Argo CD versions; production last.

## Exercises

1. Write the label vocabulary for your own fleet and the CI check that enforces it on the inventory repository. Which labels would you refuse to template into paths?
2. Read `updateClusters` and `updateClusterLabels` in `controller/clusterinfoupdater.go` at v3.6.3 and list every condition under which a cluster's version label is not updated.
3. Design the retirement runbook for a production cluster that serves traffic until the last minute, using the order table in this chapter. Mark which steps are reversible.
4. Convert the example ApplicationSet to RollingSync with one step per ring. List what behaviour changes for drift, for rollbacks and for sync windows ([[07 - Progressive Syncs]]).
5. For a fleet of 3 regions, 2 environments, 40 clusters and 500 edge sites, draw the segments, control planes, repositories and the release order for an add-on and for Argo CD itself.

## What changed in your mental model?

Before: managing many clusters with Argo CD means registering them all with one instance and writing ApplicationSets. After: a fleet is several control planes, each owning one segment, unified by an inventory in Git and a label contract that every ApplicationSet reads. Labels and ring revisions are deployments with review. Release order is designed, not implied. Deletion is made conservative on purpose, and retirement has an order because the controller treats a missing cluster differently from an unreachable one.

## Can you explain this to a teammate?

A teammate wants to enable progressive syncs on every add-on ApplicationSet "so we finally have safe rollouts across the fleet". In two minutes, explain what RollingSync would do to self-heal, why it cannot order a rollout across the two hubs or the stores, that it is Beta, and how per-ring revisions give a comparable order with stable features.

## Red-team this design

> Ravi's colleague proposes a simpler fleet: one Argo CD on `in-cluster` for all forty clusters and the 300 stores. Clusters are added by the provisioning pipeline with `argocd cluster add`, using an admin token the pipeline keeps. Add-on ApplicationSets select `fleet.example.com/addons: standard` and track `main` of `platform-addons` with automated sync and the default deletion settings. Labels are free text set by the pipeline from a ticket field. Retiring a cluster means destroying it first and deleting its Secret "later, when someone has time". The controller runs three replicas with the default sharding.

What can go wrong?

> [!success]- Discussion
> - **One hub for everything:** one compromise or bad upgrade reaches production, non-production and every store; the hub holds 340 cluster credentials and must reach every store's API server over store links. Split by segment and use the agent for stores.
> - **Pipeline with an admin token and `argocd cluster add`:** the pipeline can register any cluster with any labels, unreviewed, and each registration installs a wildcard ClusterRole with a long-lived token on the cluster. Inventory in Git with review, cloud identity.
> - **Every cluster tracks `main` with automated sync:** every merge reaches every cluster at once. Pin revisions per ring, or RollingSync within a hub.
> - **Default deletion settings:** a label typo or a pipeline bug that drops a label deletes add-ons from live production clusters, cascading through the resources finalizer. `preserveResourcesOnDeletion: true` or `create-update`.
> - **Free-text labels:** values flow into paths and names; a typo silently deselects a cluster. A fixed vocabulary checked in CI.
> - **Destroy first, delete Secret later:** until the Secret is deleted, the controller keeps trying to reach a cluster that no longer exists, and any Application deletion waits on it. Remove the Secret as part of retirement, or annotate it `skip-reconcile`.
> - **Default sharding for very uneven clusters:** large production clusters can land on one replica. Pin them.
> - **Fix:** the design in this chapter.

## Common interview and system-design question

*"You manage 50 Kubernetes clusters across regions and environments, plus a few hundred edge sites. How do you keep their platform add-ons consistent and roll out changes safely?"* A strong answer segments the fleet (separate production and non-production hubs, the agent or per-site instances for the edge), keeps the cluster inventory in Git as cluster Secrets with cloud identity and a fixed label vocabulary, delivers add-ons with platform-owned ApplicationSets and the cluster generator, and orders releases with per-ring pinned revisions or health-gated RollingSync (noting it is Beta and disables self-heal). Strong candidates make deletion conservative, explain the retirement order, size the controller by objects per shard and the repo server by clusters × add-ons, stage Argo CD upgrades through the control planes, and name the management instance as a fleet-wide credential holder.

## What to build next

Write your fleet's label vocabulary and one add-on ApplicationSet with per-ring revisions, then read [[05 - Secrets in GitOps]] for producing the cluster Secrets that cannot avoid static credentials. For the security side of running many control planes, read [[03 - Threat Model - Argo CD Control Plane]].

**Next:** [[05 - Secrets in GitOps]]
