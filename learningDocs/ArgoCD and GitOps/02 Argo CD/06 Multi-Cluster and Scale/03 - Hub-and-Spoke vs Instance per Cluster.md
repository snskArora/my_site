#argocd #argocd-core #multi-cluster #scaling #multi-tenancy

# Hub-and-spoke vs instance per cluster

> [!abstract] What you will learn
> - The two basic topologies for running Argo CD against many clusters, and what physically differs between them: who connects to whom, where credentials live, and where reconciliation runs.
> - Which Argo CD components need network access to every managed cluster in a hub, and why it is more than the application controller.
> - How each topology fails: hub outages, unreachable spokes, credential theft, and upgrades.
> - The hybrids used in practice: hubs per environment or region, a management instance that deploys and feeds per-cluster instances, and the Argo CD Agent.
> - What changes when two instances touch the same cluster: `installationID`, tracking, and `managed-by-url`.
> - A decision table you can apply to your own fleet.

## The problem

Ravi's company has grown from one cluster to twelve: `in-cluster` (the management cluster where Argo CD runs today), `staging`, `prod` in three regions, and a handful of team and edge clusters. Every new cluster forces the same question: register it with the existing Argo CD, or install another Argo CD inside it? The first gives one UI, one RBAC model and one place to look. The second keeps every cluster self-contained. Both answers are common, both are supported, and both have failure modes that only show up at scale or during an incident.

This chapter compares them from the code's point of view. The mechanics they build on are in [[01 - Cluster Management and Credentials]] (how a hub reaches a spoke) and [[02 - App of Apps and Cluster Bootstrapping]] (how a cluster gets its Applications). Scaling one hub is in [[04 - Controller Sharding and Dynamic Cluster Distribution]], [[05 - Manifest Generation at Scale]] and [[06 - Argo CD High Availability]]. The fleet-level architecture pattern is in [[04 - Fleet Management Across Many Clusters]].

## The two topologies

```mermaid
flowchart LR
    subgraph HUB["Hub-and-spoke"]
        GH["Git"] -->|"pull"| AH["one Argo CD on the management cluster"]
        AH -->|"watch and apply over the Kubernetes API, with stored credentials"| SH1["staging API server"]
        AH -->|"watch and apply"| SH2["prod API server"]
        AH -->|"watch and apply"| SH3["edge API server"]
    end
    subgraph IPC["Instance per cluster"]
        GI["Git"] -->|"pull"| AI1["Argo CD inside staging"]
        GI -->|"pull"| AI2["Argo CD inside prod"]
        GI -->|"pull"| AI3["Argo CD inside edge"]
        AI1 -->|"in-cluster"| KI1["staging API server"]
        AI2 -->|"in-cluster"| KI2["prod API server"]
        AI3 -->|"in-cluster"| KI3["edge API server"]
    end
```

**Hub-and-spoke.** One Argo CD instance manages every cluster. Each spoke is a cluster Secret on the hub; the hub's application controller opens watches against every spoke API server it has Applications for and keeps a cache of each ([[06 - The Cluster Cache]]). In the vocabulary of [[03 - Push vs Pull Delivery]], the hub pulls from Git but pushes to the spokes.

**Instance per cluster.** Every cluster runs its own Argo CD, which manages only `https://kubernetes.default.svc`, the `in-cluster` destination. No cluster credential leaves the cluster; the controller uses its own ServiceAccount through `rest.InClusterConfig` (`Cluster.rawRestConfig` in `pkg/apis/application/v1alpha1/types.go`).

Both run the same code. The difference is only how many cluster Secrets each instance has, and therefore which network paths, credentials and failure domains exist.

## What actually differs

### Network paths

In a hub, more than the controller talks to spokes. At v3.6.3 these code paths build a REST config from a spoke's cluster Secret:

| Component | Code path | What it does on the spoke |
|---|---|---|
| Application controller | `controller/cache/cache.go`, `controller/sync.go`, `controller/appcontroller.go` | Lists, watches, applies, prunes, runs hooks |
| API server | `server/application/application.go`, `getApplicationClusterConfig` | Live manifests, resource patches and deletes, actions, pod logs (`PodLogs`) |
| API server | `ServerSideDiff` (`RawRestConfig`) | Server-side dry runs for diffs ([[02 - How Diffing Works]]) |
| API server | `server/application/terminal.go` | The web terminal's exec sessions ([[05 - The Web-Based Terminal]]) |
| API server | `util/argo/argo.go`, `ValidateRepo`; `server/cluster/cluster.go`, `Create` | Server version and API discovery when Applications or clusters are created |

