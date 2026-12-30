#kubernetes #networking

# The Gateway API

> [!abstract] What you will learn
> - Which objects make up the Gateway API, who owns each one, and which release channel and API version each has.
> - How a route attaches to a listener, and why both sides must agree.
> - How a gateway decides which rule gets a request, down to the last tie-break.
> - What the filters, weights, timeouts and retries promise, and what they leave to the implementation.
> - How TLS is terminated, passed through or opened again towards the pods.
> - How to read the status conditions, including the cases in which there is no status at all.
> - How to compare implementations with published conformance reports, and how to move from Ingress.

## Summary

The Gateway API is the successor of Ingress ([[08 - Ingress]]). It describes how traffic enters a cluster and which Service receives it. It splits this job into three layers of objects, because three groups of people usually do it:

| Object | Question it answers | Typical owner |
|---|---|---|
| GatewayClass | Which product implements my gateways? | Infrastructure provider |
| Gateway | On which addresses, ports, names and certificates do we listen? | Cluster operator |
| Routes (HTTPRoute and others) | Which request goes to which Service? | Application developer |

```mermaid
flowchart LR
  GC["GatewayClass"] --- GW["Gateway: listeners"]
  LS["ListenerSet"] -- "parentRef" --> GW
  R["HTTPRoute"] -- "parentRefs" --> GW
  R -- "backendRefs" --> S["Service"]
  P["BackendTLSPolicy"] -- "targetRefs" --> S
```

Four ideas explain most of the design:

1. **It is an add-on.** The types are custom resources ([[01 - Custom Resources and CRDs]]). Kubernetes v1.38 does not contain them, and it contains no program that acts on them. You install the definitions and an implementation.
2. **Attachment is a handshake.** A route names its Gateway, and the Gateway decides which routes it admits. Neither side can do it alone.
3. **Crossing a namespace needs consent** from the namespace that is entered.
4. **Portability is graded.** Each feature is Core, Extended or implementation-specific. A field that exists in the schema may do nothing in your product.

This file describes Gateway API **v1.7.1** (released 2026-12-18). Channels and versions are read from the CRDs at that tag.

## Why a second API

Ingress mixed three responsibilities in one object, and it could express only hosts, paths and TLS. Everything else went into annotations, which differ for each controller, have no schema and cannot be delegated safely. [[08 - Ingress]] covers these limits.

The Gateway API answers them as follows:

- **Separate objects** allow separate permissions. An application team can own its routes without being able to change a certificate or a port.
- **Typed fields** replace annotations. The API server can reject a wrong value at once.
- **Extension points** are explicit: a reference to a custom filter, a custom backend, or a policy object. The project strongly discourages annotations on its resources.
- **Merging is specified.** When two teams claim the same path, the rules say who wins.

## Channels, versions and the list of resources

### Two channels

A release contains two sets of CRDs. The **Standard** channel holds what has graduated. The **Experimental** channel holds all of that, plus fields and kinds that may still change or disappear in any minor release. Every CRD carries two annotations, `gateway.networking.k8s.io/channel` and `gateway.networking.k8s.io/bundle-version`.

**The channel, not the API version, tells you how stable a field is.** An HTTPRoute in version `v1` from the Experimental channel contains fields that a `v1` HTTPRoute from the Standard channel does not have. The reason is that a CRD has one schema for each version, and the project did not want a new version for every field.

| Kind | Channel | Served versions in Standard | In Standard since | Note |
|---|---|---|---|---|
| GatewayClass | Standard | `v1`, `v1beta1` | v0.5.0 | Cluster-scoped |
| Gateway | Standard | `v1`, `v1beta1` | v0.5.0 | |
| HTTPRoute | Standard | `v1`, `v1beta1` | v0.5.0 | |
| ReferenceGrant | Standard | `v1`, `v1beta1` | v0.6.0 | Still stored as `v1beta1`. It has no `status` |
| GRPCRoute | Standard | `v1` | v1.1.0 | |
| BackendTLSPolicy | Standard | `v1` | v1.4.0 | |
| TLSRoute | Standard | `v1` | v1.5.0 | |
| ListenerSet | Standard | `v1` | v1.5.0 | |
| TCPRoute, UDPRoute | Standard | `v1` | v1.6.0 | |
| XBackend, XBackendTrafficPolicy, XMesh, XTelemetryPolicy | **Experimental** | none. `v1alpha1` in the group `gateway.networking.x-k8s.io` | | The `X` and the other group mark them as experiments |

All `v1` kinds use the group `gateway.networking.k8s.io`.

These **fields** exist only in the Experimental channel at v1.7.1:

| Field | Purpose |
|---|---|
| `sessionPersistence` in rules of HTTPRoute and GRPCRoute | Sticky sessions. Already deprecated in favour of XBackend |
| Filter `externalAuth` in HTTPRoute | Ask an external service whether a request is allowed |
| `listeners[].filters` in Gateway and ListenerSet | Filters that run before a route is chosen |
| `spec.defaultScope` in Gateway, `spec.useDefaultGateways` in routes | Default Gateways |
| `addresses[].routability` in Gateway | Ask for a cluster-internal address |

`retry` in HTTPRoute moved to Standard in v1.7.0, and the CORS filter in v1.6.0. Much documentation still calls them experimental.

### Installing and upgrading the CRDs

CRDs belong to the whole cluster, so one party must own them: you, or your platform. **Documented:** an implementation may bundle them, but it must not overwrite a newer or unknown version, must not change the channel, and must not remove them. On some managed platforms the provider installs them.

The release also contains a ValidatingAdmissionPolicy named `safe-upgrades.gateway.networking.k8s.io` ([[05 - Admission Control, Webhooks and CEL Policies]]). It rejects two changes to the CRDs of the main group:

- installing Experimental CRDs over Standard ones;
- installing a bundle older than v1.7.0.

The second rule protects data. A schema without a field drops the field when an object is written again, so a downgrade can lose configuration.

> [!warning] Alpha versions are not served in the Standard channel
> The Standard CRDs still *list* `v1alpha2` for TLSRoute, TCPRoute and UDPRoute, and `v1alpha3` for TLSRoute and BackendTLSPolicy, but with `served: false`. If you used these kinds from the Experimental channel, a move to Standard breaks every manifest and every controller that asks for the alpha version. Change them to `v1` first. The Experimental channel at v1.7.1 still serves the alpha versions.

## GatewayClass

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: public
spec:
  controllerName: example.com/gateway-controller
```

`controllerName` is a domain-prefixed string that the implementation claims. It cannot be changed later. An implementation watches all GatewayClasses and answers only for those with its own string. `parametersRef` may point to a vendor object with more settings.

The condition `Accepted` starts as `Unknown` with the reason `Pending`, because the CRD sets this as a default. **If it stays there, no controller has claimed the class.** `status.supportedFeatures` lists what the implementation claims to support. It is the quickest answer to "will this field work here?".

The specification recommends treating the class as a template: later changes to it should not reach existing Gateways. This limits the damage of a mistake. Implementations that do propagate changes must say so.

## Gateway and listeners

A Gateway asks for a traffic entry point. What that means depends on the implementation: a proxy Deployment with a Service, a cloud load balancer, or a listener on a proxy that already runs.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: public
  namespace: edge
spec:
  gatewayClassName: public
  listeners:
    - name: http
      port: 80
      protocol: HTTP
      hostname: "*.example.com"
      allowedRoutes:
        namespaces:
          from: Same
    - name: https
      port: 443
      protocol: HTTPS
      hostname: "*.example.com"
      tls:
        mode: Terminate
        certificateRefs:
          - name: wildcard-example-com
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels:
              kubernetes.io/metadata.name: shop
```

