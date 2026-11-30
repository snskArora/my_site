#argocd #argocd-core #sync #manifests #troubleshooting

# Argo CD architecture overview

> [!abstract] What you will learn
> - Every Argo CD component at v3.6.3, which binary it runs, and why all of them are the same `argocd` executable.
> - Every port each component listens on, which Service exposes it, and what the shipped NetworkPolicies allow to reach it.
> - Who talks to whom: which component calls the Kubernetes API, the destination clusters, Git, Redis, the repo server, Dex and the commit server, and with what protocol.
> - Which component holds which privilege, from the controller's cluster-wide `*` to the repo server that has no Kubernetes token at all.
> - Where state lives: what is the source of truth (Kubernetes objects), what is a disposable cache (Redis, the repo server's disk), and what that means when something breaks.
> - The shape of the control loop from a Git commit to a synced resource, as a map for the rest of this sub-module.
> - How to tell from symptoms which component is at fault.

## The problem

Argo CD looks like one product: one UI, one CLI, one Helm chart. Underneath it is a small distributed system of seven or more cooperating processes, each with its own port, credentials, cache and failure modes. When a sync hangs, a diff looks wrong, the UI shows a stale tree, or a security review asks "what can reach the cluster credentials?", the answer always starts with "which component does that?". Without an exact map you guess. This chapter is the map. The chapters after it zoom into each component; this one tells you what exists, what each piece owns, and how the pieces connect, all checked against the source and the installation manifests at the pinned tag.

[[02 - Desired State and Reconciliation Loops]] explained reconciliation in general. Here you see how Argo CD splits a reconciliation loop across processes.

## One binary, many personalities

Argo CD ships one Go program. `cmd/main.go` in the `argo-cd` repository chooses what to run from the name it was invoked as (`filepath.Base(os.Args[0])`), or from the `ARGOCD_BINARY_NAME` environment variable when that is set. This is the "multi-call binary" pattern: one executable that behaves like several programs depending on its name, the way BusyBox does. The container image's Dockerfile builds `argocd` once and creates symlinks to it:

| Invoked as | What it runs (`cmd/<dir>/commands`) | Where it runs |
|---|---|---|
| `argocd` (or `argocd-linux-amd64` and similar) | The CLI | Your laptop, CI jobs |
| `argocd-server` | The API server, which also serves the web UI | Deployment `argocd-server` |
| `argocd-application-controller` | The application controller | StatefulSet `argocd-application-controller` |
| `argocd-repo-server` | The repository server | Deployment `argocd-repo-server` |
| `argocd-applicationset-controller` | The ApplicationSet controller | Deployment `argocd-applicationset-controller` |
| `argocd-notifications` | The notifications controller | Deployment `argocd-notifications-controller` |
| `argocd-commit-server` | The commit server for the Source Hydrator (Beta) | Deployment `argocd-commit-server`, only in the `*-with-hydrator` manifests |
| `argocd-dex` | A wrapper that generates Dex configuration and runs Dex | Deployment `argocd-dex-server` |
| `argocd-cmp-server` | The server side of a Config Management Plugin (CMP) sidecar | Sidecar containers you add to the repo server pod |
| `argocd-git-ask-pass` | A Git credential helper | Spawned by Git inside the repo server and commit server |
| `argocd-k8s-auth` | A Kubernetes client-go exec credential plugin for EKS, GKE and AKS | Spawned by client-go when a cluster secret uses `execProviderConfig` |

Two of these never run as a pod. `argocd-git-ask-pass` is not even symlinked in the image: the repo server sets `GIT_ASKPASS=argocd` and `ARGOCD_BINARY_NAME=argocd-git-ask-pass` in Git's environment (`util/askpass/server.go`, `Environ`), so when Git needs a password it runs `argocd`, which `main.go` routes to the ask-pass command, which fetches the credential over a Unix socket (`/tmp/reposerver-ask-pass.sock` by default, `util/askpass/common.go`). Credentials therefore never appear in Git's command line or environment. `argocd-k8s-auth` is what a cluster secret's exec provider calls to mint a cloud token (`pkg/apis/application/v1alpha1/types.go` sets `Command: "argocd-k8s-auth"`).

> [!info] Same image, different trust
> Every Argo CD pod runs the same image, `quay.io/argoproj/argocd:v3.6.3` in the shipped manifests. What makes a component powerful is not its code but its ServiceAccount, its mounted secrets and the NetworkPolicy around it. Keep that in mind when you read the privilege table below.

## The components

### API server (`argocd-server`)

A gRPC and REST server that powers the web UI, the CLI and any automation. It authenticates users, enforces Argo CD RBAC, manages repositories, clusters, projects and accounts (stored as Kubernetes Secrets and custom resources), turns user requests into changes on Application objects, receives Git webhooks, and proxies to Dex for SSO. It does not reconcile anything itself: a sync request from the UI becomes a write of the `operation` field on the Application, which the controller then executes. The UI's static files are embedded in the binary (`ui.Embedded` in `server/server.go`). [[03 - The API Server]] covers it in depth.

### Repository server (`argocd-repo-server`)

An internal gRPC service that clones Git repositories, pulls Helm charts and OCI artifacts, and renders them into plain Kubernetes manifests with Helm, Kustomize, Jsonnet, plain directories or a plugin. Its own description in `cmd/argocd-repo-server/commands/argocd_repo_server.go` is "an internal service which maintains a local cache of the Git repository holding the application manifests, and is responsible for generating and returning the Kubernetes manifests". It has no Kubernetes API access: the shipped Deployment sets `automountServiceAccountToken: false` and the install grants it no Role. Every credential it needs arrives inside the gRPC request from its caller. See [[04 - The Repo Server]].

### Application controller (`argocd-application-controller`)

The Kubernetes controller that does the GitOps work. It watches Application and AppProject objects, asks the repo server for desired manifests, keeps a watch-based cache of every destination cluster, diffs desired against live state, assesses health, writes status back, runs syncs (including hooks and waves), handles auto-sync, self-heal and pruning, and processes deletion finalizers. It runs as a StatefulSet so that each replica gets a stable ordinal for cluster sharding. See [[05 - The Application Controller]] and [[06 - The Cluster Cache]].

### Redis

A cache, not a database. The API server, repo server and controller use it for generated manifests, Git revision lookups, application resource trees, cluster info and revoked-session markers. Losing Redis loses performance and some UI views until caches refill, not configuration. The default install runs a single `redis` container with `--save "" --appendonly no` (no persistence) and a password from the `argocd-redis` Secret, which an init container creates with `argocd admin redis-initial-password`. The HA manifests use Redis with Sentinel behind HAProxy. See [[07 - Redis and the Caching Layers]].

### ApplicationSet controller (`argocd-applicationset-controller`)

A controller-runtime based controller that turns ApplicationSet objects into Application objects using generators (lists, clusters, Git directories and files, SCM providers, pull requests and more). It calls the repo server for Git-based generators and SCM provider APIs for others, and accepts webhooks on port 7000. It never talks to destination clusters. See [[01 - ApplicationSet Controller Architecture]].

### Notifications controller (`argocd-notifications-controller`)

Watches Applications and sends notifications (Slack, email, webhooks and more) based on triggers and templates in `argocd-notifications-cm`. It can call the repo server to read commit metadata for templates. See [[01 - Notifications]].

### Dex (`argocd-dex-server`)

An optional OpenID Connect (OIDC, the identity layer on top of OAuth 2.0) identity broker. Argo CD uses it to connect to upstream identity providers such as GitHub, LDAP or SAML. The pod runs the upstream Dex image, but an init container first copies the `argocd` binary into a shared volume as `/shared/argocd-dex`, and the container's command is `/shared/argocd-dex rundex`: it generates Dex's configuration from `argocd-cm` and `argocd-secret`, writes `/tmp/dex.yaml`, and runs `dex serve`, restarting Dex when the configuration changes (`cmd/argocd-dex/commands/argocd_dex.go`). If you configure an OIDC provider directly with `oidc.config`, Dex is not needed. See [[04 - SSO in Argo CD]].

### Commit server (`argocd-commit-server`)

Part of the Source Hydrator, which the Argo CD docs mark **Beta** (`docs/operator-manual/feature-maturity.md`). It receives rendered manifests from the controller over gRPC and commits and pushes them to a Git branch. It is not in the default `install.yaml`: only the `*-with-hydrator` manifest sets add it, together with `hydrator.enabled: "true"` in `argocd-cmd-params-cm`. Like the repo server it has no Kubernetes token; the controller sends the repository credentials in each request (`commitserver/commit/commit.proto`, `CommitHydratedManifestsRequest.repo`). See [[08 - The Commit Server]] and [[09 - The Source Hydrator]].

### Config Management Plugin sidecars (`argocd-cmp-server`)

Not shipped by default. When you add a plugin, you add a sidecar container to the repo server pod whose entrypoint is `argocd-cmp-server`. The repo server's init container `copyutil` copies the `argocd` binary to `/var/run/argocd/argocd` and symlinks it as `/var/run/argocd/argocd-cmp-server` so sidecars built from any image can use it. The repo server talks to each sidecar over a Unix socket under `/home/argocd/cmp-server/plugins` (`common.DefaultPluginSockFilePath`). See [[07 - Config Management Plugins]].

### Clients: the UI and the CLI

The UI is a single-page application served by the API server. It calls the REST API under `/api/v1` with the `argocd.token` cookie, and uses server-sent events for live streams. The CLI speaks gRPC to the API server, or gRPC-Web when you pass `--grpc-web` (useful behind proxies without HTTP/2). The CLI's `argocd admin` subcommands are different: most talk to the Kubernetes API directly with your kubeconfig, bypassing the API server. `argocd --core` goes further and starts an API server in-process on your machine (`cmd/argocd/commands/headless/headless.go`, `MaybeStartLocalServer`), relying only on Kubernetes RBAC; see [[10 - Installation Flavours]].

## Ports and Services

Defaults come from `common/common.go` (`DefaultPort*` constants and `DefaultDexServerAddr`, `DefaultRedisAddr`), the command flags, and the manifests at `manifests/install-with-hydrator.yaml`.

| Component | Container port | Purpose | Service and port |
|---|---|---|---|
| API server | 8080 | Everything: gRPC, gRPC-Web, REST, UI, webhooks, `/healthz`, Dex proxy, multiplexed on one port | `argocd-server`: `http` 80 and `https` 443, both to 8080 |
| API server | 8083 | Prometheus `/metrics` and `/debug/pprof/` | `argocd-server-metrics`: 8083 |
| Repo server | 8081 | gRPC `RepoServerService` | `argocd-repo-server`: `server` 8081 |
| Repo server | 8084 | `/metrics`, `/healthz`, `/debug/pprof/` | `argocd-repo-server`: `metrics` 8084 |
| Application controller | 8082 | `/metrics` and `/healthz` | `argocd-metrics`: 8082. The `argocd-application-controller` Service is headless (`clusterIP: None`) with no ports, for the StatefulSet |
| Commit server | 8086 | gRPC `CommitService` | `argocd-commit-server`: `server` 8086 |
| Commit server | 8087 | `/metrics`, `/healthz` | `argocd-commit-server`: `metrics` 8087 |
| ApplicationSet controller | 7000 | Git and SCM webhooks | `argocd-applicationset-controller`: `webhook` 7000 |
| ApplicationSet controller | 8080 | `/metrics` | `argocd-applicationset-controller`: `metrics` 8080 |
| ApplicationSet controller | 8081 | Health probes (`--probe-addr`, not exposed by a Service) | none |
| Notifications controller | 9001 | `/metrics` (also the liveness probe's TCP target) | `argocd-notifications-controller-metrics`: 9001 |
| Dex | 5556 | OIDC HTTP or HTTPS endpoint | `argocd-dex-server`: `http` 5556 |
| Dex | 5557 | Dex gRPC API | `argocd-dex-server`: `grpc` 5557 |
| Dex | 5558 | Dex telemetry (metrics) | `argocd-dex-server`: `metrics` 5558 |
| Redis | 6379 | Redis protocol | `argocd-redis`: 6379 |

> [!warning] Do not confuse 8080 and 8083 with each other across components
> 8080 is the API server's main port but the ApplicationSet controller's metrics port. 8081 is the repo server's gRPC port but the ApplicationSet controller's probe port. They live in different pods, so nothing collides, but scrape configs and NetworkPolicies written from memory often get this wrong.

## Who talks to whom

```mermaid
flowchart LR
    U["Browser and CLI"] -->|"HTTPS, gRPC, gRPC-Web :8080"| S["argocd-server"]
    GW["Git provider webhooks"] -->|"POST /api/webhook"| S
    GW2["SCM webhooks"] -->|":7000"| AS["applicationset-controller"]
    S -->|"gRPC :8081"| RS["argocd-repo-server"]
    C["application-controller"] -->|"gRPC :8081"| RS
    AS -->|"gRPC :8081"| RS
    N["notifications-controller"] -->|"gRPC :8081"| RS
    S -->|"Redis :6379"| R[("argocd-redis")]
    C -->|"Redis :6379"| R
    RS -->|"Redis :6379"| R
    S -->|"HTTP proxy :5556"| D["argocd-dex-server"]
    D -.->|"OIDC, LDAP, SAML"| IDP["Upstream identity provider"]
    C -->|"gRPC :8086, hydrator only"| CS["argocd-commit-server"]
    RS -->|"git, Helm, OCI"| G[("Git, Helm and OCI registries")]
    CS -->|"git push"| G
    S -->|"Kubernetes API"| K["Local Kubernetes API"]
    C -->|"Kubernetes API"| K
    AS -->|"Kubernetes API"| K
    N -->|"Kubernetes API"| K
    C -->|"watch, apply, delete"| DC["Destination clusters"]
    S -->|"get, patch, delete, logs, exec"| DC
```

The same picture as a table, with the code that makes each call:

| From | To | Protocol | What for | Where in the code |
|---|---|---|---|---|
| UI, CLI, CI | API server :8080 | HTTPS REST, gRPC, gRPC-Web | Every user action | `server/server.go`, `Run` |
| API server | Repo server :8081 | gRPC over TLS | App details, manifests for the UI and `argocd app manifests`, repository validation, hard refresh of cached app details | `server/application/application.go`, `queryRepoServer` |
| API server | Redis | Redis | Reads the resource tree and managed resources the controller wrote, stores revoked token IDs, OIDC cache | `server/cache/cache.go`, `util/session/state.go` |
| API server | Dex :5556 | HTTP or HTTPS reverse proxy | Serves Dex under `/api/dex` | `util/dex`, `NewDexHTTPReverseProxy` |
| API server | Local Kubernetes API | HTTPS | Applications, AppProjects, ApplicationSets, Secrets and ConfigMaps in its namespace, events | Informers in `server.NewServer` |
| API server | Destination clusters | HTTPS | Live object view, `PatchResource`, `DeleteResource`, pod logs, the web terminal, server-side diff | `server/application/application.go` via `s.kubectl` |
| Controller | Repo server :8081 | gRPC over TLS | `GenerateManifest` and revision resolution | `controller/state.go`, `GetRepoObjs` |
| Controller | Redis | Redis | Writes the resource tree and managed resources, caches cluster info | `util/cache/appstate` |
| Controller | Destination clusters | HTTPS | Watches every resource kind it may manage, applies and deletes during sync | `controller/cache`, gitops-engine `pkg/cache` and `pkg/sync` |
| Controller | Commit server :8086 | gRPC | `CommitHydratedManifests` (Source Hydrator, Beta) | `controller/hydrator` |
| Repo server | Git, Helm, OCI remotes | git (HTTPS or SSH), HTTPS | Fetch sources | `util/git`, `util/helm`, `util/oci` |
| Repo server | Redis | Redis | Manifest cache, revision cache | `reposerver/cache` |
| Repo server | CMP sidecars | gRPC over a Unix socket | Plugin manifest generation | `reposerver/repository`, `cmpserver` |
| ApplicationSet controller | Repo server :8081 | gRPC over TLS | Git generators | `applicationset/services` |
| ApplicationSet controller | Local Kubernetes API | HTTPS | Creates, updates and deletes Applications | controller-runtime client |
| Notifications controller | Repo server :8081 | gRPC over TLS | Commit metadata for templates | `util/notification/argocd` |
| Commit server | Git remote | git | Push hydrated manifests | `commitserver` |

Three facts in this table drive most of Argo CD's operational behaviour:

1. **Only two components touch destination clusters.** The controller does all reconciliation and syncing. The API server reaches clusters only for interactive features: viewing a live manifest, patching or deleting a single resource, logs, the terminal, and server-side diff previews.
2. **The repo server is the only component that executes repository content.** Helm templates, Kustomize builds, Jsonnet and plugins all run there. That is why it has no Kubernetes token and why the shipped NetworkPolicy lets only four Argo CD workloads reach its gRPC port.
3. **The API server and controller never call each other.** They communicate through the Kubernetes API (the Application object: annotations, `operation`, `status`) and through Redis (the resource tree). This is the key to the next chapter.

## Network policies shipped with the install

Every component gets an ingress NetworkPolicy in the base manifests (`manifests/base/*/*-network-policy.yaml`). Read them as the intended trust graph:

| Policy | Allows in |
|---|---|
| `argocd-server-network-policy` | Everything (`ingress: [{}]`), on all ports. The API server is the public entry point |
| `argocd-repo-server-network-policy` | Port 8081 only from pods labelled `argocd-server`, `argocd-application-controller`, `argocd-notifications-controller`, `argocd-applicationset-controller`. Port 8084 from any namespace |
| `argocd-redis-network-policy` | Port 6379 only from `argocd-server`, `argocd-repo-server`, `argocd-application-controller` |
| `argocd-dex-server-network-policy` | Ports 5556 and 5557 only from `argocd-server`. Port 5558 from any namespace |
| `argocd-commit-server-network-policy` | Port 8086 only from `argocd-application-controller`. Port 8087 from any namespace |
| `argocd-application-controller-network-policy` | Port 8082 from any namespace |
| `argocd-applicationset-controller-network-policy` | Ports 7000 and 8080 from any namespace |
| `argocd-notifications-controller-network-policy` | Port 9001 from any namespace |

Policies select pods by the `app.kubernetes.io/name` label, so they only hold if your cluster's network plugin enforces NetworkPolicy and nobody else can create pods with those labels in the Argo CD namespace.

> [!danger] The repo server trusts its network, not its callers
> The repo server's gRPC server has no authentication interceptor (`reposerver/server.go`, `NewServer` chains only logging, metrics, recovery and error-sanitising interceptors). It serves TLS with a self-signed certificate unless the `argocd-repo-server-tls` Secret is mounted (`util/tls/tls.go`, `CreateServerTLSConfig`), and its clients do not verify that certificate unless strict TLS is configured (`--repo-server-strict-tls`, default `false`). Client certificates are required only if a client CA file exists at `--client-ca-path` (default `/app/config/reposerver/mtls/client-ca.crt`), which turns on mutual TLS (`docs/operator-manual/mtls.md`). Without that, anything that can open a TCP connection to port 8081 can ask it to render manifests with whatever credentials it sends. The NetworkPolicy is the control. Do not delete it, and treat "can reach the repo server" as a privilege in reviews.

## Privileges: the Kubernetes RBAC each component holds

From `manifests/base/*/*-role.yaml` and `manifests/cluster-rbac/*` (the cluster-wide variant used by `install.yaml`):

| Component | Namespace Role (Argo CD namespace) | ClusterRole | Token mounted |
|---|---|---|---|
| Application controller | Read Secrets and ConfigMaps. Full control of Applications, ApplicationSets, AppProjects. Create and list events. Read Deployments | `*` on every resource and every non-resource URL | Yes |
| API server | Full control of Secrets and ConfigMaps. Full control of Applications, AppProjects, ApplicationSets. Create and list events | `get`, `patch`, `delete` on every resource. `update` on `*/finalizers`. List events, get pods and `pods/log`. Read Applications and ApplicationSets cluster-wide. Create Jobs and Argo Workflows (for resource actions) | Yes |
| ApplicationSet controller | Full control of Applications and ApplicationSets, update ApplicationSet status, read AppProjects, Secrets and ConfigMaps, create and patch events, its leader-election Lease | The same rules cluster-wide | Yes |
| Notifications controller | Read and patch Applications and AppProjects. List and watch ConfigMaps and Secrets, get its own two | none | Yes |
| Dex | Read Secrets and ConfigMaps | none | Yes |
| Redis | Get the `argocd-redis` Secret, create Secrets | none | Yes |
| Repo server | none | none | No (`automountServiceAccountToken: false`) |
| Commit server | none | none | No (`automountServiceAccountToken: false`) |

The controller's ClusterRole is what lets it manage any resource in the cluster it runs in (the `in-cluster` destination). For other clusters, its power is whatever the cluster secret's credentials grant. The API server's ability to read every Secret in its own namespace is why it can decrypt nothing on its own but can read every repository and cluster credential: those are Secrets labelled `argocd.argoproj.io/secret-type`. The `namespace-install.yaml` flavour drops the ClusterRoles; see [[10 - Installation Flavours]].

## Where state lives

| State | Stored in | Owner (writer) | If lost |
|---|---|---|---|
| Applications, AppProjects, ApplicationSets | Kubernetes custom resources | Users, GitOps, API server, controllers | This is the configuration. Back it up |
| Repository and cluster credentials | Secrets labelled `argocd.argoproj.io/secret-type: repository`, `repo-creds`, `repository-write`, `repo-write-creds` or `cluster` | API server, users | Argo CD loses access to Git and clusters |
| Settings | `argocd-cm`, `argocd-rbac-cm`, `argocd-cmd-params-cm` and other ConfigMaps, `argocd-secret` | Users | See [[09 - Configuration Surfaces]] |
| JWT signing key, admin password hash, server TLS key | `argocd-secret` (`server.secretkey`, `admin.password`, `tls.crt`/`tls.key`) | API server on first start (`util/settings/settings.go`, `InitializeSettings`) | All local sessions and API tokens become invalid |
| Initial admin password | `argocd-initial-admin-secret`, key `password` | API server on first start | Recoverable by resetting the password |
| Application status (sync, health, resources, history, operation state) | The Application's `status` field | Controller | Recomputed on the next reconciliation, except `status.history`, which is lost |
| Resource tree, managed-resource diffs | Redis | Controller | The UI tree and diff views are empty until the next reconciliation |
| Generated manifests, resolved revisions | Redis | Repo server | Regenerated on demand, slower |
| Cloned repositories | The repo server's local disk (`/tmp` volume) | Repo server | Re-cloned |
| Live cluster state | The controller's in-memory cluster cache | Controller | Rebuilt by re-listing every watched kind after restart |

> [!tip] The disaster-recovery rule of thumb
> Back up the Kubernetes objects (Applications, AppProjects, ApplicationSets, the labelled Secrets, the ConfigMaps and `argocd-secret`). Never back up Redis. See [[05 - Argo CD Disaster Recovery and Backups]].

## The control loop on one page

This is the path a change takes. [[02 - The Application Resource End to End]] walks it field by field, and later chapters walk each step through the code.

```mermaid
sequenceDiagram
    participant Dev as Asha
    participant Git as git.example.com
    participant API as argocd-server
    participant K8s as Kubernetes API (Argo CD namespace)
    participant Ctl as application-controller
    participant Repo as repo-server
    participant Dest as Destination cluster
    Dev->>Git: push commit
    Git->>API: webhook POST /api/webhook
    API->>K8s: patch Application annotation argocd.argoproj.io/refresh
    K8s-->>Ctl: informer update event
    Ctl->>Repo: GenerateManifest(repo, revision, path)
    Repo->>Git: fetch, render
    Repo-->>Ctl: manifests
    Ctl->>Ctl: diff desired vs cluster cache, assess health
    Ctl->>K8s: patch Application status (OutOfSync)
    Note over Ctl: auto-sync enabled, so the controller writes operation itself
    Ctl->>K8s: patch Application operation.sync
    Ctl->>Dest: apply resources in phases and waves
    Ctl->>K8s: patch status.operationState, clear operation
```

Without a webhook the same thing happens on a timer: the controller re-checks each Application when its last reconciliation is older than `timeout.reconciliation` (default 120 seconds plus up to 60 seconds of jitter, `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `defaultAppResyncPeriod` and `defaultAppResyncPeriodJitter`). Without auto-sync, the `operation` write comes from the API server when a user clicks Sync. Timing details are in [[12 - Reconciliation Timing and Webhooks]].

## Example

An illustrative `argocd-cmd-params-cm` that makes the wiring between components explicit. Every key exists in `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3; the values shown are the defaults except where commented. Each component's manifest maps these keys to the environment variables its flags read.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cmd-params-cm
  namespace: argocd
  labels:
    app.kubernetes.io/name: argocd-cmd-params-cm
    app.kubernetes.io/part-of: argocd
data:
  # Where the API server, controller and ApplicationSet controller find the repo server. The notifications
  # controller does not read this key: its --argocd-repo-server flag has no environment variable and is not set
  # by the base manifest, so it always uses argocd-repo-server:8081 unless you change its args
  repo.server: "argocd-repo-server:8081"
  # Where the controller finds the commit server (only used when the Source Hydrator is enabled)
  commit.server: "argocd-commit-server:8086"
  # The Redis used by the API server, controller and repo server
  redis.server: "argocd-redis:6379"
  # Source Hydrator (Beta): off by default; the *-with-hydrator manifests set it to "true"
  hydrator.enabled: "false"
  # Changed from the default: verify the repo server's certificate instead of trusting any certificate
  controller.repo.server.strict.tls: "true"
  server.repo.server.strict.tls: "true"
  applicationsetcontroller.repo.server.strict.tls: "true"
  # The API server terminates TLS itself unless this is "true" (TLS terminated at an ingress)
  server.insecure: "false"
  # Where the API server proxies Dex. The code default "argocd-dex-server:5556" has no scheme and becomes
  # https:// unless server.dex.server.plaintext is "true" (util/dex/dex.go, DexServerAddressWithProtocol)
  server.dex.server: "https://argocd-dex-server:5556"
```

> [!info] Built from
> `docs/operator-manual/argocd-cmd-params-cm.yaml` and `common/common.go` (`DefaultRepoServerAddr`, `DefaultCommitServerAddr`, `DefaultRedisAddr`, `DefaultDexServerAddr`) at v3.6.3. The strict-TLS lines require the `argocd-repo-server-tls` Secret to be signed by a CA the clients trust; see `docs/operator-manual/tls.md`.

## Under the hood

The order in which a component comes to life, using the API server and repo server as examples:

1. **Dispatch.** `cmd/main.go`, `main`: reads `filepath.Base(os.Args[0])`, overrides it with `ARGOCD_BINARY_NAME` if set, and selects the cobra command from `common.Command*` constants. Unknown names fall through to the CLI, so `argocd-linux-amd64` works.
2. **Flags from environment.** Each command defines flags whose defaults read environment variables, for example `--repo-server` defaults to `env.StringFromEnv("ARGOCD_SERVER_REPO_SERVER", common.DefaultRepoServerAddr)` in `cmd/argocd-server/commands/argocd_server.go`. The manifests set those variables from `argocd-cmd-params-cm` with `configMapKeyRef ... optional: true`, so a missing key falls back to the code default.
3. **Clients.** The API server builds a Kubernetes clientset, an Argo CD clientset, a dynamic client, a repo-server client (`apiclient.NewRepoServerClientset(repoServerAddress, repoServerTimeoutSeconds, tlsConfig)`) and Redis-backed caches (`servercache.AddCacheFlagsToCmd`, `reposervercache.AddCacheFlagsToCmd`).
4. **Settings bootstrap.** `server.NewServer` calls `settingsMgr.InitializeSettings`, which creates the admin password (and `argocd-initial-admin-secret`), the JWT signing key and a self-signed TLS certificate if they do not exist, then `initializeDefaultProject` creates the `default` AppProject if it is missing.
5. **Informers.** `server.Init` starts informers for AppProjects, Applications, ApplicationSets, cluster secrets and the notifications ConfigMap and Secret. `Run` waits for the project, application and cluster caches to sync before it reports available.
6. **Listen.** `server.Listen` opens the main and metrics listeners and a loopback gRPC client connection used by the REST gateway.
7. **The repo server** (`cmd/argocd-repo-server/commands/argocd_repo_server.go`) builds its TLS configuration (`reposerver.NewServer`), starts the ask-pass Unix socket server, serves `/healthz` and `/metrics` on 8084, initialises the GnuPG keyring if signature verification is enabled, and serves gRPC on 8081. Its `/healthz?full=true` liveness check opens a gRPC connection to itself and calls the standard gRPC health service, so a wedged gRPC server gets restarted.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Applications show `ComparisonError` with "Failed to load target state" | The controller cannot get manifests: repo server down, unreachable, timing out, or the Git fetch or render failed | Check repo server pods and logs, the `argocd-repo-server` Service, and the error text, which carries the repo server's message |
| A new in-house component cannot reach `argocd-repo-server:8081` | `argocd-repo-server-network-policy` only admits four Argo CD pod labels | Add an explicit NetworkPolicy for that client rather than editing labels |
| UI shows the app but an empty resource tree after a Redis restart | The tree lives in Redis, written by the controller; the controller's two-level cache skips the Redis write when its in-memory copy is unchanged (`util/cache/twolevelclient.go` `Set`), so a refresh may not rewrite it | Restart the application controller, which repopulates Redis; see [[07 - Redis and the Caching Layers]] |
| Every user is logged out at once | `server.secretkey` in `argocd-secret` changed or the Secret was recreated | Restore `argocd-secret` from backup; regenerate API tokens otherwise |
| SSO login page errors with a proxy error to Dex | Dex not running, `server.dex.server` wrong, or the Dex NetworkPolicy blocks a renamed server pod | Check `argocd-dex-server` pods and the API server log |
| Hydrated manifests never appear | The commit server is not installed (default `install.yaml`) or `hydrator.enabled` is not `true` | Use a `*-with-hydrator` manifest set |
| Controller cannot manage a resource in the local cluster under `namespace-install.yaml` | No ClusterRole in that flavour | Grant the needed RBAC, or use the cluster-wide install |
| Strict TLS enabled and every repo server call fails with certificate errors | The repo server still serves a self-signed certificate | Provide `argocd-repo-server-tls` signed by a CA the clients load |

## Debugging

- **Map the symptom to a component first.** Wrong manifests or render errors: repo server. Wrong diff, health or sync behaviour: controller. Login, RBAC "permission denied", UI errors on actions: API server. Missing generated Applications: ApplicationSet controller.
- **Check the pods and their probes.** `kubectl -n argocd get pods -l app.kubernetes.io/part-of=argocd` (the `part-of` label is on every base manifest). Each component's health endpoint: API server `:8080/healthz`, repo server `:8084/healthz`, controller `:8082/healthz`, commit server `:8087/healthz`. `?full=true` on the API server lists clusters to catch a corrupted informer; on the repo server and commit server it performs a real gRPC health call.
- **Startup log lines** tell you the effective configuration. The API server logs `argocd <version> serving on port 8080 (url: ..., tls: ..., namespace: ..., sso: ...)` and `Enabled application namespace patterns: ...` (`server/server.go`, `Run`). The repo server logs `argocd-repo-server is listening on ...`.
- **Controller reconciliation log.** Every refresh ends with a `Reconciliation completed` line carrying `time_ms`, `patch_ms` and per-step checkpoints such as `compare_app_state_ms` (`controller/appcontroller.go`, `processAppRefreshQueueItem`). Slow `compare_app_state_ms` usually means a slow repo server.
- **Metrics ports** for scraping: 8082 (controller, Service `argocd-metrics`), 8083 (API server), 8084 (repo server), 8087 (commit server), 8080 (ApplicationSet controller), 9001 (notifications), 5558 (Dex). See [[03 - Argo CD Metrics and Alerting]].
- **Profiling.** The API server, repo server and controller metrics muxes register `/debug/pprof/` (`util/profile/profile.go`), which answers only when the profiler file `/home/argocd/params/profiler.enabled` contains `true`, that is when `<component>.profile.enabled: "true"` is set in `argocd-cmd-params-cm`.

## When to use which component boundary

| You want to | Change or inspect | Not |
|---|---|---|
| Change how manifests are rendered (tools, plugins, size limits, timeouts) | Repo server and its sidecars | The controller |
| Change reconciliation timing, sync concurrency, sharding, diff strategy | Controller (`controller.*` keys) | The API server |
| Change login, SSO, RBAC, TLS of the UI, webhook handling | API server (`server.*` keys, `argocd-cm`, `argocd-rbac-cm`) | The controller |
| Scale for many Applications | Controller (shards, processors) and repo server (replicas, parallelism) | API server replicas alone |
| Scale for many UI and CLI users | API server replicas | The controller |
| Add a new client that needs manifests | A NetworkPolicy to the repo server, ideally with mTLS | Exposing port 8081 broadly |

## Sources

- `argo-cd` `cmd/main.go`, `main`, at v3.6.3
- `argo-cd` `common/common.go`, `Command*`, `DefaultPort*`, `Default*Addr` constants, `DefaultPluginSockFilePath`, at v3.6.3
- `argo-cd` `Dockerfile` (final image symlinks), at v3.6.3
- `argo-cd` `cmd/argocd-server/commands/argocd_server.go`, `NewCommand`, at v3.6.3
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go`, `NewCommand`, at v3.6.3
- `argo-cd` `cmd/argocd-application-controller/commands/argocd_application_controller.go`, `defaultAppResyncPeriod`, `defaultAppResyncPeriodJitter`, at v3.6.3
- `argo-cd` `cmd/argocd-applicationset-controller/commands/applicationset_controller.go` (flags `--metrics-addr`, `--probe-addr`, `--webhook-addr`), at v3.6.3
- `argo-cd` `cmd/argocd-notification/commands/argocd_notification.go`, `defaultMetricsPort`, at v3.6.3
- `argo-cd` `cmd/argocd-commit-server/commands/argocd_commit_server.go`, at v3.6.3
- `argo-cd` `cmd/argocd-dex/commands/argocd_dex.go`, `NewRunDexCommand`, at v3.6.3
- `argo-cd` `util/dex/config.go` (Dex listen addresses 5556, 5557, 5558), at v3.6.3
- `argo-cd` `util/askpass/server.go`, `Environ`, and `util/askpass/common.go`, at v3.6.3
- `argo-cd` `cmd/argocd/commands/headless/headless.go`, `MaybeStartLocalServer`, at v3.6.3
- `argo-cd` `server/server.go`, `NewServer`, `Init`, `Listen`, `Run`, `initializeDefaultProject`, at v3.6.3
- `argo-cd` `reposerver/server.go`, `NewServer`, `CreateGRPC`, at v3.6.3
- `argo-cd` `util/tls/tls.go`, `CreateServerTLSConfig`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `InitializeSettings`, at v3.6.3
- `argo-cd` `util/profile/profile.go`, `RegisterProfiler`, at v3.6.3
- `argo-cd` `controller/appcontroller.go`, `processAppRefreshQueueItem`, at v3.6.3
- `argo-cd` `commitserver/commit/commit.proto`, `CommitHydratedManifestsRequest`, at v3.6.3
- `argo-cd` `manifests/install-with-hydrator.yaml`, `manifests/ha/install.yaml`, `manifests/base/**` (Deployments, Services, Roles, NetworkPolicies), `manifests/cluster-rbac/**`, `manifests/README.md`, at v3.6.3
- `argo-cd` `docs/operator-manual/architecture.md` at v3.6.3
- `argo-cd` `docs/developer-guide/architecture/components.md` at v3.6.3
- `argo-cd` `docs/operator-manual/argocd-cmd-params-cm.yaml` at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `docs/operator-manual/mtls.md` and `docs/operator-manual/tls.md` at v3.6.3
- `argo-cd` `docs/operator-manual/core.md` at v3.6.3

## Key takeaways

- Argo CD is one multi-call binary. `argocd-server`, `argocd-repo-server`, `argocd-application-controller`, `argocd-applicationset-controller`, `argocd-notifications`, `argocd-commit-server`, `argocd-dex`, `argocd-cmp-server`, `argocd-git-ask-pass` and `argocd-k8s-auth` are all the same executable selected by name.
- Main ports: API server 8080 (everything multiplexed) and 8083 (metrics); repo server 8081 and 8084; controller 8082; commit server 8086 and 8087; ApplicationSet controller 7000, 8080 and 8081; notifications 9001; Dex 5556, 5557 and 5558; Redis 6379.
- Only the controller reconciles and syncs. The API server touches clusters only for interactive features and never calls the controller: they meet in the Application object and in Redis.
- The repo server runs untrusted repository content, has no Kubernetes token, authenticates nobody by default, and is protected by a NetworkPolicy and optionally mutual TLS.
- The controller holds `*` on the local cluster; the API server can read every Secret in the Argo CD namespace. Those two are the crown jewels.
- Kubernetes objects are the source of truth. Redis and the repo server's disk are disposable caches; `status.history` is the only status field that does not come back by itself.

## Common misconceptions

- **"The UI's Sync button makes the API server apply manifests."** It writes an `operation` on the Application. The controller applies.
- **"Redis holds Argo CD's configuration."** It holds caches only. The configuration is Kubernetes objects.
- **"The repo server authenticates its callers."** Not unless you enable mutual TLS. By default the NetworkPolicy is the only gate.
- **"Each component is a different image."** They are the same image and binary; privileges differ through ServiceAccounts, mounts and policies.
- **"The commit server is part of every install."** Only the `*-with-hydrator` manifests include it, for the Beta Source Hydrator.
- **"Dex is required for SSO."** It is required only for connectors Dex provides; a direct OIDC provider configured in `oidc.config` does not need it.

## Self-check questions

1. A colleague says "the API server and the controller must talk gRPC, otherwise how would a sync start?". What is the actual mechanism?
2. Which components may connect to the repo server's port 8081 under the shipped NetworkPolicies, and why does it matter that the list is short?
3. Why does the repo server Deployment set `automountServiceAccountToken: false`, and how does it get Git credentials anyway?
4. Name the two components that connect to destination clusters, and give two things only the API server does there.
5. Redis is wiped. Which UI features degrade, which state is lost for good, and what brings everything back?
6. How does `argocd-git-ask-pass` run if the image has no `argocd-git-ask-pass` symlink?
7. Which port do you scrape for the controller's metrics, and through which Service?

> [!success]- Answers
> 1. They do not call each other. The API server writes `operation.sync` on the Application through the Kubernetes API (`argo.SetAppOperation`). The controller's Application informer sees the update and queues the app on its operation queue, then runs the sync.
> 2. Pods labelled `argocd-server`, `argocd-application-controller`, `argocd-notifications-controller` and `argocd-applicationset-controller`. It matters because the repo server does not authenticate callers by default and renders whatever repository and credentials a request contains, so network reachability is effectively permission to use it.
> 3. It executes repository content (Helm, Kustomize, Jsonnet, plugins), so it is the component most exposed to malicious input; giving it no Kubernetes token limits what a compromise can reach. Callers look up credentials themselves and send them inside each gRPC request (for example `ManifestRequest.Repo`).
> 4. The application controller and the API server. The API server serves live manifests, single-resource patch and delete, pod logs, the web terminal and server-side diff previews.
> 5. Resource trees and managed-resource diff views are empty until the controller reconciles each app again; manifest and revision caches are cold, so the next reconciliations are slower; revoked-token markers are lost, so a token revoked by logout but not yet expired could be accepted again until it expires. No configuration is lost. The next reconciliation of each Application rewrites its tree.
> 6. The repo server puts `GIT_ASKPASS=argocd` and `ARGOCD_BINARY_NAME=argocd-git-ask-pass` into Git's environment. Git runs `argocd`, and `cmd/main.go` routes on `ARGOCD_BINARY_NAME` to the ask-pass command, which fetches the credential over a Unix socket.
> 7. Port 8082 through the `argocd-metrics` Service. The `argocd-application-controller` Service is headless with no ports.

## Exercises

1. Open `manifests/install.yaml` at v3.6.3 and list every container image it pulls. Explain why the Dex pod has an init container that uses the Argo CD image.
2. Read `argocd-repo-server-network-policy`, then list which components it admits and why, then design a NetworkPolicy that lets a hypothetical new in-cluster client reach the repo server, and decide whether you would also require mutual TLS. (Argo CD Image Updater does not need such a rule: it talks to the Kubernetes API and Git directly, see [[01 - Image Updater Architecture]].)
3. Draw from memory the connection diagram in this chapter, including ports. Compare and fix.
4. Read `server/server.go`, `newArgoCDServiceSet`, and list which services receive the repo server client. Predict which UI screens break if the repo server is down but the controller is healthy.
5. On your own cluster, if you have one, compare the effective `argocd-cmd-params-cm` with the defaults in the example and explain each difference.

## What changed in your mental model?

Before: Argo CD is "a controller with a UI". After: it is a set of processes with deliberately separated privileges. The controller is the only actor that changes clusters. The API server is the only public door and the guardian of credentials and RBAC. The repo server is a sandbox for untrusted repository content, trusted by network placement. The Application object in the Kubernetes API is the bus they share, and Redis is only an accelerator.

## Can you explain this to a teammate?

A teammate asks "if I delete the Redis pod, do we lose our Argo CD setup?". In two minutes, explain what Redis stores, which components use it, what users would notice, and where the real configuration lives.

## Red-team this design

> To save resources, a platform team runs Argo CD with the NetworkPolicies removed ("our CNI doesn't enforce them anyway"), exposes the repo server through a LoadBalancer so a CI job can call `GenerateManifest` to preview manifests, runs the API server with `server.insecure: "true"` behind an ingress that also serves plain HTTP, and stores `argocd-secret` in a public Git repository so the setup is "fully GitOps".

What can go wrong?

> [!success]- Discussion
> - **Repo server on a LoadBalancer:** it authenticates no one by default and will render any repository with any credentials sent to it, and run Helm, Kustomize and plugins on the input. Anyone who can reach it can use it as a rendering and fetch service inside your network, and probe internal Git hosts. Keep it internal, and if another client needs it, use a NetworkPolicy plus mutual TLS.
> - **No enforced NetworkPolicies:** every pod in the cluster can reach the repo server and Redis. The Redis password helps, but Redis then becomes a target for cache poisoning attempts.
> - **Insecure API server behind plain HTTP:** with `server.insecure`, the session cookie is set without the `Secure` flag (`setTokenCookie` passes `!server.Insecure`), so any plain-HTTP path to the same host can leak it. Terminate TLS everywhere and redirect HTTP to HTTPS at the ingress.
> - **`argocd-secret` in public Git:** it holds `server.secretkey`, the HMAC key that signs every local session and API token. Anyone with it can mint an admin token. Use a secrets manager or sealed secrets ([[05 - Secrets in GitOps]]).

## Common interview and system-design question

*"Walk me through Argo CD's architecture and where you would put the security boundaries."* A strong answer names the components and their ports, explains that the controller alone reconciles and syncs and that the API server and controller communicate through the Application custom resource, places the API server as the only externally exposed component with authentication and RBAC, describes the repo server as the sandbox for untrusted manifests with no Kubernetes token and network-level protection (plus mTLS if needed), identifies the controller's cluster-wide permissions and the credential Secrets as the highest-value assets, and treats Redis as a disposable cache. Strong candidates mention sharding the controller and scaling the repo server separately, and that `argocd-secret`'s signing key is a full-compromise secret.

## What to build next

Read [[02 - The Application Resource End to End]] next: it follows one Application through every component you met here, field by field. Then keep this chapter open as a map while you read [[04 - The Repo Server]] and [[05 - The Application Controller]].

**Next:** [[02 - The Application Resource End to End]]