So every spoke's API server must be reachable from the hub's controller and API server pods, and, for cloud identity, those pods all need the identity (`docs/operator-manual/declarative-setup.md` lists the controller, the server and the ApplicationSet controller for EKS). Typically that means public API endpoints with IP allow-lists, private links or peering, or a per-cluster proxy (`proxyUrl` in the cluster Secret). The controller's watches are long-lived connections, so a flaky WAN shows up as cache resyncs and slow cluster info; the HA guide suggests raising `ARGO_CD_UPDATE_CLUSTER_INFO_TIMEOUT` when "your cluster network environment ... is causing the update time to take a long time" (`docs/operator-manual/high_availability.md`).

With an instance per cluster, the only outbound paths are to Git, Helm and OCI registries, and to whatever SSO provider the instance uses. Nothing needs to reach the cluster's API from outside.

### Credentials and blast radius

A hub holds a credential for every spoke, and those credentials are usually broad ([[01 - Cluster Management and Credentials]]: `argocd cluster add` installs a wildcard ClusterRole). Anyone who can read Secrets in the hub's Argo CD namespace, or who compromises the controller or API server, gets all of them. A hub is therefore a high-value target, and its threat model is that of the whole fleet ([[03 - Threat Model - Argo CD Control Plane]]). Cloud identity removes static secrets but not the hub's power: the hub's pods can still mint tokens for every cluster.

An instance per cluster holds no credentials to other clusters. Compromising one instance compromises one cluster. The price is that each cluster now runs an internet-facing (or at least SSO-facing) API server and UI of its own, unless you use Argo CD Core, which has no API server or UI at all ([[10 - Installation Flavours]]).

### Failure behaviour

| Event | Hub-and-spoke | Instance per cluster |
|---|---|---|
| Argo CD down (bad upgrade, node loss, Redis loss) | No sync, self-heal or drift detection anywhere; workloads keep running because Kubernetes runs them, not Argo CD | Only that cluster loses reconciliation |
| One spoke unreachable | Its Applications report errors and its connection state turns `Failed`; other spokes continue, but the hub keeps retrying that cluster's watches | Nothing elsewhere notices; that cluster's own instance may keep working if only external connectivity was lost |
| Controller memory pressure | Grows with the total number of resources across all spokes; fixed by sharding ([[04 - Controller Sharding and Dynamic Cluster Distribution]]) | Bounded by one cluster |
| Upgrade of Argo CD | One upgrade, one maintenance window for the fleet, one place where a regression hurts everything | N upgrades; regressions are contained, but versions drift unless automated |
| Disaster recovery | One instance to restore, then it re-attaches to every spoke ([[05 - Argo CD Disaster Recovery and Backups]]) | Each instance restores itself from Git; a lost cluster takes its instance with it |

### Operations and tenancy

A hub gives one UI, one SSO configuration, one RBAC policy, one set of notifications and one metrics endpoint for the whole fleet. Tenancy is enforced by AppProjects and RBAC inside that one instance ([[01 - AppProjects]]), and cross-cluster patterns such as ApplicationSets with the cluster generator and progressive syncs across clusters work naturally, because one controller sees every cluster.

With an instance per cluster, everything above is per cluster: SSO clients, RBAC policies, notification secrets, dashboards, alert rules. You can keep them identical with GitOps (the instances manage themselves from one repository, see [[01 - Declarative Setup and Self-Management]]), but there is no single place to ask "which clusters run version X of the payments service". The docs even mention custom UI styles as a way "to help distinguish between multiple instances of Argo CD running in different environments" (`docs/operator-manual/custom-styles.md`).

## Hybrids used in practice

Pure topologies are rare. Three hybrids cover most real fleets.

### Several hubs, split by blast radius

One hub per environment (non-production and production), per region, or per business unit. Each hub is a normal hub-and-spoke instance, but a broken upgrade or a stolen credential is contained to its slice. Production can get stricter change control, its own SSO groups and its own network zone. The cost is a few control planes instead of one, and promotion across hubs has to happen in Git rather than inside one ApplicationSet ([[06 - Environments and Promotion Models]]).