A **listener** is a combination of port, protocol and, for HTTP, HTTPS and TLS, a hostname. A Gateway has 1 to 64 of them.

| `protocol` | `tls` | Routes that attach |
|---|---|---|
| `HTTP` | Not allowed | HTTPRoute, GRPCRoute |
| `HTTPS` | Mode `Terminate` only | HTTPRoute, GRPCRoute |
| `TLS` | Mode required | TLSRoute |
| `TCP` | Not allowed | TCPRoute |
| `UDP` | Not allowed | UDPRoute |

### Distinct listeners

Every request must belong to exactly one listener. So listeners that share a port must differ in another field: the hostname for HTTP, HTTPS and TLS. TCP and UDP listeners have only the port. A TCP listener on the same port as an HTTP, HTTPS or TLS listener conflicts with all of them.

The CRD rejects two listeners of one Gateway with the same port, protocol and hostname. Conflicts that it cannot see appear as the condition `Conflicted: True`. **Within one Gateway, no conflicting listener wins.** All of them are refused. The specification forbids picking one, because the choice would be arbitrary and would hide the mistake.

If several listeners match a name, the most specific one is used: exact names first, then the wildcard with more labels, then a listener without a hostname. The request should then see *only* the routes of that listener. This is called **listener isolation**. It is an Extended feature (`GatewayHTTPListenerIsolation`), so check that your product has it before you use listeners as a boundary between teams.

### What gets created

For implementations that run their proxies in the cluster, GEP-1762 (a GEP is a Gateway Enhancement Proposal, the design document of a feature) sets common rules. The generated objects:

- live in the namespace of the Gateway;
- carry the label `gateway.networking.k8s.io/gateway-name: <gateway>`;
- should be named `<gateway>-<gatewayclass>`.

You can use the label to select the proxy pods in a PodDisruptionBudget or a NetworkPolicy. Not every product follows all of this. Envoy Gateway v1.10, for example, creates its proxies in its own namespace unless you enable its Gateway Namespace Mode.

`spec.infrastructure` passes labels, annotations and a vendor object to these resources. Here you put the annotations that a cloud load balancer needs, instead of editing the generated Service. `spec.addresses` asks for particular addresses. Both are Extended.

How the address becomes reachable from outside is the subject of [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]].

### ListenerSet: listeners from other namespaces

With Ingress, a team brought its own certificate. With a Gateway, certificates sit in the operator's object. That is safer, but it makes the operator a bottleneck, and 64 listeners are not enough for thousands of names. A **ListenerSet** (Standard, `v1`, an Extended feature) adds listeners to a Gateway from another object:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: ListenerSet
metadata:
  name: shop
  namespace: shop
spec:
  parentRef:
    name: public
    namespace: edge
  listeners:
    - name: https
      port: 443
      protocol: HTTPS
      hostname: shop.example.com
      tls:
        certificateRefs:
          - name: shop-tls
```

- The Gateway must allow it with `spec.allowedListeners.namespaces.from`. The default is `None`.
- Certificates come from the ListenerSet's own namespace, without a ReferenceGrant.
- Routes name the ListenerSet as their parent (`kind: ListenerSet`). **A route that names the Gateway does not attach to listeners of its ListenerSets.** Listeners come from the object that you name, and from no other.
- If listeners of *different* objects conflict, there is a winner: first the Gateway itself, then the older ListenerSet, then alphabetical order. This differs from the rule inside one Gateway. A new ListenerSet should not be able to break or take over an existing one.

## How a route attaches

An HTTPRoute in another namespace, for the Service `web` from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: web
  namespace: shop
spec:
  parentRefs:
    - name: public
      namespace: edge
      sectionName: https
  hostnames:
    - shop.example.com
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /
      backendRefs:
        - name: web
          port: 80
```

The controller checks each entry of `parentRefs` against each listener of that parent:

```mermaid
flowchart TD
  A{"Does the parent exist and belong to this controller?"} -- "no" --> N["No status is written"]
  A -- "yes" --> B{"Do sectionName and port select a listener?"}
  B -- "no" --> B1["Accepted False: NoMatchingParent"]
  B -- "yes" --> C{"Does allowedRoutes admit the kind and the namespace?"}
  C -- "no" --> C1["Accepted False: NotAllowedByListeners"]
  C -- "yes" --> D{"Do the hostnames intersect?"}
  D -- "no" --> D1["Accepted False: NoMatchingListenerHostname"]
  D -- "yes" --> E["Attached"]
```

One listener that says yes is enough for `Accepted: True`. Without `sectionName`, the route tries all listeners of the Gateway.

> [!warning] Leave out sectionName, and you may publish on port 80
> A route that names only the Gateway attaches to every listener that admits it, including the plain HTTP one. In the example, `allowedRoutes` on the `http` listener prevents this. Set `sectionName` in the route as well.

**`allowedRoutes`** belongs to the listener. `namespaces.from` is `Same` by default, so a route in another namespace is refused until the operator allows it. `Selector` picks namespaces by label. Use the label `kubernetes.io/metadata.name`, which the API server sets to the name of the namespace. With any other label, everyone who may label a namespace can open your Gateway. `kinds` can also limit the types of routes.

**Hostnames** must overlap. The result is the *intersection*:

| Listener | Route | Served |
|---|---|---|
| `*.example.com` | `shop.example.com` | `shop.example.com` |
| `*.example.com` | `shop.example.com`, `shop.example.net` | Only `shop.example.com`. The other name is ignored |
| `shop.example.com` | none | `shop.example.com` |
| `shop.example.com` | `*.example.com` | `shop.example.com` |
| `*.example.com` | `example.com` | Nothing. The route is not accepted |

A wildcard matches **one or more** labels here: `*.example.com` includes `a.b.example.com`. This differs from Ingress, where it covers one label, and from certificates, where it also covers only one.

## ReferenceGrant: permission to cross a namespace

Attaching a route is governed by `allowedRoutes`. All other references across namespaces, such as a route to a Service or a Gateway to a Secret, need a ReferenceGrant **in the namespace of the target**:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: ReferenceGrant
metadata:
  name: shop-routes-to-search
  namespace: search
spec:
  from:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      namespace: shop
  to:
    - group: ""
      kind: Service
      name: search
```

Read it as: "HTTPRoutes in `shop` may use the Service `search` in this namespace."

**Why it exists.** The controller can read Services and Secrets everywhere. If it followed any reference, a user could make it do what the user may not do. This is the *confused deputy* problem, and CVE-2021-25740 is the known example for forwarding across namespaces. The target's owner must agree, because the target takes the risk.

- `from` takes exact namespaces, not a selector. That is deliberate, to avoid grants that are wider than intended.
- `to[].name` is optional. **Without it, the grant covers every object of that kind in the namespace**, for Secrets too. Always set it.
- Several grants add up. There is no way to deny.
- Removing a grant must revoke the access. Expect traffic to fail when you delete one.
- It has no status. A missing or wrong grant shows up on the *referring* object, as `ResolvedRefs: False` with the reason `RefNotPermitted`.

The type may one day move into Kubernetes itself, but KEP-3766 is still provisional.

## Matching and precedence

### Within one match, AND. Between matches, OR.

```yaml
matches:
  - path:
      type: PathPrefix
      value: /cart
    headers:
      - name: x-beta
        value: "yes"
  - path:
      type: Exact
      value: /cart-preview
