#argocd #argocd-core #multi-tenancy #scaling

# Installation flavours

> [!abstract] What you will learn
> - Every official manifest set shipped at v3.6.3 (`install`, `namespace-install`, `core-install`, their HA and `-with-hydrator` variants) and exactly which objects each one contains.
> - How the flavours are built from the same Kustomize bases, so that they differ only in RBAC, CRDs, replicas and a handful of components.
> - What a namespace-scoped install can and cannot do, and why its controller cannot manage its own cluster without extra RBAC.
> - What Argo CD Core is: a headless install without the API server, and how `argocd --core` and `argocd admin dashboard` run an API server on your machine.
> - What the HA manifests change (replicas, required anti-affinity, Redis HA) and what they do not (controller sharding, resource requests).
> - Practical installation details: server-side apply, custom namespaces, image pinning, and how to choose a flavour.

## The problem

"Install Argo CD" sounds like one step, but the project ships seven top-level manifest files plus HA variants, and each one gives the controller different privileges, includes different components, and assumes a different operating model. Picking the wrong one shows up later as a controller that cannot see its own cluster, a missing UI, a Redis that will not schedule on two nodes, or a security review that finds cluster-admin where nobody expected it. This chapter dissects the flavours at the pinned tag so you can choose deliberately. The components themselves are described in [[01 - Argo CD Architecture Overview]]; production HA tuning is in [[06 - Argo CD High Availability]].

## How the flavours are built

All flavours are generated from Kustomize bases under `manifests/` in the `argo-cd` repository; the rendered single-file YAMLs at the top of `manifests/` are what users apply.

```mermaid
flowchart TB
    CRDS["crds: Application, AppProject, ApplicationSet"]
    CRBAC["cluster-rbac: ClusterRoles for controller, server, ApplicationSet controller"]
    BASE["base: controller, repo-server, server, dex, redis, notifications, ApplicationSet controller, config"]
    HABASE["ha/base: base minus redis, plus redis-ha, replicas and anti-affinity patches"]
    CS["base/commit-server"]
    NI["namespace-install = base"] --> BASE
    CI["cluster-install = namespace-install + cluster-rbac + crds"] --> NI
    CI --> CRBAC
    CI --> CRDS
    CORE["core-install = crds + controller ClusterRole + config, controller, ApplicationSet controller, repo-server, redis"] --> CRDS
    HANI["ha/namespace-install"] --> HABASE
    HACI["ha/cluster-install"] --> HANI
    HACI --> CRBAC
    HACI --> CRDS
    HYD["*-with-hydrator variants"] -.->|"add"| CS
```

| Kustomization (`manifests/...`) | Resources | Rendered file |
|---|---|---|
| `namespace-install` | `../base` | `namespace-install.yaml` |
| `cluster-install` | `../namespace-install`, `../cluster-rbac`, `../crds` | `install.yaml` |
| `core-install` | `../crds`, `../cluster-rbac/application-controller`, `../base/config`, `../base/application-controller`, `../base/applicationset-controller`, `../base/repo-server`, `../base/redis` | `core-install.yaml` |
| `ha/namespace-install`, `ha/cluster-install` | `ha/base` (the base components except Redis, plus `ha/base/redis-ha`), and for cluster-install also `cluster-rbac` and `crds` | `ha/namespace-install.yaml`, `ha/install.yaml` |
| `*-with-hydrator` | The same, plus `base/commit-server` and `hydrator.enabled: "true"` | `install-with-hydrator.yaml`, `namespace-install-with-hydrator.yaml`, `core-install-with-hydrator.yaml`, `ha/install-with-hydrator.yaml`, `ha/namespace-install-with-hydrator.yaml` |

Every base pins the image with a Kustomize `images` entry (`quay.io/argoproj/argocd`, `newTag: v3.6.3`), so all Argo CD containers in the rendered files run `quay.io/argoproj/argocd:v3.6.3`. Dex runs `ghcr.io/dexidp/dex:v2.46.0` and Redis `public.ecr.aws/docker/library/redis:8.10.1-alpine`; the HA files add `public.ecr.aws/docker/library/haproxy:3.0.8-alpine`.

Comparing the rendered files object by object shows how small the differences are: `install.yaml` is `namespace-install.yaml` plus three CRDs, three ClusterRoles and three ClusterRoleBindings, with every shared object byte-for-byte identical; `core-install.yaml` contains a subset of `install.yaml`'s objects, also unchanged.

