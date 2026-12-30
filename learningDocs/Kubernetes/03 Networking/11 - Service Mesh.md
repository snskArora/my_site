#kubernetes #networking #ecosystem

# Service Mesh

> [!abstract] What you will learn
> - What a service mesh adds to Kubernetes networking, what it costs, and which of its jobs you can do without one.
> - The two halves of every mesh: proxies that carry traffic, and a control plane that configures them and issues certificates.
> - The three places a proxy can run: in each pod (sidecar), once per node, or as a separate shared deployment, and why the choice changes cost, isolation and failure behaviour.
> - How Istio (sidecar and ambient mode), Linkerd and Cilium are built, with the exact redirection mechanism of each.
> - How a workload gets a certificate, what that certificate proves, and why encryption alone protects less than people think.
> - How the Gateway API configures a mesh, and which parts of it each mesh supports.
> - What breaks: startup and shutdown order, Jobs, NetworkPolicies, probes, control plane outages, and the move to strict mutual TLS.

## Summary

Kubernetes gives every pod an address and every Service a stable name. It does not encrypt traffic between pods, it does not prove who the caller is, and it balances connections, not requests ([[05 - kube-proxy and the Service Data Plane]]). A **service mesh** adds these functions without changing the application. It puts a **proxy** into the path of each connection: a program that ends the application's connection, applies rules, and opens its own connection onwards ([[41 - Load Balancing and Proxies]]).

All the proxies together are the **data plane**. A central **control plane** watches the Kubernetes API, turns what it finds into proxy configuration, and issues a certificate to each workload.

```mermaid
flowchart LR
  API["kube-apiserver"] -- "watch: Services, EndpointSlices, Pods, routes, policies" --> CP["Mesh control plane"]
  CP -- "configuration and certificates" --> PA["Proxy for pod A"]
  CP -- "configuration and certificates" --> PB["Proxy for pod B"]
  A["App A"] -- "plain TCP" --> PA
  PA == "mutual TLS" ==> PB
  PB -- "plain TCP" --> B["App B"]
```

The main design question is where the proxy runs.

| Model | Where the proxy runs | Examples |
|---|---|---|
| **Sidecar** | One proxy container in every pod | Istio sidecar mode, Linkerd |
| **Node proxy plus shared layer 7 proxy** | A small layer 4 proxy per node. A full HTTP proxy only where you ask for it, as a separate Deployment | Istio ambient mode |
| **eBPF plus node proxy** | Small verified programs inside the kernel (eBPF) handle layers 3 and 4. One HTTP proxy per node handles layer 7 | Cilium |

Layer 4 means TCP connections. Layer 7 means the application protocol, here HTTP and gRPC (a remote call protocol that runs over HTTP/2).

Three facts to keep from this file:

1. **A mesh is a second network control plane.** It has its own upgrades, certificates and outages, and it sits in the path of every request.
2. **By default, no mesh described here refuses plain text.** Traffic between two members is encrypted automatically, but a client outside the mesh is still accepted until you change a policy.
3. **An encrypted connection is not an authorized one.** Mutual TLS (both sides show a certificate, [[31 - TLS 1.3, Certificates and DTLS]]) tells the server who is calling. You must still write the policy that says who may call.

### Versions in this file

| Project | Version read | Kubernetes versions it lists as supported or tested |
|---|---|---|
| Istio, including ztunnel | 1.32.2 (2026-12-17) | 1.33 to 1.37 |
| Linkerd | 2.20 (announced 2026-06-23, equal to edge-26.6.3). Charts and code read at edge-26.12.5 | 1.31 to 1.35 |
| Cilium | v1.20.6 | 1.33 to 1.36 |
| Gateway API | v1.7.1 | Not applicable |

> [!warning] None of them lists Kubernetes v1.38 yet
> When this was written (2026-12-28), no mesh here listed v1.38 as supported or tested. A mesh is one more component that can hold back a cluster upgrade. Check its support page first ([[06 - Upgrades, Version Skew and API Deprecations]]).

Linkerd has a special release model. Since February 2024 the open source project publishes only *edge* releases, almost weekly. A version number such as 2.20 is a tag on one of them. Stable packages come from vendors.

## What a mesh adds, and what else could do it

| Function | What the mesh does | The alternative without a mesh |
|---|---|---|
| Encryption in transit | Mutual TLS between proxies | WireGuard or IPsec in the CNI plugin ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]), or TLS in the application |
| Workload identity | A short-lived certificate for each service account | Service account tokens with an audience ([[04 - Service Accounts and Workload Identity]]) |
| Authorization | "Only the identity `frontend` may call `web`", and at layer 7 "only `GET /products`" | NetworkPolicy for pods and ports ([[10 - Network Policies]]), and checks in the application |
| Balancing per request | A layer 7 proxy picks an endpoint for each request | A client library that knows the endpoints, with a headless Service |
| Traffic splitting | Sends 5% of requests to a new version | Two Deployments behind one Service, split by replica count |
| Retries, timeouts, circuit breaking | Rules in the proxy | A library in each application |
| Telemetry | The same request rate, error rate and latency metrics for each workload | Instrumentation in each application ([[02 - Metrics and Monitoring]]) |

The strongest argument for a mesh is uniformity. If you have forty services in six languages, a library solution means six libraries, and forty teams that must upgrade them. A proxy needs one configuration.

The strongest argument against it is in the third column. Nearly every line has a smaller tool. If you need only one line, use the smaller tool.

### What a proxy cannot do

- **It cannot see into TLS that the application starts itself.** Istio documents that the sidecar does not decrypt it and treats it as an opaque stream. Linkerd says the same. You get encryption twice, and no HTTP metrics, routes or retries.
- **It does not continue traces for you.** A trace joins the requests that one user action caused. The proxy sees a request come in and another go out, but only the application knows that they belong together. It has to copy the trace headers ([[03 - Events, Audit Logs and Tracing]]).
- **It does not carry most non-TCP traffic.** Istio and Linkerd redirect TCP. UDP, and so HTTP/3, passes by without mesh functions. Cilium's encryption with WireGuard or IPsec works on packets and has no such limit.
- **It does not make delivery safer.** One TCP connection becomes three: application to proxy, proxy to proxy, proxy to application. A successful write now proves only that the nearest proxy has the bytes. [[44 - Container and Cloud Networking]] explains this effect.

## What it costs

**Latency.** Every proxy adds work to each request. The Istio documentation gives these averages for its three paths, at the 90th and 99th percentile:

| Path | Proxies crossed | Latency, p90 and p99 |
|---|---|---|
| Ambient, layer 4 only | 2 (two node proxies) | 0.16 ms and 0.20 ms |
| Ambient with a waypoint | 3 | 0.40 ms and 0.50 ms |
| Sidecar | 2 (both process HTTP) | 0.63 ms and 0.88 ms |

These are the project's own numbers. The benchmark page that describes the tests is for Istio 1.24, with 1 KB requests over HTTP/1.1 on bare metal. Use them to compare the paths with each other, not to predict your own latency. A request that causes ten calls in a row pays the price ten times.

**CPU and memory.** From the same 1.24 tests, with 1,000 requests per second: a sidecar used about 0.20 vCPU and 60 MB, a waypoint about 0.25 vCPU and 60 MB, and a ztunnel about 0.06 vCPU and 12 MB. More important for the scheduler are the *requests* that the charts set, because they are reserved whether or not there is traffic. Worked example 3 does the sum.

**Configuration size.** By default, each Istio sidecar receives configuration for all Services in all namespaces, including those outside the mesh. Memory per sidecar therefore grows with the cluster, and total memory grows with pods multiplied by services. The documentation calls it critical to limit this scope at large scale, with the `Sidecar` resource, `exportTo` or `discoverySelectors`.

**People.** Istio publishes a minor release about once a quarter and supports each one until six weeks after the second release that follows. Someone must keep up, rotate its root certificate, and be able to say at three in the morning whether an error came from the application or from the proxy. This cost has no table, and it is usually the largest one (my judgement).

## The control plane

The control plane has three jobs in every mesh.

| Job | Istio | Linkerd | Cilium |
|---|---|---|---|
| Discovery and configuration | `istiod` | `destination`, which also serves policy | The agent on each node, and the operator |
| Certificates | `istiod` contains the certificate authority (CA) | `identity` | None by default. A CA is needed only for the ztunnel option |
| Putting the proxy into pods | `istiod` serves the admission webhook. The `istio-cni` agent prepares ambient pods | `proxy-injector` | Not needed. The agent already handles each pod's network |