```

This rule applies to "path below `/cart` **and** the header" **or** "exactly `/cart-preview`".

| Condition | Types | Support |
|---|---|---|
| `path` | `Exact`, `PathPrefix` | Core |
| `path`, `headers`, `queryParams` | `RegularExpression` | Implementation-specific, including the dialect |
| `headers` | `Exact` | Core |
| `queryParams` | `Exact` | Extended |
| `method` | | Extended |

`PathPrefix` compares whole path elements: `/abc` matches `/abc`, `/abc/` and `/abc/def`, but not `/abcd`. Matching is case-sensitive. A rule without `matches` matches everything.

### Which rule wins

All HTTPRoutes on a listener form one table. Only one rule gets the request. The specification fixes the order. Go down the list until one candidate is ahead:

1. The most specific **hostname**: first an exact name, with more characters winning, then a wildcard.
2. An `Exact` path.
3. The `PathPrefix` with the most characters.
4. A `method` match.
5. The most `headers` matches.
6. The most `queryParams` matches.
7. The **oldest** route, by creation time.
8. The first route in alphabetical order of `namespace/name`.
9. Within one route, the first rule in the list.

Where regular expressions stand in this order is up to the implementation. If nothing matches, the answer must be 404.

Two consequences:

- **The order of rules in your YAML almost never matters.** It is the last tie-break.
- **Older wins, so that a new route cannot take traffic from a working one.** The price: deleting and recreating a route makes it the youngest. A tool that replaces objects instead of updating them can change who wins.

> [!warning] Hostnames can be taken over
> "Oldest wins" looks at the age of the *route*, not of the line that was added. A team with an old route can later add another team's name to `hostnames`, and it wins. **Documented** defence: give each team a listener with its own hostname and a namespace selector, or restrict hostnames for each namespace with a ValidatingAdmissionPolicy.

An open detail is the intersection. If the listener is `shop.example.com` and two routes ask for `shop.example.com` and `*.example.com`, both intersect to the same name. Implementations *should* then compare the original names, which is the Extended feature `GatewayRouteHostnameIntersectionPrecedence`. Without it, they may treat them as equal.

## Filters

A filter changes a request or a response, or answers it directly.

| Filter in an HTTPRoute rule | Channel | Support | What it does |
|---|---|---|---|
| `RequestHeaderModifier` | Standard | Core | `set`, `add`, `remove` headers before forwarding |
| `RequestRedirect` | Standard | Core | Answers with a redirect. Status 301 and 302 are Core. Changes of scheme, path and port, and 303, 307 and 308, are Extended |
| `ResponseHeaderModifier` | Standard | Extended | The same for the response |
| `URLRewrite` | Standard | Extended | Changes host or path towards the backend |
| `RequestMirror` | Standard | Extended | Sends a copy to another backend and ignores its answer |
| `CORS` | Standard | Extended | Answers browser preflight requests and sets the headers |
| `ExternalAuth` | **Experimental** | Extended | Asks an authorization service. Must fail closed |
| `ExtensionRef` | Standard | Implementation-specific | Points to a vendor filter |

Rules to remember:

- `RequestRedirect` cannot be combined with `URLRewrite`, or with `backendRefs` in the same rule. The CRD rejects it.
- `ReplacePrefixMatch` needs a rule with exactly one match, of type `PathPrefix`.
- If an `ExtensionRef` cannot be resolved, the filter **must not be skipped**. The requests get an error. Otherwise a deleted authentication filter would open the application.
- Filters inside a single `backendRefs` entry are less widely supported than filters on the rule.
- The specification asks implementations to run filters in the order of the list only "wherever possible". Do not depend on the order.

The redirect from HTTP to HTTPS is a route of its own, on the `http` listener:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: https-redirect
  namespace: edge
spec:
  parentRefs:
    - name: public
      sectionName: http
  rules:
    - filters:
        - type: RequestRedirect
          requestRedirect:
            scheme: https
            statusCode: 301
```

It lives in `edge`, because the `http` listener admits only routes from its own namespace.

## Splitting traffic

Each entry in `backendRefs` has a `weight`, 1 by default. Its share is its weight divided by the sum of all weights. The sum need not be 100. A weight of 0 sends nothing.

```yaml
rules:
  - backendRefs:
      - name: web
        port: 80
        weight: 90
      - name: web-canary
        port: 80
        weight: 10
```

This is better than two Deployments behind one Service, where the share depends on the number of pods. Here you can send 1% to a canary with three pods. Progressive delivery tools change these weights for you ([[03 - GitOps and Progressive Delivery]]).

**The share is per request**, not per user. One user can see both versions within one page. For a stable assignment, match on a header that you set, or use the vendor's session persistence.

**Broken backends keep their share.** If a backend is invalid, for example because the Service does not exist, requests for it must get status 500, in proportion to its weight. If the Service has no ready endpoints, implementations should answer 503 for that share. The other backends do *not* take over. This is deliberate: silently moving all traffic would hide the failure and could overload the rest.

## Timeouts and retries

```yaml
rules:
  - backendRefs:
      - name: web
        port: 80
    timeouts:
      request: 10s
      backendRequest: 3s
    retry:
      attempts: 2
      codes: [502, 503]
      backoff: 100ms
```

| Field | Channel | Support | Meaning |
|---|---|---|---|
| `timeouts.request` | Standard | Extended | From the client's request to the complete response, all retries included |
| `timeouts.backendRequest` | Standard | Extended | One try. It must not be longer than `request` |
| `retry.attempts` | Standard | Extended | Retries **in addition to** the first try. Default 1. 0 disables retries |
| `retry.codes` | Standard | Extended | Response codes that cause a retry. 500, 502, 503 and 504 must be supported |
| `retry.backoff` | Standard | Implementation-specific | Base interval. The curve and the jitter are not specified |

If you set no timeout, the behaviour is up to the implementation. `0s` disables a timeout.

With a `retry` block, the gateway should also retry when no connection could be made, or when the backend refused the request before processing it. It should *not* retry when the request may already have been processed, for example when the connection broke after sending. **Listing a code in `codes` overrides that caution** (my reading: the API comments put no condition on the request method for `codes`): a POST that was executed and then answered with 502 is sent again. Use codes only on rules whose requests are safe to repeat.

Retries multiply load exactly when the backend is weak. `XBackendTrafficPolicy` (Experimental) defines a retry budget: by default, at most 20% of the requests in 10 seconds may be retries.

> [!warning] A timeout can be accepted and ignored
> `timeouts` and `retry` are Extended. NGINX Gateway Fabric v2.9 documents that it ignores `name`, `timeouts` and `retry` and still creates the rule. The route says `Accepted: True`, with the reason `UnsupportedField`. The reports for GKE list timeouts and retries as unsupported too. Test the timeout with a slow backend before you rely on it.

## GRPCRoute

gRPC runs over HTTP/2 ([[37 - RPC, Messaging and Real-Time Protocols]]). You could route it with an HTTPRoute, but a GRPCRoute (Standard, `v1`) speaks its language: `method.service` and `method.method`. It also gives the correct errors: a broken backend yields the gRPC status `UNAVAILABLE`, and a request that matches nothing yields `Unimplemented`.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GRPCRoute
metadata:
  name: orders
  namespace: shop
