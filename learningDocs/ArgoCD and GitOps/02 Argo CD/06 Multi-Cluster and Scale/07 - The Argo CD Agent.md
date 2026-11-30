#argocd #operations #multi-cluster #scaling

# The Argo CD agent

> [!abstract] What you will learn
> - What the Argo CD agent (`argoproj-labs/argocd-agent`, pinned at v0.11.0, pre-1.0) changes about multi-cluster Argo CD: who connects to whom, where reconciliation runs and where credentials live.
> - The two components, the principal on the control plane and the agent on each workload cluster, and which Argo CD components run where.
> - Managed and autonomous modes, namespace-based and destination-based mapping, and what each means for who owns an Application.
> - How the UI still shows live resources, logs and resource trees from clusters it cannot reach: the resource proxy and the Redis proxy.
> - How agents authenticate (mTLS, header-based behind a mesh), how they are registered and revoked, and how the principal's active/passive HA (Beta) works.
> - The trust boundaries and failure behaviour of the agent model compared with hub-and-spoke, and when it is worth the extra moving parts.

## The problem

In the classic hub-and-spoke model ([[03 - Hub-and-Spoke vs Instance per Cluster]]), one Argo CD reaches out to every managed cluster. The hub holds a credential for every cluster ([[01 - Cluster Management and Credentials]]), every cluster's API server must be reachable from the hub, and one application controller (or a few shards, [[04 - Controller Sharding and Dynamic Cluster Distribution]]) watches and caches every object in every cluster. That works for tens of clusters on a good network. It strains with hundreds of clusters, with clusters behind NAT or firewalls, with factory floors, ships and shops on flaky links, and with security teams who do not want one place holding admin credentials for the whole fleet.

The opposite model, a full Argo CD in every cluster, removes those problems and loses the single pane of glass: there is no central UI, API or place to define applications.

The Argo CD agent project sits between the two. Each workload cluster runs a small Argo CD (at least the application controller, repo server and Redis) that reconciles locally, plus an **agent** that connects *out* to a **principal** on a central control plane. The principal mirrors Applications between the hub and the agents and serves the central Argo CD UI and API with data from the workload clusters. The project's own architecture page lists the motivations: resource consumption on the hub, connection management, the hub as a single point of failure, network dependency, the concentration of credentials, and geographic diversity.

> [!warning] Pre-1.0, outside the main Argo CD project
> The agent lives in the `argoproj-labs` organisation, not `argoproj`, and this book pins v0.11.0 (released 2026-11-11). Pre-1.0 means breaking changes between minor versions are expected, and its documentation is still catching up with its code in places (this chapter notes where). Within the project, principal HA and agent self-registration are labelled Beta. The v0.11.0 module is built against `github.com/argoproj/argo-cd/v3 v3.6.1` (`go.mod`).

## Architecture

```mermaid
flowchart LR
    subgraph CP["Control plane cluster (hub)"]
        UI["argocd-server, UI and API"]
        RS0["argocd-repo-server, argocd-redis"]
        P["principal: gRPC :8443, resource proxy :9090, Redis proxy :6379"]
        APPS[("Applications, AppProjects, repo Secrets")]
        UI -->|"cluster Secret: https://argocd-agent-resource-proxy:9090?agentName=prod-eu"| P
        UI -->|"redis.server: argocd-agent-redis-proxy:6379"| P
        P --- APPS
    end
    subgraph W1["Workload cluster prod-eu (spoke)"]
        A1["agent"]
        AC1["application-controller, repo-server, redis"]
        A1 --- AC1
    end
    subgraph W2["Workload cluster prod-us (spoke)"]
        A2["agent"]
        AC2["application-controller, repo-server, redis"]
        A2 --- AC2
    end
    A1 -->|"outbound gRPC stream, mTLS"| P
    A2 -->|"outbound gRPC stream, mTLS"| P
    AC1 -->|"Git, Helm, OCI"| G["Git server, registries"]
    AC2 --> G
```

Three design principles from `docs/concepts/architecture.md` explain most of the behaviour:

- **The agent always initiates the connection.** The principal never dials a workload cluster. Agents open a bidirectional gRPC stream to the principal and both sides send events over it.
- **A permanent network connection is neither expected nor required.** Reconciliation is local, so a workload cluster keeps converging on its desired state while disconnected.
- **Workload clusters stay autonomous.** With the right mode, a cluster can run indefinitely without the control plane.

### Which Argo CD components run where

From `docs/getting-started/index.md` ("Argo CD Component Placement") and the kustomizations in `install/kubernetes/argo-cd/`:

| Component | Control plane | Workload cluster |
|---|---|---|
| `argocd-server` (UI, API) | Yes | No |
| `argocd-dex-server` | Optional | No |
| `argocd-repo-server`, `argocd-redis` | Yes (for the UI and API) | Yes (for the local controller) |
| `argocd-application-controller` | Not supported in the standard layout | Yes |
| `argocd-applicationset-controller` | Mode-dependent | Autonomous mode only, if wanted |
| argocd-agent | Principal | Agent |