### xDS in outline

Envoy, the proxy used by Istio sidecars, by waypoints and by Cilium, takes its configuration over a family of streaming APIs called **xDS**, for "x discovery service". Each letter is one type of resource:

| API | Delivers | Kubernetes origin |
|---|---|---|
| LDS (listener) | Addresses and ports to accept on | Services and their ports |
| RDS (route) | HTTP rules | HTTPRoute, VirtualService |
| CDS (cluster) | Named groups of backends and how to talk to them | Services, DestinationRule |
| EDS (endpoint) | The addresses in each group | EndpointSlices |
| SDS (secret) | Certificates and keys | The mesh CA |

The last column is my summary for Istio. VirtualService and DestinationRule are Istio's own objects: the first holds routing rules, the second says how to talk to a destination, for example its load balancing and circuit breaking. The proxy keeps a stream open. The control plane pushes a change, and the proxy accepts or rejects it. EDS is separate for a good reason: pods change all the time, and Envoy's documentation says that a change of endpoints leaves the other hosts untouched, while a changed cluster definition drains its connection pools.

Two properties follow, and they explain many incidents:

- **Configuration is eventually consistent.** The API server accepts your route at once. The proxies learn of it later, and not all at the same moment. Istio's documentation speaks of a lag in the order of seconds in large deployments.
- **The proxy survives the control plane.** The xDS documentation says that when the management server becomes unreachable, Envoy keeps the last known configuration. So an `istiod` outage does not stop traffic between running pods. It freezes their picture of the world.

Istio's ztunnel uses the same transport but its own resource types, `Address` and `Authorization`. The reason is size. In the project's tests, the custom types were ten times cheaper than Envoy's general ones. Linkerd does not use xDS. Its proxies ask the `destination` service over their own gRPC API, for the destinations they actually use.

## Istio in sidecar mode

### How the proxy gets into the pod

1. You label a namespace with `istio-injection=enabled`, or with `istio.io/rev=<revision>`, or a pod template with `sidecar.istio.io/inject: "true"`.
2. A controller, such as the ReplicaSet controller, creates a Pod. The API server calls `istiod` through a mutating admission webhook ([[05 - Admission Control, Webhooks and CEL Policies]]).
3. `istiod` returns a patch that adds an init container and the container `istio-proxy`, which holds Envoy and a small agent.
4. The changed Pod is stored and scheduled. Your Deployment is unchanged.

So existing pods are not affected until they are recreated. And because a pod is only complete with its proxy, the webhook uses `failurePolicy: Fail`: if `istiod` cannot answer, the Pod is rejected.

> [!warning] One istiod replica is a single point of failure for new pods
> The chart starts with one replica (`autoscaleMin: 1`). While it is away, for example during a node drain, pods that need injection cannot be created, and neither can the replacements for the pods you are draining. **Documented:** set `autoscaleMin` to at least 2 and spread the replicas over nodes.

### How traffic reaches the proxy

The init container `istio-init` runs `iptables` inside the pod's network namespace. The rules are in the `nat` table and redirect TCP to local ports:

| Direction | Rule, simplified | Result |
|---|---|---|
| Out | `OUTPUT` → `ISTIO_OUTPUT` → `REDIRECT --to-ports 15001` | Each TCP connection the application opens lands on Envoy's outbound port |
| In | `PREROUTING` → `ISTIO_INBOUND` → `REDIRECT --to-ports 15006` | Each TCP connection to the pod lands on Envoy's inbound port |
| Exception | `-m owner --uid-owner 1337 -j RETURN` | Envoy's own traffic is not redirected again. Otherwise it would loop |

Envoy runs as user 1337, and this is how the kernel tells its packets from the application's. It asks the kernel for the original destination of the redirected connection, so it still knows that the application wanted `10.96.0.87:80`. [[18 - The Linux Packet Path]] covers the hooks.

This has a side effect that surprises people: **`kube-proxy` is no longer involved in these connections.** Envoy ends the connection to the Service address inside the pod, picks an endpoint from its own list, and connects to the pod address directly. `kube-proxy` rules on the node never see the Service address.

`istio-init` needs the capabilities `NET_ADMIN` and `NET_RAW`, which the `baseline` and `restricted` Pod Security Standards forbid ([[06 - Pod Security - Security Contexts and Pod Security Standards]]). The alternative is Istio's CNI node agent. It installs a *chained* CNI plugin that writes the same rules from outside while the runtime sets up the sandbox ([[01 - The Network Model and CNI]]). Your main CNI plugin stays in place.

> [!warning] The redirect is not a security boundary for the pod itself
> **Documented:** the application and its sidecar share a network namespace, and a compromised application may be able to bypass its own sidecar. What Istio promises is narrower: a client cannot bypass *another* pod's sidecar. So enforce rules at the receiver, and use a NetworkPolicy with an egress gateway if you must control outgoing traffic.

### Which protocol is it?

Envoy must know whether a connection carries HTTP before it can apply HTTP rules. Istio reads the first bytes to find out. This fails for protocols in which the server speaks first, such as MySQL or SMTP, because the client sends nothing to look at. Declare the protocol instead, with `appProtocol` on the Service port, or with a port name such as `http-web`. If both exist, `appProtocol` wins.

## Istio in ambient mode

Ambient mode splits the work. A **ztunnel** on each node does layer 4 for all mesh pods there: mutual TLS, identity-based policy and TCP metrics. It never parses HTTP. A **waypoint** is an Envoy Deployment that does layer 7 for the namespaces or Services that ask for it. The project calls the mode production-ready for a single cluster since 1.22, and its core features are marked Stable.

The reason for the split is cost and risk. Most users first want encryption and identity, and these are cheap. HTTP processing is expensive, and it has more code that can fail or be attacked. In sidecar mode, everyone pays for both.

| Component | Kind | Job |
|---|---|---|
| `istiod` | Deployment | The same control plane as in sidecar mode |
| `istio-cni-node` | DaemonSet | Notices pods that belong to the mesh, and writes redirect rules in their network namespace |
| `ztunnel` | DaemonSet | The layer 4 proxy, written in Rust |
| Waypoint | Deployment and Service, created by `istiod` from a `Gateway` object | The layer 7 proxy |

You add workloads with the label `istio.io/dataplane-mode=ambient` on a namespace or a pod. No pod restarts, and no container is added.

### How a node proxy listens inside your pod

The obvious design for a node proxy has rules on the node that steer pod traffic to it. These can collide with the CNI plugin, which owns the node's network. Ambient mode puts the redirection inside the pod instead, and the only rule it needs on the node is one for health probes. It uses a property of Linux: a socket belongs to the network namespace in which it was created, not to the one its process lives in.

```mermaid
sequenceDiagram
  participant R as Container runtime
  participant P as istio-cni plugin
  participant C as istio-cni agent
  participant N as Pod network namespace
  participant Z as ztunnel on the node
  R->>P: CNI ADD, after the main plugin
  P->>C: "new pod" over a Unix socket
  C->>N: enter, write iptables rules
  C->>Z: pod identity and the namespace file descriptor
  Z->>N: open listeners on 15001, 15006 and 15008
  Z-->>C: ready
  C-->>P: success
  P-->>R: success
  Note over R: Only now do the containers start
```

- **15001** takes what the pod sends.
- **15006** takes plain text that arrives.
- **15008** takes encrypted mesh traffic that arrives.

Because the CNI plugin runs synchronously before any container, the network is ready at the first instruction, even for init containers. If the agent or ztunnel is not ready, the plugin fails and the sandbox is retried. The design document names the old sidecar startup problem as the reason for this order. For a pod that is already running when you label it, the agent learns of it from the API server and does the same work.

DNS queries are also redirected by default, to port 15053. That is the exception to "TCP only".

### HBONE: the tunnel between proxies

**HBONE** (HTTP-Based Overlay Network Environment) is Istio's name for three standards combined: HTTP/2, its `CONNECT` method, and mutual TLS, on TCP port 15008. The client's ztunnel opens a TLS connection, and sends one `CONNECT` stream per application connection, naming the real destination. The application's bytes travel unchanged inside.