spec:
  parentRefs:
    - name: public
      namespace: edge
      sectionName: https
  hostnames:
    - orders.example.com
  rules:
    - matches:
        - method:
            service: shop.orders.v1.Orders
            method: Create
      backendRefs:
        - name: orders
          port: 50051
```

- Exact matches with both `service` and `method` are Core. A match on `method` alone is implementation-specific.
- Precedence: hostname, then the longest service, the longest method, the most headers, then age and name.
- It has no `timeouts` and no `retry`.
- **Do not put an HTTPRoute and a GRPCRoute on the same hostname.** An implementation may reject the younger one.

One more reason to use a gateway for gRPC: kube-proxy balances *connections*, and a gRPC client keeps one connection open for a long time. A proxy can distribute the individual calls.

## TLSRoute, TCPRoute and UDPRoute

These three forward streams or datagrams. They cannot see HTTP. All are Standard, `v1`, and have exactly one rule. Weights split connections (for UDP, packets), not requests. In a TLSRoute, weights are Extended.

| | TLSRoute | TCPRoute | UDPRoute |
|---|---|---|---|
| Chooses by | The server name in the TLS handshake (SNI) | The listener's port only | The listener's port only |
| `hostnames` | Required, up to 1024 | None | None |
| Listener | `TLS`. `Passthrough` is Core, `Terminate` Extended | `TCP` | `UDP` |
| Broken backend | Connection rejected | Connection rejected | Packets dropped |

> [!warning] A second TCPRoute can be accepted and get no traffic
> A TCP listener has nothing by which it could tell two routes apart. The specification (GEP-2644) says that both routes report `Accepted: True`, but only the **oldest** one receives connections. The listener's `attachedRoutes` counts both. Use one listener, and so one port, for each TCPRoute.

If TCP forwarding is all you need, a Service of type `LoadBalancer` is simpler. A TCPRoute is useful to share one address between several ports with different owners.

## TLS

There are two connections, and they are configured in different places.

```mermaid
flowchart LR
  C["Client"] -- "downstream: listener tls" --> G["Gateway"]
  G -- "upstream: BackendTLSPolicy" --> P["Pod"]
```

| Design | Listener | Route | Who holds the key | What the gateway can read |
|---|---|---|---|---|
| Terminate | `HTTPS` | HTTPRoute, GRPCRoute | Gateway | Everything. Plain text to the pod |
| Terminate and encrypt again | `HTTPS` | HTTPRoute, GRPCRoute, plus BackendTLSPolicy | Gateway and pod | Everything |
| Passthrough | `TLS`, mode `Passthrough` | TLSRoute | Pod | Only the server name |

Choose passthrough if the gateway must not see the data, or if the pod must check the client's certificate itself. You lose paths, headers, retries and HTTP metrics.

### Certificates on listeners

`certificateRefs` names a Secret of type `kubernetes.io/tls`. One reference is Core. More are implementation-specific. A Secret in another namespace needs a ReferenceGrant from kind `Gateway`. The gateway uses the certificate with the longest matching name.

A listener for `*.example.com` accepts `a.b.example.com`, but a certificate for `*.example.com` is not valid for that name. The route is accepted, and clients see a certificate error.

**Connection reuse.** An HTTP/2 client may reuse one connection for every name that the certificate covers. With a wildcard certificate, a request for `admin.example.com` can so arrive on a connection that was opened for `www.example.com`, on another listener. The API reports this risk with the condition `OverlappingTLSConfig` on the affected listeners. A gateway should answer such a request with 421 (Misdirected Request), and the client then opens a new connection. Many reports list this feature (`GatewayHTTPSListenerDetectMisdirectedRequests`) as unsupported. **So do not treat two overlapping HTTPS listeners as a security boundary.**

### Client certificates

`spec.tls.frontend` in the Gateway (Standard since v1.5.0, Extended) makes clients present a certificate. It applies to all HTTPS listeners, or to one *port* through `perPort`. It is not a listener setting for exactly the reason above: with connection reuse, a check on one listener could be bypassed through another.

The mode `AllowValidOnly` is the default. `AllowInsecureFallback` lets clients through whose certificate is missing or invalid, and leaves the check to the application. The Gateway then shows the condition `InsecureFrontendValidationMode`.

### BackendTLSPolicy

This policy (Standard, `v1`, Extended) tells the gateway to use TLS towards a Service, and how to verify the pod:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: BackendTLSPolicy
metadata:
  name: web
  namespace: shop
spec:
  targetRefs:
    - group: ""
      kind: Service
      name: web
      sectionName: https
  validation:
    hostname: web.shop.svc.cluster.local
    caCertificateRefs:
      - group: ""
        kind: ConfigMap
        name: internal-ca
```

- `hostname` is sent as the server name and must match the pod's certificate. If you set `subjectAltNames`, those are checked instead.
- You need either `caCertificateRefs`, a ConfigMap with the key `ca.crt`, or `wellKnownCACertificates: System`. There is no "skip verification", on purpose.
- `sectionName` is the *name of the Service port*. Without it, the policy covers all ports.
- It works only in its own namespace. The owner of the Service knows its certificate, so the owner of the Service writes the policy.
- With an invalid CA reference, connections must fail with a 5xx error. The gateway must not fall back to plain text.
- If two policies target the same port, the older one wins, and the other gets `Accepted: False` with the reason `Conflicted`.

The certificate that the *gateway* presents to pods is set in the Gateway, in `spec.tls.backend.clientCertificateRef`.

### cert-manager in outline

cert-manager v1.22 can fill the Secrets of listeners. Support for the Gateway API is off until you set `config.gatewayAPI.enabled` in its Helm values. You then annotate the Gateway with `cert-manager.io/cluster-issuer`. For each listener with a hostname, mode `Terminate` and a Secret in the same namespace, it creates a Certificate for that hostname. Listeners that do not qualify are skipped.

- Install the Gateway API CRDs *before* cert-manager starts, or restart it. Some components check only at startup.
- An HTTP-01 challenge creates a temporary HTTPRoute, which needs a listener on port 80 that admits it.
- Support for ListenerSets is alpha and needs a feature gate and a second setting.

More in [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]].

## Policy attachment

Not every setting fits into the specification. Rate limits, circuit breakers and authentication differ between products. For these, the project defines a *pattern* (GEP-713): a separate object with `targetRefs`, which names what it changes, and a `status`, which says whether it works. BackendTLSPolicy follows it, and so do vendor kinds.

- A **direct** policy affects only the object that it names.
- An **inherited** policy flows down, for example from a Gateway to all of its routes. Defaults can be overridden below, overrides cannot.

The arrow points from the policy to its target. This allows separate permissions and leaves the target's type unchanged. It has one serious drawback, which the GEP calls the *discoverability problem*: when you read an HTTPRoute, nothing tells you that a policy changes its behaviour. When a route behaves strangely, list the policies.

Vendor policies are the new annotations: typed, with a status, but not portable. **Rule of thumb:** use the standard field if there is one, and count your vendor objects. This number is the cost of a later change of product.

## Status: how to see what happened

`kubectl apply` checks only the schema. Everything else is reported in conditions.