The `install/kubernetes/argo-cd/principal` overlay removes the application controller and the ApplicationSet controller from a standard Argo CD install, adds `update` on `applications` to the `argocd-server` ClusterRole, and lets the principal reach Redis. The `agent-managed` overlay removes the API server, Dex, the notifications controller and everything ApplicationSet-related, including the ApplicationSet CRD. All of these overlays reference Argo CD's manifests at `ref=stable`, so pin them to a release in your own copy.

Two documentation inconsistencies at v0.11.0 are worth knowing. `docs/concepts/argocd-integration.md` says the earlier pattern with the repo server and Redis centralised on the control plane "is no longer supported", while the managed-mode page still describes the controller using the control plane's repo server and Redis as an option; treat the centralised pattern as unsupported. And the getting-started page says an application controller on the control plane is not supported, while `docs/user-guide/managed-agent/hybrid-architecture.md` describes running one there to enable app-of-apps in managed mode.

### Cost of the model

The Argo CD core components run once per workload cluster. The integration page estimates "typically requiring an additional 1-2 CPU cores and 2-4GB RAM" per workload cluster for the controller, repo server and Redis. Each cluster also pulls from Git and registries itself, so every workload cluster needs network access and credentials for its sources. In exchange, the hub no longer watches any workload cluster, and the project's features page notes that per-cluster controllers remove "the need for complex sharding configurations".

## Modes: who owns an Application

Each agent runs in one of two modes (`--agent-mode`, `ARGOCD_AGENT_MODE`, `agent.mode`). The code default in `cmd/argocd-agent/agent.go` is `autonomous`, and the sample `install/kubernetes/agent/agent-params-cm.yaml` also says `autonomous`. Mixed fleets are explicitly supported.

| | Managed | Autonomous |
|---|---|---|
| Source of truth for Application specs | The control plane | The workload cluster (typically fed from Git by an app-of-apps) |
| Create, change, delete an Application | On the principal's cluster; the agent applies it locally | On the workload cluster; the agent mirrors it to the principal |
| Local edits on the workload cluster | Reverted to the principal's version | Normal |
| Spec edits on the control plane | Normal | Reverted to the agent's version; sync and terminate are still forwarded |
| AppProjects and repository Secrets | Created on the principal, distributed to matching agents | Created locally, published for visibility |
| ApplicationSets | Run on the control plane; generated Applications are distributed | May run on the workload cluster |
| Footprint on the workload cluster | Lowest | Heavier (everything except `argocd-server` and Dex) |
| Control plane compromise | Can change what runs on the workload cluster | Cannot change specs; can still trigger sync and terminate |
| Control plane outage | Reconciliation continues; no configuration changes | Full GitOps continues |

The managed-mode page lists the trade-off plainly: managed mode "provides the classical Argo CD experience" and allows multi-cluster ApplicationSet generators, but "in the case the control plane cluster is compromised, it may affect workload clusters in managed mode, too". Autonomous mode makes the control plane "neither be a single point of failure nor of compromise", at the cost of central configuration management and of features such as progressive syncs across clusters.

### Mapping managed Applications to agents

In managed mode, the principal must decide which agent receives which Application:

- **Namespace-based mapping** (default): an Application in namespace `prod-eu` on the control plane goes to the agent named `prod-eu`. This uses Argo CD's applications-in-any-namespace feature on the control plane (the getting-started guide sets `application.namespaces: "*"`), see [[05 - Applications in Any Namespace]].
- **Destination-based mapping** (`--destination-based-mapping`, on both principal and agent): an Application's `spec.destination.name` names the agent, whatever its namespace. Several team namespaces can target one agent, the same targeting model as classic cluster Secrets.

On the agent, the destination is rewritten to the local cluster (`name: in-cluster`), and in namespace-based mapping the Application moves into the agent's own namespace (`argocd` by default). AppProjects are distributed to an agent when the agent's name matches a pattern in `.spec.destinations[].name` (and, in namespace-based mapping, also `.spec.sourceNamespaces`), and their destinations are rewritten to point at the local cluster. A deny pattern (`!name`) withholds a project from an agent. Repository and repo-creds Secrets follow their projects to the agents that need them.

In managed mode, every distributed resource carries an `argocd.argoproj.io/source-uid` annotation with the principal-side UID. If the agent sees a different UID for an existing resource (it was deleted and re-created on the principal while the agent was away), `--source-uid-mismatch-policy` decides: `recreate` (default) or `upsert`, overridable per resource by an annotation of the same name.

## The protocol

The principal serves gRPC on port 8443 by default (`--listen-port`). Agents first call the `Authentication` service (`principal/apis/auth/auth.proto`: `Authenticate`, `RefreshToken`) and then use the `EventStream` service (`principal/apis/eventstream/eventstream.proto`):