- **The destination of the packets is the pod, not the other node's ztunnel.** Ztunnel also keeps the original source address. So the CNI plugin still sees pod-to-pod traffic, but on port 15008.
- **Connections are pooled** by source identity, destination identity and address. Several connections from one pod to the same destination can share one TCP connection, and with it the delay when a packet is lost ([[36 - HTTP 2 and HTTP 3]]).
- **Traffic within one node** takes the same path through ztunnel and HBONE, so policy and telemetry do not depend on where a pod was scheduled.

### Waypoints

A waypoint is created from a `Gateway` with a special class, and then assigned with a label:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: waypoint
  namespace: shop
  labels:
    istio.io/waypoint-for: service
spec:
  gatewayClassName: istio-waypoint
  listeners:
    - name: mesh
      port: 15008
      protocol: HBONE
```

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: shop
  labels:
    istio.io/dataplane-mode: ambient
    istio.io/use-waypoint: waypoint
```

A waypoint belongs to the **destination**. The client's ztunnel sees that `web` has a waypoint and sends the connection there, with the Service address as the target. The waypoint chooses the pod and opens a second tunnel. HTTP is processed once, not twice as with two sidecars.

Four consequences need care:

1. **The destination now sees the waypoint's identity, not the client's.** A ztunnel policy that allows `frontend` stops matching. Move the policy to the waypoint, with `targetRefs`.
2. **The label does not force anything.** If the waypoint does not exist or has no address, or if a client calls the pod address directly, ztunnel sends traffic straight to the pod. HTTP policies are then not applied. A waypoint that exists but has no healthy pod is different: ztunnel reports `unknown waypoint` and the connection fails (derived from `src/proxy/outbound.rs` and `src/state.rs`).
3. **Sidecar clients bypass waypoints, and so do Istio ingress gateways** unless you set `istio.io/ingress-use-waypoint: "true"`.
4. **Layer 7 policy without a waypoint fails in two directions.** Ztunnel cannot evaluate HTTP rules and skips them. An `ALLOW` policy with HTTP rules then matches nothing, and denies. A `DENY` policy with only HTTP rules also matches nothing, and **allows**.

> [!danger] Make the waypoint mandatory when it enforces security
> **Documented:** add an `AuthorizationPolicy` with a workload `selector` that allows only the waypoint's identity. Ztunnel enforces it at the pod, so every path around the waypoint is closed.

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: require-waypoint
  namespace: shop
spec:
  selector:
    matchLabels:
      app: web
  action: ALLOW
  rules:
    - from:
        - source:
            principals:
              - cluster.local/ns/shop/sa/waypoint
```

A waypoint's service account has the name of its `Gateway`. Istio creates neither a HorizontalPodAutoscaler nor a PodDisruptionBudget for it, and the generated Deployment sets no replica count, which means one replica. Give it more before you depend on it.

## Linkerd

Linkerd uses sidecars only, and its own small proxy, `linkerd2-proxy`, written in Rust for this one purpose. It is not a general proxy, and you do not configure it directly.

- **Injection.** The annotation `linkerd.io/inject: enabled` on a namespace or pod template triggers the `proxy-injector` webhook. By default its `failurePolicy` is `Ignore`, so a pod can start *without* a proxy when the injector is down. In high availability mode it is `Fail`.
- **Redirection.** The init container `linkerd-init`, or Linkerd's own chained CNI plugin, writes `iptables` rules: outgoing TCP goes to port 4140, incoming TCP to port 4143. The proxy runs as user 2102, which is the exception that prevents loops.
- **Who does what.** The outbound proxy does discovery, balancing, retries, timeouts and circuit breaking. The inbound proxy enforces authorization.
- **Balancing.** For HTTP and gRPC it balances requests with an exponentially weighted moving average of latency (EWMA), so faster endpoints get more. Other TCP is balanced per connection.
- **Protocol detection** waits up to 10 seconds for the client's first bytes. Ports of well-known protocols that cause trouble, such as 3306 (MySQL) and 5432 (PostgreSQL), are on a default list of *opaque* ports. For others, set `appProtocol: linkerd.io/opaque`, or you will see connections that hang for exactly 10 seconds.
- **mTLS** is TLS 1.3 only, with a hybrid key exchange of X25519 and ML-KEM-768. The second part is meant to resist future quantum computers ([[30 - Cryptography for Protocol Designers]]).

## Cilium

Cilium is first a CNI plugin ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]). Its mesh functions are options on top of a data plane that you already run.

**Layer 7.** The eBPF programs of the node send selected traffic to one Envoy per node, by default a DaemonSet named `cilium-envoy`. This happens for Services with a Gateway API route, for Ingress, and for pods with an HTTP network policy. Everything else stays in the kernel and pays nothing. Mesh routing needs `kubeProxyReplacement=true`.

**Encryption and identity.** Here Cilium differs most, and the names are confusing:

| Option | What it proves | State in v1.20 |
|---|---|---|
| WireGuard or IPsec | That the packet came from a known *node*. The pod's identity comes from Cilium's own label-based identity | Described in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]] |
| Mutual authentication with SPIRE | A handshake between agents, separate from the connection itself | Beta, **deprecated, to be removed in v1.21** |
| ztunnel | Mutual TLS per service account, with Istio's ztunnel run by Cilium | Beta. The built-in CA is for testing only |

The first row's middle column is my summary. The limits of the ztunnel option are clear in the documentation: namespaces only, TCP only, no Cluster Mesh, and layer 4 network policies no longer see the real port, because the traffic is already encrypted on port 15008 when it leaves the pod.

So in v1.20, Cilium is a strong choice for encryption, network policy and layer 7 routing without sidecars. If your requirement is certificate-based identity for each workload that is ready for production, its documentation does not promise that yet.

Istio can also run on top of Cilium. Then set `cni.exclusive=false`, so that Cilium does not remove Istio's chained plugin, and `socketLB.hostNamespaceOnly=true` if Cilium replaces `kube-proxy`. Otherwise Cilium translates the Service address at the `connect()` call, and the proxy never learns which Service was meant.

## The architectures compared

| | Istio sidecar | Istio ambient | Linkerd | Cilium |
|---|---|---|---|---|
| Layer 4 proxy | Envoy in the pod | ztunnel on the node | `linkerd2-proxy` in the pod | eBPF in the kernel |
| Layer 7 proxy | The same Envoy | Waypoint Deployment | The same proxy | Envoy on the node |
| Redirection | `iptables` in the pod | `iptables` in the pod, sockets opened by ztunnel | `iptables` in the pod | eBPF, and TPROXY (a kernel function that hands a packet to a local socket unchanged) to Envoy |
| Joining the mesh | Restart the pods | Label only | Restart the pods | Already there |
| Where private keys live | In each pod | In ztunnel, for all pods of that node | In each pod | In ztunnel, if used |
| A compromised application can reach the keys | Its own | No | Its own (my conclusion, by the same argument) | No |
| A failing proxy affects | One pod | ztunnel: every mesh pod on the node. Waypoint: everything that uses it | One pod | Layer 7 traffic of the node |
| Noisy neighbours | No, each pod has its own | Shared per node or per waypoint | No | Shared per node |
| Proxy upgrade | Restart every pod | Restart a DaemonSet. Long connections break | Restart every pod | Restart a DaemonSet |
| Extending the proxy | Full, with `EnvoyFilter` and WebAssembly | WebAssembly on waypoints. No `EnvoyFilter` | Not a goal: the proxy is not general-purpose | `CiliumEnvoyConfig`, for administrators only |

The rows on keys and on resource use for Istio come from its comparison page. The failure and neighbour rows are my derivation from the architecture.

The trade-off in one sentence: a sidecar gives each workload its own proxy, so faults and keys stay in the pod, and you pay for it in every pod. A shared proxy costs less and is invisible to the application, and its faults are shared too.

**How to choose (rule of thumb):**

- You want encryption and identity everywhere, and HTTP features in a few places: Istio ambient.
- You want the strongest isolation between workloads, virtual machines in the mesh, or many Envoy extensions: Istio with sidecars.
- You want a small feature set that is simple to operate, and sidecars are acceptable: Linkerd. Check first that its release model suits you.
- You already run Cilium and need encryption between nodes, policy and some HTTP routing: Cilium alone may be enough.

Test the choice with your own traffic: measure latency at the 99th percentile, the sum of proxy requests, and what your clients see while you restart each component.

## Identity and mutual TLS

### Where the certificate comes from

Istio and Linkerd both build on something Kubernetes already gives every pod: a **service account** and a signed token that proves it ([[04 - Service Accounts and Workload Identity]]).

1. The proxy creates a private key. In a sidecar, it never leaves the pod.
2. The proxy sends a certificate signing request to the mesh CA, together with the pod's service account token.
3. The CA checks the token, and signs a certificate whose name is the service account.
4. The proxy renews it long before it expires.

| | Istio | Linkerd |
|---|---|---|
| Name in the certificate | `spiffe://cluster.local/ns/shop/sa/web` | `web.shop.serviceaccount.identity.linkerd.cluster.local` |
| Default lifetime | 24 hours | 24 hours |
| Renewal starts | After half of the lifetime | After 70% of the lifetime |

