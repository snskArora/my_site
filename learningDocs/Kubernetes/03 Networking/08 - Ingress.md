#kubernetes #networking

# Ingress

> [!abstract] What you will learn
> - What an Ingress object is, field by field, what the API server checks, and what it does not check.
> - How host and path matching work according to the specification, and where real controllers differ from it.
> - How an Ingress finds its controller through an IngressClass, and what happens when there is no class or more than one default.
> - How TLS termination and SNI work here, and how the `status` address is written.
> - What an ingress controller does inside: watches, a model of all objects, generated configuration, reloads or live updates.
> - Why annotations became the real API, and how that led to a class of configuration-injection vulnerabilities.
> - What the retirement of ingress-nginx and the frozen state of the Ingress API mean for you, and how a migration to the Gateway API is structured.

## Summary

A Service of type `LoadBalancer` gives one application one external address, and it works with TCP and UDP connections ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]). Web applications want something else. Many host names and paths should share one address, and the decision should be made per HTTP request. That needs a **reverse proxy**: a server that ends the client's connection, reads the request, chooses a backend and opens its own connection to it ([[41 - Load Balancing and Proxies]]).

**Ingress** is the original Kubernetes API for this job. An Ingress object is a list of rules such as "requests for `shop.example.com` with a path under `/api` go to the Service `api`". It can also name a certificate for TLS (Transport Layer Security, the encryption under HTTPS).

The object does nothing by itself. Kubernetes contains the API but no implementation. You install an **ingress controller**, a program that watches Ingress objects and configures a proxy or a cloud load balancer to match. An **IngressClass** object connects the two.

```mermaid
flowchart LR
  C["Client"] -- "HTTPS, shop.example.com/api" --> L["External load balancer"]
  L --> P["Proxy run by the ingress controller"]
  P -- "path /api" --> A["Pods of Service api"]
  P -- "all other paths" --> W["Pods of Service web"]
  K["Controller process"] -- "watches Ingress, IngressClass, Service, EndpointSlice, Secret" --> S["API server"]
  K -- "generates configuration" --> P
```

Three facts about its present state shape every decision in this file:

1. **The API is stable and frozen.** The documentation says that Ingress is generally available, that there are no plans to remove it, and that it will have "no further changes or updates". The project recommends the Gateway API instead ([[09 - The Gateway API]]).
2. **The API is small.** Everything beyond host, path, backend and certificate is left to annotations, which differ for each controller. So an Ingress is portable only as long as it is simple.
3. **The most common controller is retired.** ingress-nginx was retired on 24 March 2026. It gets no security fixes from the Kubernetes project any more.

This file describes Kubernetes v1.38.0. Controller facts are for the versions listed under "The main controllers compared".

## The Ingress object

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop
  namespace: shop
spec:
  ingressClassName: public
  tls:
    - hosts:
        - shop.example.com
      secretName: shop-tls
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: web
                port:
                  number: 80
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: api
                port:
                  name: http
```

`web` is the Service from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]. `api` is a second Service in the same namespace.

| Field in `spec` | Meaning | Checked by the API server |
|---|---|---|
| `ingressClassName` | Name of an IngressClass, which leads to the controller | Only that it is a valid name. The class need not exist |
| `defaultBackend` | Backend for requests that match no rule | Required if there are no `rules` |
| `rules[].host` | Host name to match. Empty means every host | DNS name, or a wildcard in the first label only. No IP address, no port |
| `rules[].http.paths[]` | Path, path type and backend | At least one path if `http` is set |
| `tls[].hosts` | Host names that the certificate covers | Valid DNS names or wildcards |
| `tls[].secretName` | Secret with certificate and key, in the same namespace | Only that it is a valid name. May be empty |

The checks are in `pkg/apis/networking/validation/validation.go`.

A backend is one of two things, and never both:

- **`service`**: a name plus `port.number` or `port.name`. This is the port of the *Service*, not the container port. A Service with `port: 80, targetPort: 8080` is referenced as 80. Setting both the name and the number of the port is an error, and so is setting neither.
- **`resource`**: a reference to another object in the same namespace, for example a storage bucket defined by a custom resource. Support is optional. Traefik and Contour, for example, document that they do not support it.

### What a successful apply does not tell you

The API server validates the shape of the object and nothing else. It does not check whether the Service, the port, the Secret or the IngressClass exists. It does not check whether another Ingress already claims the same host. It does not compare `tls[].hosts` with `rules[].host`.

This follows the general design. References between objects are resolved later by the controller that uses them, so objects can be created in any order. The price is that every such mistake appears somewhere else: in the controller's log, in an event, or as a 404 or 503 at the client.

### No controller is built in

I searched the v1.38.0 source of kube-controller-manager, the kubelet, kube-proxy and the cloud provider library: none of them handles Ingress objects. The only component that reads their meaning is an admission plugin that fills in the default class. The conformance tests cover only create, read, update and delete on the API (`test/e2e/network/ingress.go`, `test/e2e/network/ingressclass.go`). So "conformant Kubernetes" says nothing about how an Ingress routes traffic. This is an important difference from the Gateway API, which has conformance tests for routing behaviour.

## Host and path matching

The host is checked first, and then the path. Both must match.

### Hosts

The controller compares the host with the HTTP `Host` header of the request ([[35 - HTTP Semantics and HTTP 1.1]]).

| `host` in the rule | `Host` header | Match |
|---|---|---|
| `shop.example.com` | `shop.example.com` | Yes |
| `*.example.com` | `shop.example.com` | Yes |
| `*.example.com` | `eu.shop.example.com` | No. The wildcard covers exactly one label |
| `*.example.com` | `example.com` | No |
| empty | anything | Yes |

A lone `*` is refused. To match every host, leave the field out.

What if a request matches both `shop.example.com` and `*.example.com`? The Ingress documentation does not say which one wins. Most proxies prefer the precise name, and Contour, for example, documents this. Do not assume it for a cloud load balancer that evaluates a list of rules in order. The AWS controller is an example, shown below.

### Path types

`pathType` is required in `networking.k8s.io/v1`. There is no default.

| `pathType` | Meaning |
|---|---|
| `Exact` | The request path is identical, including case and trailing slash |
| `Prefix` | The path elements of the rule are a prefix of the path elements of the request. Elements are the parts between `/` characters. Case matters |
| `ImplementationSpecific` | The controller decides |

`Prefix` compares whole elements, not characters:

| Rule | Request | Match |
|---|---|---|
| `Prefix /api` | `/api`, `/api/`, `/api/orders` | Yes |
| `Prefix /api` | `/apiary` | No. `apiary` is a different element |
| `Prefix /api/` | `/api` | Yes. The trailing slash is ignored |
| `Exact /api` | `/api/` | No |
| `Prefix /` | everything | Yes |

For `Exact` and `Prefix`, the path must start with `/` and must not contain `//`, `/./`, `/../`, `%2f` or `%2F`, or end in `/..` or `/.`. For `ImplementationSpecific`, only the leading `/` is required, and an empty path is allowed. Any other text passes. That gap becomes important in the security section.

### Which path wins

The documentation gives two rules, in this order:

1. The longest matching path wins.
2. If two paths are still equal, `Exact` wins over `Prefix`.

The order of the entries in your YAML has no meaning.

> [!info] A corner where the sources disagree
> Take `Exact /foo` and `Prefix /foo/`, and a request for `/foo`. Both match. By the documentation, `/foo/` is longer and wins. The design document (KEP-1453) states the rules the other way round: `Exact` is preferred first, and length decides among prefixes. ingress-nginx picks the exact entry. The practical advice is mine: do not write rules whose result depends on this.