### A management instance that runs per-cluster instances

A central "management" Argo CD installs and configures an Argo CD instance in each cluster, and hands each instance its root Application. The per-cluster instances do the day-to-day reconciliation locally; the management instance only manages the Argo CD installations and the roots.

```mermaid
sequenceDiagram
    participant G as "Git: platform repository"
    participant M as "management Argo CD (in-cluster)"
    participant SA as "staging API server"
    participant SI as "Argo CD inside staging"
    M->>G: "render spoke-argocd-staging and spoke-root-staging"
    M->>SA: "apply Argo CD installation into namespace argocd"
    M->>SA: "apply root Application (annotated with managed-by-url)"
    SA-->>SI: "root Application appears in the local instance"
    SI->>G: "pull the root's path"
    SI->>SA: "reconcile everything else locally"
```

This keeps a fleet-wide view of "which instance runs what version" and lets you upgrade instances progressively, while day-to-day sync, self-heal and drift detection do not depend on the management cluster. But the management instance still holds a credential to every cluster, used for Argo CD itself, so its compromise still reaches the fleet; it is a smaller attack surface (fewer Applications, fewer users), not a smaller blast radius. Two details from the code and docs make it work cleanly:

- **`argocd.argoproj.io/managed-by-url`.** On the root Application written into a spoke, this annotation makes the management instance's UI open that Application in the spoke's own instance instead of its own (`docs/operator-manual/managed-by-url.md`). The controller exposes it as resource info (`populateApplicationInfo` in `controller/cache/info.go`).
- **One owner per object.** The management instance should own only the Argo CD installation and the root Application; the spoke instance owns everything else. If two instances ever track the same objects, both need distinct `installationID` values, as the next section explains.

### The Argo CD Agent

The Argo CD Agent (argoproj-labs/argocd-agent, v0.11.0, pre-1.0) keeps the central UI and API of a hub but runs an application controller in each workload cluster, with the workload cluster connecting out to a central principal instead of the hub connecting in. It removes the hub's need for spoke credentials and inbound network access. It is a separate project with its own maturity and trade-offs, covered in [[07 - The Argo CD Agent]].

## When two instances touch one cluster

Several instances on one cluster, or a management instance and a spoke instance both writing to the spoke, must not fight over objects. Resource tracking decides which Application owns an object ([[04 - Resource Tracking]]):

- Set a distinct `installationID` in each instance's `argocd-cm`. `docs/user-guide/resource_tracking.md`: "If you are managing one cluster using multiple Argo CD instances, you will need to set `installationID`". With annotation tracking, each instance writes `argocd.argoproj.io/installation-id` and ignores objects stamped by another. The check is one-sided, so every instance needs its own ID, and `label` tracking gives no separation at all.
- Do not let two instances manage the same object at all. The installation ID separates tracking; it does not resolve two instances both applying different desired states to one object.
- With several cluster-scoped installations on one cluster, each controller's ClusterRole lets it see everything; scope the extra instances with the namespace-scoped install, and if needed `application.namespaces`, so they cannot reach each other's namespaces ([[10 - Installation Flavours]], [[05 - Applications in Any Namespace]]).

## Example

Ravi settles on a hybrid: two hubs (`argocd-nonprod` and `argocd-prod`) for application teams, plus a management instance on `in-cluster` that installs and configures both hubs. Here is the part of the management instance that installs an Argo CD on every cluster labelled `argocd-instance: "true"`, and hands each a root Application. Each generated Application installs Argo CD from the platform repository into the target cluster's `argocd` namespace:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: spoke-argocd
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - clusters:
        selector:
          matchLabels:
            argocd-instance: "true"
  template:
    metadata:
      name: 'spoke-argocd-{{.name}}'
    spec:
      project: platform-instances
      source:
        repoURL: https://git.example.com/platform/platform-bootstrap.git
        targetRevision: main
        path: 'instances/{{.name}}/argocd'
      destination:
        server: '{{.server}}'
        namespace: argocd
      syncPolicy:
        automated:
          enabled: true
          prune: false
          selfHeal: true
        syncOptions:
          - ServerSideApply=true