```protobuf
service EventStream {
    rpc Subscribe(stream Event) returns (stream Event);
    rpc Push(stream Event) returns (PushSummary);
    rpc Ping(PingRequest) returns (PongReply);
}
```

Events are CloudEvents (a CNCF specification for describing events in a common envelope with `specversion`, `source`, `type` and `data`). `docs/concepts/sync-protocol.md` lists the event types: `create`, `delete`, `spec-update` and `status-update` for resources; `request-synced-resource-list`, `response-synced-resource`, `request-update` and `request-resource-resync` for resynchronisation; `ping`, `pong` and `processed` for control.

```mermaid
sequenceDiagram
    participant U as "Asha (UI)"
    participant P as "principal"
    participant A as "agent prod-eu (managed)"
    participant C as "local application controller"
    A->>P: "Authenticate (mTLS client cert), then Subscribe stream"
    P->>A: "request-resource-resync"
    A->>P: "request-synced-resource-list with checksum"
    P->>A: "create or spec-update for missing or changed resources"
    U->>P: "create Application in namespace prod-eu"
    P->>A: "create event"
    A->>C: "create Application locally (destination in-cluster)"
    C->>C: "reconcile against Git"
    A->>P: "status-update (sync, health, operation)"
    P->>U: "status merged into the control-plane copy"
```

Delivery is at-least-once with per-queue ordering and idempotent handlers, according to the protocol page. After a restart of either side, a **resync** reconciles the two views: the side that owns the specs sends what is missing, using a SHA-256 checksum over the sorted `kind/name/uid` keys of all managed resources to detect drift cheaply. Which side starts the resync depends on the mode and on who restarted.

Transport options (`docs/configuration/networking.md`): gRPC over HTTP/2 by default, or gRPC over WebSocket (`--enable-websocket` on both sides) through proxies that cannot pass HTTP/2. For long-lived streams through load balancers and meshes, the agent can send HTTP/2 pings (`--keep-alive-ping-interval`, which the principal limits with `--keepalive-min-interval`) and application-level heartbeats (`--heartbeat-interval`); the page explains that meshes such as Istio do not count HTTP/2 PING frames as requests for idle timeouts, so only heartbeats keep such connections open. Compression is optional (`--enable-compression` on the agent).

## How the central UI sees clusters it cannot reach

The Argo CD API server on the control plane still thinks in terms of cluster Secrets and Redis. The principal provides both:

- **Resource proxy** (enabled by default, port 9090, Service `argocd-agent-resource-proxy`). Each agent has a cluster Secret on the control plane whose server URL is `https://<resource-proxy-address>?agentName=<agent>` (built in `cmd/ctl/agent.go` and `internal/argocd/cluster/cluster.go`), with a bearer token and a client certificate for the proxy. When the API server asks that "cluster" for a live object, logs or an exec session, the principal routes the request over the agent's stream, and the agent performs it against its local Kubernetes API. The docs note that for this to work with your application resources, the agent needs more RBAC than its default ClusterRole, which only covers namespaces and Applications.
- **Redis proxy** (port 6379, Service `argocd-agent-redis-proxy`, unless `--disable-redis-proxy`). You point the control plane's `argocd-server` at it (`redis.server: argocd-agent-redis-proxy:6379`). `RedisProxy` in `principal/redisproxy/redisproxy.go` "proxies traffic from principal Argo CD, to either, a) agent Argo CD redis or b) principal Argo CD redis, depending on the type and content of message", so resource trees and managed-resource diffs written by each workload cluster's controller are read from that cluster's Redis on demand.

The cluster Secrets created by `argocd-agentctl agent create` and by self-registration carry `argocd.argoproj.io/skip-reconcile: "true"`, with a code comment saying the annotation is honoured from Argo CD v3.4. In v3.6.3 that annotation on a cluster Secret makes every application controller shard ignore the cluster ([[04 - Controller Sharding and Dynamic Cluster Distribution]]), so a hybrid control-plane controller does not try to reconcile directly against the resource proxy.

## Authentication, registration and revocation

`docs/configuration/authentication.md` lists the methods:

| Method | When | Notes |
|---|---|---|
| mTLS (mutual TLS: both sides present certificates) | Direct connections | Recommended. Agent identity from the client certificate's subject (`--auth "mtls:subject:CN=([^,]+)"`) or from a URI SAN (`mtls:uri:<regex>`, for SPIFFE IDs) |
| mTLS with SPIRE | Automated certificate management | SPIFFE identity (a standard for workload identities, issued by SPIRE) |
| Header-based | Behind a service mesh that terminates mTLS | The mesh passes the identity in a header |
| UserPass | Development only | Deprecated |