The renewal points come from the code: `pilot/cmd/pilot-agent/options/options.go` and `src/tls/certificate.rs` for Istio, `linkerd/proxy/identity-client/src/certify.rs` for Linkerd. **SPIFFE** (Secure Production Identity Framework for Everyone) is a standard for such names. Its first part, `cluster.local` here, is the *trust domain*: the area in which one CA is believed.

Linkerd's root, the *trust anchor*, deserves a calendar entry. If the `linkerd install` command generates it, it expires after 365 days, and so does the issuer certificate below it. The documentation calls the manual rotation of the anchor non-trivial. Create your own with a longer life, and automate the issuer with cert-manager.

### What ambient mode changes

Ztunnel requests certificates **on behalf of** the pods on its node, one per service account, and never uses its own identity for their traffic. That needs a guard, or one stolen ztunnel token would unlock every identity in the mesh. The guard is in the CA. It checks that the caller is a trusted ztunnel account, finds the node of the calling pod, and signs only if a pod with the requested service account runs on that node (`security/pkg/server/ca/node_auth.go`). The idea is the same as node authorization for the kubelet ([[03 - Authorization and RBAC]]).

So a compromised node exposes the identities of the pods on that node, and no others. In sidecar mode a compromised node exposes the same set, because root on the node can read every pod's memory (my reasoning). The real difference is a compromised *application*: with a sidecar it can reach its own key, with ambient it cannot.

### What the identity proves, and what it does not

- **It names a service account, not a pod and not a program.** If all Deployments in `shop` use the account `default`, they are one identity, and no policy can tell them apart. Give each workload its own service account before you write policy.
- **Whoever may create pods in a namespace can take any identity in it.** They only have to name the service account in a Pod. So mesh policy is no stronger than RBAC on pods.
- **It is not the end user.** To check a user, the proxy must also validate the user's token, which is a layer 7 task.
- **The client checks the server too.** Istio calls this *secure naming*: the control plane tells the client which identities may run the Service `web`. If someone redirects the traffic to another pod, that pod's certificate has the wrong name and the connection fails.

### Permissive and strict

A server that accepted only mutual TLS from its first day in the mesh would cut off each client that has not joined yet. So the default accepts both.

| | Accepts plain text by default | How to refuse it |
|---|---|---|
| Istio, both modes | Yes, mode `PERMISSIVE` | A `PeerAuthentication` with mode `STRICT` |
| Linkerd | Yes, policy `all-unauthenticated` | `config.linkerd.io/default-inbound-policy: all-authenticated` on the namespace or workload, before the pods start |
| Cilium with ztunnel | Traffic from pods outside the enrolled namespaces is not encrypted | A network policy |

```yaml
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: shop
spec:
  mtls:
    mode: STRICT
```

The same object in the root namespace, usually `istio-system`, applies to the whole mesh.

> [!danger] Keep STRICT in ambient mode
> One page of the Istio documentation, about migrating from sidecars to ambient mode, says that `PeerAuthentication` objects become redundant and can be removed. Two other pages say the opposite: the default in ambient mode is `PERMISSIVE`, and a workload that uses HBONE still accepts plain text until `STRICT` is set. The ztunnel code agrees with these two: without a matching deny rule, plain text is allowed (`src/state.rs`). If you remove `STRICT`, clients outside the mesh can connect again.

### Authorization

After identity comes the policy: who may call whom. All three projects follow the pattern of NetworkPolicy. Without any policy for a workload, everything is allowed. In Istio, the first `ALLOW` policy that selects a workload makes everything else denied, and a `DENY` policy always wins. In Linkerd, a port is denied by default as soon as a `Server` object selects it.

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: web-from-frontend
  namespace: shop
spec:
  selector:
    matchLabels:
      app: web
  action: ALLOW
  rules:
    - from:
        - source:
            principals:
              - cluster.local/ns/shop/sa/frontend
```

This policy uses only layer 4 fields, so a sidecar and a ztunnel both enforce it. Because plain text carries no identity, it also refuses plain text to `web`. In Linkerd, a `Server` object names the port, a `MeshTLSAuthentication` names the clients, and an `AuthorizationPolicy` joins the two. A refused HTTP request gets status 403 in Linkerd, and other connections are refused.

A mesh does not replace NetworkPolicy. The mesh only sees what passes its proxies. NetworkPolicy also covers UDP, pods outside the mesh and the proxies' own ports, and it holds if a proxy is bypassed. Use both.

## Layer 7: routes, retries and timeouts

### Balancing per request

An HTTP/2 or gRPC client opens one long connection and sends all requests over it. `kube-proxy` chooses a pod once, when the connection starts, so one pod receives everything ([[11 - Designing Applications for Kubernetes]]). A layer 7 proxy chooses again for each request. This alone is a common reason to install a mesh. Ztunnel does **not** do it: it works on connections. In ambient mode you need a waypoint for it.

### Retries

| | Default | Settings |
|---|---|---|
| Istio | Up to 2 retries, on `connect-failure`, `refused-stream`, `unavailable`, `cancelled` and `retriable-status-codes` | `retries` in a `VirtualService`. `attempts: 0` switches them off |
| Linkerd | None. You opt in | `retry.linkerd.io/http: 5xx` and similar annotations on a Service or route. The limit is then 1 unless you set it |

Istio's conditions are in `pilot/pkg/networking/core/route/retry/retry.go`. They are chosen so that the request was probably not processed. An ordinary HTTP 500 is not on the list. But `unavailable` and `cancelled` are gRPC results that an application can return after it did some work. If a call is not safe to repeat, switch its retries off.

Retries multiply. A client library that tries 3 times, behind a proxy that tries 3 times, produces up to 9 attempts. Choose one layer ([[37 - RPC, Messaging and Real-Time Protocols]]).

### Timeouts

Istio sets no request timeout by default. A timeout in the proxy ends the wait, but not the work: the server may continue. Keep the outer timeout longer than the inner ones, including all retries.

## The Gateway API for meshes (GAMMA)

The Gateway API was made for traffic that enters the cluster. **GAMMA** (Gateway API for Mesh Management and Administration) is the group that extended it to traffic between Services. Its key decision is small: a route can name a **Service** as its parent, instead of a Gateway. This part has been in the Standard channel since v1.1.0. The rest of the API is in [[09 - The Gateway API]].

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: web-canary
  namespace: shop
spec:
  parentRefs:
    - group: ""
      kind: Service
      name: web
      port: 80
  rules:
    - backendRefs:
        - name: web
          port: 80
          weight: 95
        - name: web-v2
          port: 80
          weight: 5
```

At first sight, `web` sends traffic to itself. The specification solves this by splitting a Service in two:

- The **frontend** is its name and cluster IP. This is what a client calls, and what `parentRefs` means.
- The **backend** is its set of endpoint addresses. This is what `backendRefs` means.

So the route says: requests *addressed to* `web` go to the endpoints of `web` (95%) or `web-v2` (5%). There is no loop.

Two rules cause surprises:

- **Once a route is attached, requests that match no rule are rejected.** With no route, everything passes. If you add a first route for `/api` only, all other paths stop working. Add a rule without a match to keep them.
- **The namespace of the route decides whom it affects.** A route in the Service's own namespace is a *producer* route and affects all clients. A route in another namespace is a *consumer* route and affects only clients in that namespace.