| Object | Where | Conditions |
|---|---|---|
| GatewayClass | `status.conditions` | `Accepted`, `SupportedVersion` |
| Gateway | `status.conditions` | `Accepted`, `Programmed`, `ResolvedRefs` |
| Gateway, each listener | `status.listeners[]`, with `attachedRoutes` | `Accepted`, `Programmed`, `ResolvedRefs`, `Conflicted`, `OverlappingTLSConfig` |
| Route, **each parent** | `status.parents[]` | `Accepted`, `ResolvedRefs`, `PartiallyInvalid` |
| Policy, each ancestor | `status.ancestors[]` | `Accepted`, `ResolvedRefs` |

- **`Accepted`**: valid enough to produce some configuration.
- **`ResolvedRefs`**: every reference exists and is permitted.
- **`Programmed`**: sent to the data plane, and will be ready soon. *Not* a promise that traffic flows now. A stronger condition, `Ready`, is only reserved. According to the source, no implementation has been able to guarantee it.

Three traps:

1. **`Accepted: True` with `ResolvedRefs: False` is common.** The route is attached, and its requests get 500. Always look at both.
2. **A route whose parent does not exist gets no status.** The controller cannot know that the wrong name was meant for it. An empty `status.parents` is itself the message: check name, namespace, kind and class.
3. **Compare `observedGeneration` in the condition with `metadata.generation`.** If it is lower, the controller has not seen your change.

`PartiallyInvalid: True` means that some rules are bad. The implementation then either drops those rules (the message begins with `Dropped Rule`) or keeps the last good version of the whole route (`Fall Back`).

## Roles and permissions

| Role | GatewayClass | Gateway | Routes |
|---|---|---|---|
| Infrastructure provider | Write | Write | Write |
| Cluster operator | Sometimes | Write | Write |
| Application developer | No | No | Write, in their namespaces |

This follows the tables in the project's security page. Kubernetes does not enforce it for you. The default ClusterRoles `admin` and `edit` contain no rules for `gateway.networking.k8s.io` (`plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`), so you must grant access. An aggregated ClusterRole is the usual way ([[03 - Authorization and RBAC]]):

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: gateway-routes-edit
  labels:
    rbac.authorization.k8s.io/aggregate-to-edit: "true"
    rbac.authorization.k8s.io/aggregate-to-admin: "true"
rules:
  - apiGroups: ["gateway.networking.k8s.io"]
    resources: ["httproutes", "grpcroutes", "backendtlspolicies"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
```

It leaves out three things on purpose. Creating a **Gateway** can create a paid, public load balancer. A **ReferenceGrant** opens the namespace to others. Write access to **`status`** lets a user forge the state that other tools read, such as addresses for DNS.

## Conformance: what "supports the Gateway API" means

| Level | Meaning |
|---|---|
| Core | Every implementation of that route type must support it |
| Extended | Optional, but if supported, then exactly as specified and tested |
| Implementation-specific | No common behaviour, no test |

If levels overlap, the lower one counts. A Core filter inside an Extended position is Extended.

A **conformance profile** is a bundle of tests for one kind of use: `GATEWAY-HTTP`, `GATEWAY-GRPC`, `GATEWAY-TLS`, `GATEWAY-TCP`, `GATEWAY-UDP`, `MESH-HTTP` and `MESH-GRPC`. Implementations publish reports in the project's repository. To be listed as *conformant*, a product must pass all Core tests of at least one profile and route type, and all Extended features that it claims, for one of the two most recent releases.

A report answers your question better than a feature table on a product page, because it lists `unsupportedFeatures` by name. Three limits: the vendor runs the tests, a report is valid for one version and one configuration, and nothing is said about performance or operation.

## Implementations and how to choose

Reports read on 2026-12-28 from the project's main branch and the v1.7.1 tag. "Built for" comes from each product's documentation or its `go.mod`.

| Implementation | Built for | What a Gateway becomes | Latest report: Core tests passed | Notable gaps and limits |
|---|---|---|---|---|
| Envoy Gateway v1.10.1 | v1.6.1 | Its own Envoy proxies | v1.9.0 for v1.6: HTTP, GRPC, TLS | Tested on Kubernetes 1.34 to 1.37 |
| Istio 1.32.2 | v1.7.0 (`go.mod`; its "Supported Releases" page says v1.6.1) | Envoy Deployment and Service | 1.32.1 for v1.7: HTTP, GRPC, TLS, TCP, mesh HTTP | Also a mesh ([[11 - Service Mesh]]) |
| kgateway v2.5.3 | v1.7.0 | Envoy-based | v2.5.1 for v1.7: HTTP, GRPC, TLS, TCP | |
| NGINX Gateway Fabric v2.9.2 | v1.7.0 | Its own nginx Deployment or DaemonSet | v2.9.0 for v1.7: HTTP, GRPC, TLS, TCP, UDP | No `timeouts`, no `retry` |
| Traefik v3.8.3 | v1.7.0 | Nothing new. Listeners map to ports of the running Traefik | v3.8.0 for v1.7: HTTP, GRPC, TLS, TCP | A listener port must equal a configured entry point, or it gets `PortUnavailable`. Certificates of all listeners share one store |
| Cilium v1.20.6 | v1.6.1 | A Service in front of the Envoy on every node | v1.20.0 for v1.6: all five gateway profiles and both mesh profiles | Needs the kube-proxy replacement. No retries in the report |
| GKE Gateway | | A Google Cloud load balancer | 1.37.2-gke.1344000 for v1.7: HTTP and TLS *partial*, 2 Core tests skipped in each | No timeouts, retries or path rewrite in the report |
| AWS Load Balancer Controller v3.8.0 | v1.6.0 | An Application Load Balancer, or a Network Load Balancer for TCP, UDP and TLS routes | v3.5.0 for v1.6: HTTP *partial*, 12 Core tests skipped | HTTP and TCP routes cannot share a Gateway. `certificateRefs` does not work: certificates come from AWS |

My advice, as **rules of thumb**:

1. **Start with your list of features**, and compare it with `unsupportedFeatures`. Three missing features that you need decide more than fifty that you do not.
2. **Decide who runs the data plane.** A cloud load balancer has no pods to patch, but it has the limits of the product. A proxy in the cluster behaves the same everywhere, and it is yours to scale, upgrade and monitor.
3. **Look at the failure domain.** One proxy fleet for each Gateway isolates teams and costs resources. A shared proxy is cheaper and is shared in failure too.
4. **If you already run Cilium or Istio**, their gateway saves a component and ties your entry point to that product.
5. **Check the version matrix** for your Kubernetes and Gateway API versions. At the time of writing, several products are one Gateway API release behind.

Test the choice with the ugly cases: a slow backend, a rollout under load, a missing certificate, and a restart of the controller.

## GAMMA: the same routes inside the cluster

GAMMA (Gateway API for Mesh Management and Administration) uses the routes for *east-west* traffic, that is, from pod to pod. It is part of the Standard channel since v1.1.0. The only change: the parent of the route is a Service.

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
          weight: 90
        - name: web-canary
          port: 80
          weight: 10
```

A service mesh intercepts calls to `web` and applies the route. No Gateway and no GatewayClass is involved. Without a mesh that supports it, the object does nothing. `group: ""` is required, because the default group is that of the Gateway API.

The same Service plays two parts. As a *parent* it means its name and cluster IP: "traffic sent to `web`". As a *backend* it means its endpoints. So this route does not loop.

- **Producer route**: in the namespace of the Service. Applies to all callers.
- **Consumer route**: in the namespace of the caller. Applies only to callers from there, for example with a shorter timeout. This is Extended (`MeshConsumerRoute`), and Cilium 1.20 does not support it.

> [!warning] The first route replaces the default
> Without routes, all requests to the Service pass. As soon as one route is attached, requests that match no rule are **rejected**. A route for `/v2` alone breaks everything else. Add a rule for `/`.

A route is not an access control. It decides where traffic goes, not who may send it. See [[10 - Network Policies]] and [[11 - Service Mesh]].

## The inference extension in outline

Requests to a language model differ from web requests: one can take a hundred times longer than another, and a replica that has the start of the prompt in its cache answers much faster. Balancing by round robin wastes expensive accelerators.

The Gateway API Inference Extension (v1.6.2, a separate project) adds a backend kind, **InferencePool** (`inference.networking.k8s.io/v1`, stable since its v1.0.0). An HTTPRoute names it in `backendRefs` instead of a Service. The pool selects pods by label and refers to an **endpoint picker**. The gateway asks this program for each request which pod to use. The picker knows the queue length and cache state of the model servers.

`endpointPickerRef.failureMode` is `FailClose` by default: if the picker is down, requests fail. `FailOpen` lets the gateway choose a pod itself. The full endpoint picker moved to the llm-d project. This repository keeps the InferencePool API, a small picker for tests, and the conformance tests. More in [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]].