`MTLSAuthentication.Authenticate` (`internal/auth/mtls/mtls.go`) refuses connections without a verified client certificate chain, rejects blocklisted certificates by SHA-256 fingerprint, and extracts the agent ID with the configured regular expression. For subject matching, `--client-cert-subject-match` additionally requires the certificate subject to match the agent name, and `--require-client-certs` makes the TLS handshake itself demand a certificate. Both default to `false` in code and in the sample `principal-params-cm.yaml`, which also still uses the deprecated `mtls:CN=([^,]+)` form, and the sample agent ConfigMap uses the deprecated `userpass` credentials. Treat the sample ConfigMaps as templates to replace, not as a secure default.

Onboarding an agent (`docs/user-guide/adding-agents.md`) takes four steps: `argocd-agentctl agent create <name>` creates the cluster Secret and the proxy client certificate on the control plane; `argocd-agentctl pki issue agent <name>` issues the agent's client certificate signed by the principal's CA and stores it on the workload cluster; a namespace named after the agent is created on the control plane (namespace-based mapping only); the agent is configured with the principal's address, `agent.mode` and `agent.creds: "mtls:any"`. With **self-registration** (Beta, `--enable-self-cluster-registration` on the principal), the principal creates the cluster Secret itself the first time an agent authenticates, so a valid client certificate alone onboards an agent. That moves the security boundary entirely to whoever can obtain a certificate from your CA.

Revocation is by certificate fingerprint: `argocd-agentctl blocklist tls add <fingerprint>` writes to the `argocd-agent-tls-blocklist` ConfigMap, which the principal watches; blocklisted agents are disconnected and cannot reconnect (`docs/operations/blocklist.md`). The blocklist applies to mTLS only.

## Availability

What depends on what:

| Lost | Managed agents | Autonomous agents | Central UI and API |
|---|---|---|---|
| Network between a cluster and the hub | Keep reconciling the Applications they have; no new configuration | Fully functional | That cluster's live views fail; status goes stale |
| The principal | As above, for all clusters | Fully functional | Status and live views of all agents stale or failing |
| The whole control plane cluster | As above | Fully functional | Down |
| A workload cluster's local Argo CD | That cluster stops reconciling | Same | Shows the cluster's last status |

The principal itself supports **active/passive HA** (Beta, `docs/concepts/ha.md`; the features page still lists principal HA as a known limitation, which is out of date): two principals in separate clusters, one `ACTIVE` and one replicating Applications, AppProjects, ApplicationSets, repositories and agent-managed cluster Secrets. Agents reach whichever is active through one DNS or GSLB name, because only the active principal's `/healthz` (port 8003) returns 200. Promotion is manual (`argocd-agentctl ha promote`, `ha demote`, `ha status`, served on the HA admin port 8405). The page is candid about the limits: split-brain is possible with operator error, events not yet replicated at failure time are lost (normally sub-second, up to about 60 s under burst), and a gap triggers a full O(N) snapshot.

## Example

Ravi runs 300 store clusters on unreliable links plus two regional production clusters. Stores run autonomous agents fed by an app-of-apps from Git. `prod-eu` and `prod-us` run managed agents with namespace-based mapping, so platform engineers can create Applications centrally. This is the managed side for `prod-eu`.

On the control plane, an AppProject that is distributed to the production agents, and an Application placed in the `prod-eu` namespace:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: payments
  namespace: argocd
spec:
  # Namespace-based mapping: the agent name must match both lists.
  sourceNamespaces:
    - prod-*
  destinations:
    - name: prod-*
      namespace: payments
      server: "*"
  sourceRepos:
    - https://git.example.com/payments/deploy.git
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-api
  # The namespace selects the agent: this goes to agent prod-eu.
  namespace: prod-eu
spec:
  project: payments
  source:
    repoURL: https://git.example.com/payments/deploy.git
    targetRevision: refs/heads/main
    path: api/overlays/prod-eu
  destination:
    # Rewritten by the agent to the local cluster.
    server: https://kubernetes.default.svc
    namespace: payments
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

The principal's parameters, tightened from the sample:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-agent-params
  namespace: argocd
data:
  principal.listen.host: "0.0.0.0"
  principal.listen.port: "8443"
  principal.auth: "mtls:subject:CN=([^,]+)"
  principal.tls.client-cert.require: "true"
  principal.tls.client-cert.match-subject: "true"
  principal.tls.server.root-ca-secret-name: argocd-agent-ca
  principal.resource-proxy.enable: "true"
  principal.self-registration.enabled: "false"
```

And the agent on `prod-eu`:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-agent-params
  namespace: argocd
data:
  agent.mode: managed
  agent.creds: "mtls:any"
  agent.server.address: agents.argocd.example.com
  agent.server.port: "443"
  agent.tls.secret-name: argocd-agent-client-tls
  agent.tls.root-ca-secret-name: argocd-agent-ca
  # A load balancer in front of the principal closes idle streams after 60 s.
  agent.keep-alive.interval: "30s"
```