| Implementation | Conformance report | Extended mesh features listed as unsupported |
|---|---|---|
| Istio 1.32.1 | Gateway API v1.7.0 | `MeshClusterIPMatching` |
| Linkerd 2.20 | v1.6.2 | `MeshHTTPRouteRedirectPath`, `MeshHTTPRouteRewritePath` |
| Cilium v1.20.0 | v1.6.1 | `MeshConsumerRoute`: only producer routes work |

All three pass the core tests for HTTP. The Gateway API does not configure the mesh itself. There is no standard object for "require mutual TLS" or for identity-based authorization, so these remain specific to each project. A cluster-wide object for a mesh exists only as an experimental type, `XMesh`.

**Rule of thumb:** use the Gateway API for routing in a new mesh. It is what Linkerd develops further, and on Istio's feature status page, `HTTPRoute` on waypoints is Stable while `VirtualService` on waypoints is Alpha. It also makes a later change of mesh cheaper. Test it by listing which of your current rules it cannot express.

## Where the mesh meets the rest of Kubernetes

### NetworkPolicy sees different ports

A network policy is enforced outside the pod, on the packets as they are on the wire. The proxy may have changed the port.

| Mesh | Destination port on the wire | What to allow |
|---|---|---|
| Istio sidecar to sidecar | The application's port | Nothing new |
| Istio ambient, or anything sending to it | 15008 | TCP 15008, in addition to the application port for clients outside the mesh |
| Linkerd | 4143 | TCP 4143 |

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: web-ingress
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: web
  policyTypes:
    - Ingress
  ingress:
    - ports:
        - protocol: TCP
          port: 8080
        - protocol: TCP
          port: 15008
    - from:
        - ipBlock:
            cidr: 169.254.7.127/32
```

This also shows the price: for ambient traffic, the port in a network policy no longer says which application port is used. Restrict that with an `AuthorizationPolicy`. The first row of the table is my reading of the redirect rules and of the default `PILOT_PREFER_SENDING_HBONE=false`.

### Health probes

The kubelet has no mesh certificate, so its probes arrive as plain text. Under `STRICT` they would fail.

- **Istio sidecar:** the injector rewrites HTTP, TCP and gRPC probes so that they go to the agent in the sidecar, which forwards them. TCP needs this for a second reason: every port of the pod seems open, because Envoy accepts the connection.
- **Istio ambient:** a rule on the node changes the source address of the kubelet's probes to `169.254.7.127` (IPv6 `fd16:9254:7127:1337:ffff:ffff:ffff:ffff`). The rules in the pod let this address pass around ztunnel. A default-deny NetworkPolicy may block it, which is why the example above allows it.
- **Linkerd:** probes are authorized automatically, until you attach an HTTPRoute or GRPCRoute to the `Server` for that port. Then you must allow them yourself.

### Headless Services and direct pod addresses

A client that uses a headless Service connects to a pod address. The proxy then does not know which Service was meant. Linkerd documents that it does no balancing, retries or timeouts in this case. Istio documents for sidecar mode that a direct call to a pod address does not match a Service and passes through without the mesh's functions, including mutual TLS. For HTTP it helps to call the DNS name, because the `Host` header then names the Service. StatefulSet clients are the usual victims ([[05 - StatefulSets]]).

### Node autoscaling

Both kinds of sidecar mount an `emptyDir` volume, and Cluster Autoscaler by default does not remove a node with a pod that uses local storage. Both projects document the same fix: the annotation `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

## Lifecycle: startup, shutdown and Jobs

For years, these were the most common complaints about sidecars. Kubernetes started ordinary containers without waiting for the previous one to be ready, and stopped them all at once. The enhancement proposal for sidecar containers, KEP-753, names service meshes as one of its reasons.

| Moment | With an ordinary container as proxy | With a native sidecar | In ambient mode |
|---|---|---|---|
| Init containers | They run before the proxy. If the redirect is already active, their traffic is lost | The proxy is first in the list. They are in the mesh | The network is ready before any container |
| Application start | May be earlier than the proxy: "connection refused" | Waits for the proxy's startup probe | Ready. The first connection may wait for a certificate |
| Shutdown | Both get SIGTERM together. The proxy may be gone while the application still drains | The proxy stops after the application | Ztunnel serves the pod until its last container ends |
| A finished Job | The proxy keeps running, so the Job never completes | The kubelet stops the proxy, and the Job completes | Nothing to stop |

A **native sidecar** is an init container with `restartPolicy: Always` ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]). It is the default now:

- **Istio since 1.27.** The setting `ENABLE_NATIVE_SIDECARS` is `auto`. The injector then checks the kubelet versions and uses native sidecars only if every node is at 1.33 or later. One old node switches the whole cluster back to ordinary containers for new pods. The annotation `sidecar.istio.io/nativeSidecar` decides for one pod.
- **Linkerd since 2.20.** The Helm value is `proxy.nativeSidecar`, the annotation `config.linkerd.io/proxy-enable-native-sidecar`.

Two details remain. Resource requests of a native sidecar are added to the pod's total like those of any container. And the grace period is shared: if the application uses all of it, the proxy gets almost nothing and may exit with an error code. The Kubernetes documentation says such exit codes are normal.

> [!warning] Shutdown order does not fix endpoint propagation
> A terminating pod still receives new requests for a short time, because its removal must first reach every proxy. The mesh is one more consumer that has to hear about it. Keep the `preStop` delay ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

### When a node proxy restarts

A ztunnel upgrade affects every mesh pod on the node. The DaemonSet uses `maxSurge: 1` and `maxUnavailable: 0`, so the new ztunnel starts first. Both open listeners in each pod with the option `SO_REUSEPORT`, which allows two processes to share a port. When the old one gets SIGTERM, it closes its listeners, continues with its existing connections, and cuts what is left just before its grace period ends: with the default of 30 seconds, after 25 (`src/config.rs`).

So new connections always succeed, but a connection that lives longer than this drain period is broken. TCP state cannot be handed to another process, and at layer 4 ztunnel has no way to ask the application to reconnect. Databases with connection pools notice. The documentation recommends draining nodes, or replacing node pools, for upgrades in production.

The `istio-cni` agent is stricter. While it is down on a node, new pods cannot start there. This is deliberate: a pod that starts without redirection would send plain text.

## Moving to strict mutual TLS

Both kinds of traffic can coexist, so the migration needs no outage if you keep this order. For `web` in `shop` with Istio:

1. **Join the servers.** Add `shop` to the mesh and leave the mode `PERMISSIVE`. Clients outside the mesh continue in plain text. Mesh clients switch to mutual TLS automatically, because the control plane tells them that `web` supports it.
2. **Join the clients.** Do this for each namespace that calls `web`.
3. **Measure.** In Istio's metrics, the label `connection_security_policy` is `mutual_tls` for encrypted traffic. Read it only from series with `reporter="destination"`: with sidecars, the source side always reports `unknown`. Look for anything else, over a time that includes nightly Jobs and monthly reports.
4. **Find the callers that can never join:** Prometheus, an external load balancer that sends to pods directly, a virtual machine. Give them a port with an exception in `portLevelMtls`, or a gateway.
5. **Set `STRICT` for one namespace**, then the next, and the whole mesh last.
6. **Add authorization.** Only now does encryption become access control.

Common mistakes are to set `STRICT` before step 3, and to stop after step 5.

Migrating from sidecars to ambient mode is a separate project. **Documented:** with layer 7 policies, there is currently no way to do it without a gap in enforcement, so plan a maintenance window.

## When you do not need a mesh

This section is my own advice, a **rule of thumb**. Test it by writing down your needs and checking each against the table. A mesh is worth its cost when several of these are true: many services, several languages, a requirement for authenticated encryption between workloads, and a team that owns the platform. Otherwise, look at the single need:

| Your need | Smaller answer |
|---|---|
| "Traffic between nodes must be encrypted" | WireGuard in the CNI plugin. Check first whether the requirement also asks for *authenticated workloads* |
| "Only some pods may reach the database" | NetworkPolicy |
| "gRPC is balanced badly" | A headless Service and client-side balancing |
| "Canary releases for traffic from outside" | A Gateway API implementation at the edge, with a progressive delivery tool ([[03 - GitOps and Progressive Delivery]]) |
| "We want metrics for each service" | OpenTelemetry in the applications, or flow data from the CNI plugin |
| "We want retries" | A library, if you have one or two languages |
| "One database connection must use TLS" | TLS in the client and the server, with certificates from cert-manager |