## Moving from Ingress

[[08 - Ingress]] describes the reasons and the sequence of steps. Here is the translation.

| Ingress | Gateway API | Watch out |
|---|---|---|
| `ingressClassName` | `parentRefs`, and `gatewayClassName` in the Gateway | |
| Ports 80 and 443, implied | One listener each, explicit | |
| `tls[]` with a Secret | `tls` in a listener of a Gateway or ListenerSet | Another owner, perhaps another namespace |
| `rules[].host` | `hostnames` | In an HTTPRoute, all rules apply to all hostnames. Hosts with different paths need separate routes |
| `pathType: Prefix`, `Exact` | `PathPrefix`, `Exact` | |
| `pathType: ImplementationSpecific`, regular expressions | `RegularExpression` | The dialect, case and anchoring change |
| `defaultBackend` | A rule for `/` | No direct equivalent |
| Wildcard host, one label | Wildcard, one or more labels | The new route can match more names |
| Redirect and rewrite annotations | Filters | |
| Other annotations | A field, a vendor policy, or nothing | |

ingress2gateway v1.2.0 does the mechanical part and prints warnings for what it cannot translate. It can write plain Gateway API objects or, with another *emitter*, objects for a certain product.

The dangerous part is behaviour that nobody wrote down. The Kubernetes blog (2026-02-27) lists examples for ingress-nginx: its regular expressions ignore case and match prefixes, and one annotation turns *all* paths of a host into regular expressions. A correct translation of the YAML then gives 404 for requests that used to work. Compare access logs, not manifests.

Both can run side by side with different addresses, so you can test the new one with the real host name before you change DNS.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the specification and CRDs of Gateway API v1.7.1. Nothing was captured from a cluster. Names, times and addresses are invented. Where a step depends on the implementation, the text assumes one that creates a proxy Deployment and a Service for each Gateway.

### Example 1: from two manifests to the first request

The Gateway `public` and the HTTPRoute `web` from above.

| Step | Who | What |
|---|---|---|
| 1 | API server | Validates the Gateway against the CRD, sets the defaults, and stores it. The conditions `Accepted` and `Programmed` are `Unknown`, with the reason `Pending` |
| 2 | Gateway controller | Sees that `gatewayClassName: public` leads to a class with its `controllerName`. Reads the Secret `wildcard-example-com` |
| 3 | Gateway controller | Creates the Deployment and the Service `public-public`, with the label `gateway-name: public` |
| 4 | Load balancer implementation | Gives the Service an address, `203.0.113.10` |
| 5 | Gateway controller | Writes `status.addresses`, `Accepted: True`, `Programmed: True`, and `attachedRoutes: 0` for both listeners |
| 6 | API server | Stores the HTTPRoute |
| 7 | Gateway controller | Checks the route against the listener `https`: the namespace `shop` is selected, and `shop.example.com` lies within `*.example.com`. Finds the Service `web` and its EndpointSlices |
| 8 | Gateway controller | Sends the new configuration to the proxies. Writes `status.parents[0]` with `Accepted: True` and `ResolvedRefs: True`. `attachedRoutes` for `https` becomes 1 |
| 9 | Client | Connects to `203.0.113.10:443` with the server name `shop.example.com` |
| 10 | Proxy | Chooses the listener by name, terminates TLS, reads `Host` and path, finds the rule, and connects to a pod |

In step 10 a proxy usually connects to a pod address from the EndpointSlice and not to the cluster IP. So kube-proxy, `sessionAffinity` and `trafficDistribution` of the Service may have no effect. The specification permits both ways.

### Example 2: who gets the request?

Three routes are attached to one listener:

| Route | Created | Hostname | Match |
|---|---|---|---|
| `shop/web` | Monday | `shop.example.com` | `PathPrefix /` |
| `shop/cart` | Tuesday | `shop.example.com` | rule 1: `PathPrefix /cart`; rule 2: `PathPrefix /cart` and header `x-beta: yes` |
| `edge/catch-all` | Sunday | `*.example.com` | `Exact /cart/pay` |

| Request to `shop.example.com` | Winner | Reason |
|---|---|---|
| `/cart` | `cart`, rule 1 | 5 characters beat 1 |
| `/cart/items`, `x-beta: yes` | `cart`, rule 2 | Same path length. One header match beats none, although rule 2 stands second |
| `/cartoon` | `web` | `/cart` matches whole elements only |
| `/cart/pay` | `cart`, rule 1 | The exact *hostname* is compared before the path, so the `Exact` path of the older `catch-all` does not help |

The last line surprises most people. Hostname comes first, then path, and age is only for ties.

### Example 3: a canary whose Service is missing

`web` has weight 90 and `web-canary` weight 10, but `web-canary` was never created.

```text
share of web          90 / (90 + 10) = 90 %   -> normal answers
share of web-canary   10 / (90 + 10) = 10 %   -> status 500
```

The route shows `Accepted: True` and `ResolvedRefs: False` with the reason `BackendNotFound`. Users see one error in ten. If the canary exists but has no ready pod, the share is the same, and the status should be 503. `ResolvedRefs` can then be `True`, because the reference is fine.

With three backends of weights 1, 1 and 2, the shares are 25%, 25% and 50%.

### Example 4: the budget for retries

`request: 10s`, `backendRequest: 3s`, `attempts: 2`, `backoff: 100ms`. The backend hangs. Assume waits of 100 ms and 200 ms.

```text
try 1     3.0 s    then wait 0.1 s
try 2     3.0 s    then wait 0.2 s
try 3     3.0 s
total     9.3 s    < 10 s: all three tries fit
```

With `attempts: 4`, five tries would need 15 seconds plus waits. The `request` timeout ends the work at 10 seconds, during the fourth try, and the last one never happens. A useful check is:

```text
(attempts + 1) x backendRequest + waits  <  request
```

And the load: if the backend answers 503 to everything, each client request becomes 3 backend requests. If a mesh inside the cluster also retries twice, it becomes 3 x 3 = 9. Retry in one layer only.

## Good practice