```

The per-instance kustomization in `instances/<name>/argocd` sets a distinct `installationID` in that instance's `argocd-cm`, and the directory `instances/<name>/root` holds the instance's root Application, which a second ApplicationSet of the same shape syncs into the spoke. For `prod-eu` it looks like this; the annotation points the management instance's UI at the spoke:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: root
  namespace: argocd
  annotations:
    argocd.argoproj.io/managed-by-url: https://argocd.prod-eu.example.com
spec:
  project: default
  source:
    repoURL: https://git.example.com/platform/prod-eu-apps.git
    targetRevision: main
    path: apps
  destination:
    server: https://kubernetes.default.svc
    namespace: argocd
  syncPolicy:
    automated:
      enabled: true
      prune: false
      selfHeal: true
```

Inside `prod-eu`, `https://kubernetes.default.svc` is `prod-eu` itself, so the spoke's own instance reconciles the root and everything under it locally. The management instance never syncs the teams' Applications; if it is down, `prod-eu` keeps reconciling, and only Argo CD upgrades and root changes wait. Ravi accepts that the management instance holds credentials to every cluster for the installation step, keeps it on a separate cluster with no team access, and limits its project to the `argocd` namespace on each cluster.

> [!info] Built from
> `argo-cd` `docs/operator-manual/managed-by-url.md`, `docs/user-guide/resource_tracking.md`, `docs/operator-manual/cluster-bootstrapping.md`, `docs/operator-manual/applicationset/Generators-Cluster.md`, and the Application and ApplicationSet CRD schemas at v3.6.3 (validated by this book's checker). Repository names, labels and hostnames are illustrative; the root uses the spoke's `default` project only to keep the example short.

## Under the hood

The topology choice changes which of these code paths run against remote clusters (all `argo-cd` at v3.6.3):

1. **Cluster registry.** `util/db/cluster.go` and `util/settings/cluster_informer.go`: in a hub, one cluster Secret per spoke; in an instance per cluster, usually none, and `getLocalCluster` supplies `in-cluster` ([[01 - Cluster Management and Credentials]]).
2. **Credential to REST config.** `Cluster.rawRestConfig` and `RESTConfig` (`pkg/apis/application/v1alpha1/types.go`): remote spokes use tokens, client certificates or exec plugins with Argo CD's tuned transport; `in-cluster` uses `rest.InClusterConfig`.
3. **Controller cache and sharding.** `controller/cache/cache.go` builds one gitops-engine cluster cache per cluster the replica owns; `controller/sharding` decides which replica owns which cluster ([[06 - The Cluster Cache]], [[04 - Controller Sharding and Dynamic Cluster Distribution]]).
4. **Cluster health.** `controller/clusterinfoupdater.go` refreshes every cluster's connection state every 10 seconds (`ARGO_CD_UPDATE_CLUSTER_INFO_TIMEOUT`), which in a hub is a fleet-wide health signal (`argocd_cluster_connection_status`).
5. **API server live access.** `server/application/application.go` (`getApplicationClusterConfig`, `PodLogs`, `ServerSideDiff`) and `server/application/terminal.go` connect to the destination cluster for each request.
6. **Tracking across instances.** `util/argo/resource_tracking.go` (`SetAppInstance`, `getAppInstanceValue`) writes and checks the installation ID.
7. **UI links across instances.** `controller/cache/info.go` `populateApplicationInfo` passes `managed-by-url` to the UI.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A hub upgrade breaks syncs on every cluster at once | Single instance, single failure domain | Split hubs by blast radius; canary the upgrade on a non-production hub first ([[02 - Upgrades and Breaking Changes]]) |
| Hub works, but live manifests, logs and terminal fail for one spoke | API server pods cannot reach that spoke (only the controller's network path was opened), or lack the cloud identity | Open the path or proxy for `argocd-server` too; give it the same identity |
| One slow spoke makes its cluster info and Applications lag | Long-lived watches over a poor WAN | Raise `ARGO_CD_UPDATE_CLUSTER_INFO_TIMEOUT`, use a regional hub, or move to an instance per cluster for that site |
| Controller OOM-killed as clusters are added | Hub caches every resource of every spoke | Shard the controller; trim the cache with exclusions and namespaced clusters ([[06 - The Cluster Cache]]) |
| A leaked hub Secret dump gives an attacker every cluster | Hub holds broad credentials for all spokes | Least-privilege spoke credentials, cloud identity, several hubs, or the Agent |
| Two instances keep flipping the same resource | Both track it; no or identical `installationID`, or label tracking | Distinct `installationID` per instance with annotation tracking, and one owner per object |
| Instances drift to different Argo CD versions and settings | Per-cluster instances upgraded by hand | Manage instances from a management instance or one repository with ApplicationSets |
| Clicking a child Application in the management UI opens a non-existent app | Child is managed by another instance | `argocd.argoproj.io/managed-by-url` on the child |
| Per-cluster instances each expose a UI that nobody secures equally | N SSO configurations and ingresses | Argo CD Core where no UI is needed; shared SSO configuration managed from Git |

## Debugging

- **What does the hub think of each spoke?** `argocd cluster list` (status and message per cluster), and the controller metrics `argocd_cluster_connection_status`, `argocd_cluster_cache_age_seconds` and `argocd_cluster_api_resource_objects` per `server` label ([[03 - Argo CD Metrics and Alerting]]).
- **Which replica owns which spoke?** `argocd admin cluster shards` and `argocd admin cluster stats` ([[04 - Controller Sharding and Dynamic Cluster Distribution]]).
- **Can the API server reach the spoke?** If the UI's live manifest or logs fail while sync works, test from the `argocd-server` pod's network, not the controller's.
- **Which instance owns an object?** Read `argocd.argoproj.io/tracking-id` and `argocd.argoproj.io/installation-id` on the object, and compare with each instance's `installationID` in `argocd-cm`.
- **Where is an Application managed?** Its `argocd.argoproj.io/managed-by-url` annotation, if set; otherwise the instance whose namespace it lives in.

## When to use which topology

| Situation | Use | Trade-off |
|---|---|---|
| A handful of clusters, one team, good network between them | One hub | Simplest operations; one failure domain and one credential store |
| Many clusters, need fleet-wide ApplicationSets and one UI | Hub, sharded, HA | Scales with sharding; the hub's security becomes the fleet's security |
| Production must not depend on non-production tooling, or regulation separates environments | Several hubs by environment or region | More control planes; promotion through Git |
| Edge or air-gapped sites, unreliable links, or clusters you must not expose | Instance per cluster, often Argo CD Core | Local autonomy; many instances to keep consistent |
| Clusters owned by different organisations or tenants who must not share a control plane | Instance per cluster (or per tenant) | Strong isolation; no shared view |
| Fleet view plus local reconciliation | Management instance deploying per-cluster instances with `managed-by-url` | Upgrades and roots centralised; the management instance still holds fleet-wide credentials |
| Central UI without central credentials or inbound access | The Argo CD Agent | Pre-1.0 project with its own architecture ([[07 - The Argo CD Agent]]) |

## Sources

- `argo-cd` `docs/operator-manual/declarative-setup.md` ("Clusters", "EKS") at v3.6.3
- `argo-cd` `docs/operator-manual/high_availability.md` (controller section, `ARGO_CD_UPDATE_CLUSTER_INFO_TIMEOUT`) at v3.6.3
- `argo-cd` `docs/operator-manual/managed-by-url.md` at v3.6.3
- `argo-cd` `docs/operator-manual/custom-styles.md` at v3.6.3
- `argo-cd` `docs/user-guide/resource_tracking.md` ("Installation ID") at v3.6.3
- `argo-cd` `docs/operator-manual/cluster-bootstrapping.md` and `docs/operator-manual/applicationset/Generators-Cluster.md` at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` (`rawRestConfig`, `RESTConfig`, `RawRestConfig`) at v3.6.3
- `argo-cd` `server/application/application.go` (`getApplicationClusterConfig`, `PodLogs`, `ServerSideDiff`), `server/application/terminal.go`, `server/cluster/cluster.go` (`Create`), `util/argo/argo.go` (`ValidateRepo`) at v3.6.3
- `argo-cd` `controller/cache/cache.go`, `controller/cache/info.go` (`populateApplicationInfo`), `controller/clusterinfoupdater.go`, `controller/sync.go` at v3.6.3
- `argo-cd` `util/argo/resource_tracking.go` (`SetAppInstance`, `getAppInstanceValue`) at v3.6.3
- `argo-cd` `util/db/cluster.go` (`getLocalCluster`) and `util/settings/cluster_informer.go` at v3.6.3
- argoproj-labs/argocd-agent version pin (v0.11.0, pre-1.0) from this book's landing page, Versions table; the Agent itself is described in 07 - The Argo CD Agent

## Key takeaways

- Both topologies run the same code; the difference is how many cluster Secrets an instance holds, and so which network paths, credentials and failure domains exist.
- In a hub, the controller and the API server both connect to every spoke, so both need network access and identity; a hub is a store of fleet-wide credentials.
- A hub outage stops reconciliation everywhere but not the workloads; an instance per cluster contains outages, regressions and compromises to one cluster.
- Hubs give one UI, one RBAC model and cross-cluster ApplicationSets; per-cluster instances multiply SSO, RBAC, notifications and upgrades, which only automation keeps consistent.
- Real fleets use hybrids: hubs split by environment or region, a management instance that runs per-cluster instances, or the Argo CD Agent.
- Two instances touching one cluster need distinct `installationID` values with annotation tracking and one owner per object; `managed-by-url` keeps UI links right.

## Common misconceptions

- **"If the hub goes down, the clusters go down."** Workloads keep running; only sync, self-heal, drift detection and the UI stop.
- **"Only the application controller needs to reach the spokes."** The API server connects for live manifests, logs, terminal sessions, server-side diffs and validation.
- **"Cloud identity makes the hub safe to compromise."** It removes static secrets, but the hub's pods can still obtain tokens for every cluster.
- **"Instance per cluster means no central control."** A management instance or one repository with ApplicationSets can keep many instances consistent; what you lose is a single runtime view.
- **"Two Argo CD instances can share a cluster without configuration."** Without distinct installation IDs and clear ownership they claim each other's objects.
- **"The Agent is just another name for instance per cluster."** It keeps a central control plane and UI; only reconciliation and the connection direction move.

## Self-check questions

1. List every component and code path through which a hub connects to a spoke's API server.
2. The hub's controller can reach `prod`, but the UI shows errors for pod logs on `prod`. What is the likely cause?
3. What happens to running workloads, to drift correction and to new commits when a hub is unavailable for an hour?
4. Why does a management instance that installs per-cluster Argo CDs reduce attack surface but not blast radius?
5. Two instances manage different Applications on the same cluster with annotation tracking. Only one has an `installationID`. What can go wrong?
6. What does `argocd.argoproj.io/managed-by-url` change, and what does it not change?
7. Name two situations where an instance per cluster is clearly the better choice, and two where a hub is.

> [!success]- Answers
> 1. The application controller (cluster cache watches and lists, sync, hooks, pruning); the API server (`getApplicationClusterConfig` for live manifests, patches, deletes, actions and `PodLogs`; `ServerSideDiff`; the terminal in `server/application/terminal.go`; `ValidateRepo` when Applications are created; `Create` when clusters are added). With cloud identity, the docs also list the ApplicationSet controller's ServiceAccount.
> 2. The `argocd-server` pods have no network path to `prod`'s API server, or lack the cloud identity, because only the controller's path or identity was set up. `PodLogs` builds its own REST config in the API server.
> 3. Workloads keep running, because Kubernetes runs them. Drift is not corrected, and new commits are not synced to any cluster until the hub returns, after which it refreshes and reconciles.
> 4. Fewer people and Applications use it, so there are fewer ways in. But it still holds a credential for every cluster (to install Argo CD there), so whoever compromises it can reach every cluster.
> 5. The check is one-sided: the instance without an ID does not check the installation-id annotation, so it still sees objects stamped by the other instance, for example when both have an Application with the same name. Give every instance its own ID.
> 6. It makes the UI of the instance showing that Application (typically a parent's resource tree) link to the instance at that URL. It does not change which instance reconciles the Application; that depends on where the Application object lives.
> 7. Instance per cluster: edge or air-gapped sites with unreliable links; clusters whose API must not be reachable from outside, or that belong to separate tenants or organisations. Hub: many similar clusters that need fleet-wide ApplicationSets and one UI; small fleets where one well-run instance is simpler than many.

## Exercises

1. Draw the network paths and identities your own fleet would need for a hub: which pods, which spoke endpoints, which proxies, which cloud roles. Then count how many of them disappear with an instance per cluster.
2. Read `server/application/application.go` and list every handler that calls `getApplicationClusterConfig`. For each, decide whether it would still work if the API server had no network path to the spoke.
3. Design the split for a company with 3 regions, 2 environments and 40 clusters: how many hubs, sharding per hub, and where the management instance lives. Justify it with the failure table in this chapter.
4. Read `docs/user-guide/resource_tracking.md` and `util/argo/resource_tracking.go`. Write the procedure for adding a second Argo CD instance to a cluster that already has one, without either instance losing track of its objects.
5. Sketch how [[07 - The Argo CD Agent]] would change your answer to exercise 3, and what you would want to verify about its maturity before relying on it.

## What changed in your mental model?

Before: "hub or not" is a deployment preference, and a central Argo CD is simply more convenient. After: the topology decides which pods connect to which API servers, where every cluster credential lives, which failures are fleet-wide, and how many control planes you upgrade and secure. A hub is a fleet-wide credential store with a fleet-wide failure domain; an instance per cluster trades that for duplication you must automate; hybrids exist to pick a point between them deliberately.

## Can you explain this to a teammate?

A teammate proposes adding a new edge site, connected over an unreliable VPN, to the central Argo CD "so everything is in one place". In two minutes, explain what the hub would need to reach at that site, what happens when the VPN drops, what credential the hub would then hold, and what alternative you would propose (an instance at the site, managed from the central instance, or the Agent).

## Red-team this design

> Ravi runs one Argo CD in the `in-cluster` management cluster for 60 clusters across three regions, including production and partner-hosted clusters. All spokes were added with `argocd cluster add` and are reachable over public API endpoints with no IP restrictions "because the tokens protect them". The hub runs the HA manifests with a single controller replica. Two teams also installed their own cluster-scoped Argo CD on two of the spokes to experiment, without changing any settings. Upgrades are applied to the hub directly from the upstream release.

What can go wrong?

> [!success]- Discussion
> - **Fleet-wide credential store.** The hub holds 60 cluster-admin tokens that never expire, including for partner clusters. One Secret read, one compromised pod, or one advisory like GHSA-hr74-g9pw-j38m exposes everything. Use scoped credentials or cloud identity, split hubs, or consider the Agent for partner clusters.
> - **Open API endpoints.** Every spoke's API server is reachable from the internet; the only control is a long-lived token. Restrict endpoints to the hub's egress addresses or use private connectivity and `proxyUrl`.
> - **One controller for 60 clusters.** Memory grows with every spoke's resources; one replica means OOM kills and a cold start that touches the whole fleet. Shard the controller ([[04 - Controller Sharding and Dynamic Cluster Distribution]]).
> - **Unconfigured second instances.** The experimental instances have no `installationID`; Applications with the same name in either instance claim each other's objects, and their cluster-scoped ClusterRoles let them touch anything on those spokes. Give them IDs and namespace-scoped installs, or remove them.
> - **Single failure domain for upgrades.** A regression in a new release stops reconciliation for production and non-production at once. Split production onto its own hub and canary upgrades on non-production first.
> - **Fix:** least-privilege or identity-based spoke credentials, restricted API endpoints, at least two hubs by environment, sharding and HA, controlled multi-instance configuration, and a staged upgrade process.

## Common interview and system-design question

*"You run Kubernetes in 50 clusters across regions and a few edge sites. How do you deploy Argo CD?"* A strong answer starts with the dimensions (network reachability, credential exposure, blast radius, operational overhead, need for cross-cluster ApplicationSets) and maps them to topologies: hubs per environment or region for well-connected clusters, sharded and highly available; instances per cluster, often Argo CD Core, for edge or isolated sites; a management instance or one repository that installs and configures all instances; and the Agent as an option for central control without central credentials, with its pre-1.0 maturity noted. Strong candidates mention that the API server, not only the controller, connects to spokes, that a hub outage stops reconciliation but not workloads, and that instances sharing a cluster need distinct installation IDs.

## What to build next

Read [[04 - Controller Sharding and Dynamic Cluster Distribution]] to see how one hub scales, [[06 - Argo CD High Availability]] for keeping it available, and [[07 - The Argo CD Agent]] for the third way. Then read [[04 - Fleet Management Across Many Clusters]] for the full pattern. If you run a hub today, list every spoke, the identity behind its credential, and whether its API endpoint is reachable from anywhere other than the hub.

**Next:** [[04 - Controller Sharding and Dynamic Cluster Distribution]]