## What each flavour contains

| | `install.yaml` | `namespace-install.yaml` | `core-install.yaml` | `ha/install.yaml` | `ha/namespace-install.yaml` |
|---|---|---|---|---|---|
| CRDs (3) | Yes | **No** | Yes | Yes | **No** |
| ClusterRoles and bindings | controller, server, ApplicationSet controller | **None** | controller only | controller, server, ApplicationSet controller | **None** |
| `argocd-server` (API and UI) | 1 | 1 | **None** | 2 | 2 |
| `argocd-repo-server` | 1 | 1 | 1 | 2 | 2 |
| `argocd-application-controller` (StatefulSet) | 1 | 1 | 1 | 1 | 1 |
| `argocd-applicationset-controller` | 1 | 1 | 1 | 1 | 1 |
| `argocd-dex-server` | 1 | 1 | **None** | 1 | 1 |
| `argocd-notifications-controller` | 1 | 1 | **None** | 1 | 1 |
| Redis | `argocd-redis` Deployment | `argocd-redis` Deployment | `argocd-redis` Deployment | `argocd-redis-ha-server` StatefulSet (3) + `argocd-redis-ha-haproxy` (3) | same as `ha/install.yaml` |
| Settings objects | 7 ConfigMaps, `argocd-secret`, `argocd-notifications-secret` | same | 6 ConfigMaps (no notifications), `argocd-secret` | 9 ConfigMaps (adds the Redis HA ConfigMaps), 2 Secrets | same as `ha/install.yaml` |

"1" means the manifest sets no `replicas` field, so Kubernetes defaults to one; the controller StatefulSet and the HA numbers set it explicitly. The `-with-hydrator` variant of each row adds one `argocd-commit-server` Deployment, its Service, ServiceAccount and NetworkPolicy ([[08 - The Commit Server]]).

> [!info] What none of them set
> No container in any shipped flavour has CPU or memory `resources` (requests or limits), at v3.6.3, apart from an empty `resources: {}` on the Redis HA `split-brain-fix` container. Size them yourself; the numbers depend on the number of applications, clusters and resources. See [[06 - Performance Tuning]].

## Cluster-scoped install (`install.yaml`)