1. **Use the Standard channel in production.** *Documented* recommendation. If you need one experimental field, know that upgrading may require you to reinstall the CRDs.
2. **Let one owner manage the CRDs**, apart from the implementation, and pin the version. Read the release notes of both. *Rule of thumb*: check that no Helm chart installs them behind your back, by comparing the `bundle-version` annotation before and after an upgrade.
3. **Give each team its own hostnames** through listeners with a namespace selector on `kubernetes.io/metadata.name`. *Documented* (security page).
4. **Set `sectionName` in every route.** *Rule of thumb*: it prevents attachment to listeners that are added later. Test by adding a listener and watching `attachedRoutes`.
5. **Name the object in every ReferenceGrant.** *Documented*.
6. **Treat the right to create a Gateway as privileged.** *Documented*. It can create infrastructure, cost and exposure.
7. **Wait for conditions in your pipeline**, not for `apply`. *Rule of thumb*: check `Accepted` and `ResolvedRefs` of each parent and the generation. Test with a route to a missing Service.
8. **Set `timeouts` explicitly, and prove that they work.** *Rule of thumb*: without them, the behaviour is implementation-specific. Test with a backend that answers slowly.
9. **Protect the proxies like any critical workload**: several replicas, a PodDisruptionBudget, spreading over nodes, and enough time to drain connections ([[10 - Disruptions, Eviction and Graceful Shutdown]]). *Rule of thumb*: test by draining a node under load.
10. **Keep the Gateway object long-lived.** *Rule of thumb*: with many implementations, deleting it deletes the load balancer and its address. Request a static address if DNS depends on it.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `no matches for kind "HTTPRoute"` | The CRDs are not installed, or this version is not served | Install them, or change the manifest to `v1` |
| GatewayClass stays `Unknown`, `Pending` | No controller claims `controllerName` | Check the spelling, and whether the controller runs and has the feature enabled |
| CRD upgrade is denied by `safe-upgrades.gateway.networking.k8s.io` | Change from Standard to Experimental, or a downgrade | Decide whether you really want it. Only then remove the policy |
| `Programmed: False`, reason `AddressNotAssigned` | The Service has no external address | [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] |
| Route has an empty `status.parents` | The parent does not exist, has the wrong kind, or no controller handles it | Check `parentRefs`, namespace included |
| `NotAllowedByListeners` | `allowedRoutes` does not admit the namespace or kind. The default is `Same` | Change the listener |
| `NoMatchingListenerHostname` | Hostnames do not intersect | Compare both sides. `*.example.com` does not include `example.com` |
| `NoMatchingParent` | `sectionName` or `port` names no listener. Often the listener is in a ListenerSet | Name the ListenerSet as the parent |
| All requests get 500, `Accepted: True` | `ResolvedRefs: False`: `BackendNotFound` or `RefNotPermitted` | Fix the name or the port, or add a ReferenceGrant |
| A fixed share of requests gets 500 or 503 | One weighted backend is broken | Set its weight to 0, or repair it |
| 503 for all requests | The Service has no ready endpoints | [[04 - Services and EndpointSlices]] |
| 404 although a route exists | Another listener or a more specific hostname was chosen, or the path does not match as a whole element | Go through the precedence list |
| A field has no effect | Extended feature not supported, or a policy overrides it | `supportedFeatures`, the conditions, the policies |
| TCPRoute is accepted but gets no connections | An older TCPRoute uses the same listener | One listener for each route |
| 421 responses, sometimes | The client reused a connection for another listener | Normal if rare. Otherwise use certificates that do not overlap |
| Certificate error for `a.b.example.com` | The wildcard certificate covers one label | A certificate for that name |
| 5xx after adding a BackendTLSPolicy | Wrong `hostname`, wrong CA, or the pod speaks plain HTTP on that port | Compare the pod's certificate with the policy |
| Mesh: calls to a Service fail after adding a route | Requests that match no rule are rejected | Add a rule for `/` |

## Debugging

### Go from the top to the bottom

```mermaid
flowchart TD
  A{"GatewayClass Accepted?"} -- "no" --> A1["Controller, controllerName, CRD version"]
  A -- "yes" --> B{"Gateway Programmed, with an address?"}
  B -- "no" --> B1["Listener conditions, Service, load balancer"]
  B -- "yes" --> C{"attachedRoutes as expected?"}
  C -- "no" --> C1["status.parents of the route"]
  C -- "yes" --> D{"ResolvedRefs True?"}
  D -- "no" --> D1["Backend, port, ReferenceGrant"]
  D -- "yes" --> E{"Which status code?"}
  E -- "404" --> E1["Listener choice and precedence"]
  E -- "503" --> E2["Endpoints of the Service"]
  E -- "TLS error or timeout" --> E3["Certificate, BackendTLSPolicy, NetworkPolicy"]
```

```bash
kubectl get gatewayclass
kubectl get gatewayclass public -o jsonpath='{.status.supportedFeatures[*].name}'
kubectl -n edge get gateway public -o yaml
kubectl -n shop get httproute web -o yaml
kubectl get httproutes,grpcroutes,tlsroutes,listenersets,referencegrants -A
kubectl get crd httproutes.gateway.networking.k8s.io -o yaml | grep -E 'bundle-version|channel'
```

`kubectl get httproute` shows only hostnames and age, so you need `-o yaml` or `describe`. The project also has `gwctl`, a command-line tool that shows the relations between these objects. It calls itself experimental.

`attachedRoutes` is the fastest check. If you expect 5 and see 4, one route was refused. It counts only accepted routes.

### Separate the gateway from the application

```bash
curl -sv --resolve shop.example.com:443:203.0.113.10 https://shop.example.com/cart
kubectl -n shop port-forward service/web 8080:80
```

The first command tests the gateway with the correct server name and `Host` header, without DNS. Using the bare address is not a valid test, because then neither matches a listener. The second reaches a pod without the gateway. If it works and the first does not, look at the route.

If the conditions are all good and it still fails, read the logs of the *controller* for rejected configuration, and the access log of the *proxy* for the chosen route. They are often different pods. A NetworkPolicy must let the proxies reach your application pods ([[10 - Network Policies]]).

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Stable kinds | Kubernetes page "Gateway API": four stable kinds | Ten kinds in the Standard channel at v1.7.1 (`config/crd/standard/`) | The Kubernetes page is behind. Look at the CRDs |
| Parent of a mesh route | "Gateway API for Service Mesh": `group: core` | The core group is the empty string (`apis/v1/shared_types.go`). The conformance tests use `""` | Write `group: ""` |
| Protection of experimental fields | "Versioning": a "Guardrails" policy blocks experimental fields unless an annotation is set | No such policy in the release. It has `safe-upgrades`, and in Experimental also a check for `externalAuth` headers | Nothing warns you about experimental fields if you install that channel |
| Rule `name` | HTTPRoute page: Experimental channel | Present in the Standard CRD | You can use it. Support is Extended |
| Hostnames in a TLSRoute | The table in "Hostnames" shows a TLSRoute without them | The CRD requires at least one | Always set them |
| `tls` on an HTTPS listener | API comment: required for `HTTPS` and `TLS` | The CRD enforces it for `TLS` only. The check for `HTTPS` was added and removed again before v1.6.0 | A listener without a certificate is stored. Look at its conditions |
| `ReferenceGrant` version | "Versioning": will probably stay beta | `v1` is served since v1.5.0. The storage version is `v1beta1` | Use `v1` if your implementation reads it |