> [!info] Built from
> `argoproj-labs/argocd-agent` v0.11.0: `docs/user-guide/managed-agent/applications-managed-mode.md` and `appprojects-managed-mode.md` (namespace-based examples), `docs/configuration/authentication.md` (principal mTLS keys), `docs/getting-started/kubernetes/index.md` (`agent.creds: "mtls:any"`), `docs/configuration/networking.md`, and the key names in `install/kubernetes/principal/principal-params-cm.yaml` and `install/kubernetes/agent/agent-params-cm.yaml`. The Application and AppProject were validated against the Argo CD v3.6.3 CRDs. Host names are illustrative. `agent.keep-alive.interval` maps to the HTTP/2 ping interval; behind a service mesh with request-based idle timeouts you would set the heartbeat interval instead.

What happens: the principal sees `payments-api` in namespace `prod-eu` and sends a `create` event to agent `prod-eu`. The agent creates it in its own `argocd` namespace with destination `in-cluster`, and the local controller syncs from Git. Status flows back to the control-plane copy, so Asha sees it in the central UI. Opening a Pod's logs goes through the resource proxy to the agent. If the link to `prod-eu` drops, the cluster keeps self-healing `payments-api`. Edits made on the control plane meanwhile are delivered when the agent reconnects and resyncs.

## Under the hood

The path of a managed Application, in the order the code runs (`argoproj-labs/argocd-agent` at v0.11.0):

1. **`cmd/argocd-agent/principal.go` and `cmd/argocd-agent/agent.go`.** Flags and their environment variables: on the principal `--listen-port` (8443), `--auth`, `--require-client-certs`, `--client-cert-subject-match`, `--enable-resource-proxy` (true), `--resource-proxy-address`, `--disable-redis-proxy`, `--destination-based-mapping`, `--event-processors` (10), `--enable-self-cluster-registration`, `--ha-enabled`, `--ha-preferred-role` (`primary`); on the agent `--agent-mode` (`autonomous`), `--server-address`, `--server-port` (443), `--creds`, `--enable-websocket`, `--keep-alive-ping-interval`, `--enable-compression`, `--enable-resource-proxy` (true).
2. **`principal/apis/auth/auth.proto` and `internal/auth/`.** `Authenticate` runs the configured method (`internal/auth/mtls/mtls.go`, `header`, `spiffejwt`, `userpass`) and returns a token used on the event stream.
3. **`principal/apis/eventstream/eventstream.proto`, `principal/server.go`.** The `Subscribe` stream per agent with a send and receive queue pair; the event processors (`--event-processors`) apply incoming events; resync on connect.
4. **Agent side (`agent/`).** Informers on Applications, AppProjects and repository Secrets; applies `create` and `spec-update` events in managed mode, reverting local changes; sends `status-update` events; handles source-UID mismatches per policy.
5. **`principal/resourceproxy/` and `principal/redisproxy/`.** HTTP proxy for Kubernetes API requests addressed to `?agentName=` cluster URLs, and the Redis protocol proxy that sends agent-specific reads to the agent's Redis through the stream.
6. **`internal/argocd/cluster/cluster.go`.** Builds agent cluster Secrets (server URL with `agentName`, bearer token, client certificate, `skip-reconcile` annotation, `argocd-agent.argoproj-labs.io/agent-name` label) and updates their connection status.
7. **`internal/metrics/metrics.go`.** Principal metrics on port 8000 and agent metrics on port 8181.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Agent cannot connect at all after a stock install | Sample `principal.listen.host` is `127.0.0.1`; principal not exposed outside the cluster | Listen on `0.0.0.0` and expose the gRPC Service through a load balancer or ingress that passes HTTP/2 (or enable WebSocket on both sides) |
| Agent authentication failures | Certificate not signed by the principal's CA, subject does not match the agent name with subject matching on, deprecated `userpass` creds from the sample, or a blocklisted fingerprint | Reissue with `argocd-agentctl pki issue agent`; check `argocd_agent_auth_failures_total` and principal logs |
| Streams drop every minute or so through a mesh or LB | Idle timeout counts requests, and HTTP/2 pings are not requests | Set the agent heartbeat interval |
| Managed Application never appears on the agent | Wrong namespace (namespace-based) or `destination.name` (destination-based), mapping mode not set on both sides, or the AppProject not distributed to that agent | Check mapping mode and the project's `destinations` and `sourceNamespaces` patterns |
| Edits on the workload cluster keep disappearing | Managed mode reverts local changes | Make changes on the control plane, or use autonomous mode |
| Spec edits in the central UI revert | Autonomous agent owns the spec | Change it in Git on the workload side |
| Live resources or logs fail in the UI | Agent lacks RBAC for those resources, resource proxy disabled, or certificate SAN mismatch for the proxy address | Grant the agent the documented extra RBAC; check the proxy Service name against the certificate |
| Resource trees empty in the central UI | `argocd-server` not pointed at `argocd-agent-redis-proxy:6379` | Set `redis.server` for the API server |
| Application stuck `OutOfSync` or `Missing` after someone deleted it on the agent cluster | Recreated with stale `operationState` (documented default `ignore` behaviour) | `--on-application-recreate=clear-status` or `resync` |
| Both principals `ACTIVE` | Manual promotion during a partition (HA, Beta) | Promote only when the peer is confirmed down; set `preferredRole` on both |
| Unknown agents appear with self-registration on | Anyone with a certificate from the CA can onboard | Restrict the CA, blocklist, or turn self-registration off |