Also wait if:

- **You have few services.** With five services you can solve each need directly.
- **Nobody owns it.** A mesh that is not upgraded is a security product with known holes, in the path of all traffic.
- **Your traffic is mostly UDP, or very sensitive to latency.** The mesh skips the first and slows down the second.
- **The cluster itself is unstable.** A mesh adds a layer to every investigation.

Adoption need not be all or nothing. Start with one namespace, with encryption only, and add layer 7 where somebody asks for it. All the meshes here allow that.

## Worked examples

The examples use the Deployment and Service `web` in the namespace `shop`: cluster IP `10.96.0.87` with port 80, and pods `10.244.1.5`, `10.244.2.7` and `10.244.3.9` on port 8080. The client is a pod `frontend` with the address `10.244.1.20`. Each workload has its own service account, named like the workload.

### Example 1: one request with sidecars

> [!info] Illustrative
> Built from Istio's redirect rules (`tools/istio-iptables`) and its security and architecture pages. Not captured from a cluster.

1. `frontend` opens a connection to `10.96.0.87:80` and sends `GET /products`.
2. In the pod's network namespace, the rule in `nat OUTPUT` redirects the connection to port 15001. The packet never leaves the pod.
3. Envoy accepts, and learns the original destination `10.96.0.87:80` from the kernel. It reads the request, matches the `Host` header to the Service `web`, and applies the routes for it.
4. Envoy picks an endpoint, say `10.244.2.7:8080`, and opens a mutual TLS connection to it. It accepts only a certificate for an identity that may run `web`, here `spiffe://cluster.local/ns/shop/sa/web`.
5. Because Envoy runs as user 1337, its packets are not redirected. They cross the node as ordinary pod traffic to `10.244.2.7:8080`. No Service rule of `kube-proxy` matches.
6. In the target pod, `nat PREROUTING` redirects the connection to port 15006. The second Envoy ends TLS, reads the client identity `spiffe://cluster.local/ns/shop/sa/frontend`, and checks the policies.
7. If the policy allows it, Envoy sends the request to the application on port 8080 in plain text, inside the pod.

There are three TCP connections, and HTTP is parsed twice.

### Example 2: the same request in ambient mode

> [!info] Illustrative
> Built from the ambient architecture pages and `src/proxy/outbound.rs` of ztunnel 1.32.2. Not captured from a cluster.

**Without a waypoint:**

1. `frontend` connects to `10.96.0.87:80`. The rule in the pod redirects this to port 15001, where the node's ztunnel listens inside the pod's namespace.
2. Ztunnel looks up `10.96.0.87` in its `Address` data. It is the Service `web`, with no waypoint. It picks a pod, say `10.244.2.7`, round robin per connection.
3. It takes or opens an HBONE connection to `10.244.2.7:15008` with the certificate of `frontend`, and sends `CONNECT` for `10.244.2.7:8080`.
4. On the other node, ztunnel's listener inside the target pod accepts it. It checks the layer 4 policies against the identity `frontend`.
5. It connects to port 8080 in the pod. Bytes flow. Nobody has parsed the HTTP request.

If `frontend` keeps the connection open and sends 1,000 requests, all of them reach `10.244.2.7`.

**With a waypoint**, steps 2 to 4 change:

- Ztunnel sees that `web` has a waypoint, and sends `CONNECT` for `10.96.0.87:80`, the *Service* address, to a waypoint pod on port 15008.
- The waypoint parses HTTP, checks layer 7 policies against the identity `frontend`, applies routes, and chooses a pod for *each request*.
- It opens its own HBONE connection to that pod. Ztunnel there sees the identity `spiffe://cluster.local/ns/shop/sa/waypoint`. A policy that allows only `frontend` at this point would now refuse everything.

### Example 3: what the proxies reserve

> [!info] Illustrative
> Arithmetic with the default resource requests in the Istio 1.32.2 Helm charts. The cluster size is invented. Requests are not usage.

A cluster has 20 nodes and 300 mesh pods.

| Part | Count | CPU each | Memory each | CPU total | Memory total |
|---|---|---|---|---|---|
| **Sidecar** | 300 | 100m | 128Mi | **30** | 38,400Mi = **37.5Gi** |
| ztunnel | 20 | 200m | 512Mi | 4 | 10,240Mi |
| `istio-cni` | 20 | 100m | 100Mi | 2 | 2,000Mi |
| **Ambient, layer 4** | | | | **6** | 12,240Mi = **about 12Gi** |
| 6 waypoints with 2 replicas | 12 | 100m | 128Mi | 1.2 | 1,536Mi |
| **Ambient with waypoints** | | | | **7.2** | 13,776Mi = **about 13.5Gi** |

Per node, ambient reserves a fixed 300m CPU and 612Mi. A sidecar reserves 100m and 128Mi. So ambient is cheaper in CPU from more than 3 mesh pods per node, and in memory from 5 (612 / 128 = 4.8). With many small nodes or few mesh pods, the advantage disappears.

This compares defaults. Waypoints that carry real load need more replicas, and an Istio sidecar's memory depends on configuration scope.

### Example 4: how long can the certificate authority be down?

> [!info] Illustrative
> Derived from the default lifetimes and renewal points in the code of both projects.

Istio issues certificates for 24 hours and renews at half. A certificate therefore always has at least 24 - 12 = 12 hours left, minus the sidecar agent's random shift of 1% of the lifetime, about 15 minutes. If `istiod` fails at the worst moment, just before a renewal, that workload has a little under 12 hours. Linkerd renews at 70%: 24 x 0.3 = 7.2 hours remain in the worst case.

So an outage of an hour does no harm to running workloads. An outage over a weekend breaks all of them. The failures start after about 12 hours (Istio) or 7 hours (Linkerd) and are complete after 24, as one certificate after another expires and new handshakes fail. New pods have no such reserve. They need a certificate immediately, and Istio's sidecar injection needs `istiod` just to create them.

### Example 5: a first route that breaks a Service

> [!info] Illustrative
> Derived from the request flow in the Gateway API mesh documentation.

A team attaches this rule to `web`, to give one path a shorter timeout:

```yaml
rules:
  - matches:
      - path:
          type: PathPrefix
          value: /search
    timeouts:
      request: 2s
    backendRefs:
      - name: web
        port: 80
```

Before, `web` had no route, and every request passed. Now it has one, and the request `GET /products` matches no rule. The specification says that such a request is rejected. The fix is a second rule without `matches`, which has the lowest precedence and catches the rest:

```yaml
  - backendRefs:
      - name: web
        port: 80
```

## Good practice