> [!warning] Experimental external authorization
> If you use the Experimental `externalAuth` filter, install v1.7.1 and not v1.7.0. Its release notes name one change: new rules and validation "to address security issue in ExternalAuth filter". The authorization service must not be able to set control headers such as `Host`, `Content-Length` or `Transfer-Encoding` on the request to the backend.

## Checklist

- [ ] I know the bundle version and channel of the installed CRDs, and who upgrades them.
- [ ] No manifest or controller still uses `v1alpha2` or `v1alpha3`.
- [ ] I compared the features that I need with the implementation's conformance report.
- [ ] Every listener has a hostname, and its `allowedRoutes` admits only the intended namespaces.
- [ ] Every route has a `sectionName`, and plain HTTP only redirects.
- [ ] Every ReferenceGrant names its target.
- [ ] Only operators can create Gateways and GatewayClasses. Nobody but controllers writes `status`.
- [ ] The pipeline checks `Accepted`, `ResolvedRefs` and `observedGeneration`.
- [ ] Timeouts and retries were tested with a slow and a failing backend. Only one layer retries.
- [ ] If traffic to the pods must be encrypted, a BackendTLSPolicy exists, and a wrong certificate really causes an error.
- [ ] The proxies have several replicas and survive a node drain.
- [ ] I know which vendor policies and filters we use.

## Try it yourself

These need a throwaway cluster that you can afford to break, with one implementation installed.

1. **Collect the refusals.** Goal: produce `NoMatchingParent`, `NotAllowedByListeners`, `NoMatchingListenerHostname`, and a route without any status. Observe where each one is reported, and what `attachedRoutes` says.
2. **Test the precedence.** Goal: rebuild example 2 with backends that print their name. Predict each answer first. Then delete and recreate one of two *equal* routes, and observe who wins.
3. **Find an ignored field.** Goal: set a `request` timeout of one second in front of a backend that waits five seconds. Compare the behaviour with the conditions and with `supportedFeatures`.
4. **Revoke a grant.** Goal: route to a Service in another namespace with a ReferenceGrant, send constant traffic, and delete the grant. Observe how long access continues and what the clients see.

## Sources

Gateway API, the GitHub repository `kubernetes-sigs/gateway-api` at tag v1.7.1:

- `config/crd/standard/`, `config/crd/experimental/` (channels, versions, schemas, admission policies)
- `apis/v1/` (all types and their comments), `apisx/v1alpha1/`
- `pkg/features/`, `conformance/utils/suite/profiles.go`, `conformance/tests/`, `conformance/reports/v1.6/`
- `CHANGELOG/1.4-CHANGELOG.md` to `CHANGELOG/1.7-CHANGELOG.md`
- `site/content/en/`, published at gateway-api.sigs.k8s.io: Conformance, Versioning, Security, Hostnames, Roles and Personas, Troubleshooting and Status, CRD Management, TLS, ListenerSet, Gateway API for Service Mesh, Migrating from Ingress, Implementer's Guide
- Reports for v1.7: `conformance/reports/v1.7/` on the main branch, commit 40f080c of 2026-12-23

Gateway Enhancement Proposals: GEP-91 (client certificate validation), GEP-709 (ReferenceGrant), GEP-713 (policy attachment), GEP-1294 (routes for a mesh), GEP-1713 (ListenerSet), GEP-1731 (retries), GEP-1742 (timeouts), GEP-1762 (in-cluster deployments), GEP-1897 (BackendTLSPolicy), GEP-2644 (TCPRoute), GEP-3567 (connection coalescing)

Kubernetes:

- Gateway API: `/docs/concepts/services-networking/gateway/`
- Before You Migrate: Five Surprising Ingress-NGINX Behaviors You Need to Know (blog, 2026-02-27)
- KEP-3766: Move ReferenceGrant to sig-auth API Group
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`

Implementations and related projects:

- The GitHub repository `envoyproxy/gateway` at tag v1.10.1: `site/content/en/news/releases/matrix.md`, `site/content/en/v1.10/tasks/operations/deployment-mode.md`
- The GitHub repository `nginx/nginx-gateway-fabric` at tag v2.9.2: `README.md`; and docs.nginx.com, "Gateway API Compatibility" and "Gateway architecture" (read 2026-12-28)
- The GitHub repositories `istio/istio` at tag 1.32.2 and `kgateway-dev/kgateway` at tag v2.5.3: `go.mod`; and istio.io, "Kubernetes Gateway API" (read 2026-12-28)
- The GitHub repository `cilium/cilium` at tag v1.20.6: `Documentation/network/servicemesh/gateway-api/`
- The GitHub repository `traefik/traefik` at tag v3.8.3: `docs/content/reference/`
- The GitHub repository `kubernetes-sigs/aws-load-balancer-controller` at tag v3.8.0: `docs/guide/gateway/gateway.md`
- Google Cloud, GKE documentation, "About Gateway API" (last updated 2026-12-10)
- The GitHub repository `cert-manager/website`, main branch read 2026-12-28: `content/docs/usage/gateway.md`; and `cert-manager/cert-manager` at tag v1.22.0, `internal/controller/feature/features.go`
- The GitHub repository `kubernetes-sigs/gateway-api-inference-extension` at tag v1.6.2: `README.md`, `site-src/api-types/inferencepool.md`, `config/crd/bases/`
- The GitHub repository `kubernetes-sigs/ingress2gateway` at tag v1.2.0: `README.md`

## Self-check questions

1. An HTTPRoute in `shop` names a Gateway in `edge`. Which object must give permission, and which one is *not* involved?
2. A route shows `Accepted: True`, and every request gets 500. Where do you look?
3. You applied a route, and `status.parents` is empty. Why does no controller report the error?
4. Two routes match `/api` equally well. Which one wins, and what happens if a tool deletes and recreates it?
5. An `Exact` path in a route for `*.example.com` loses against `PathPrefix /` in a route for `shop.example.com`. Why?
6. Why is the check of client certificates configured for a port or the whole Gateway, and not for a listener?
7. The canary has weight 5, and its Service has no ready endpoints. What do users see, and why does the gateway not send everything to the healthy backend?
8. A colleague says: "The field is in version `v1`, so it is stable and works everywhere." Name two errors.

> [!success]- Answers
> 1. The listener in `edge`, with `allowedRoutes`. A ReferenceGrant is not involved. It governs references to backends, Secrets and similar objects, not attachment.
> 2. At `ResolvedRefs` in the same `status.parents` entry. It is `False`, with a reason such as `BackendNotFound` or `RefNotPermitted`.
> 3. The parent does not exist or belongs to no controller. A controller may write status only for objects that lead to its own GatewayClass, so it cannot know that this route was meant for it.
> 4. The older one. After it is recreated, it is the younger one, and the other route wins.
> 5. The hostname is compared before the path. The exact hostname is more specific, so the paths are never compared.
> 6. An HTTP/2 client can reuse a connection for a name that belongs to another listener. A check on one listener could then be bypassed through another one on the same port.
> 7. About 5% of requests get an error, which should be 503. The specification keeps the weights, so that a failure stays visible and the other backend does not get unexpected load.
> 8. `v1` in the Experimental channel also contains experimental fields, so the channel tells you the stability. And even a Standard field can be Extended or implementation-specific, so an implementation may not support it.

**Next:** [[10 - Network Policies]]