## Debugging

- **Is the agent connected?** On the agent, `argocd_agent_connection_status` (1 or 0), `argocd_agent_connection_start_timestamp_seconds` and `argocd_agent_auth_failures_total` on port 8181. On the principal, `argocd_principal_connected_agents` and `argocd_principal_agent_connections_total` on port 8000. In the central UI, the agent's cluster shows a connection message of the form `Agent: '<name>' is ...` set by the principal.
- **Are events flowing?** `principal_events_received`, `principal_events_sent`, `principal_event_processing_time`, `argocd_principal_event_writer_events_discarded_total`, and on the agent `agent_events_received`, `agent_events_sent` and `agent_event_propagation_latency_seconds`.
- **Are the proxies working?** `argocd_principal_resource_proxy_requests_total` and `_errors_total`, `argocd_principal_redis_proxy_requests_total` and `_errors_total`.
- **Configuration checks.** `argocd-agentctl validate principal` and `argocd-agentctl validate agent` cross-check installations; `argocd-agentctl agent list` and `agent inspect <name>` show registered agents and certificate fingerprints; `argocd-agentctl pki inspect` shows the CA.
- **HA state.** `argocd-agentctl ha status`; only the `ACTIVE` principal answers 200 on `/healthz` (8003).
- **Logs and tracing.** `--log-level` takes per-component levels; `--full-detail` enables detailed logging for named categories; `--otlp-address` exports OpenTelemetry traces (`docs/operations/tracing.md`).

## When to use the agent

| Situation | Choice | Trade-off |
|---|---|---|
| Tens of clusters, good network, hub may hold credentials | Classic hub-and-spoke ([[03 - Hub-and-Spoke vs Instance per Cluster]]) | Hub watches every cluster; shard as it grows |
| Each team or cluster wants full independence, no central UI | Instance per cluster | No single pane of glass |
| Hundreds of clusters, NAT, firewalls, edge or intermittent links, central UI wanted | Agent, autonomous mode for edge sites | Pre-1.0; Argo CD runs in every cluster; Git access from every cluster |
| Central definition of applications, hub must not hold cluster credentials | Agent, managed mode | Control plane compromise still affects managed clusters; repo Secrets distributed to agents |
| Control plane must be neither a single point of failure nor of compromise | Agent, autonomous mode | No central configuration; changes through Git only |
| Need ApplicationSet cluster generators or progressive syncs across clusters | Hub-and-spoke, or agent managed mode with destination-based mapping | Autonomous mode cannot coordinate rollouts centrally |
| Production platform needing long-term API stability today | Hub-and-spoke or instance per cluster, evaluate the agent in staging | The agent's own maturity |

## Sources

- `argoproj-labs/argocd-agent` v0.11.0, commit `81e522aa78ab814672d959e9a362f5fbd4912c03`: `README.md`, `VERSION`, `go.mod`
- `argoproj-labs/argocd-agent` v0.11.0 docs: `docs/concepts/architecture.md`, `agent-modes.md`, `argocd-integration.md`, `components-terminology.md`, `sync-protocol.md`, `ha.md`; `docs/features/index.md`; `docs/getting-started/index.md`, `docs/getting-started/kubernetes/index.md`; `docs/user-guide/managed-agent/index.md`, `applications-managed-mode.md`, `appprojects-managed-mode.md`, `repository.md`, `hybrid-architecture.md`; `docs/user-guide/autonomous-agent/index.md`; `docs/user-guide/adding-agents.md`, `self-registration.md`, `live-resources.md`; `docs/configuration/authentication.md`, `networking.md`, `ha.md`; `docs/operations/metrics.md`, `blocklist.md`
- `argoproj-labs/argocd-agent` v0.11.0 code: `cmd/argocd-agent/agent.go`, `cmd/argocd-agent/principal.go`, `cmd/ctl/agent.go`, `cmd/ctl/ha.go`, `principal/apis/eventstream/eventstream.proto`, `principal/apis/auth/auth.proto`, `principal/server.go`, `principal/redisproxy/redisproxy.go`, `internal/auth/mtls/mtls.go`, `internal/argocd/cluster/cluster.go`, `internal/argocd/cluster/manager.go`, `internal/metrics/metrics.go`
- `argoproj-labs/argocd-agent` v0.11.0 install: `install/kubernetes/principal/principal-params-cm.yaml`, `principal-clusterrole.yaml`, the principal Services; `install/kubernetes/agent/agent-params-cm.yaml`, `agent-clusterrole.yaml`; `install/kubernetes/argo-cd/principal/kustomization.yaml`, `install/kubernetes/argo-cd/agent-managed/kustomization.yaml`
- Argo CD Agent release v0.11.0: https://github.com/argoproj-labs/argocd-agent/releases/tag/v0.11.0 (read 2026-11-30, via the book's landing page)
- `argo-cd` `controller/sharding/cache.go`, `isManagedShard` (skip-reconcile on cluster Secrets), at v3.6.3
- CloudEvents specification v1.0 (event envelope attributes), as used by `docs/concepts/sync-protocol.md`