- **Documented (Istio, Linkerd): run several control plane replicas**, spread over nodes. For Linkerd use the high availability mode. It also changes the injector to `failurePolicy: Fail`, so that no pod starts without its proxy.
- **Documented (Istio, Linkerd): declare protocols** with `appProtocol` instead of relying on detection.
- **Documented (Istio): combine `STRICT` with default-deny authorization.** Mutual TLS is only authentication. Anyone with a valid certificate can still call.
- **Documented (Istio): layer NetworkPolicy under mesh policy.** It holds if a proxy is bypassed.
- **Documented (Istio): upgrade the control plane first.** It may be one minor version ahead of the data plane, never behind it. In ambient mode, `istio-cni` and ztunnel follow.
- **Documented (Linkerd, Istio, Cilium): match the Gateway API CRD version** to the range your mesh supports. An incompatible version leads to problems that are hard to trace.
- **Rule of thumb: one service account per workload**, before the first policy. Without it, identities are too coarse. Test: list the pods per service account, and look for unrelated ones that share an account.
- **Rule of thumb: alert on the age of the root and issuer certificates**, not only on workload certificates. Their expiry stops the whole mesh at once. Test: check that the alert fires with a threshold set above the current remaining lifetime.
- **Rule of thumb: restart one of everything on purpose.** Restart `istiod`, a ztunnel and a waypoint in a test environment under load, and record what clients see. Then you know your real drain needs.
- **Rule of thumb: keep the mesh out of the path of what repairs it.** Leave `kube-system`, the CNI plugin and the monitoring that alerts on the mesh outside, or make sure that they work when it fails. Istio's CNI agent excludes `kube-system` by default.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| New pods are not created. Event `FailedCreate` with `failed calling webhook "namespace.sidecar-injector.istio.io"` | `istiod` cannot be reached and the policy is `Fail` | Restore `istiod`. Run at least two replicas. Check that the API server can reach the pod network |
| A pod runs without a proxy in a namespace that should be in the mesh | It was created before the label, or a Linkerd injector was down with `Ignore` | Restart the workload. Use high availability mode |
| "Connection refused" in the first seconds of an application | The proxy is an ordinary container and is not ready yet | Use native sidecars. For an ordinary Istio sidecar, `holdApplicationUntilProxyStarts` |
| An init container cannot reach the network | The redirect was set by a CNI plugin, and an ordinary sidecar has not started | Native sidecars, or run that init container as the proxy's user (1337 or 2102), so that it bypasses the mesh |
| A Job never completes, its main container has exited | An ordinary sidecar still runs | Native sidecars |
| Connections hang for 10 seconds, then work (Linkerd) | Protocol detection waits for a server-first protocol | `appProtocol: linkerd.io/opaque`, or the opaque ports annotation |
| All traffic to a pod times out after it joined the mesh | A NetworkPolicy blocks 15008 or 4143 | Allow the port |
| Probes fail after joining ambient mode | A NetworkPolicy blocks `169.254.7.127`. With Cilium, `bpf.masquerade=true` has the same effect | Allow the address. Istio documents the Cilium setting as unsupported |
| Some clients fail right after `STRICT` | They are outside the mesh | Set `PERMISSIVE` again, find them, then retry |
| HTTP policy has no effect (ambient) | No waypoint is in the path, or a sidecar client bypasses it | Assign a waypoint and require its identity |
| Everything is denied after adding a waypoint | The ztunnel policy still expects the client's identity | Move that policy to the waypoint. Allow the waypoint at the pod |
| Some requests fail after a first HTTPRoute was attached | Requests without a matching rule are rejected | Add a rule without `matches` |
| A service gets several times its normal load during a partial outage | Retries in the client and in the proxy multiply | Retry in one layer only |
| Database connections break during a mesh upgrade (ambient) | Ztunnel closes old connections when its drain period ends | Longer `terminationGracePeriodSeconds`, node by node upgrades, clients that reconnect |
| Ztunnel logs `ResourceExhausted: grpc: received message larger than max` and reconnects in a loop | Very large mesh, from about 40,000 workloads | Raise `ISTIO_GPRC_MAXRECVMSGSIZE` on `istiod` (the variable is spelled this way) |

### What still works when a part is down

| Down | Continues | Stops |
|---|---|---|
| Control plane | Traffic between running pods, with the last known endpoints and policies | New sidecar pods (with `Fail`), configuration changes, new endpoints for Envoy, certificate renewal |
| Mesh CA only | Connections with valid certificates | New workloads, and everything after the lifetimes in example 4 |
| `istio-cni` on a node | Pods already in the mesh | New pods on that node |
| ztunnel on a node | Pods outside the mesh | All TCP of the mesh pods on that node. The redirect rules still point at its ports |
| All pods of a waypoint | Services that do not use it | Traffic to the Services that use it |
| One sidecar | All other pods | That pod's TCP traffic |

The table is my derivation from the architectures and the sources above. The first row has a trap: pods that move during a long control plane outage get new addresses that the proxies never learn. The mesh decays slowly, and does not fail at once.

## Debugging

Work from the outside in. The question is always: which of the connections in the chain fails?

1. **Is the pod in the mesh?** For sidecars, look for the proxy container, also under `initContainers`. For ambient, run `istioctl ztunnel-config workloads` and look at the column `PROTOCOL`: `HBONE` means in the mesh, `TCP` means not.
2. **Who produced the error?** Read the access log of the proxy, not only that of the application. Envoy adds a *response flag*: `NR` is no route, `UF` a failed connection to the upstream, `UO` an open circuit breaker. An application's own error has no flag.
3. **Does the proxy have the current configuration?** `istioctl proxy-status` shows `SYNCED`, `NOT SENT` or `STALE`. `STALE` means that an update was sent and not acknowledged. A proxy that is missing from the list has no connection to `istiod`.
4. **What exactly does it have?** `istioctl proxy-config listeners|routes|clusters|endpoints <pod>` follows the order LDS, RDS, CDS, EDS. The first level at which your Service is missing is the place to look.
5. **Is the identity what the policy expects?** Ztunnel's log lines contain `src.identity` and `dst.identity` for each connection.
6. **Is it the network below?** Ztunnel has a helpful message for the most common case: `connection timed out, maybe a NetworkPolicy is blocking HBONE port 15008`.
7. **Is the configuration valid?** `istioctl analyze`, or `linkerd check`. Then read the `status` of the routes.

```bash
kubectl -n shop get pod -l app=web -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.initContainers[*].name}{"\t"}{.spec.containers[*].name}{"\n"}{end}'
kubectl -n shop logs deploy/web -c istio-proxy --tail=50
kubectl -n istio-system logs -l app=ztunnel --tail=200 | grep -E 'inbound|outbound'
istioctl proxy-config endpoints deploy/frontend -n shop --cluster 'outbound|80||web.shop.svc.cluster.local'
```

> [!tip] Test without the mesh
> Send the same request from a pod outside the mesh directly to the pod address and application port. If that works, the application and the CNI plugin are fine, and the fault is in the mesh. This needs `PERMISSIVE` mode and a NetworkPolicy that allows it.

### Where the docs and the code differ

| Topic | What the docs say | What the tagged code or a second page does | What it means for you |
|---|---|---|---|
| `STRICT` after moving to ambient mode | "Before you begin" (`/docs/ambient/migrate/before-you-begin/`): the objects become redundant and can be removed | "Use Layer 4 security policy" and "Verify mutual TLS is enabled": the default is `PERMISSIVE`, plain text is accepted. ztunnel `src/state.rs` agrees | Keep `STRICT` |
| Bypassing a waypoint | ztunnel design document (`architecture/ambient/ztunnel.md`): requests that do not come from the waypoint are rejected | "Configure waypoint proxies": `use-waypoint` does not guarantee it, and `PILOT_AUTO_ALLOW_WAYPOINT_POLICY` is off by default | Add the policy that requires the waypoint |
| Traffic within a node | The same design document: a "fast path" without HBONE | "Ambient data plane" and `src/proxy/outbound.rs` have no such shortcut. Traffic goes through HBONE | A NetworkPolicy must allow 15008 for pods on the same node too |
| Redirect rules in ambient pods | "Ztunnel traffic redirection" shows `TPROXY` rules in the `mangle` table | `cni/pkg/iptables/testdata/default.golden` uses `REDIRECT` in the `nat` table, and adds DNS to port 15053 | Do not take your own output for a fault because it looks different |
| Init containers with Istio's CNI plugin | "Install the Istio CNI node agent": init containers run before the sidecar | With native sidecars, the proxy is placed before them (`pkg/kube/inject/webhook.go`, `reorderPod`) | The workarounds on that page are only for ordinary sidecars |
| Effect of an `istiod` outage | "Deployment Best Practices": all pod creation in the cluster is rejected | The chart's webhooks select only namespaces or pods labelled for injection, unless `enableNamespacesByDefault` is set | Pods outside the mesh can still be created |
| Ambient and several clusters | "Sidecar or ambient?" lists multi-cluster as not yet implemented | The multicluster installation page and the feature status list: Beta for multi-network, with limits | Read the limits on the installation page ([[05 - Multi-Cluster Kubernetes]]) |
| Gateway API version of Istio 1.32 | "Supported Releases": built and tested against v1.6.1 | `go.mod` of `istio/istio` at tag 1.32.2 requires `sigs.k8s.io/gateway-api` v1.7.0, and the conformance report for 1.32.1 is for v1.7.0 | Check both before you choose a CRD version |
| Linkerd `iptables` mode | "Iptables-nft Support": `legacy` is the default | `charts/linkerd-control-plane/values.yaml`: `iptablesMode: "nft"` | On nodes without nftables support, set `legacy` explicitly |

The main text follows the user documentation where it is consistent. Where two pages contradict each other, it follows the one that the code confirms.

## Checklist