The default. The controller's ClusterRole grants `*` on every resource and every non-resource URL (`manifests/cluster-rbac/application-controller/argocd-application-controller-clusterrole.yaml`), so it can manage anything in the cluster it runs in, which appears as the `in-cluster` destination (`https://kubernetes.default.svc`). The API server's ClusterRole allows `get`, `patch` and `delete` on everything (for the UI's live views, `argocd app patch-resource` and resource deletion), `update` on `*/finalizers`, pod logs, events, read access to Applications and ApplicationSets cluster-wide, and `create` on Jobs and Argo Workflows for resource actions. The full privilege table is in [[01 - Argo CD Architecture Overview]].

Only this flavour (and its HA twin) supports [[05 - Applications in Any Namespace]]: `docs/operator-manual/app-any-namespace.md` says the feature "can only be enabled and used when your Argo CD is installed as a cluster-wide instance ... It will not work with an Argo CD installed in namespace-scoped mode."

> [!warning] The ClusterRoleBindings name the namespace `argocd`
> The bindings' subjects are ServiceAccounts in namespace `argocd`. A Kustomize `namespace:` field does not rewrite them, so installing into another namespace needs a patch of `/subjects/0/namespace` on each ClusterRoleBinding, as `docs/operator-manual/installation.md` shows. Without it the controller runs with no cluster permissions and every resource watch fails.

## Namespace-scoped install (`namespace-install.yaml`)

The same components with only namespaced Roles. `manifests/README.md` and `installation.md` describe the intended use: "if you do not need Argo CD to deploy applications in the same cluster that Argo CD runs in, and will rely solely on inputted cluster credentials", for example several Argo CD instances for different teams, each deploying to external clusters.

Consequences, from the manifests:

- **No CRDs.** They must be installed separately (`kubectl apply --server-side --force-conflicts -k https://github.com/argoproj/argo-cd/manifests/crds?ref=<tag>`), by someone with cluster-level rights. All instances in a cluster then share one CRD version, which couples their upgrades.
- **The controller's Role** (`manifests/base/application-controller-roles/argocd-application-controller-role.yaml`) allows reading Secrets and ConfigMaps, full control of Applications, ApplicationSets and AppProjects, creating and listing events, and reading Deployments, all in its own namespace. Nothing else. The installation guide puts it directly: "With the default roles included, you will only be able to deploy Argo CD resources (Applications, ApplicationSets and AppProjects) in the same cluster".
- **The local cluster.** To deploy into namespaces of the cluster Argo CD runs in, you register it explicitly with a namespace list, for example `argocd cluster add <context> --in-cluster --namespace <ns>`, and grant the `argocd-application-controller` ServiceAccount Roles in those namespaces. A cluster Secret with a `namespaces` list makes the controller watch only those namespaces instead of the whole cluster ([[01 - Cluster Management and Credentials]]).
- **The API server** has no cluster-wide read on Applications, so Applications in other namespaces are out of reach; its live views and resource actions on remote clusters use the cluster Secret's credentials as usual.
- **ApplicationSet controller** has no ClusterRole either, so it manages Applications only in the Argo CD namespace.

Namespace-scoped does not mean low-privilege in total: the power of the instance is whatever the cluster Secrets grant on the destination clusters. Multi-instance designs are compared in [[03 - Hub-and-Spoke vs Instance per Cluster]] and [[06 - Sync Impersonation and Multi-Tenant Designs]].

## Argo CD Core (`core-install.yaml`)

`docs/operator-manual/core.md` calls it "a different installation that runs Argo CD in headless mode". It contains the controller (with its ClusterRole), the repo server, Redis, the ApplicationSet controller and the settings objects. It has no API server, no Dex, no notifications controller and no ApplicationSet controller ClusterRole. The guide lists what is lost: the Argo CD RBAC model, the Argo CD API, the notifications controller and OIDC authentication; the UI, the CLI and multi-tenancy are "partially available". Redis is kept because, in the guide's words, "the Argo CD controller uses Redis as an important caching mechanism reducing the load on Kube API and in Git."

You operate Core through the Kubernetes API: `kubectl apply` of Applications and ApplicationSets, with Kubernetes RBAC as the only access control. For CLI and UI convenience, the CLI can run an API server **on your machine**:

- `argocd login --core` stores a core-mode context; afterwards, or with `--core` on any command, `headless.MaybeStartLocalServer` (`cmd/argocd/commands/headless/headless.go`) starts an in-process `server.NewServer` on a free localhost port with `DisableAuth: true`, using your kubeconfig credentials and the current context's namespace.
- It reaches the in-cluster repo server and Redis through Kubernetes port-forwards: `forwardRepoClientset` port-forwards to 8081 on the pod found by the repo server's labels (`--repo-server-name`), and `forwardCacheClient` port-forwards to 6379 on the HAProxy or Redis pod (`--redis-haproxy-name`, `--redis-name`), using the `argocd-redis` Secret for the password. Session-related Redis use goes to an embedded `miniredis` instance.
- `argocd admin dashboard -n argocd` does the same and serves the UI, by default on port 8080 (`--port`, `common.DefaultPortAPIServer`).

So every Core user needs Kubernetes permissions to read the Argo CD namespace's Secrets (Redis password, repository credentials), to port-forward to pods there, and to read and write Applications. That is a far broader grant than an Argo CD RBAC role would be; Core suits single-admin clusters, not shared ones.

> [!tip] No Git webhooks for Applications in Core
> Application webhooks are received by the API server (`/api/webhook`), which Core does not run. Applications are refreshed by polling (`timeout.reconciliation`, default 120 seconds plus jitter) unless you add your own refresh mechanism. The ApplicationSet controller's own webhook endpoint (port 7000) is still present. See [[12 - Reconciliation Timing and Webhooks]].

## The HA manifests (`ha/install.yaml`, `ha/namespace-install.yaml`)

`docs/operator-manual/installation.md` recommends HA "for production use" and calls the non-HA files "Not recommended for production use". `ha/base/kustomization.yaml` changes exactly these things relative to the base:

| Change | Detail | Source |
|---|---|---|
| Redis | The single `argocd-redis` is replaced by the `redis-ha` chart: StatefulSet `argocd-redis-ha-server` (3 replicas, Redis plus Sentinel) behind Deployment `argocd-redis-ha-haproxy` (3 replicas), and `redis.server: argocd-redis-ha-haproxy:6379` in `argocd-cmd-params-cm` | `ha/base/redis-ha`, `ha/base/overlays/argocd-cmd-params-cm.yaml`; details in [[07 - Redis and the Caching Layers]] |
| API server | `replicas: 2`, required pod anti-affinity per hostname, preferred anti-affinity per zone, `ARGOCD_API_SERVER_REPLICAS: '2'` | `ha/base/overlays/argocd-server-deployment.yaml` |
| Repo server | `replicas: 2`, same anti-affinity | `ha/base/overlays/argocd-repo-server-deployment.yaml` |
| Controller | Still one replica (`ARGOCD_CONTROLLER_REPLICAS: "1"`); the patch only restates its arguments | `ha/base/overlays/argocd-application-controller-statefulset.yaml` |

`ARGOCD_API_SERVER_REPLICAS` exists so the API server can divide its login concurrency limit across replicas: `server/server.go` divides `ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT` (default 50) by it. If you scale `argocd-server`, update the variable to match.

The required anti-affinity rules mean HA needs at least three schedulable nodes for Redis and HAProxy and two for the API and repo servers; the HA guide notes "The HA installation will require at least three different nodes due to pod anti-affinity rule in the specs. Additionally, IPv6 only clusters are not supported."

HA does not shard the controller. Scaling it means raising the StatefulSet's `replicas` and `ARGOCD_CONTROLLER_REPLICAS` together (the HA guide's strategic merge patch), or using dynamic cluster distribution (**Alpha**, per `feature-maturity.md`), for which `docs/operator-manual/dynamic-cluster-distribution.md` says to apply the `manifests/ha/base/controller-deployment/` overlay, which runs the controller as a Deployment from `manifests/base/application-controller-deployment` and sets `ARGOCD_ENABLE_DYNAMIC_CLUSTER_DISTRIBUTION`. See [[04 - Controller Sharding and Dynamic Cluster Distribution]].