## Key takeaways

- The agent inverts hub-and-spoke: each workload cluster runs a small Argo CD that reconciles locally, plus an agent that connects out to a central principal. The hub holds no cluster credentials and watches no clusters.
- Managed mode keeps Application specs on the control plane and reverts local edits. Autonomous mode keeps them on the workload cluster (from Git) and reverts central edits, though sync and terminate still work centrally.
- Namespace-based mapping routes by the Application's namespace on the control plane; destination-based mapping routes by `spec.destination.name`.
- The central UI works through the principal's resource proxy (cluster Secrets pointing to `?agentName=` URLs) and Redis proxy. Agents need extra RBAC for live resource views.
- Use mTLS with subject matching and required client certificates. The sample ConfigMaps are not a secure default. Revoke agents through the fingerprint blocklist, and treat self-registration (Beta) as handing onboarding to your CA.
- Reconciliation survives control-plane loss. Principal HA is active/passive with manual promotion (Beta).
- The project is pre-1.0 and its docs lag its code in places. Pin versions and evaluate before betting production on it.

## Common misconceptions

- **"The agent is a lightweight replacement for Argo CD on the spokes."** Each workload cluster still runs the application controller, repo server and Redis. The agent only adds the connection to the hub.
- **"With the agent, the control plane can no longer hurt my clusters."** True only in autonomous mode. In managed mode the control plane defines what runs.
- **"No inbound connectivity means the UI cannot show live resources."** The resource proxy carries those requests over the agent's outbound stream.
- **"Disconnected clusters stop deploying."** They keep reconciling what they have. Managed clusters only miss new configuration until they reconnect.
- **"Principal HA is automatic failover."** Promotion is manual, and split-brain is possible with operator error.
- **"The default install is secure out of the box."** The sample principal ConfigMap does not require client certificates or subject matching, and the sample agent uses deprecated `userpass` credentials.

## Self-check questions

1. In the agent model, which side opens the network connection, and which Argo CD components must run on a workload cluster?
2. Asha edits a managed Application directly on `prod-eu` with `kubectl`. What happens, and why?
3. How does the central `argocd-server` show Pod logs from a cluster it has no network route to?
4. What is the difference between namespace-based and destination-based mapping, and what must be enabled on the control plane for the default one?
5. Which two principal settings should be turned on for mTLS subject matching, and why are the sample ConfigMaps not enough?
6. The control plane cluster is down for six hours. What happens to managed and to autonomous workload clusters?
7. What does self-registration change about the security boundary?
8. Why do the agent's cluster Secrets carry `argocd.argoproj.io/skip-reconcile: "true"`?

> [!success]- Answers
> 1. The agent always initiates: it opens an outbound gRPC stream to the principal. Each workload cluster runs at least the Argo CD application controller, repo server and Redis, plus the agent.
> 2. In managed mode the principal is the source of truth, so the agent reverts the change to the principal's version. The edit has to be made on the control plane.
> 3. The agent's cluster Secret on the control plane points to the principal's resource proxy (`https://argocd-agent-resource-proxy:9090?agentName=prod-eu`). The API server sends the Kubernetes API request there, the principal forwards it over the agent's stream, and the agent performs it locally and returns the result. The agent's RBAC must allow it.
> 4. Namespace-based (default) routes an Application by its namespace on the control plane, one namespace per agent. Destination-based routes by `spec.destination.name`, so many namespaces can target one agent. Namespace-based relies on Argo CD's applications-in-any-namespace on the control plane (`application.namespaces`).
> 5. `principal.tls.client-cert.require: "true"` and `principal.tls.client-cert.match-subject: "true"` (with `principal.auth: "mtls:subject:CN=([^,]+)"`). The sample principal ConfigMap sets both to `false` and uses the deprecated `mtls:CN=...` form, and the sample agent ConfigMap uses deprecated `userpass` credentials.
> 6. Both keep reconciling locally: auto-sync and self-heal continue against Git. Managed clusters cannot receive new or changed Applications until they reconnect, and then resync. Autonomous clusters keep full GitOps, since their specs come from Git locally. Only central visibility is lost.
> 7. The principal creates the cluster Secret automatically the first time an agent authenticates. So any party that can obtain a client certificate from the CA can onboard an agent, and controlling the CA becomes the onboarding control.
> 8. So that no Argo CD application controller tries to reconcile directly against the resource proxy URL. In Argo CD v3.6.3, `isManagedShard` returns false on every shard for a cluster whose Secret has that annotation.