### Why there are three types

The field was added in v1.18. KEP-1453 explains the reason. The original API said that a path is a POSIX regular expression. The proxies behind it used at least three other regular expression dialects, some cloud load balancers had none, and most controllers in fact did a prefix match. The same Ingress therefore meant different things in different clusters.

`Exact` and `Prefix` are the portable subset that every implementation can offer. `ImplementationSpecific` is the name for "whatever this controller did before", so that existing objects kept their behaviour. A portable regular expression syntax was considered and rejected.

### What real controllers do

The specification is clear about `Prefix`, but not every controller follows it by default. I derived this table from the source and documentation of each project at the versions given further down.

| Controller | `Prefix /api` and `/apiary` | `ImplementationSpecific` means |
|---|---|---|
| ingress-nginx | No match (correct) | The same as `Prefix`. All paths become case-insensitive regular expressions, open at the end, if `use-regex` or `rewrite-target` is set on *any* Ingress for the host |
| Traefik | **Matches by default.** Correct with `strictPrefixMatching: true` | Character prefix. The annotation `router.pathmatcher` can change it |
| HAProxy | No match (correct) | Character prefix |
| NGINX Ingress Controller (F5) | **Matches.** The path is written as a plain nginx prefix location, which compares characters | Character prefix. The annotation `nginx.org/path-regex` turns it into a regular expression |
| Contour | No match (correct) | Regular expression if the path contains one of `^+*[]%`, otherwise character prefix |
| Cilium | No match (correct) | Regular expression |
| AWS Load Balancer Controller | No match (correct) | Pattern with `*` and `?`, or a regular expression if enabled by annotation |

> [!warning] A path rule is not an access control
> If `/admin` is protected by a rule and everything else goes to an open backend, then the difference between "element prefix" and "character prefix", or between two ways to normalize `//admin`, decides who gets in. Check authentication and authorization in the application, or on every route.

