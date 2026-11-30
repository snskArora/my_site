#argocd #rollouts #progressive-delivery

# Traffic management and plugins

> [!abstract] What you will learn
> - Why a canary needs a traffic router for precise weights, header-based testing and mirroring, and what Argo Rollouts asks of every router through one seven-method interface.
> - The exact rules the controller uses to pick a weight on every reconcile, including the safety checks that hold the weight back until pods are ready.
> - Which routers are built in at v1.10.2, which resources each one edits, and which support header routes, mirror routes and weight verification.
> - How traffic router plugins (Alpha) are configured, downloaded, checksummed and started as a subprocess, and what that means for security.
> - How the Gateway API plugin (`argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi` at v0.18.0) edits HTTPRoutes, adds header routes, and where it differs from the built-in routers.
> - How to keep Argo CD and the Rollouts controller from fighting over route weights.

## The problem

A basic canary ([[04 - Canary Deployments]]) splits traffic by pod count. That is coarse (one pod in three is 33%, never 5%), it ties exposure to capacity, and it cannot send a chosen request to the canary. Asha wants three things for `guestbook`: 5% of real traffic on the new version with only one extra pod, her own requests with an `X-Canary: always` header always on the new version, and an instant shift back when analysis fails.

Only the component that receives requests can do that: an ingress controller, a gateway, or a service mesh (a layer of proxies next to every pod that routes traffic between services). Argo Rollouts does not proxy anything itself. It edits the router's configuration objects as the canary moves through its steps. This chapter covers how the controller decides what to write and how each router integration writes it.

## How traffic routing works

With `spec.strategy.canary.trafficRouting` set, the controller sizes ReplicaSets by the traffic-routed rules from [[04 - Canary Deployments]] (stable at full size, canary at `ceil(replicas × weight / 100)`) and hands the weight to one or more router reconcilers. Every router implements the `TrafficRoutingReconciler` interface in `rollout/trafficrouting/trafficroutingutil.go`:

| Method | What the controller asks |
|---|---|
| `UpdateHash(canaryHash, stableHash, ...)` | Point the canary and stable destinations at these pod-template hashes (used where the router selects pods by subset rather than by Service) |
| `SetWeight(desiredWeight, ...)` | Send this share to the canary, the rest to the stable |
| `SetHeaderRoute(*SetHeaderRoute)` | Add or remove a header-matched route to the canary |
| `SetMirrorRoute(*SetMirrorRoute)` | Add or remove a mirroring route |
| `VerifyWeight(desiredWeight, ...)` | Has the data plane really applied the weight? `nil` means "cannot tell" |
| `RemoveManagedRoutes()` | Delete every route listed in `trafficRouting.managedRoutes` |
| `Type()` | The router's name, for logs |

Most routers send traffic to two Services, so `canaryService` and `stableService` are required for ALB (without ping-pong), Istio host-level splitting, SMI, APISIX, Ambassador, NGINX, App Mesh and Traefik (`requireCanaryStableServices` in `pkg/apis/rollouts/validation/validation.go`). The controller keeps those Services' selectors pinned to the right `rollouts-pod-template-hash`, so "the canary Service" really reaches only canary pods. The docs say every Rollout with traffic management "has to set a canary Service and a stable Service"; the code only enforces it for the routers above, and plugins and Istio subset-level splitting are exempt.

```mermaid
sequenceDiagram
    participant C as Rollouts controller
    participant S as canary and stable Services
    participant R as Router reconciler (built-in or plugin)
    participant D as Router objects (Ingress, VirtualService, HTTPRoute)
    C->>S: selectors = canary hash, stable hash
    C->>C: pick desired weight
    C->>C: stable has enough available pods?
    C->>R: SetHeaderRoute / SetMirrorRoute (if the current step is one)
    C->>R: UpdateHash(canary, stable)
    C->>R: SetWeight(w)
    R->>D: update weights or annotations
    C->>R: VerifyWeight(w)
    R-->>C: true, false or nil
    C->>C: status.canary.weights, event TrafficWeightUpdated
```

### How the weight is chosen

`reconcileTrafficRouting` in `rollout/trafficrouting.go` runs once per router on every reconcile and picks the weight from the first matching case:

| Situation | Desired canary weight | Also |
|---|---|---|
| Rolling back to stable with `dynamicStableScale` | Stepped down as stable pods become available | Balances the *previous* canary hash against stable |
| Fully promoted | 0 (the new version is now the stable) | `RemoveManagedRoutes` |
| Aborted | 0, or stepped down with `dynamicStableScale` | Canary Service pointed back at stable pods; `RemoveManagedRoutes` |
| No canary ReplicaSet, or it has 0 available pods | 0 | `RemoveManagedRoutes`, so header routes never point at an empty canary |
| `promote --full` | Unchanged (or the canary's available share with `dynamicStableScale`) | `RemoveManagedRoutes` |
| Canary pods not yet at the size for this step | The weight of the **previous** `setWeight` step | The weight waits for the pods |
| In the steps | The current `setWeight` (`GetCurrentSetWeight`) | |
| After the last step | 100 (`maxTrafficWeight`) | |

Before writing anything, `checkReplicasAvailable` makes sure the stable ReplicaSet has enough available pods for the stable share (`(100 − weight) × replicas / 100`, rounded down). If not, it logs "ReplicaSet '…' has … available replicas, waiting for …" and writes nothing this pass. The weight therefore never runs ahead of the pods on either side.

Header and mirror routes are applied only when the current step is a `setHeaderRoute` or `setMirrorRoute` step and the Rollout's revision is above 1, so the very first deployment never creates them.

### Weight verification

After `SetWeight`, the controller calls `VerifyWeight` and stores the answer in `status.canary.weights.verified`. A `setWeight` step does not finish while that is `false` ([[04 - Canary Deployments]]), and the controller requeues after the verify retry interval (10 seconds). At the end of the rollout, an unverified 100% weight returns the error "end of rollout, desired weight … not yet verified", so the old stable is not scaled down early.

Only two kinds of router ever answer: ALB with `--aws-verify-target-group` (alias `--alb-verify-weight`), which reads the real target group weights from AWS, and plugins. All other built-in routers return `nil`, which means a step completes as soon as the router's Kubernetes object has been updated, not when the proxies have converged.

> [!warning] The verify retry interval cannot be changed at v1.10.2
> `utils/defaults/defaults.go` reads `ROLLOUT_VERIFY_RETRY_INTERVAL` in `init`, but assigns the parsed value only when parsing *fails* (`if interval, err := strconv.ParseInt(...); err != nil`). A valid value is ignored and the interval stays 10 seconds; an invalid one sets it to 0. Do not rely on the variable.

### Managed routes, header routes and mirror routes

`setHeaderRoute` and `setMirrorRoute` steps create named routes in the router's configuration. Each name must be listed in `trafficRouting.managedRoutes` ("Steps define a route that does not exist in spec.strategy.canary.trafficRouting.managedRoutes" otherwise), and the order of that list is the precedence of the routes, above any routes you wrote yourself. The docs warn: "All routes listed in managed routes will be removed at the end of a rollout or on an abort. Do not put any manually created routes in the list."

- A `setHeaderRoute` with `match` sends every request that matches the headers to the canary, whatever the weight. Each `headerValue` needs exactly one of `exact`, `prefix` or `regex`; ALB accepts only `exact`. A `setHeaderRoute` with only a `name` removes the route.
- A `setMirrorRoute` copies a `percentage` of matching requests (by `method`, `path`, `headers`) to the canary and discards the canary's responses. A `setMirrorRoute` with only a `name` removes it. Mirroring doubles the work for matching requests, and anything the canary writes (to a database, a queue) really happens.

Validation restricts which routers may be used: header routes need Istio, ALB, APISIX or a plugin; mirror routes need Istio or a plugin. A plugin may still implement them as no-ops, as the Gateway API plugin does for mirroring.

## Built-in routers

The traffic management index page at v1.10.2 (`docs/features/traffic-management/index.md`) lists these providers. "Edits" and the three support columns come from each reconciler in `rollout/trafficrouting/` and from `ValidateRolloutStrategyCanary`.

| Router | Rollout field | Edits | Header routes | Mirror routes | Verifies weight |
|---|---|---|---|---|---|
| AWS Load Balancer Controller (ALB) | `alb` | The `alb.ingress.kubernetes.io/actions.<service>` annotation on your Ingress (weighted target groups) | Yes (`exact` only) | No | With `--aws-verify-target-group` |
| Ambassador Edge Stack | `ambassador` | Creates a `<mapping>-canary` Mapping with a `weight` | No | No | No |
| Apache APISIX | `apisix` | Backend weights in an `ApisixRoute` | Yes | No | No |
| Istio | `istio` | Route weights in one or more VirtualServices; with `destinationRule`, the canary and stable subset labels instead of Services | Yes | Yes | No |
| NGINX Ingress Controller | `nginx` | Creates a canary Ingress `<rollout>-<stableIngress>-canary` with `canary: "true"` and `canary-weight` annotations | Through `additionalIngressAnnotations` (for example `canary-by-header`), not `setHeaderRoute` | No | No |
| Service Mesh Interface (SMI) | `smi` | Creates or edits a `TrafficSplit` | No | No | No |
| Traefik Proxy | `traefik` | Weights in a weighted `TraefikService` | No | No | No |
| Google Cloud, Kong | `plugins` | Through the Gateway API plugin; the docs pages for both point to it | Plugin | Plugin | Plugin |
| Gateway API | `plugins` | HTTPRoute, GRPCRoute, TCPRoute or TLSRoute backend weights (see below) | Yes (HTTP, gRPC) | No-op | Always "verified" |
| Multiple providers | several fields | Each configured router in turn | Per router | Per router | Per router |

Two notes on that list. AWS App Mesh (`appMesh`) is still implemented in `rollout/trafficrouting/appmesh/` and has a getting-started guide, but the providers list at v1.10.2 no longer names it. SMI is still supported, but its docs page warns that the CNCF "has archived the SMI Spec" and recommends the Gateway API plugin instead.

`trafficRouting.maxTrafficWeight` changes the weight scale from 100 (for example to 1000 for 0.1% steps), and validation allows it only with NGINX and plugins ("Canary maxTrafficWeight in traffic routing only supported in Nginx and Plugins").

The controller only touches Ingresses of its configured classes: `--nginx-ingress-classes` (default `nginx`) and `--alb-ingress-classes` (default `alb`) in `cmd/rollouts-controller/main.go`. Per-router API versions have flags too (`--istio-api-version` default `v1alpha3`, `--traefik-api-group` default `traefik.io`, `--traffic-split-api-version` default `v1alpha1`, `--ambassador-api-version` default `getambassador.io/v2`).

### Several routers at once

`NewTrafficRoutingReconciler` builds a list with one reconciler per configured router and `reconcileTrafficRouting` loops over it, so a Rollout can set, for example, NGINX for north-south traffic (from outside the cluster) and SMI or Istio for east-west traffic (between services) at the same time (`docs/features/traffic-management/mixed.md`, available since v1.2). A failure in any router returns an error for the whole reconcile.

### Ping-pong

With `canary.pingPong` (two Services, `pingService` and `pongService`, instead of a fixed stable and canary pair), the controller alternates which Service is stable on each promotion instead of re-pointing the stable Service's selector. That avoids a selector change on the stable Service at abort time, which the ping-pong section of `docs/features/traffic-management/istio.md` describes as causing "a blip of traffic outage" when ALB readiness gates are in use. Validation allows ping-pong only with ALB, Istio or plugins, and ALB with ping-pong needs `rootService`.

## Traffic router plugins

The traffic management index states the project's policy at v1.10.2: "No new traffic managers are accepted in the core controller", and new ones "**must**" be plugins. Gateway API support, Consul, Contour, Gloo, OpenShift Routes and others are plugins in the `argoproj-labs` organisation, listed in `docs/features/traffic-management/plugins.md`.

> [!warning] Alpha feature
> `docs/features/traffic-management/plugins.md` at v1.10.2 marks traffic router plugins "Alpha Feature (Since 1.5.0)", "an experimental, alpha-quality feature". The same applies to metric provider plugins ([[06 - Analysis and Metric Providers]]) and, since 1.8.0, to step plugins.

### Configuring a plugin

Plugins are registered in the `argo-rollouts-config` ConfigMap in the controller's namespace. `utils/config/config.go` reads three keys, each a YAML list: `trafficRouterPlugins`, `metricProviderPlugins` and `stepPlugins`. Each entry (`PluginItem` in `utils/plugin/types/types.go`) has:

| Field | Meaning |
|---|---|
| `name` | Must match `^([a-zA-Z0-9\-]+)\/{1}([a-zA-Z0-9_\-.]+)$`, for example `argoproj-labs/gatewayAPI`. The same string is the key under `trafficRouting.plugins` in the Rollout |
| `location` | `https://…`, `http://…` or `file://…` |
| `sha256` | Optional checksum, checked only for HTTP(S) downloads |
| `args` | Command-line arguments passed to the plugin |
| `headersFrom` | Secrets (in the controller namespace) whose keys and values are sent as HTTP headers on download |
| `disabled` | Only meaningful for step plugins |

At startup the controller runs `DownloadPlugins` (`utils/plugin/downloader.go`, called from `controller/controller.go`): it downloads each HTTP(S) plugin, or copies each `file://` plugin, into `plugin-bin/<namespace>/<name>` with mode `0700`. Any failure stops the controller from starting. The docs warn that if the download server is down when a controller pod restarts, "it will not be able to start until the server hosting the plugin is available again".

> [!danger] A plugin runs with the controller's identity
> The plugin is started with `exec.Command` as a child process of the controller (`rollout/trafficrouting/plugin/client/client.go`), using HashiCorp go-plugin, a library that runs plugins as separate processes and talks to them over local RPC. The Gateway API plugin builds its Kubernetes client with client-go's default loading rules (`GetKubeConfig` in `internal/utils/common.go`), which inside the controller pod resolve to the in-cluster service account, so it acts as the controller, and the RBAC you grant "for the plugin" is granted to `argo-rollouts`. Whoever can change the `location` in the ConfigMap, or the file or URL it points to, runs code with those permissions. Pin an `https://` URL to a release tag, set `sha256`, and restrict who can edit `argo-rollouts-config`.

> [!warning] `sha256` must be the full 64-hex-digit digest
> `checkShaOfPlugin` compares against `sha256.Sum256` only when the expected value has 64 characters. For any other length it computes `hasher.Sum(fileBytes)`, which is the file's bytes followed by the hash of nothing, so the check can never pass and the controller does not start. The example in `docs/features/traffic-management/plugins.md` uses a 40-character value; do not copy it.

The controller starts a plugin process the first time a Rollout needs it and keeps one client per plugin name, restarting it if it has exited (`startPluginLocked`). A Rollout that names a plugin that is not in the ConfigMap fails to reconcile with "unable to find plugin (…)" wrapped in "failed to get traffic router plugin …".

## The Gateway API plugin

The Kubernetes Gateway API is the successor to Ingress: a set of CRDs (GatewayClass, Gateway, HTTPRoute, GRPCRoute and others) implemented by many gateways and meshes, with weighted `backendRefs` as a standard feature. One plugin therefore covers Envoy Gateway, Istio, Cilium, Contour, Kong, Traefik, NGINX Gateway Fabric, Linkerd, Google Cloud and the others in its provider-status page. Everything in this section is from `argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi` at tag v0.18.0 (released 2026-11-18), which builds against Argo Rollouts v1.10.0 (`go.mod`).

### Configuration

The plugin name is `argoproj-labs/gatewayAPI` (`PluginName` in `pkg/plugin/plugin.go`). Its configuration under `trafficRouting.plugins.argoproj-labs/gatewayAPI` is `GatewayAPITrafficRouting` in `pkg/plugin/types.go`:

| Field | Meaning |
|---|---|
| `httpRoute`, `grpcRoute`, `tcpRoute`, `tlsRoute` | A single route by name. Converted to a one-item list with `useHeaderRoutes: true` |
| `httpRoutes`, `grpcRoutes`, `tcpRoutes`, `tlsRoutes` | Lists of `{name, useHeaderRoutes}`; header routes are added only to routes with `useHeaderRoutes: true` |
| `httpRouteSelector` (and gRPC, TCP, TLS variants) | A label selector to discover routes instead of naming them (needs `list` permission) |
| `namespace` | Namespace of the routes; defaults to the Rollout's namespace |
| `disableInProgressLabel`, `inProgressLabelKey`, `inProgressLabelValue` | The label put on routes while a canary runs; default `rollouts.argoproj.io/gatewayapi-canary=in-progress` |

If no route is configured, every `SetWeight` fails with "No routes configured. At least one of 'httpRoutes', 'grpcRoutes', 'tcpRoutes', 'tlsRoutes', 'httpRoute', 'grpcRoute', 'tcpRoute' or 'tlsRoute' must be set".

### What it does to a route

- **`SetWeight`** (`setHTTPRouteWeight` in `pkg/plugin/httproute.go`). It reads the route and finds every rule whose `backendRefs` contain **both** the canary and the stable Service. In those rules it sets the canary backend's `weight` to the desired weight and the stable backend's to `maxTrafficWeight − weight`. Rules that reference only one of the two are left alone, whatever their name. If no rule has both, it fails with "backendRef was not found in httpRoute". It adds the in-progress label while the weight is above 0 and removes it at 0, and it updates the route only when something changed, retrying on conflicts.
- **`SetHeaderRoute`** (`setHTTPHeaderRoute`). For each weighted rule it adds a copy of the rule named after the managed route (`canary-header`, then `canary-header-1`, `canary-header-2` for further rules), keeping every field of the original (timeouts, filters, retries) but with a single backend, the canary Service, and the step's header matches added to every match. Gateway API has no prefix match for headers, so `prefix: v1` becomes the regular expression `^v1.*` with the prefix escaped. A step with only a `name` removes those rules. The plugin docs say header-based routing "needs Gateway API standard channel v1.4.0+ or experimental channel v1.2.0+", because the managed rules are identified by rule `name`.
- **`RemoveManagedRoutes`** removes the rules whose name is a managed route name, or that name plus `-<number>`.
- **`SetMirrorRoute`** returns success and does nothing. Rollouts' validation accepts `setMirrorRoute` for any plugin, so with this plugin a mirror step silently mirrors nothing.
- **`VerifyWeight`** always returns "verified", so a `setWeight` step finishes as soon as the HTTPRoute has been updated.
- **`UpdateHash`** does nothing: the plugin routes by Service, and the controller already re-points the Services' selectors.

GRPCRoutes behave like HTTPRoutes (with header routes). TCPRoutes and TLSRoutes get weights only, since those protocols have no headers; they are `v1alpha2` resources in the Gateway API.

### RBAC and tuning

`docs/installation.md` lists what the plugin needs on top of the controller's own permissions: `get` on `services`, and `get`, `list`, `update`, `patch` on `httproutes`, `grpcroutes`, `tcproutes` and `tlsroutes` in `gateway.networking.k8s.io`. It needs nothing on Gateways, GatewayClasses or Rollouts, and never deletes a route. The plugin's own Kubernetes client defaults to 5 queries per second with a burst of 10 (`main.go` flags `-kubeClientQPS` and `-kubeClientBurst`), lower than the controller's 40 and 80, so large clusters may need `args` such as `-kubeClientQPS=40`.

## Argo CD and route weights

Every router integration edits an object that is usually also in Git: the VirtualService, the Ingress annotations, the HTTPRoute. Argo CD then shows those objects `OutOfSync` during every canary, automated sync with self-heal would write the Git weights back, and the Rollouts controller would immediately write its own again (the Istio docs describe this flapping). The fix is to tell Argo CD to ignore the fields the controller owns ([[03 - Diff Customization and ignoreDifferences]]):

- Istio: `jqPathExpressions: [".spec.http[].route[].weight"]` on `VirtualService` (from `docs/features/traffic-management/istio.md`), together with the sync options `ApplyOutOfSyncOnly=true` and `RespectIgnoreDifferences=true` ([[05 - Sync Options]]).
- Gateway API: `jqPathExpressions: [".spec.rules[].backendRefs[].weight"]` on `HTTPRoute` (from the plugin's `docs/quick-start.md`).
- NGINX: the canary Ingress is created by the controller and is not in Git, so it does not cause a diff; Argo CD may list it as an orphaned resource ([[11 - Orphaned Resources, Finalizers and Application Deletion]]).
- Managed header routes are whole rules added to the HTTPRoute or VirtualService, which a weight-only ignore rule does not cover. Expect the route to show `OutOfSync` while a header step is active, and keep self-heal from removing those rules.

[[08 - Rollouts with Argo CD]] covers the rest of the interaction.

## Example

Ravi installs the Gateway API plugin and Asha's `guestbook` Rollout uses it with Envoy Gateway. First the controller configuration, from the plugin's installation guide, pinned to v0.18.0 with the digest GitHub publishes for the release asset:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argo-rollouts-config
  namespace: argo-rollouts
data:
  trafficRouterPlugins: |-
    - name: "argoproj-labs/gatewayAPI"
      location: "https://github.com/argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi/releases/download/v0.18.0/gatewayapi-plugin-linux-amd64"
      sha256: "b18ffefd53416f3c630d655e938fdf5b5b38bbf724326e20a124556bb134720d"
      args:
        - "-kubeClientQPS=20"
        - "-kubeClientBurst=40"
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: argo-rollouts-gateway-api-plugin
rules:
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["get"]
  - apiGroups: ["gateway.networking.k8s.io"]
    resources: ["httproutes"]
    verbs: ["get", "list", "update", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: argo-rollouts-gateway-api-plugin
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: argo-rollouts-gateway-api-plugin
subjects:
  - kind: ServiceAccount
    name: argo-rollouts
    namespace: argo-rollouts
```

Then the application: an HTTPRoute with both Services as backends, the two Services, and the Rollout.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: guestbook
  namespace: guestbook
spec:
  parentRefs:
    - name: eg
      namespace: envoy-gateway-system
  hostnames:
    - guestbook.example.com
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /
      backendRefs:
        - name: guestbook-stable
          port: 80
          weight: 100
        - name: guestbook-canary
          port: 80
          weight: 0
---
apiVersion: v1
kind: Service
metadata:
  name: guestbook-stable
  namespace: guestbook
spec:
  selector:
    app: guestbook
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: guestbook-canary
  namespace: guestbook
spec:
  selector:
    app: guestbook
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: guestbook
  namespace: guestbook
spec:
  replicas: 10
  selector:
    matchLabels:
      app: guestbook
  template:
    metadata:
      labels:
        app: guestbook
    spec:
      containers:
        - name: guestbook
          image: registry.example.com/guestbook:1.5.0
          ports:
            - containerPort: 8080
  strategy:
    canary:
      canaryService: guestbook-canary
      stableService: guestbook-stable
      minPodsPerReplicaSet: 2
      trafficRouting:
        managedRoutes:
          - name: canary-header
        plugins:
          argoproj-labs/gatewayAPI:
            httpRoutes:
              - name: guestbook
                useHeaderRoutes: true
      steps:
        - setWeight: 5
        - setHeaderRoute:
            name: canary-header
            match:
              - headerName: X-Canary
                headerValue:
                  exact: always
        - pause: {}
        - setWeight: 25
        - pause:
            duration: 10m
        - setWeight: 50
        - pause:
            duration: 10m
        - setHeaderRoute:
            name: canary-header
```

And the Argo CD Application that owns these manifests ignores the weights the plugin writes:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://git.example.com/apps/guestbook.git
    targetRevision: main
    path: deploy/prod
  destination:
    name: prod
    namespace: guestbook
  ignoreDifferences:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      jqPathExpressions:
        - .spec.rules[].backendRefs[].weight
  syncPolicy:
    automated:
      selfHeal: true
    syncOptions:
      - RespectIgnoreDifferences=true
```

What happens on the next image change:

1. Step 0: canary size `ceil(10 × 5 / 100) = 1`, raised to 2 by `minPodsPerReplicaSet`. While the canary has no available pods the weight stays 0. Once both pods are available the plugin sets the weights to 5 and 95. The stable stays at 10 pods.
2. Step 1 adds a rule named `canary-header` that sends requests with `X-Canary: always` to `guestbook-canary`. It comes after the `setWeight` on purpose (see the warning below). Asha tests with the header.
3. The pause waits for Ravi's `promote`. Then 25% (3 canary pods) and 50% (5 canary pods), each followed by ten minutes.
4. The last step removes the header rule. After the steps the weight goes to 100, `guestbook-canary` and `guestbook-stable` both select the new pods once the controller promotes, the plugin sets the weight back to 0 for the next update, removes the in-progress label, and the old ReplicaSet is scaled down after `scaleDownDelaySeconds` (30).

> [!warning] Put header routes after the canary has pods
> While the canary ReplicaSet has 0 available pods, `reconcileTrafficRouting` calls `RemoveManagedRoutes` on every pass. A `setHeaderRoute` placed before any step that gives the canary pods (a `setWeight` above 0 or a `setCanaryScale`) is created, completes at once, and is removed again on the next pass, so the header never reaches the canary. The upstream examples put `setWeight` first for this reason.

The HTTPRoute's parent Gateway `eg` lives in another namespace, so its listener must allow routes from `guestbook` (`allowedRoutes` in the Gateway API).

> [!info] Built from
> `docs/features/traffic-management/index.md`, `plugins.md` and `istio.md` in `argo-rollouts` at v1.10.2, and `docs/installation.md`, `docs/quick-start.md`, `docs/features/header-based-routing.md` and `pkg/plugin/` in `rollouts-plugin-trafficrouter-gatewayapi` at v0.18.0. The `sha256` is the digest GitHub reports for the `gatewayapi-plugin-linux-amd64` asset of release v0.18.0 (read 2026-11-30). The Rollout and Application were validated against the v1.10.2 and v3.6.3 CRDs.

## Under the hood

On each reconcile of a traffic-routed canary, `rolloutCanary` (`rollout/canary.go`) first calls `reconcileStableAndCanaryService` (selectors), then `reconcileTrafficRouting` (`rollout/trafficrouting.go`):

1. `newTrafficRoutingReconciler` (`NewTrafficRoutingReconciler`) builds the reconciler list in a fixed order: Istio, NGINX, ALB, SMI, Ambassador, App Mesh, Traefik, APISIX, then one plugin reconciler per key in `trafficRouting.plugins` (`plugin.NewReconciler`, which starts or reuses the plugin process through `client.GetTrafficPlugin`). With no reconcilers it logs "No TrafficRouting Reconcilers found" and clears `status.canary.weights`.
2. For each reconciler it logs "Reconciling TrafficRouting with type '…'" and picks the desired weight and any experiment weight destinations from the table above.
3. `checkReplicasAvailable(stableRS, maxWeight − desiredWeight)` stops the pass if the stable is too small for its share.
4. If the current step is `setHeaderRoute` or `setMirrorRoute` and the revision is above 1, it calls `SetHeaderRoute` or `SetMirrorRoute`.
5. If the canary has no available pods but the previous status had a canary weight above 0, it calls `SetWeight` first, so the weight drops to 0 before `UpdateHash` re-points destinations at an empty ReplicaSet.
6. `UpdateHash`, then `SetWeight`. A `SetWeight` error emits a `TrafficRoutingError` warning event and fails the reconcile.
7. `calculateWeightStatus` builds the new `status.canary.weights` (canary, stable and additional destinations, with Service names and pod hashes). If it changed, the controller logs "Previous weights" and "New weights" and emits `TrafficWeightUpdated` ("Traffic weight updated from 5 to 25").
8. `VerifyWeight`. An error emits `WeightVerifyError` and continues. `false` logs "Desired weight (stepIdx: …) … not yet verified" and requeues after the retry interval.

The plugin side of each call goes over go-plugin RPC to the plugin process. In the Gateway API plugin, every method first resolves its configuration with `getGatewayAPIConfigWithDiscovery`, which unmarshals the Rollout's plugin block, defaults the namespace, turns single-route fields into lists and, if selectors are set, lists matching routes.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Controller pod exits on start with "Failed to download plugins: …" | Plugin download failed (server down, wrong URL, `sha256` mismatch or wrong length) | Fix `location` or `sha256`; host the binary somewhere reliable or bake it into the image |
| Rollout reconcile error "failed to get traffic router plugin …" | Plugin name in the Rollout does not match a `trafficRouterPlugins` entry | Use the exact `name` from the ConfigMap as the key |
| Rollout stuck at a `setWeight`, router object unchanged | Stable or canary not available enough; the weight waits | Check pod availability; look for "waiting for" log lines |
| "backendRef was not found in httpRoute" | HTTPRoute rule does not list both `canaryService` and `stableService` | Add both backends to the same rule |
| Header route never appears, or disappears | `setHeaderRoute` placed before the canary has pods; route not marked `useHeaderRoutes: true`; Gateway API too old for rule names; first revision; name not in `managedRoutes` | Fix the config; upgrade the Gateway API CRDs |
| `setMirrorRoute` does nothing | Router does not implement mirroring (Gateway API plugin, NGINX, ALB and others) | Use Istio, or a plugin that implements mirroring |
| Weights flap between Git values and canary values | Argo CD self-heal re-applying the route | `ignoreDifferences` on the weight fields plus `RespectIgnoreDifferences=true` |
| A hand-written route vanished after a rollout | Its name was in `managedRoutes` | Only list routes the steps create |
| Steps advance before proxies have new weights | Router cannot verify (`VerifyWeight` returns `nil` or always true) | Add a short pause after each `setWeight`, or use ALB verification |
| Requests reach the canary only partially although weight is 100% for some clients | Clients outside the mesh or calling Pod IPs directly | Route through the gateway or mesh; Istio docs note that non-mesh pods use plain Kubernetes routing |

## Debugging

- `kubectl argo rollouts get rollout guestbook` shows `SetWeight` (from the steps) and `ActualWeight` (from `status.canary.weights.canary.weight` when traffic routing is used).
- `status.canary.weights` holds `canary`, `stable` and `additional` with `weight`, `podTemplateHash` and `serviceName`, plus `verified`.
- Events: `TrafficWeightUpdated`, `TrafficRoutingError`, `WeightVerifyError`, and for ALB `TargetGroupVerified`, `TargetGroupUnverified`, `TargetGroupVerifyError` (`utils/conditions/conditions.go`).
- Controller log lines: "Found %d TrafficRouting Reconcilers", "Reconciling TrafficRouting with type '%s'", "ReplicaSet '%s' has %d available replicas, waiting for %d", "Desired weight (stepIdx: %s) %d verified" or "not yet verified".
- Plugin startup: the controller logs "Downloading plugin %s from: %s" and "Download complete, it took %s" (or "Copied plugin from %s to %s" for `file://`), and exits with "Failed to download plugins: %v" on any error (`controller/controller.go`). The Gateway API plugin process writes its own lines, such as `[SetWeight] plugin "argoproj-labs/gatewayAPI" controls HTTPRoutes: [guestbook]`; look for them in the controller pod's output.
- Check the router object directly: `kubectl get httproute guestbook -n guestbook -o yaml` (weights, managed rules, the `rollouts.argoproj.io/gatewayapi-canary` label), `kubectl get virtualservice … -o yaml`, or the generated NGINX canary Ingress.
- `rollout_info{traffic_router="..."}` labels each Rollout with its router, useful for inventories.

## When to use which router

| Situation | Choose | Why |
|---|---|---|
| Gateway or mesh that implements the Gateway API | Gateway API plugin | One integration for many implementations; the direction the project recommends |
| Istio and you need mirroring or subset routing | Built-in Istio | The only built-in with header and mirror routes and DestinationRule subsets |
| AWS ALB in front of the service | Built-in ALB, with target group verification | Verifies real weights and pod registration before scaling down |
| ingress-nginx | Built-in NGINX | Canary Ingress with annotations; header routing through annotations |
| SMI-based mesh | Move to the Gateway API plugin | SMI is archived |
| North-south and east-west both need shifting | Multiple providers | One reconciler per router in the same Rollout |
| No router available, many replicas | Basic canary ([[04 - Canary Deployments]]) | Pod ratio is precise enough at scale |
| Router with no integration | Write a plugin | Core accepts no new routers |

## Sources

- `argo-rollouts` `rollout/trafficrouting.go` at v1.10.2: `NewTrafficRoutingReconciler`, `reconcileTrafficRouting`, `checkReplicasAvailable`, `calculateDesiredWeightOnAbortOrStableRollback`, `calculateWeightStatus`, `trafficWeightUpdatedMessage`
- `argo-rollouts` `rollout/trafficrouting/trafficroutingutil.go` at v1.10.2: `TrafficRoutingReconciler`
- `argo-rollouts` `rollout/trafficrouting/{alb,ambassador,apisix,appmesh,istio,nginx,smi,traefik}/` at v1.10.2: `SetHeaderRoute`, `SetMirrorRoute`, `VerifyWeight`, `Type`
- `argo-rollouts` `rollout/trafficrouting/plugin/plugin.go` and `rollout/trafficrouting/plugin/client/client.go` at v1.10.2: `NewReconciler`, `GetTrafficPlugin`, `startPluginLocked`, `handshakeConfig`
- `argo-rollouts` `utils/plugin/downloader.go` at v1.10.2: `DownloadPlugins`, `checkShaOfPlugin`, `downloadFile`; `utils/plugin/plugin.go`: `GetPluginInfo`; `utils/plugin/types/types.go`: `PluginItem`
- `argo-rollouts` `utils/config/config.go` at v1.10.2: plugin keys, name regular expression, `GetPluginDirectoryAndFilename`
- `argo-rollouts` `utils/defaults/defaults.go` at v1.10.2: `ROLLOUT_VERIFY_RETRY_INTERVAL` handling in `init`, `GetRolloutVerifyRetryInterval`, router API version defaults
- `argo-rollouts` `utils/ingress/ingress.go` at v1.10.2: `GetCanaryIngressName`; `rollout/trafficrouting/nginx/nginx.go`: canary annotations
- `argo-rollouts` `pkg/apis/rollouts/v1alpha1/types.go` at v1.10.2: `RolloutTrafficRouting`, `SetHeaderRoute`, `SetMirrorRoute`, router types
- `argo-rollouts` `pkg/apis/rollouts/validation/validation.go` at v1.10.2: `ValidateRolloutStrategyCanary`, `requireCanaryStableServices`
- `argo-rollouts` `cmd/rollouts-controller/main.go` at v1.10.2: ingress class and API version flags, `--aws-verify-target-group`
- `argo-rollouts` `docs/features/traffic-management/index.md`, `plugins.md`, `istio.md`, `nginx.md`, `alb.md`, `smi.md`, `ambassador.md`, `mixed.md`, `kong.md`, `google-cloud.md`, `docs/getting-started/appmesh/index.md` at v1.10.2
- `rollouts-plugin-trafficrouter-gatewayapi` at v0.18.0 (https://github.com/argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi/releases/tag/v0.18.0, read 2026-11-30): `pkg/plugin/plugin.go` (`SetWeight`, `SetHeaderRoute`, `SetMirrorRoute`, `VerifyWeight`, `RemoveManagedRoutes`, `getGatewayAPITrafficRoutingConfig`, `insertGatewayAPIRouteLists`, `prefixHeaderMatchRegex`, `isManagedRuleName`), `pkg/plugin/httproute.go`, `pkg/plugin/types.go`, `pkg/plugin/labels.go`, `pkg/plugin/errors.go`, `internal/defaults`, `main.go`, `go.mod`, `docs/installation.md`, `docs/quick-start.md`, `docs/provider-status.md`, `docs/features/header-based-routing.md`, `RELEASE_NOTES.md`
- GitHub release API for v0.18.0 assets and digests: https://api.github.com/repos/argoproj-labs/rollouts-plugin-trafficrouter-gatewayapi/releases/latest (read 2026-11-30)

## Key takeaways

- Argo Rollouts never proxies traffic; it edits router objects through a seven-method interface and keeps the canary and stable Services pinned to the right pods.
- The weight waits for pods: it stays at the previous step's value until the canary is sized, never exceeds what the stable can absorb, and drops to 0 when the canary has no available pods.
- Only ALB (with a flag) and plugins can verify weights; every other router reports "cannot tell", so steps advance when the object is written.
- Header routes need Istio, ALB, APISIX or a plugin; mirror routes need Istio or a plugin, and plugins may implement them as no-ops.
- New routers are plugins only. Plugins are Alpha, downloaded at controller startup, and run as child processes with the controller's service account.
- The Gateway API plugin weights only rules that list both Services, adds named header rules, ignores mirroring and always reports weights as verified.
- Argo CD needs `ignoreDifferences` on the weights the controller writes, or it will fight the rollout.

## Common misconceptions

- **"With a mesh, `setWeight: 5` means 5% from the moment the step starts."** The weight is written only after the canary pods for that step are available, and the data plane may take longer still.
- **"`setMirrorRoute` works with any router validation accepts."** Validation accepts any plugin; the Gateway API plugin ignores the step.
- **"The plugin has its own permissions."** It runs inside the controller pod with the controller's service account.
- **"`sha256` is a nice-to-have."** Without it, whoever controls the download URL controls code running with cluster-wide write access to Services and routes.
- **"Abort waits for analysis of the router."** Abort sets the weight to 0 immediately and removes managed routes; with `dynamicStableScale` it steps down as stable pods come back.
- **"Argo CD ignoring weights is enough for header routes."** Header routes add whole rules; a weight-only ignore rule leaves them visible as a diff.

## Self-check questions

1. A traffic-routed canary is at step `setWeight: 25` but only 1 of the 3 required canary pods is available. What weight does the router get, and why?
2. Which built-in routers can verify that a weight is applied, and what happens to step completion for the others?
3. Why does the controller sometimes call `SetWeight` before `UpdateHash` in one pass?
4. What exactly does the Gateway API plugin change for `setWeight: 25` on an HTTPRoute with two rules, one listing both Services and one listing only the stable Service?
5. Name two ways the plugin download can stop the controller from starting.
6. Why can a weight-based `ignoreDifferences` rule not hide everything the Gateway API plugin changes?

> [!success]- Answers
> 1. The weight of the previous `setWeight` step (or 0 if there is none). `AtDesiredReplicaCountsForCanary` is false, so `reconcileTrafficRouting` walks back to the previous `setWeight`. The new weight is written only once the canary has enough available pods.
> 2. Only ALB, when the controller runs with `--aws-verify-target-group` (or `--alb-verify-weight`), and plugins. The others return `nil`, so `status.canary.weights.verified` is not `false` and a `setWeight` step completes as soon as the replica counts are right and the object has been updated.
> 3. When the canary has no available pods but the previous status still records a canary weight above 0. Updating the hash first would point the canary destination at an empty ReplicaSet while traffic still flows to it, so the weight is set to 0 first.
> 4. Only the first rule changes: the canary backend gets weight 25 and the stable 75. The second rule is left untouched because it does not list both Services. The route also gets the label `rollouts.argoproj.io/gatewayapi-canary=in-progress`.
> 5. The download server is unreachable or returns an error status when the controller pod starts; the `sha256` does not match (including any value that is not 64 hex characters). A malformed `location` or a plugin name not matching `<namespace>/<name>` also fails.
> 6. Header routes add whole rules (named after the managed route) to `spec.rules`, and the plugin adds an in-progress label. Ignoring `.spec.rules[].backendRefs[].weight` hides only the weight fields.

## Exercises

1. Read `reconcileTrafficRouting` and write down, for an abort at `setWeight: 50` with `dynamicStableScale: true` and 10 replicas, the sequence of weights and replica counts as stable pods become available one by one.
2. Compare `setHTTPRouteWeight` and `setHTTPHeaderRoute` in the Gateway API plugin. Design an HTTPRoute with three rules (`/api`, `/static`, `/admin`) where only `/api` should be canaried and only `/api` should get a header route. What must the rules' `backendRefs` look like?
3. Write the RBAC and ConfigMap change control you would require for `argo-rollouts-config` in a multi-tenant cluster, given that a plugin runs with the controller's service account.
4. Choose between the built-in Istio integration and the Gateway API plugin with Istio for a team that needs mirroring today and wants to drop Istio-specific CRDs next year. Justify with the support table.

## What changed in your mental model?

Before: "Argo Rollouts does traffic shifting." After: Argo Rollouts decides a weight, with careful rules about when the weight may change, and asks an external router to apply it by editing that router's objects. What you actually get (precision, header routes, mirroring, verification) depends on the router integration, and for plugins on a separate project with its own release cycle, its own gaps and the controller's full privileges.

## Can you explain this to a teammate?

A teammate added `setMirrorRoute` to a Rollout that uses the Gateway API plugin and says the canary is getting a copy of production traffic. Explain in two minutes why it is not, how you would prove it from the HTTPRoute, and what the options are.

## Red-team this design

> The platform team installs the Gateway API plugin from `http://artifacts.internal/plugins/gatewayapi-latest` without `sha256`, because "it is internal". Any namespace admin can edit `argo-rollouts-config` through a shared Helm release. Rollouts use `setWeight` steps with no pauses (the routes are "instant"). The HTTPRoute in Git lists the stable and canary Services in separate rules for clarity. `managedRoutes` lists every route name in the HTTPRoute so "Rollouts can manage them". Argo CD auto-syncs with self-heal and has no `ignoreDifferences`.

What can go wrong?

> [!success]- Discussion
> - **Unpinned, unchecksummed, plain-HTTP plugin.** Anyone who can write that path, or intercept the HTTP request, runs code as the Rollouts controller with write access to Services and routes cluster-wide. "latest" also changes behaviour on every controller restart. Pin a tagged `https://` URL with the 64-digit `sha256`.
> - **Namespace admins can edit the controller ConfigMap.** That is controller-level code execution for anyone with a Helm release. Restrict the ConfigMap to platform admins.
> - **Separate rules for stable and canary.** `SetWeight` only weights rules that list both Services, so every step fails with "backendRef was not found in httpRoute".
> - **No pauses and no verification.** The plugin always reports "verified", and proxies apply routes asynchronously, so steps rush through faster than the data plane converges. Add pauses or analysis.
> - **Every route in `managedRoutes`.** Managed routes are removed at the end of each rollout and on abort, so the team's own rules disappear after the first canary.
> - **Self-heal without `ignoreDifferences`.** Argo CD writes the Git weights back while Rollouts writes its own, flapping traffic for every canary.

## Common interview and system-design question

*"How would you build a canary platform that works across several ingress controllers and meshes?"* A strong answer separates the decision engine (steps, analysis, abort) from the data plane integration, and picks a standard interface for the latter: the Gateway API with weighted `backendRefs`, through a plugin, rather than one integration per product. It covers when weights may change (only when both sides have capacity), what verification is possible, header-based testing for internal users, why mirroring has side effects, and how the GitOps tool must ignore controller-owned fields. Strong candidates treat the plugin as privileged code: supply-chain pinning, checksums, who can configure it, and what happens when the download server is down during a controller restart.

## What to build next

With traffic under control, replace the manual pauses with automated judgement: read [[06 - Analysis and Metric Providers]]. Then [[08 - Rollouts with Argo CD]] for the full picture of Argo CD and Rollouts managing the same objects.

**Next:** [[06 - Analysis and Metric Providers]]