## Installing in practice

The upstream commands at the tag use server-side apply:

```text
kubectl create namespace argocd
kubectl apply -n argocd --server-side --force-conflicts -f https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.3/manifests/install.yaml
```

`docs/getting_started.md` explains both flags: `--server-side` "is required because some Argo CD CRDs (like ApplicationSet) exceed the 262KB annotation size limit imposed by client-side `kubectl apply`", and `--force-conflicts` takes ownership of fields previously managed by other tools; it overwrites your changes to fields the manifests define (such as `env` or `affinity`) but preserves fields they do not define (such as `resources` or `tolerations`). The same guide recommends a pinned version over `stable` for production.

The recommended way to customise is a Kustomize overlay that uses the rendered file as a remote resource and patches it (`installation.md`, "Kustomize"). The Helm chart in `argoproj/argo-helm` is, per the same page, "community maintained"; it renders equivalent objects but with its own values and naming, which matters for tools that look pods up by label (the CLI's `--repo-server-name`, `--redis-name` and `--redis-haproxy-name` flags exist for that case).

Two related deployment models are not separate manifest flavours in the `argo-cd` repository: running one instance per cluster versus a hub ([[03 - Hub-and-Spoke vs Instance per Cluster]]), and the Argo CD Agent from `argoproj-labs` ([[07 - The Argo CD Agent]]).

## Example

An illustrative production overlay: the HA cluster-scoped flavour pinned to v3.6.3, installed into a namespace called `gitops` (so the ClusterRoleBindings are patched), with resource requests that the shipped manifests lack, and a three-replica API server whose `ARGOCD_API_SERVER_REPLICAS` is kept in step.

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: gitops
resources:
  - https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.3/manifests/ha/install.yaml
patches:
  # The ClusterRoleBindings name ServiceAccounts in namespace "argocd"; point them at "gitops".
  - target:
      kind: ClusterRoleBinding
    patch: |-
      - op: replace
        path: /subjects/0/namespace
        value: gitops
  # Three API server replicas; the login concurrency limit is divided by this variable.
  - target:
      kind: Deployment
      name: argocd-server
    patch: |-
      - op: replace
        path: /spec/replicas
        value: 3
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: argocd-server
      spec:
        template:
          spec:
            containers:
              - name: argocd-server
                env:
                  - name: ARGOCD_API_SERVER_REPLICAS
                    value: "3"
                resources:
                  requests: {cpu: 250m, memory: 256Mi}
  # Requests for the controller; the numbers are placeholders, size them from your metrics.
  - patch: |-
      apiVersion: apps/v1
      kind: StatefulSet
      metadata:
        name: argocd-application-controller
      spec:
        template:
          spec:
            containers:
              - name: argocd-application-controller
                resources:
                  requests: {cpu: "1", memory: 2Gi}
```

> [!info] Built from
> `docs/operator-manual/installation.md` ("Kustomize" and "Installing Argo CD in a Custom Namespace"), `manifests/ha/install.yaml` and `manifests/ha/base/overlays/argocd-server-deployment.yaml` at v3.6.3, and `server/server.go` (`replicasCountEnv`, `maxConcurrentLoginRequestsCount`). The resource numbers are illustrative only; nothing in the upstream manifests or docs prescribes them. Apply the result with `kubectl apply --server-side --force-conflicts -k .` and remember that the patched namespace must also be used by any CLI command (`-n gitops`) and by `argocd-cmd-params-cm` addresses only if you rename Services (this overlay does not).

## Under the hood

How a flavour comes to life and what in the code depends on the choice:

1. **Rendering.** Each top-level YAML is `kustomize build` of the matching directory; the image tag comes from the `images` transformer in each base `kustomization.yaml`.
2. **Bootstrap Secrets.** On first start, the API server's `InitializeSettings` creates `server.secretkey`, the admin password and `argocd-initial-admin-secret`, and a self-signed TLS certificate (`util/settings/settings.go`); Core, having no API server, never creates them, which is fine because nothing in Core needs them. The Redis init container creates `argocd-redis` in every flavour ([[07 - Redis and the Caching Layers]]).
3. **Controller scope.** The controller does not know which flavour it was installed with. It simply tries to list and watch resource kinds on each destination with the credentials it has: its ServiceAccount for `in-cluster`, the cluster Secret for others. Under `namespace-install` without extra RBAC, the `in-cluster` watches fail with permission errors; with a cluster Secret that has a `namespaces` list, the cluster cache restricts itself to those namespaces ([[06 - The Cluster Cache]]). The `cluster.inClusterEnabled` key in `argocd-cm` (default `"true"`) controls whether `https://kubernetes.default.svc` may be used as a destination at all.
4. **Core CLI.** `MaybeStartLocalServer` sets `ARGOCD_FAKE_IN_CLUSTER` (`v1alpha1.EnvVarFakeInClusterConfig`), builds Kubernetes, Argo CD and dynamic clients from your kubeconfig, starts `miniredis`, wires `forwardCacheClient` and `forwardRepoClientset`, starts `server.NewServer(... DisableAuth: true, Insecure: true ...)`, waits for its informers (`Timed out waiting for project cache to sync` on failure) and retries a version call up to five times before handing the local address to the CLI.
5. **HA login limit.** `server/server.go` reads `ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT` and `ARGOCD_API_SERVER_REPLICAS` at package initialisation and divides the first by the second when the replica count is positive.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `kubectl apply` fails with `metadata.annotations: Too long` on a CRD | Client-side apply stores the whole CRD in an annotation | Use `--server-side --force-conflicts` |
| After installing into a custom namespace, the controller logs `forbidden` for every resource kind | ClusterRoleBindings still point at ServiceAccounts in `argocd` | Patch `/subjects/0/namespace` on each ClusterRoleBinding |
| `namespace-install.yaml` applied, but Applications cannot be created (`no matches for kind "Application"`) | CRDs are not part of the namespaced flavour | Install `manifests/crds` separately with cluster rights |
| Under `namespace-install`, every app targeting `in-cluster` is `Unknown` with permission errors | The controller's Role covers only Argo CD resources in its namespace | Register the cluster with a namespace list and grant Roles in those namespaces, or use the cluster-scoped install |
| Applications in other namespaces are ignored | Apps in any namespace needs the cluster-scoped flavour | Use `install.yaml` or `ha/install.yaml` |
| HA Redis or API server pods `Pending` | Required anti-affinity needs three (Redis, HAProxy) or two (server, repo server) nodes | Add nodes, or use the non-HA flavour |
| `argocd app list --core` hangs or fails with a port-forward error | No permission to port-forward or to read Secrets in the namespace, wrong kube context namespace, or the pods have non-default name labels (Helm chart) | Fix Kubernetes RBAC and the context namespace; pass `--repo-server-name`, `--redis-name` or `--redis-haproxy-name` |
| Applications in Core refresh only every few minutes after a push | No API server, so no Application webhooks | Accept polling, lower `timeout.reconciliation` carefully, or trigger refreshes by annotation |
| OOMKilled controller or repo server after going to production | No resource requests or limits in the shipped manifests, so pods land on small nodes | Set requests and limits from observed usage |
| Two namespaced instances break each other during an upgrade | They share the cluster's CRDs | Upgrade CRDs compatibly first; keep instances on close versions |

## Debugging

- **Which flavour is running?** Check for the ClusterRoles (`kubectl get clusterrole argocd-application-controller argocd-server`), the presence of `argocd-server`, `argocd-redis` versus `argocd-redis-ha-haproxy`, and `argocd-commit-server`. `kubectl -n argocd get deploy,sts -l app.kubernetes.io/part-of=argocd` lists the workloads.
- **Which version?** `kubectl -n argocd get deploy argocd-repo-server -o jsonpath='{.spec.template.spec.containers[0].image}'`; every component logs its version at start (`argocd <version> serving on port 8080 ...` on the API server).
- **Permission problems.** `kubectl auth can-i --as=system:serviceaccount:argocd:argocd-application-controller list deployments -A` tells you whether the controller can watch cluster-wide. Controller logs show `forbidden` errors per resource kind when it cannot.
- **Core mode.** `MaybeStartLocalServer` forces the CLI's log level to `error`, so `--loglevel debug` does not reveal the local server's warnings; you mostly see the final error. Check the permissions directly instead: `kubectl auth can-i create pods/portforward -n argocd`, `kubectl auth can-i get secrets -n argocd`, and that the current kube context's namespace is the Argo CD namespace.
- **Scheduling.** `kubectl -n argocd describe pod <pending pod>` shows anti-affinity as the reason when HA pods cannot be placed.

## When to use which flavour

| Situation | Choose | Not |
|---|---|---|
| Evaluation, demos, a single small cluster | `install.yaml` | HA (needs three nodes) |
| Production platform serving several teams, managing its own cluster and others | `ha/install.yaml`, pinned, with resource requests | Non-HA files ("Not recommended for production use") |
| One Argo CD instance per team in a shared management cluster, deploying only to external clusters | `namespace-install.yaml` or `ha/namespace-install.yaml`, CRDs installed once by the platform team | Cluster-scoped installs per team (each would hold cluster-admin) |
| A single admin who wants GitOps without the Argo CD API, UI, SSO or notifications | `core-install.yaml` | Core on a shared cluster where many people would need Secret-read and port-forward rights |
| Rendered-manifest workflows (Source Hydrator, Beta) | The matching `-with-hydrator` file | Adding the commit server by hand and forgetting `hydrator.enabled` |
| Many clusters behind firewalls or at the edge | The Argo CD Agent model ([[07 - The Argo CD Agent]]) or an instance per cluster | A single hub that needs inbound access to every cluster |
| Applications in team namespaces | A cluster-scoped flavour | `namespace-install` (not supported) |

## Sources

- `argo-cd` `manifests/README.md`; `manifests/cluster-install/kustomization.yaml`, `manifests/namespace-install/kustomization.yaml`, `manifests/core-install/kustomization.yaml`, `manifests/base/kustomization.yaml`, at v3.6.3
- `argo-cd` `manifests/install.yaml`, `namespace-install.yaml`, `core-install.yaml`, `install-with-hydrator.yaml`, `core-install-with-hydrator.yaml`, `ha/install.yaml`, `ha/namespace-install.yaml`, `ha/install-with-hydrator.yaml`, at v3.6.3
- `argo-cd` `manifests/ha/base/kustomization.yaml`, `manifests/ha/base/overlays/*`, `manifests/ha/base/controller-deployment/kustomization.yaml`, `manifests/ha/base/redis-ha/`, at v3.6.3
- `argo-cd` `manifests/cluster-rbac/*/`, `manifests/base/application-controller-roles/argocd-application-controller-role.yaml`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/headless/headless.go`, `MaybeStartLocalServer`, `forwardCacheClient`, `forwardRepoClientset`; `cmd/argocd/commands/admin/dashboard.go`; `cmd/argocd/commands/root.go` (`--redis-haproxy-name`, `--redis-name`, `--repo-server-name`), at v3.6.3
- `argo-cd` `server/server.go`, `replicasCountEnv`, `maxConcurrentLoginRequestsCount`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `InitializeSettings`, `inClusterEnabledKey`, at v3.6.3
- `argo-cd` `docs/operator-manual/installation.md`, `core.md`, `high_availability.md`, `app-any-namespace.md`, `dynamic-cluster-distribution.md`, `feature-maturity.md`, `argocd-cm.yaml`, `upgrading/overview.md`, at v3.6.3
- `argo-cd` `docs/getting_started.md` (server-side apply notes), at v3.6.3

## Key takeaways

- All flavours come from the same Kustomize bases; `install.yaml` is `namespace-install.yaml` plus CRDs and three ClusterRoles, and Core is a subset of `install.yaml`.
- `install.yaml` gives the controller `*` on everything in its cluster and is the only flavour family that supports Applications in any namespace.
- `namespace-install.yaml` ships no CRDs and no ClusterRoles; its controller manages only Argo CD resources locally and needs explicit cluster registration and Roles to deploy into its own cluster.
- `core-install.yaml` has no API server, Dex or notifications; the CLI and `argocd admin dashboard` run an API server locally over port-forwards with your Kubernetes rights.
- The HA files add Redis HA, two API and repo server replicas with required anti-affinity, and nothing else: the controller is still one replica, and no flavour sets resource requests.
- Install with server-side apply, pin the version, patch ClusterRoleBindings for custom namespaces, and keep `ARGOCD_API_SERVER_REPLICAS` in step with the API server's replicas.

## Common misconceptions

- **"`namespace-install` is the secure, low-privilege option."** It removes cluster privileges in the management cluster, but the instance is as powerful as its cluster Secrets.
- **"HA means the controller is highly available and sharded."** The HA files run one controller replica; sharding is a separate step.
- **"Core is Argo CD without the UI."** It is Argo CD without the API: no Argo CD RBAC, no SSO, no notifications, no Application webhooks.
- **"The Kustomize `namespace:` field is enough to move Argo CD to another namespace."** ClusterRoleBinding subjects must be patched.
- **"The official manifests come with sensible resource limits."** They set none.
- **"The Helm chart is the official installation."** The docs describe it as community maintained; the manifests in the `argo-cd` repository are the reference.

## Self-check questions

1. List the objects that `install.yaml` has and `namespace-install.yaml` does not.
2. A team installs `namespace-install.yaml` and creates an Application targeting `https://kubernetes.default.svc`, namespace `team-a`. What happens, and what two things must they do to make it work?
3. What runs where when a user types `argocd app sync guestbook --core`?
4. Which three changes does `ha/base` make to the base, and which important component does it leave at one replica?
5. Why do the upstream install commands use `--server-side --force-conflicts`, and what does `--force-conflicts` do to your own customisations?
6. Why must `ARGOCD_API_SERVER_REPLICAS` be updated when you scale the API server?

> [!success]- Answers
> 1. Three CRDs (Application, AppProject, ApplicationSet), three ClusterRoles and three ClusterRoleBindings (controller, API server, ApplicationSet controller). Every other object is identical.
> 2. The controller uses its ServiceAccount for `in-cluster`, but its Role only covers Argo CD resources in its own namespace, so listing and watching resources fails and the app shows permission errors. They must register the cluster with a namespace list (for example `argocd cluster add <context> --in-cluster --namespace team-a`) so the controller watches only that namespace, and grant the `argocd-application-controller` ServiceAccount a Role in `team-a` that lets it manage the resources.
> 3. The CLI starts an API server inside its own process (`MaybeStartLocalServer`) with authentication disabled, using the user's kubeconfig. It port-forwards to the repo server (8081) and to Redis (6379) in the cluster and uses an embedded miniredis for session state. The sync request is handled locally and results in a write of the Application's `operation` field through the Kubernetes API; the in-cluster controller then performs the sync.
> 4. It replaces Redis with Redis HA (Sentinel StatefulSet behind HAProxy, and `redis.server` pointing at HAProxy), sets the API server to two replicas with required anti-affinity and `ARGOCD_API_SERVER_REPLICAS: '2'`, and sets the repo server to two replicas with required anti-affinity. The application controller stays at one replica.
> 5. The ApplicationSet CRD exceeds the 262 KB limit of the `last-applied-configuration` annotation used by client-side apply. `--force-conflicts` takes ownership of fields the manifests define, overwriting your manual changes to them (for example `env` or `affinity`), while fields the manifests do not define (such as `resources` and `tolerations`) are preserved.
> 6. The API server divides its concurrent login limit (`ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT`, default 50) by this value so the cluster-wide limit stays constant. If it is stale, the effective limit is wrong.

## Exercises

1. Run `kustomize build` mentally on `manifests/core-install/kustomization.yaml`: list every object it produces by reading the referenced directories, then compare with the inventory table above.
2. Design a management cluster that hosts four team instances with `ha/namespace-install.yaml`. Specify the CRD ownership, upgrade order, NetworkPolicies between instances, and how each instance reaches its target clusters.
3. Read `MaybeStartLocalServer` and write down the minimum Kubernetes RBAC a user needs for `argocd app list --core` to work.
4. Write a decision record for your organisation choosing between `ha/install.yaml`, one `namespace-install` per team, and Core, using the "When to use" table as a starting point.

## What changed in your mental model?

Before: Argo CD has a normal install and an HA install. After: there is one set of Kustomize bases rendered into flavours that differ in a few precise ways: cluster RBAC and CRDs (cluster versus namespace scope), the presence of the API server (multi-tenant versus Core), replica counts and Redis topology (HA), and the commit server (hydrator). Each choice changes who holds which privilege and which features exist, and none of them sizes or shards the controller for you.

## Can you explain this to a teammate?

A teammate proposes `core-install.yaml` for the shared production cluster "because it has fewer components and is more secure". In two minutes, explain what Core removes, what every user would need in Kubernetes RBAC to use the CLI or the dashboard, and which flavour fits better.

## Red-team this design

> A company runs `install.yaml` (non-HA) into namespace `cd` via a Kustomize overlay that only sets `namespace: cd`. To give teams autonomy, it also runs three extra instances from `namespace-install.yaml` in namespaces `team-a`, `team-b` and `team-c` of the same cluster, each with its own copy of the CRDs applied from a different Argo CD version "so teams can upgrade independently". Developers use `argocd --core` against the `cd` instance for scripting, so they were given a ClusterRole to read Secrets and port-forward in all namespaces. No resource requests are set.

What can go wrong?

> [!success]- Discussion
> - **ClusterRoleBindings not patched:** they still point at ServiceAccounts in `argocd`, so the main controller and API server in `cd` have no cluster permissions; nothing in-cluster syncs. Worse, if a namespace `argocd` is ever created with those ServiceAccount names, they inherit cluster-admin.
> - **CRDs from different versions:** CRDs are cluster-scoped; the last applied version wins for every instance. Instances whose code expects other fields break, and "independent upgrades" are impossible.
> - **`--core` users with Secret-read and port-forward everywhere:** they can read every repository and cluster credential of all four instances and the Redis passwords, and can talk to every repo server and Redis directly. Core mode bypasses Argo CD RBAC entirely, so these users effectively hold every instance's power.
> - **Non-HA in production:** single API server, repo server and Redis; any node loss interrupts delivery.
> - **No resource requests:** controllers and repo servers are scheduled without guarantees and risk OOM kills or CPU starvation.
> - **Better:** `ha/install.yaml` with patched bindings for the main instance, CRDs owned and upgraded once by the platform team, namespaced instances on compatible versions, API tokens with Argo CD RBAC for scripting instead of `--core`, and explicit resource requests.

## Common interview and system-design question

*"How would you install Argo CD for an organisation with many teams and clusters?"* A strong answer compares the flavours on privilege and features: cluster-scoped HA for a central platform instance (with apps in any namespace and AppProjects for tenancy), namespace-scoped instances per team when strong isolation in a shared management cluster is required (with shared CRDs and their upgrade coupling), and Core only for single-admin clusters. It names the HA changes and gaps (one controller replica, no resource requests, three nodes for Redis HA), mentions server-side apply and version pinning, patching ClusterRoleBindings for non-default namespaces, and alternative topologies (instance per cluster, the Argo CD Agent) for edge or firewalled fleets.

## What to build next

Do exercise 2, then continue with [[02 Argo CD/02 Sources and Manifest Generation/_landing]], which turns from how Argo CD is built to how it turns your repositories into manifests.

**Next:** [[02 Argo CD/02 Sources and Manifest Generation/_landing]]