Traefik has a second difference. By default it gives each route a priority equal to the *length of the generated rule text*. `Exact /api/ping` becomes `Path("/api/ping")`, which is 17 characters. `Prefix /api` becomes `PathPrefix("/api")`, which is 18. The prefix rule is longer, so it wins, although the specification prefers the longer path and the exact match. An exact path wins only if it is more than six characters longer than the competing prefix. The worked examples show this case. The remedy is the annotation `traefik.ingress.kubernetes.io/router.priority`. (Derived from `pkg/provider/kubernetes/ingress/kubernetes.go` and `pkg/muxer/http/mux.go`, and from the "Priority" section of Traefik's routing documentation.)

## When nothing matches: the default backend

A request that matches no host or path goes to a default backend. There can be two of them:

- **`spec.defaultBackend`** in an Ingress. An Ingress may consist of only this field.
- **The controller's own default**, set by a flag or a chart value, usually a plain 404 page. By convention this is the usual place.

If neither exists, the behaviour is up to the controller.

`defaultBackend` looks local to one Ingress, but it is not. Most software controllers merge all Ingresses into one proxy, so a default backend in one namespace can receive all unmatched requests of the whole cluster. The API defines no winner when several Ingresses set one. ingress-nginx has the flag `--disable-catch-all` to refuse such objects. In a shared cluster, forbid the field by policy.

A rule with a `host` but no `http` section is legal too. The API comment leaves it to the controller whether that sends only this host or all traffic to the default backend. Avoid it.

## IngressClass: which controller acts

A cluster can run several controllers, for example one for internal and one for public traffic. An IngressClass says which one handles an Ingress. It is cluster-scoped.

```yaml
apiVersion: networking.k8s.io/v1
kind: IngressClass
metadata:
  name: public
  annotations:
    ingressclass.kubernetes.io/is-default-class: "true"
spec:
  controller: example.com/ingress-controller
```

The link has two steps, and the two names are easy to confuse:

```mermaid
flowchart LR
  I["Ingress: ingressClassName = public"] --> C["IngressClass: name = public"]
  C -- "spec.controller" --> D["Controller that claims example.com/ingress-controller"]
```

- `metadata.name` is chosen by you. Ingress objects refer to it.
- `spec.controller` is chosen by the controller's authors. It must be a domain-prefixed path of at most 250 characters, and it is **immutable**. To change it, delete and recreate the class.

No Kubernetes component checks that a controller for the value is running. An Ingress with a class that nobody claims stays silent for ever: no event, no address.

### Parameters

`spec.parameters` can point to one object with settings for the class: `apiGroup`, `kind`, `name`, `scope` and `namespace`. `scope` is `Cluster` (the default) or `Namespace`. With `Namespace`, the field `namespace` is required. With `Cluster`, it is forbidden.

Namespaced parameters are stable since v1.23. They exist for delegation: a team can own the settings of its class without rights on cluster-wide objects. The AWS controller uses this field for its IngressClassParams. Many other controllers ignore it.

### The default class

If an Ingress is *created* without a class, the admission plugin `DefaultIngressClass` fills in `ingressClassName` with the class that has the annotation `ingressclass.kubernetes.io/is-default-class: "true"`. The plugin is on by default. Its details explain most surprises (`plugin/pkg/admission/network/defaultingressclass/admission.go`):

- It acts only on create. Marking a class as default later does not change existing Ingresses.
- It does nothing if the Ingress has the old annotation `kubernetes.io/ingress.class`.
- With no default class, the field stays empty, and the controllers decide.
- With more than one default class, the documentation says that the creation of Ingresses without a class is rejected.

> [!warning] Two default classes: v1.38.0 does not reject, it picks one
> The code sorts the default classes by creation time and silently uses the **newest**. If you install a second controller whose chart marks its class as default, all new Ingresses without a class go to the new controller from that moment. Keep exactly one default, and set `ingressClassName` explicitly in every manifest.

### The old annotation

Before v1.18 there was only the annotation `kubernetes.io/ingress.class`. It is deprecated but still widely honoured. The API server returns a warning when you create an Ingress that has only the annotation. If both are set on create and their values differ, it rejects the object. It does not repeat this check on update.

When both exist, controllers disagree about which one counts. ingress-nginx looks at the field first. Contour and the F5 controller let the annotation win.

### Ingresses without any class

What happens to an Ingress with neither field nor annotation depends on the controller:

| Controller | Ingress without class |
|---|---|
| ingress-nginx | Ignored, unless `--watch-ingress-without-class` is set |
| NGINX Ingress Controller (F5) | Ignored |
| Traefik | Handled, if no class name is configured |
| Contour | Handled, if no class name is configured |
| HAProxy | Handled if no class is configured and no other controller has the default class |
| GCE | Handled, according to its FAQ |
| Cilium | Ignored, unless `ingressController.default` is set |

This matters when a second controller is installed. Two controllers may both serve the same object and overwrite each other's `status`, or a trial installation may suddenly serve production host names.

## TLS

An entry in `spec.tls` tells the controller to **terminate** TLS: the proxy holds the private key, decrypts the request and reads host and path. The Ingress API supports a single TLS port, 443, and assumes that traffic from the proxy to the pods is plain text.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: shop-tls
  namespace: shop
type: kubernetes.io/tls
stringData:
  tls.crt: "<PEM certificate, then intermediates>"
  tls.key: "<PEM private key>"
```

The Secret must be in the namespace of the Ingress. A name of the form `namespace/name` is not possible, because `/` is not allowed in the field.

### SNI chooses the certificate, Host chooses the route

Many host names share port 443, and the proxy must choose a certificate *before* it can read any HTTP. The client therefore sends the wanted name inside the TLS handshake. This is **SNI**, Server Name Indication ([[31 - TLS 1.3, Certificates and DTLS]]).

So a request carries the name twice. The API comment defines what each is for: the SNI name is used for termination, and the `Host` header is used for routing. Usually they are equal. They can differ, by intention or because a browser reuses one HTTP/2 connection for several names covered by one certificate. One consequence (my derivation): client certificate checks that are configured per host are decided at the handshake, so they do not by themselves protect a route that is chosen later by `Host`.

### Rules that prevent most TLS problems

- **`tls[].hosts` must repeat the hosts from `rules`.** The documentation asks for this explicitly. Contour ignores a certificate if there is no exact match.
- **A rule without `host` cannot have proper TLS.** The certificate would have to cover every possible name.
- **Put the names into the certificate's Subject Alternative Name.** The documentation page still speaks of the Common Name. RFC 9525 says that the Common Name must not be used to identify a service.
- **A missing or wrong Secret does not stop the route.** ingress-nginx, for example, logs a warning and serves its default certificate, which is self-signed unless you configure another. The client sees a certificate error, not a 404.
- **`tls` often switches on a redirect.** ingress-nginx answers plain HTTP with a 308 redirect to HTTPS when TLS is configured for the Ingress. The API does not define this, and other controllers need a setting for it.

Everything else is outside the API: minimum TLS version, ciphers, client certificates, encryption to the backend, and passthrough (forwarding the encrypted stream without decrypting it). Each controller has its own annotations or settings.

Cloud controllers may not use the Secret at all. The AWS controller attaches certificates from AWS Certificate Manager, either named explicitly or discovered from the host names. In software controllers, the usual source of the Secret is cert-manager, which watches Ingress objects and requests certificates ([[04 - Cluster Add-ons - cert-manager, external-dns and Friends]]).

## Status: the address

The controller writes the address where the Ingress can be reached into `status.loadBalancer.ingress[]`, as `ip` or as `hostname`. It is a list, and its name is confusing: this `ingress` means "entry point". The type also has `ports`, where a controller can report errors per port.

Status is informative. No routing depends on it. But other software reads it: external-dns creates DNS records from it, and GitOps tools use it as a health signal ([[03 - GitOps and Progressive Delivery]]).

A software controller usually does not know its own external address. It copies it from the Service in front of its pods. ingress-nginx works like this (`internal/ingress/status/status.go`):

1. The replicas elect a leader, so that only one writes ([[02 - Leader Election and Leases]]).
2. Every 60 seconds the leader reads the Service named by `--publish-service` and takes the addresses from its status.
3. It updates `ingresses/status` of every Ingress whose address differs.
4. When the last replica shuts down, it empties the status, unless `--update-status-on-shutdown=false`.

> [!warning] Uninstalling a controller can remove your DNS records
> Step 4 is meant to be honest. In a migration it means that removing the old controller clears the address, and external-dns may then delete the record. Move DNS first, or switch the behaviour off before you uninstall.

An empty address does not prove that routing is broken. Traefik writes no status unless you configure `ingressEndpoint` or `reportNodeInternalIPs`. The F5 controller writes none unless `-report-ingress-status` is set.

## How an ingress controller works

### The control loop

All controllers follow the pattern from [[01 - Controllers, Informers and the Reconciliation Loop]], with one difference. A typical controller reconciles one object at a time. A proxy has *one* configuration made from *all* objects, so an ingress controller usually rebuilds a complete model on each change.

```mermaid
sequenceDiagram
  participant A as API server
  participant K as Controller
  participant P as Proxy process
  A-->>K: "watch event: Ingress, Service, EndpointSlice, Secret, IngressClass"
  K->>K: "wait for the rate limiter, merge further events"
  K->>K: "build a model from the local cache"
  K->>K: "compare with the running model"
  alt "only endpoints or certificates changed"
    K->>P: "send new data to the running proxy"
  else "hosts, paths or options changed"
    K->>K: "render and test the configuration file"
    K->>P: "reload"
  end
  K->>A: "write events and status"
```

Here are the steps in ingress-nginx v1.15.1, which is a good model because every stage is visible (`internal/ingress/controller/controller.go`, `nginx.go`):

1. **Watch.** Informers keep local copies of Ingresses, IngressClasses, Services, EndpointSlices, Secrets and ConfigMaps.
2. **Queue.** Every relevant event puts a task into one queue. `syncIngress` first waits for a rate limiter, `--sync-rate-limit`, by default 0.3 per second. So there is at most one pass every 3.3 seconds, and a burst of a hundred changes costs one or two passes.
3. **Build.** It sorts the Ingresses by creation time, oldest first, and merges them into servers (one for each host), locations (one or two for each path) and upstreams (one for each Service port).
4. **Compare.** If the model equals the running one, nothing happens.
5. **Reload if needed.** If more than endpoints and certificates changed, it renders `nginx.conf` from a template, runs nginx's configuration test on it, writes the file and signals nginx to reload. If the test fails, the old configuration stays active.
6. **Update dynamic data.** Endpoints and certificates are sent by a local HTTP request to Lua code inside nginx.

### Why the pods and not the Service address

The controller reads the Service only to find its EndpointSlices, and most controllers then connect to pod addresses directly. The cluster IP and kube-proxy are not involved. This allows retries on another pod, cookie-based affinity and per-request balancing, none of which a connection-level Service can offer. It has consequences:

- `sessionAffinity` and `internalTrafficPolicy` on the backend Service have no effect, unless the controller implements them itself.
- NetworkPolicy must allow traffic *from the controller's pods* to the backend pods ([[10 - Network Policies]]).
- The backend sees the proxy's address as the source. The client address is in `X-Forwarded-For` or a similar header, and it is only correct if the proxy itself saw it. That depends on `externalTrafficPolicy`, or on the PROXY protocol, in front of the proxy ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]).
- The controller needs its own way to use the endpoint conditions. ingress-nginx skips every endpoint that is not `ready`. Traefik also keeps endpoints that are terminating but still serving. It gives them no new clients, only those that a sticky session binds to them.

There are exceptions: Traefik's `nativelb` option uses the cluster IP, and cloud load balancers may use node ports.

### Reload or live update

A **reload** starts new worker processes with the new configuration, and the old workers stop accepting connections and finish what they have. No request has to be lost. But a reload has costs:

- Old workers stay as long as they have connections. ingress-nginx ends them after `worker-shutdown-timeout`, 240 seconds by default. A WebSocket or a long stream is cut at that point.
- During that time, both generations use memory. Frequent reloads and long connections add up.
- Balancing state and keep-alive connections to the backends start from zero.

This is why controllers try not to reload when only pods change. How far they get depends on the proxy:

| Data plane | Endpoint change | Route change |
|---|---|---|
| nginx with Lua (ingress-nginx) | Live | Reload |
| nginx open source (F5 controller) | Reload, batched | Reload |
| NGINX Plus (F5 controller) | Live, through its API | Reload |
| HAProxy | Live through the runtime socket, reload as fallback | Host and path are in map files, often live. Other changes reload |
| Envoy (Contour, Cilium) | Live, through its xDS configuration protocol | Live |
| Traefik | Live, inside its own process | Live |
| Cloud load balancer (AWS, GCE) | Cloud API call | Cloud API call |

Envoy was designed for configuration from a management server over a stream, so its controllers have no reload at all. Contour uses this to separate the two roles completely: Contour pods talk to the API server, and Envoy pods carry the traffic. A failure or upgrade of the controller then does not touch connections.

### Several replicas

Every replica of a software controller builds the full configuration independently and serves traffic. Only the status writer needs an election. For a short time after a change, replicas can disagree, so a client can see the old and the new route in turn. If the API server is down, all replicas continue with their last configuration. A replica that *restarts* during such an outage has nothing to serve.

## Several Ingresses for one host

Splitting the paths of one host over several Ingress objects, even over several namespaces, is common. The API says nothing about it: no merge rule, no conflict rule, no owner of a host. The documentation of ingress2gateway says plainly that "the Ingress v1 spec does not itself have a conflict resolution guide".

| Controller | Same host in several Ingresses | Same host and path |
|---|---|---|
| ingress-nginx | Merged, across namespaces | The oldest wins. The admission webhook refuses the newer one |
| NGINX Ingress Controller (F5) | The oldest gets the host. An Ingress that loses all its hosts gets a `Rejected` event with "All hosts are taken by other resources". Splitting needs an explicit "mergeable" annotation | The oldest wins among merged ones |
| AWS | One load balancer for each Ingress, unless `group.name` joins them | First in `group.order`, then by namespace and name |
| Cilium | Separate load balancers in `dedicated` mode (default), merged in `shared` mode | Not checked for this file |

Two consequences follow.

**Annotations with host-wide effect leak.** In ingress-nginx, `use-regex` or `rewrite-target` on one Ingress turns *all* paths of that host, in all Ingresses, into case-insensitive regular expressions. The Kubernetes blog describes this and other surprises in "Before You Migrate" (2026-02-27).

**A host can be hijacked.** Whoever may create an Ingress in any namespace can add a path, or a whole host, that belongs to another team. The built-in roles `edit` and `admin` include write access to Ingresses. The advisory for CVE-2026-116472 mentions in passing that users "can already redirect traffic from other Ingresses" of the same ingress-nginx instance. The AWS documentation has a similar warning for shared groups. The defence is an admission policy, shown under "Good practice".

## What the API cannot express

| Need | In the Ingress API |
|---|---|
| Match on header, method or query parameter | No |
| Split traffic by weight, for a canary release | No |
| Rewrite the path, redirect, change headers | No |
| Timeouts, retries, body size, rate limits | No |
| Authentication | No |
| TLS options, TLS to the backend, passthrough | No |
| Ports other than 80 and 443, or TCP and UDP | No |
| A backend in another namespace | No |
| Separate rights for the entry point and for the routes | No. Host, certificate and routes are one object |
| Report "accepted" or "rejected, because" | No. `status` has only addresses |

### The annotation problem

Controllers filled the gaps with **annotations**, free-form key and value strings in `metadata`. This was reasonable at first, because it needed no change to Kubernetes. In the long run it caused several problems:

- **No portability.** `nginx.ingress.kubernetes.io/rewrite-target`, `nginx.org/rewrite-target` and `haproxy.org/path-rewrite` are different things. When you change the controller, unknown annotations are ignored without any message.
- **No validation.** The API server treats values as text. A typing error in the key gives no error at all.
- **No fine granularity.** An annotation applies to the whole Ingress, and sometimes to the whole host. Different settings for two paths need two objects.
- **No separation of rights.** RBAC (role-based access control) can allow or deny writing an Ingress. It cannot allow "paths, but no authentication settings".
- **An unsafe path into the proxy.** Text written by a user ends up in the configuration of a privileged process. That is the next section.

Some projects answered with their own custom resources, such as Contour's HTTPProxy, Traefik's IngressRoute and F5's VirtualServer. They have schemas and a useful status, but each works with one product only. The Gateway API is the common answer.

## Configuration injection: a class of vulnerability

### The mechanism

Three ordinary design choices combine badly:

1. **Text generation.** The controller builds a configuration file by inserting strings from Ingress objects into a template. If a value can contain the characters that end a directive in that language, the rest of the value becomes *configuration*, not data. It is the same type of error as SQL injection.
2. **A powerful configuration language.** An nginx configuration can read files, load modules and run Lua code.
3. **A privileged process.** The controller must read TLS Secrets. In the usual cluster-wide installation, it may read *all* Secrets of the cluster. Controller and proxy share one container and one service account token.

So a person who may only create an Ingress in one namespace could gain the rights of the controller, and with them every Secret. This is a **confused deputy**: a privileged program is tricked into using its rights for someone else ([[01 - The Kubernetes Threat Model and Attack Paths]]).

### The published history

All entries concern ingress-nginx, are a selection, and are in the official Kubernetes CVE feed (a CVE is an entry in the public list of known vulnerabilities). They are grouped by the input that was not contained.

| Input | Advisories | What changed |
|---|---|---|
| Snippet annotations, which insert raw configuration by design | CVE-2021-25742, CVE-2023-5043 | `allow-snippet-annotations`, now `false` by default |
| The `path` field | CVE-2021-25745, CVE-2021-25748, CVE-2022-4886, CVE-2026-24512 | Path filters, `strict-validate-path-type` |
| Values of ordinary annotations | CVE-2021-25746, CVE-2023-5044, CVE-2024-7646, CVE-2025-24514, CVE-2025-1097, CVE-2025-1098, CVE-2025-15566, CVE-2026-1580, CVE-2026-3288, CVE-2026-4342 | Annotation validation, on by default since v1.12.0 |
| The admission webhook, reachable without credentials | CVE-2025-1974 (CVSS 9.8) | The configuration test in the webhook was removed |

Two lessons are more general than the product.

**Filters come late.** The list spans more than four years, from October 2021 to March 2026. Each fix closed one input, and the next advisory found another. CVE-2024-7646 was a bypass of the validation itself. The retirement announcement calls the flexibility "insurmountable technical debt". The safe design is structural: build a typed configuration and never join text, or give the text generator so few rights that an injection gains nothing.

**A safety feature can be the way in.** ingress-nginx has a validating admission webhook that checks each new Ingress. To check it, the webhook rendered the full configuration and ran `nginx -t` on it, in the controller's own container. A webhook is an HTTPS server on the pod network, and by default the API server does not authenticate itself to webhooks. So any pod could send an Ingress to it directly, without any API rights. The test then processed the injected configuration. In v1.12.1 and v1.11.5 the test was removed. In v1.15.1 the call is still commented out in the source, with the note "Deactivated to mitigate CVE-2025-1974". The side effect is that a syntax error in a snippet is no longer caught at admission. It shows up as a failed reload.

### Defence, for any ingress controller

| Layer | Measure |
|---|---|
| Who may write | Treat the right to create Ingresses as privileged in clusters where the controller reads all Secrets. The built-in `edit` role has it |
| What may be written | An admission policy: allowed hosts, an allow-list of annotations, no `ImplementationSpecific` paths unless needed |
| What the controller accepts | Snippets off, validation on, cross-namespace references off |
| What the controller can reach | Watch only some namespaces, with namespaced Roles, where the product supports it. A separate controller for each trust zone |
| Who can reach the controller | NetworkPolicy: only the API server reaches the webhook port, only the monitoring system reaches the metrics port |
| How it runs | No privileged settings, read-only root filesystem where possible ([[06 - Pod Security - Security Contexts and Pod Security Standards]]) |
| Whether it is maintained | A release with security support. This is the layer that retirement removes |

The rights differ between products. The AWS controller's chart grants no cluster-wide access to Secrets by default, because its certificates are in AWS. The deployment manifests or RBAC examples of Traefik, HAProxy and the F5 controller do include cluster-wide read access to Secrets. A different proxy reduces the risk of *injection*. It does not remove the *value* of the controller as a target.

> [!info] Authenticating the API server to webhooks
> v1.38 contains an alpha feature, `APIServerWebhookAuthenticationToken` (since v1.37, off by default), aimed at the unauthenticated webhook problem. According to the documentation page "Dynamic Admission Control", it covers issuing tokens that are bound to a webhook configuration. The API server does not yet attach them to its calls by itself. Until then, a client certificate for the webhook or a NetworkPolicy is the answer ([[05 - Admission Control, Webhooks and CEL Policies]]).

## The retirement of ingress-nginx

ingress-nginx is the controller in the repository `kubernetes/ingress-nginx`. It began as an example implementation of the API and became the most widely used one.

| Date | Event | Source |
|---|---|---|
| 2025-11-11 | SIG Network and the Security Response Committee announce the retirement: best-effort maintenance until March 2026, then no releases, no bug fixes, no security fixes | Kubernetes blog |
| 2026-01-29 | The Steering and Security Response Committees repeat the warning. They cite Datadog research that about 50% of cloud native environments rely on it | Kubernetes blog |
| 2026-03-19 | Last releases: v1.15.1, v1.14.5 and v1.13.9 | Repository |
| 2026-03-24 | Retired | v1.36 release announcement |
| 2026-11-05 | CVE-2026-116472 is published. The advisory says that Kubernetes "will not be issuing a fix" | CVE feed |

**Why.** The announcement names two reasons. For years only one or two people maintained the project, in their free time. And its flexibility, such as snippets, had turned into security problems that could not be repaired. A planned successor, InGate, never matured and was retired too.

**What it does not mean.** The Ingress API is not removed. Existing installations keep running, and the images and charts remain available. That is exactly the danger: nothing breaks, so nothing reminds you. The January statement says that you "may not know you are affected until you are compromised".

**What it does mean.**

- At least one vulnerability has already been published after the end. CVE-2026-116472 is rated low (2.7): a missing check on the `mirror-target` annotation lets someone who can create an Ingress disrupt the proxy. The advisory gives mitigations by configuration (`annotations-risk-level` at `Medium` or `Low`, or an admission policy). The next one may be severe and may have no mitigation.
- The last release was tested with Kubernetes v1.31 to v1.35, not with v1.38. It also contains a fixed version of nginx and its libraries, which age in the same way.
- Some vendors maintain forks. The advisory mentions that SUSE fixed the issue in its own. If you rely on a fork, get the support period in writing.

> [!warning] Two different products with almost the same name
> **ingress-nginx** (`kubernetes/ingress-nginx`, annotations `nginx.ingress.kubernetes.io/`, controller value `k8s.io/ingress-nginx`) is retired. **NGINX Ingress Controller** (`nginx/kubernetes-ingress`, by F5, annotations `nginx.org/`, controller value `nginx.org/ingress-controller`) is a separate, active product. Both often use the class name `nginx`. They are not compatible.

To find out whether you run it, the project recommends:

```bash
kubectl get pods --all-namespaces --selector app.kubernetes.io/name=ingress-nginx
```

The label can be missing in unusual installations, so also look at the classes. This shows the controller value of each:

```bash
kubectl get ingressclass
```

## The main controllers compared

The documentation lists about thirty third-party controllers. The Kubernetes project itself supports and maintains two: AWS and GCE. This selection covers the main architectures.

| Controller (version read) | Data plane | Beyond Ingress | Gateway API |
|---|---|---|---|
| ingress-nginx v1.15.1 | nginx with Lua, in the controller's container | Annotations, ConfigMap | No. **Retired** |
| NGINX Ingress Controller v5.8.2 (F5) | nginx or NGINX Plus, in the controller's pod | VirtualServer and other custom resources, `nginx.org/` annotations. Snippets off by default | Not in its feature list |
| Traefik v3.8.3 | Its own proxy, in the same process | IngressRoute, Middleware, `traefik.ingress.kubernetes.io/` annotations | Yes, v1.7.0 standard channel |
| HAProxy Kubernetes Ingress Controller v3.4.4 (HAProxy Technologies) | HAProxy, in the controller's pod | Custom resources, `haproxy.org/` annotations | Not described in its documentation at this tag |
| Contour v1.34.0 | Envoy, in separate pods | HTTPProxy | Yes |
| Cilium v1.20.6 | Envoy on each node, traffic redirected by eBPF | CiliumEnvoyConfig, few annotations | Yes, v1.6.1 |
| AWS Load Balancer Controller v3.8.0 | AWS Application Load Balancer, outside the cluster | IngressClassParams, `alb.ingress.kubernetes.io/` annotations | Yes |
| GCE ingress controller v1.44.3 | Google Cloud load balancer, outside the cluster | Google-specific custom resources and annotations | Not evaluated here |

### Two families

**In-cluster proxies** run as pods behind one Service of type `LoadBalancer`. All Ingresses share the address. They work the same way in every environment. You scale, patch and monitor them yourself, and they are a shared failure domain.

**Cloud controllers** run no proxy. They translate each Ingress into cloud resources. In the AWS case these are a load balancer, listeners, rules and target groups. The provider runs the data plane. Changes take longer, quotas apply, and features are those of the cloud product. By default, the AWS controller creates one load balancer for each Ingress, which is good isolation but costs money. `instance` targets, its default, need Services of type `NodePort`. `ip` targets go directly to pods.

The AWS controller writes listener rules in a fixed sequence, and the load balancer uses the first rule that matches. The sequence is: Ingresses in group order, then rules in the order of the manifest, then exact paths, prefixes by length, and `ImplementationSpecific` paths. So a wildcard host that stands *before* a precise host in the same Ingress gets the traffic of both. Here the order in your YAML does matter. (Derived from `pkg/ingress/model_build_listener_rules.go`.)

### How to choose

My summary, as a **rule of thumb**. Test it with your own list of annotations.

1. For a new platform, choose a **Gateway API** implementation first, and ask whether it also serves Ingress for old applications. The documentation recommends the Gateway API over Ingress.
2. If you leave ingress-nginx and have hundreds of Ingresses, look at compatibility layers as a *bridge*. Traefik has a separate provider that reads many `nginx.ingress.kubernetes.io/` annotations. It lists unsupported ones and differences, so read that list against yours.
3. On one cloud, with simple routes and a small team, the cloud controller removes a component that you would have to patch.
4. If Cilium is already the network plugin, its ingress support saves a component. It needs the kube-proxy replacement and ties your entry point to the network plugin.
5. Whatever you choose, ask who maintains it, how many people, and how security fixes are announced. That was the real failure of ingress-nginx, not its performance.

## Moving to the Gateway API, in outline

The target API is explained in [[09 - The Gateway API]]. This section gives only the shape of the work.

| Ingress | Gateway API |
|---|---|
| IngressClass | GatewayClass |
| The controller's shared entry point, `tls` | Gateway with listeners, usually owned by the platform team |
| `rules`, `paths` | HTTPRoute, owned by the application team |
| `Exact`, `Prefix` | `Exact`, `PathPrefix` |
| Annotations | Fields and filters in the route, or policy objects |
| `status` with an address | Conditions that say whether each object was accepted, and why not |

The important gain is not the syntax. One object that mixed three responsibilities is split into objects with separate RBAC.

**Tool.** ingress2gateway, a SIG Network project, reads Ingresses and prints Gateway API objects, with warnings about everything it could not translate. Version 1.0 was announced on 2026-03-20 with support for more than 30 ingress-nginx annotations. The announcement calls it an assistant and "not a one-shot replacement". It can read manifests from files:

```bash
ingress2gateway print --providers=ingress-nginx --input-file=shop-ingress.yaml
```

**Sequence.** Both APIs can run side by side, because the new controller gets its own address.

1. **Inventory.** List every Ingress, class and annotation, and the controller's ConfigMap with its global settings.
2. **Decide on behaviour.** Go through the hidden defaults of the old controller: regular expressions that ignore case, redirects for a missing trailing slash, URL normalization, body size limits, timeouts. For each one, keep it or drop it on purpose.
3. **Translate and read.** Treat each warning as an open question.
4. **Test at the new address**, with the real host name (`curl --resolve`), and compare the answers of both.
5. **Shift traffic gradually**, with weighted DNS or an external load balancer. Lower the DNS record lifetime beforehand.
6. **Remove the old controller** last, including its webhook configuration. Mind the `status` warning above.

Moving from one Ingress controller to another follows the same six steps. Only step 3 changes. The January statement warns that "none of the available alternatives are direct drop-in replacements".

## Worked examples

### Example 1: from kubectl apply to the first request

> [!info] Illustrative
> Built from the source of v1.38.0 and ingress-nginx v1.15.1, with the manifest from the beginning of this file and invented addresses. Nothing here was run on a cluster.

The controller claims the class `public`. Its pod has the address `10.244.2.20`, and the Service in front of it has the external address `203.0.113.10`.

| Step | Who | What happens |
|---|---|---|
| 1 | kubectl | POST to `/apis/networking.k8s.io/v1/namespaces/shop/ingresses` |
| 2 | API server, mutating admission | `DefaultIngressClass` sees that a class is set and does nothing |
| 3 | API server, validation | Checks host, path types and backends. Does not look for the Services or the Secret |
| 4 | API server, validating admission | Calls the controller's webhook, if installed. It checks annotations and whether another Ingress has the same host and path |
| 5 | API server | Sets `generation: 1`, clears `status`, stores the object |
| 6 | Controller, every replica | Receives the watch event, finds the class in its cache, writes the event `Sync` with "Scheduled for sync" |
| 7 | Controller | Waits for the rate limiter, builds the model. There is a new server `shop.example.com` |
| 8 | Controller | More than endpoints changed: render, test, write, reload. Event `RELOAD` on the controller's pod |
| 9 | Controller | Sends the endpoints of `web` and `api` and the certificate to the Lua part |
| 10 | Leader replica | Within 60 seconds, writes `203.0.113.10` to `status.loadBalancer.ingress[0].ip` |

Now a client asks for `https://shop.example.com/api/orders`:

1. DNS returns `203.0.113.10`. The client opens a TCP connection there. The load balancer and kube-proxy deliver it to `10.244.2.20:443` ([[05 - kube-proxy and the Service Data Plane]]).
2. The TLS handshake carries the SNI name `shop.example.com`. The proxy presents the certificate from `shop-tls`.
3. The proxy decrypts the request, reads `Host: shop.example.com` and the path, and selects the location for `/api`.
4. It chooses one ready pod of `api` and opens, or reuses, a connection to the pod's address and container port. The Service address is not used.
5. The pod sees `10.244.2.20` as the source, and the client in `X-Forwarded-For`, if the address survived step 1.

`kubectl get ingress` would then print this (derived from `pkg/printers/internalversion/printers.go`):

```text
NAME   CLASS    HOSTS              ADDRESS        PORTS     AGE
shop   public   shop.example.com   203.0.113.10   80, 443   2m
```

The column `PORTS` is not measured. It is `80, 443` if `spec.tls` has an entry, and `80` otherwise.

### Example 2: one Ingress, two results

> [!info] Illustrative
> Derived from the path conversion code of each controller at the versions given above.

These paths belong to one host. The Services are `web`, `api` and `status`.

```yaml
paths:
  - path: /
    pathType: Prefix
    backend: {service: {name: web, port: {number: 80}}}
  - path: /api
    pathType: Prefix
    backend: {service: {name: api, port: {number: 80}}}
  - path: /api/ping
    pathType: Exact
    backend: {service: {name: status, port: {number: 80}}}
```

ingress-nginx writes these nginx locations. A prefix becomes two entries, so that `/apiary` cannot match:

```text
location = "/api/ping"  -> status
location "/api/"        -> api
location = "/api"       -> api
location "/"            -> web
```

Traefik, with default settings, writes these rules. The host part is equal in all of them and is left out:

| Rule | Length without host | Order |
|---|---|---|
| `PathPrefix("/api")` | 18 | 1 |
| `Path("/api/ping")` | 17 | 2 |
| `PathPrefix("/")` | 15 | 3 |

| Request | Specification | ingress-nginx | Traefik defaults |
|---|---|---|---|
| `/api/orders` | `api` | `api` | `api` |
| `/api/ping` | `status` | `status` | `api` |
| `/apiary` | `web` | `web` | `api` |

The object was accepted, and most requests work. This is what the documentation means when it says that controllers "operate slightly differently". Test the edges of your paths, not only the middle.

### Example 3: how long a deleted pod can still get requests

> [!info] Illustrative
> Arithmetic from the timers in ingress-nginx v1.15.1. It assumes that watch events arrive at once and that no reload is running.

1. t = 0: the pod is marked for deletion. The kubelet starts to stop it, and the EndpointSlice controller sets `ready: false`. These happen in parallel ([[02 - Pod Lifecycle, Probes and Termination]]).
2. The controller receives the change. If it has just finished a pass, the rate limiter lets the next one start after 1 / 0.3 = 3.33 seconds.
3. The new list is posted to nginx and stored in shared memory. Each worker reads it with a timer of 1 second.
4. Worst case: 3.33 + 1 = about 4.3 seconds, plus the time to build the model and the API delays.

If the application exits at once on SIGTERM, requests in this window fail or must be retried. A `preStop` sleep of 5 to 10 seconds covers it here. With HAProxy, whose controller synchronizes every 5 seconds by default, allow more. This is separate from the drain of the cloud load balancer in front.

### Example 4: what frequent reloads cost

> [!info] Illustrative
> Arithmetic from the defaults of ingress-nginx.

Old workers live for up to 240 seconds if a long connection holds them. If a deployment pipeline changes some Ingress every 20 seconds, then up to 240 / 20 = 12 old generations of workers exist next to the current one. The upper bound from the rate limiter is 240 × 0.3 = 72. If every generation needs 200 MiB, 12 of them need about 2,400 MiB (2.3 GiB), and the container may be killed for memory. The remedies are fewer route changes, a shorter `worker-shutdown-timeout`, or a proxy without reloads.

## Good practice

**Documented:**

- Use the Gateway API for new work, or at least plan for it. (Ingress page)
- Define a default IngressClass, and only one. (Ingress page)
- Repeat every host from `rules` in `tls[].hosts`. (Ingress page)
- Migrate away from ingress-nginx. (Kubernetes blog)
- Restrict who can write EndpointSlices, because a slice can point an ingress controller at pods in other namespaces. (CVE-2021-25740, [[04 - Services and EndpointSlices]])

**Rule of thumb** (each bullet gives its reason):

- **Set `ingressClassName` in every manifest**, even with a default class. It makes a second controller harmless. Test: remove the default annotation in a test cluster and create all manifests again.
- **Use only `Exact` and `Prefix`.** Each `ImplementationSpecific` path is a migration task and an unchecked string.
- **Count your annotations.** They are the real size of a migration. Keep the list short, and write down why each one exists.
- **Give each host one owner.** Put all paths of a host into one Ingress if possible.
- **Run two or more replicas on different nodes and zones**, with a PodDisruptionBudget and memory limits that leave room for a reload ([[10 - Disruptions, Eviction and Graceful Shutdown]]).
- **Separate public and internal traffic** into two controllers with two classes and two addresses, not two sets of rules in one proxy.

### A policy for shared clusters

This ValidatingAdmissionPolicy (stable, evaluated inside the API server) enforces what the Ingress API cannot. A namespace may use only host names under its own name. Catch-all rules, snippets and implementation-specific paths are refused.

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: ingress-guardrails
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: ["networking.k8s.io"]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["ingresses"]
  validations:
    - expression: "!has(object.spec.defaultBackend)"
      message: "defaultBackend is not allowed"
    - expression: >-
        !has(object.spec.rules) || object.spec.rules.all(r,
        has(r.host) && r.host.endsWith('.' + namespaceObject.metadata.name + '.example.com'))
      message: "every host must end in .<namespace>.example.com"
    - expression: >-
        !has(object.spec.tls) || object.spec.tls.all(t,
        has(t.hosts) && t.hosts.all(h, h.endsWith('.' + namespaceObject.metadata.name + '.example.com')))
      message: "every TLS host must end in .<namespace>.example.com"
    - expression: >-
        !has(object.spec.rules) || object.spec.rules.all(r, !has(r.http) ||
        r.http.paths.all(p, p.pathType != 'ImplementationSpecific'))
      message: "use pathType Exact or Prefix"
    - expression: >-
        !has(object.metadata.annotations) ||
        object.metadata.annotations.all(k, !k.endsWith('-snippet'))
      message: "snippet annotations are not allowed"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: ingress-guardrails
spec:
  policyName: ingress-guardrails
  validationActions: ["Deny"]
```

The expressions were checked by reading only and were never evaluated, so test the policy before you rely on it. The policy does not touch objects that already exist until someone updates them. Start with `validationActions: ["Warn", "Audit"]` to see what would be refused. For annotations, an allow-list is stronger than this one suffix check. With this policy, the host in the examples of this file would have to be, for example, `www.shop.example.com`. In a real policy, protect the names of namespaces too, because the rule trusts them. More on policies is in [[05 - Admission Control, Webhooks and CEL Policies]].

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Ingress has no address and no events | No controller claims it: wrong or missing class, or no controller installed | Compare `ingressClassName`, the IngressClass and the controller's configured value |
| No address, but requests work | The controller is not configured to write status | Configure it, for example Traefik's `ingressEndpoint` |
| 404 from the proxy | Host or path does not match, the Ingress belongs to another controller, or the controller dropped the route | Test with the exact `Host` header. Read the controller's log |
| 404 while the backend has no ready pods | Traefik skips a route whose Service has no endpoints, so a less specific route or its 404 answers | Repair readiness, or set `allowEmptyServices` to get a 503 |
| 502 or 503 | No ready endpoints, wrong port or protocol, or a NetworkPolicy blocks the controller's pods | Check EndpointSlices, then connect from a pod in the controller's namespace |
| Browser shows a self-signed certificate | Secret missing, in the wrong namespace, not covering the host, or host not in `tls[].hosts` | Read the controller's log. Check the names in the certificate |
| Endless redirects | TLS ends at an outer load balancer, and the proxy sees HTTP and redirects to HTTPS | Forward and trust `X-Forwarded-Proto`, or turn off the redirect |
| Only new Ingresses go to the wrong controller | A second IngressClass was marked as default | Keep one default. Correct `ingressClassName` on the objects created since |
| Another path of the same host changed its behaviour | A host-wide annotation on a different Ingress | Move it to a separate host, or remove it |
| New rules have no effect, old ones work | The generated configuration is invalid, so every reload fails | Find `RELOAD` warning events and the error in the log. Fix or delete the bad object |
| WebSockets drop some minutes after each deployment | Reload, then the worker shutdown timeout | Clients reconnect. Fewer reloads, or a proxy with live updates |
| Creating any Ingress fails with a webhook error | The controller was removed, but its ValidatingWebhookConfiguration remains. The ingress-nginx chart sets `failurePolicy: Fail` | Delete the leftover webhook configuration |
| Backend sees only cluster addresses | The proxy is the client, or the source was replaced before the proxy | Read `X-Forwarded-For`. Fix `externalTrafficPolicy` or the PROXY protocol |

## Debugging

Work from the object to the packet. Each step excludes one party.

**1. Is the object what you think it is?**

```bash
kubectl -n shop describe ingress shop
```

`describe` looks up each backend. It prints the ready endpoints in brackets. The brackets are empty if no endpoint is ready, hold `<none>` if there is no EndpointSlice at all, and hold `<error: services "api" not found>` if the Service is missing. This one command finds most mistakes. It is done by kubectl, not by the controller, so it does not show whether the controller accepted the Ingress. A port that the Service does not have is not reported as an error, so compare the port yourself.

**2. Does a controller claim it?**

```bash
kubectl get ingressclass
kubectl -n shop get ingress shop -o jsonpath='{.spec.ingressClassName}'
```

The built-in `view`, `edit` and `admin` roles do not include IngressClasses, which are cluster-scoped. An application team may need the platform team for the first command.

**3. What does the controller say?** Read its log for the Ingress name, and look at the events of the Ingress *and* of the controller's pods.

**4. Does the proxy answer without DNS and external load balancer?** This sends the right SNI name and `Host` header to an address that you choose:

```bash
curl -v --resolve shop.example.com:443:203.0.113.10 https://shop.example.com/api/orders
```

A plain `curl -H "Host: ..."` against an IP address is not enough for HTTPS. The SNI name would be missing, and you would test the default certificate.

**5. Which side produced the error?** The `Server` header and the style of the error page often tell. Then compare with a request straight to the Service with `kubectl port-forward`. If that works, the problem is between proxy and pod: a NetworkPolicy, the port or the protocol.

**6. What configuration is really active?** The proxy's own view ends most discussions: the generated `nginx.conf`, Envoy's admin interface, or Traefik's dashboard and API. Do not expose these interfaces, because they reveal internal details.

A longer method for the whole path is in [[05 - Troubleshooting Cluster Networking]].

### Where the docs and the code differ

| Topic | Docs say | v1.38.0 does | What it means for you |
|---|---|---|---|
| Several default IngressClasses | Creation of Ingresses without a class is prevented (Ingress; Admission Control in Kubernetes) | Uses the newest default class and only writes a log line at level 4 (`plugin/pkg/admission/network/defaultingressclass/admission.go`) | No error warns you. A new default class silently takes over new Ingresses |
| Missing address in `kubectl get ingress` | "you often see the address listed as `<pending>`" (Ingress) | The column is empty (`pkg/printers/internalversion/printers.go`). `<pending>` belongs to Services | Scripts that look for `<pending>` on an Ingress never match |
| Output of `kubectl describe ingress` | Examples show `Default backend: default-http-backend:80` and no class (Ingress) | Prints `Ingress Class:`, and `<default>` when no default backend is set (`staging/src/k8s.io/kubectl/pkg/describe/describe.go`) | The examples come from an older kubectl |
| API server credentials for webhooks | The v1.38 release announcement says that the API server can present tokens to webhooks by itself. The page Dynamic Admission Control says that this part is not included | The feature gate is used only where tokens are issued (`pkg/registry/core/serviceaccount/storage/token.go`, `pkg/serviceaccount/claims.go`) | Do not rely on it to protect a webhook |
| Certificate change in ingress-nginx v1.15.1 | "A Secret is updated" is in the list of changes that need a reload (project page How it works) | Certificates are left out of the comparison and updated live (`pkg/util/ingress/ingress.go`) | Renewing a certificate does not by itself cut long connections |

## Checklist

- [ ] No cluster runs ingress-nginx without a dated migration plan or a supported fork.
- [ ] Every Ingress sets `ingressClassName`, and exactly one IngressClass is the default.
- [ ] Paths use `Exact` or `Prefix`, and edge cases such as `/api` versus `/apiary` are tested.
- [ ] Every host in `rules` is also in `tls[].hosts`, and the certificate names it as a Subject Alternative Name.
- [ ] An admission policy limits hosts, annotations and path types in shared clusters.
- [ ] Snippet annotations are off, and the controller's webhook and metrics ports are not open to all pods.
- [ ] You know which Secrets the controller can read.
- [ ] The controller runs with several replicas in different zones, and has room in memory for reloads.
- [ ] Backends have a `preStop` delay that covers the controller's update time.
- [ ] There is an inventory of all annotations, with a reason for each.
- [ ] New designs start with the Gateway API.

## Try it yourself

You need a throwaway cluster that you can afford to break, with any maintained ingress controller.

1. **Find the edges.** Create the three paths from the second worked example with three backends that answer with their own name. Request `/api`, `/api/`, `/apiary`, `/API`, `/api/ping`, `/api/ping/` and `//api`. Observe which answers follow the specification.
2. **Break the references.** Create an Ingress whose Service, port, Secret and class do not exist, one mistake at a time. Observe where each mistake becomes visible: at `kubectl apply`, in an event, in the log, or only at the client.
3. **Two defaults.** Mark two IngressClasses as default, and create an Ingress without a class. Observe which class is filled in, and compare it with the documentation.
4. **Watch an update travel.** Send a constant stream of requests while you restart the Deployment behind an Ingress, first without and then with a `preStop` sleep. Observe the number of failed requests.

## Sources

Kubernetes documentation (kubernetes.io, state of 2026-12-27):

- Ingress, `/docs/concepts/services-networking/ingress/`
- Ingress Controllers, `/docs/concepts/services-networking/ingress-controllers/`
- Gateway API, `/docs/concepts/services-networking/gateway/`
- Admission Control in Kubernetes, `/docs/reference/access-authn-authz/admission-controllers/`
- Dynamic Admission Control, `/docs/reference/access-authn-authz/extensible-admission-controllers/`
- Well-Known Labels, Annotations and Taints, `/docs/reference/labels-annotations-taints/`
- Deprecated API Migration Guide, `/docs/reference/using-api/deprecation-guide/`
- Official CVE Feed, `/docs/reference/issues-security/official-cve-feed/`, read 2026-12-28: the entries for the CVE numbers named above

Kubernetes blog:

- Improvements to the Ingress API in Kubernetes 1.18 (2020-04-02)
- Increasing the security bar in Ingress-NGINX v1.2.0 (2022-04-28)
- Ingress-nginx CVE-2025-1974: What You Need to Know (2025-03-24)
- Ingress NGINX Retirement: What You Need to Know (2025-11-11)
- Ingress NGINX: Statement from the Kubernetes Steering and Security Response Committees (2026-01-29)
- Before You Migrate: Five Surprising Ingress-NGINX Behaviors You Need to Know (2026-02-27)
- Announcing Ingress2Gateway 1.0: Your Path to Gateway API (2026-03-20)
- The release announcements of Kubernetes v1.36 and v1.38

Kubernetes Enhancement Proposals, the GitHub repository `kubernetes/enhancements`, `keps/sig-network/`:

- KEP-1453 Graduate Ingress API to GA
- KEP-2365 IngressClass Namespaced Params

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/api/networking/v1/types.go`
- `pkg/apis/networking/validation/validation.go`, `pkg/apis/networking/v1/defaults.go`
- `pkg/registry/networking/ingress/strategy.go`, `pkg/registry/networking/ingressclass/strategy.go`
- `plugin/pkg/admission/network/defaultingressclass/admission.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`
- `pkg/printers/internalversion/printers.go`, `staging/src/k8s.io/kubectl/pkg/describe/describe.go`
- `test/e2e/network/ingress.go`, `test/e2e/network/ingressclass.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Controllers and tools (GitHub repositories):

- `kubernetes/ingress-nginx` at tag controller-v1.15.1: `docs/how-it-works.md`, `docs/user-guide/`, `internal/ingress/controller/`, `internal/ingress/status/status.go`, `pkg/util/ingress/ingress.go`, `rootfs/etc/nginx/lua/balancer.lua`, `charts/ingress-nginx/`; and `README.md` on the main branch
- `traefik/traefik` at tag v3.8.3: `docs/content/reference/`, `docs/content/migrate/nginx-to-traefik.md`, `pkg/provider/kubernetes/ingress/`, `pkg/muxer/http/mux.go`
- `haproxytech/kubernetes-ingress` at tag v3.4.4: `documentation/`, `pkg/route/route.go`
- `nginx/kubernetes-ingress` at tag v5.8.2: `README.md`, `cmd/nginx-ingress/flags.go`, `internal/configs/`, `internal/k8s/configuration.go`
- `projectcontour/contour` at tag v1.34.0: `site/content/docs/main/config/ingress.md`, `site/content/docs/main/architecture.md`, `internal/dag/ingress_processor.go`
- `cilium/cilium` at tag v1.20.6: `Documentation/network/servicemesh/`, `install/kubernetes/cilium/values.yaml`
- `kubernetes-sigs/aws-load-balancer-controller` at tag v3.8.0: `docs/`, `pkg/ingress/model_build_listener_rules.go`, `helm/aws-load-balancer-controller/`
- `kubernetes/ingress-gce` at tag v1.44.3: `README.md`, `docs/faq/README.md`
- `kubernetes-sigs/ingress2gateway` at tag v1.2.0: `README.md`

Other: RFC 9525, Service Identity in TLS.

## Self-check questions

1. You apply an Ingress to a cluster without any ingress controller. What does `kubectl apply` say, and what happens to requests?
2. An Ingress has `Prefix /shop`. Which of `/shop`, `/shop/`, `/shopping` and `/Shop` match according to the specification?
3. Why did KEP-1453 introduce `pathType` instead of defining one regular expression syntax for all controllers?
4. A colleague installs a second controller, and its chart marks its IngressClass as default. Which Ingresses are affected in v1.38.0, and which are not?
5. Why can the right to create an Ingress in one namespace be equal to the right to read all Secrets of the cluster? Name the three conditions.
6. In CVE-2025-1974 the attacker needed no Kubernetes credentials at all. Which design made this possible?
7. Why does ingress-nginx treat a changed list of pods differently from a changed path?
8. Your ingress-nginx still works perfectly nine months after its retirement. What is the argument for migrating anyway?

> [!success]- Answers
> 1. It reports success, because the object is valid and is stored. Nothing configures a proxy, so no request is routed. The address stays empty.
> 2. `/shop` and `/shop/`. `/shopping` is a different path element, and `/Shop` differs in case.
> 3. The proxies used different regular expression dialects, some had none, and most controllers already did prefix matching. `Exact` and `Prefix` can be implemented everywhere, and `ImplementationSpecific` keeps old behaviour under an honest name.
> 4. Only Ingresses that are created from then on without `ingressClassName` and without the old annotation. They get the newest default class. Existing objects do not change, because the plugin acts only on create. The documentation expects a rejection instead.
> 5. The controller joins user text into a configuration file, the configuration language can read files or run code, and the controller's service account can read all Secrets. If one of the three is removed, the attack fails.
> 6. The admission webhook was an HTTPS server that any pod could reach, and it did not verify that the caller was the API server. It then ran a configuration test on the content, with the controller's rights.
> 7. A path is part of `nginx.conf`, which needs a reload with new worker processes. A list of pods can be sent to Lua code in the running workers. Pods change often, and a reload for each change would keep old workers, reset balancing state and end long connections.
> 8. It gets no security fixes, and it is a process that is exposed to the internet and can usually read all Secrets. New vulnerabilities are published after the end: CVE-2026-116472 already has no fix from the project. That it works is no signal about its safety.

**Next:** [[09 - The Gateway API]]