## Exercises

1. Draw the trust boundaries for one managed and one autonomous agent: which credentials live on the control plane, which on the workload cluster, and what an attacker gains by compromising each side.
2. Read `MTLSAuthentication.Authenticate` in `internal/auth/mtls/mtls.go` and list every check that must pass before an agent ID is accepted. Which of them depend on principal flags?
3. Design the AppProject patterns for 300 store agents named `store-<n>` and two production agents, so that store projects never reach production agents and the reverse. Use deny patterns where needed.
4. Read `docs/concepts/sync-protocol.md` and predict what happens when the principal restarts while an autonomous agent is disconnected, and while a managed agent is disconnected.
5. Compare the resource cost of hub-and-spoke with three controller shards for 40 clusters against the agent model for the same 40 clusters, using the integration page's per-cluster estimate. Where does each model spend CPU and memory?

## What changed in your mental model?

Before: multi-cluster Argo CD means one controller watching many clusters, scaled by sharding. After: there is a second axis, where reconciliation runs. The agent model keeps the central UI and API but moves reconciliation, Git access and caches into each workload cluster, with only Application specs and status crossing an outbound stream. Ownership of specs (managed or autonomous) decides who can change what and what a control-plane compromise means. The UI's live views survive through two proxies the principal provides.

## Can you explain this to a teammate?

A teammate asks whether to adopt the Argo CD agent for 25 clusters in two cloud regions with good connectivity. In two minutes, explain what the agent changes, what it costs per cluster, how managed and autonomous modes differ in trust, and why you might stay with hub-and-spoke plus sharding for this fleet.

## Red-team this design

> A retailer deploys the agent to 2,000 store clusters. To keep onboarding simple, self-registration is on, and store clusters get client certificates from the company's general-purpose internal CA, which also issues certificates to developer laptops. The principal uses the sample ConfigMap unchanged except for the listen host. All stores run managed agents so that HQ can push changes, and every store's AppProject allows `destinations: [{name: "*", server: "*", namespace: "*"}]`. Repository Secrets with an organisation-wide Git token are attached to that project. The control plane runs one principal with no HA.

What can go wrong?

> [!success]- Discussion
> - **Self-registration with a shared CA:** any laptop certificate from the general-purpose CA can authenticate and be onboarded as an agent. Use a dedicated CA, enable subject matching, and keep self-registration off or tightly scoped.
> - **Sample principal settings:** client certificates are not required at the handshake and subjects are not matched to agent names, so identity checks are weaker than intended.
> - **Managed mode everywhere:** a control-plane compromise can change what runs in all 2,000 stores. Stores are the textbook case for autonomous mode fed from Git.
> - **Wildcard AppProject destinations:** every project is distributed to every agent, so every store receives every project, along with its repository Secrets.
> - **Org-wide Git token distributed to stores:** repository Secrets follow projects to agents, so a token readable on 2,000 physically exposed clusters can read every repository. Use per-store or read-only, narrowly scoped credentials.
> - **Single principal:** its loss freezes configuration changes and central visibility for the whole fleet. Stores keep reconciling, but HQ is blind. Consider active/passive HA (Beta) with a tested promotion runbook.
> - **Better design:** a dedicated CA, mTLS with required client certificates and subject matching, self-registration off, autonomous agents for stores with app-of-apps from Git, narrow AppProject patterns per agent group, scoped read-only repository credentials, the fingerprint blocklist in the runbook, principal HA, and pinned versions of a pre-1.0 project.

## Common interview and system-design question

*"Design GitOps for 1,000 edge clusters with intermittent connectivity and a central dashboard."* A strong answer explains why classic hub-and-spoke struggles (inbound connectivity, credentials, one controller watching every cluster). It proposes the agent model with local reconciliation, outbound connections and autonomous mode for edge sites fed from Git. It covers the central UI via the resource and Redis proxies, mTLS identities from a dedicated CA, revocation by blocklist, AppProject scoping per site group, and behaviour during partitions and control-plane loss. Strong candidates mention the per-cluster cost of running Argo CD everywhere, principal HA limits, the project's pre-1.0 status, and when hub-and-spoke with sharding or one instance per region is simpler.

## What to build next

Do exercise 1 for your own fleet, then try the agent in a test environment with one managed and one autonomous agent, following the project's getting-started guide at the pinned tag. Next, move to [[02 Argo CD/07 Operations/_landing]], starting with declarative setup and self-management, which apply to the control plane and to every workload-cluster Argo CD in an agent fleet.

**Next:** [[02 Argo CD/07 Operations/_landing]]