- [ ] The need is written down, and the smaller tools in this file do not meet it.
- [ ] A team owns the mesh, its upgrades and its on-call duty.
- [ ] The mesh supports your Kubernetes version and your Gateway API version.
- [ ] The control plane has at least two replicas on different nodes. Waypoints too.
- [ ] Native sidecars are active: check a pod for the proxy under `initContainers`.
- [ ] Every workload has its own service account.
- [ ] Network policies allow 15008 or 4143, and the probe address in ambient mode.
- [ ] Protocols are declared with `appProtocol`.
- [ ] Plain text traffic was measured before `STRICT`, and `STRICT` is set afterwards.
- [ ] Authorization is default-deny, at the point that sees the client's identity.
- [ ] Where a waypoint enforces security, the pod accepts only the waypoint.
- [ ] Retries exist in one layer only, and not for calls that are unsafe to repeat.
- [ ] Root and issuer certificates have an expiry alert.
- [ ] You have tested a restart of each mesh component under load.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **See the redirect.** Goal: find the rules that catch a pod's traffic in the mesh of your choice. Observe the `nat` table in the pod's network namespace, and explain which rule prevents a loop.
2. **Freeze the control plane.** Goal: show what a running mesh does without it. Scale the control plane to zero, keep sending requests, then delete one backend pod. Observe which requests fail, when, and what happens to the replacement pod.
3. **Break a policy on purpose.** Goal: see the two directions of failure in ambient mode. Apply an `ALLOW` and then a `DENY` policy with only HTTP rules, without a waypoint. Observe which one blocks traffic.
4. **Compare the balance.** Goal: see layer 4 against layer 7. Send many gRPC requests over one connection to three replicas, first with ztunnel only and then through a waypoint. Observe the requests per pod.

## Sources

Kubernetes documentation (kubernetes.io), v1.38:

- "Sidecar Containers", `/docs/concepts/workloads/pods/sidecar-containers/`
- "Network Policies", `/docs/concepts/services-networking/network-policies/`
- "Security Checklist", `/docs/concepts/security/security-checklist/`
- "Service Accounts", `/docs/concepts/security/service-accounts/`
- KEP-753, Sidecar containers, the GitHub repository `kubernetes/enhancements`, `keps/sig-node/753-sidecar-containers/`

Istio documentation, the GitHub repository `istio/istio.io` at branch release-1.32 (published at istio.io):

- Ambient mode: "Overview", "Ambient data plane", "Ambient and the Istio control plane", "HBONE", "Ztunnel traffic redirection", "Add workloads to the mesh", "Configure waypoint proxies", "Use Layer 4 security policy", "Ambient and Kubernetes NetworkPolicy", "Verify mutual TLS is enabled", "Troubleshoot connectivity issues with ztunnel", "Platform-Specific Prerequisites", "Upgrade with Helm", the migration guide and "Install Multicluster"
- "Architecture", "Sidecar or ambient?", "Security", "Traffic Management", "Performance and Scalability", "Application Requirements", "Protocol Selection", "Mutual TLS Migration", "Install the Istio CNI node agent", "Health Checking of Istio Services", "Configuration Scoping", "Deployment Best Practices", "Security Best Practices", "Sidecar Injection Problems", "Traffic Management Problems", "Debugging Envoy and Istiod", "Supported Releases", "Feature Status"
- Release notes for 1.27, 1.31 and 1.32

Istio source, GitHub repositories at tag 1.32.2:

- `istio/istio`: `architecture/ambient/`, `cni/README.md`, `cni/pkg/iptables/`, `tools/istio-iptables/`, `pkg/kube/inject/`, `pilot/pkg/networking/core/route/retry/retry.go`, `pilot/pkg/features/`, `pilot/cmd/pilot-agent/options/options.go`, `security/pkg/server/ca/node_auth.go`, `manifests/charts/`
- `istio/ztunnel`: `ARCHITECTURE.md`, `src/config.rs`, `src/proxy.rs`, `src/proxy/outbound.rs`, `src/proxy/pool.rs`, `src/state.rs`, `src/tls/certificate.rs`

Linkerd:

- Documentation, the GitHub repository `linkerd/website`, `linkerd.io/content/2-edge/`, read 2026-12-28: "Architecture", "Automatic mTLS", "Native sidecars", "CNI Plugin", "TCP Proxying and Protocol Detection", "Load Balancing", "Retries and Timeouts", "High Availability", "Authorization Policy", "Gateway API support", "Graceful Pod Shutdown", "IPTables Reference", "Iptables-nft Support", "Supported Kubernetes Versions", "Network Policy"; "Releases and Versions"; "Announcing Linkerd 2.20" (2026-06-23)
- `linkerd/linkerd2` at tag edge-26.12.5: `charts/`, `policy-controller/`
- `linkerd/linkerd2-proxy` at tag release/v2.381.0: `linkerd/proxy/identity-client/src/certify.rs`

Cilium, the GitHub repository `cilium/cilium` at tag v1.20.6: `Documentation/network/servicemesh/`, `Documentation/security/network/encryption-ztunnel.rst`, `Documentation/security/network/proxy/envoy.rst`, `install/kubernetes/cilium/values.yaml`

Gateway API, the GitHub repository `kubernetes-sigs/gateway-api`:

- At tag v1.7.1: `site/content/en/docs/mesh/` ("Gateway API for Service Mesh", "The Different Facets of a Service", "The GAMMA Initiative"), `pkg/features/mesh.go`, `apisx/v1alpha1/xmesh_types.go`, `conformance/reports/v1.6/`
- On the main branch, read 2026-12-28: `conformance/reports/v1.7/istio-istio/`

Envoy, the GitHub repository `envoyproxy/envoy` at tag v1.40.2: `docs/root/api-docs/xds_protocol.rst`, `docs/root/intro/arch_overview/operations/dynamic_configuration.rst`

## Self-check questions

1. All pods of `shop` are in the mesh, and their traffic is encrypted. An auditor asks whether a pod outside the mesh can still call `web`. What is the answer with default settings, and which object changes it?
2. Why do `kube-proxy` rules not matter for a request that leaves a pod with a sidecar?
3. A ztunnel process runs in its own pod. How can it accept connections inside your pod, and why does this design get along with every CNI plugin?
4. An attacker controls one node of an ambient mesh and has ztunnel's token. Why can they not get a certificate for a workload on another node?
5. You add a waypoint for `web`. Afterwards, all requests are denied, although nobody changed a policy. Why?
6. A `DENY` policy blocks the path `/admin` for everybody. It works in the namespace with sidecars and does nothing in the ambient namespace. Why, and why is this more dangerous than an `ALLOW` policy with the same mistake?
7. The mesh control plane is down for 30 minutes. What do users notice? What changes if it is 30 hours?
8. Your only problem is that one gRPC client sends all requests to one pod. Does ambient mode without waypoints solve it? What would you suggest?

> [!success]- Answers
> 1. Yes. Both Istio modes and Linkerd accept plain text by default. In Istio, a `PeerAuthentication` with mode `STRICT` changes it. In Linkerd, it is the default inbound policy `all-authenticated`.
> 2. The connection to the Service address ends at Envoy, inside the pod. Envoy chooses an endpoint and opens a new connection to the pod address. No packet with the Service address reaches the node.
> 3. A socket belongs to the network namespace in which it was created. The `istio-cni` agent passes ztunnel a file descriptor of your pod's namespace, and ztunnel opens its listeners there. All rules are inside the pod, so nothing on the node has to steer the traffic, and the node's network stays with the CNI plugin.
> 4. The CA finds the node of the calling ztunnel pod, and signs only for service accounts that have a pod on this node.
> 5. The pod now sees the identity of the waypoint instead of that of the client. The old policy at the pod allows only the client. It must move to the waypoint, and the pod must allow the waypoint.
> 6. Ztunnel does not parse HTTP and skips such rules. A `DENY` policy without a matching rule denies nothing, so the path stays open and nothing fails visibly. An `ALLOW` policy with the same mistake denies everything, which is noticed at once.
> 7. After 30 minutes: almost nothing, unless pods have to be created or have moved. After 30 hours: certificates have expired, because they live 24 hours, and new mutual TLS connections fail everywhere.
> 8. No. Ztunnel balances connections, and this client has only one. A waypoint or a sidecar would solve it. If this is the only problem, a headless Service with client-side balancing is cheaper than a mesh.

**Next:** [[Kubernetes/04 Storage/_landing]]
