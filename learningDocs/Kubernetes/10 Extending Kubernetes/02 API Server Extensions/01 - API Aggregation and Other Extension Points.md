#kubernetes #extending

# API Aggregation and Other Extension Points

> [!abstract] What you will learn
> - Every place where you can plug your own code into Kubernetes, who calls it, and what breaks when it fails.
> - How the aggregation layer forwards one API group to your own server, step by step, with every header and certificate.
> - The full chain of trust between the client, the API server and an extension API server.
> - What the `Available` condition of an APIService really tests, and what it can hide.
> - What a dead APIService breaks in the rest of the cluster, and what it does not.
> - How to choose between a CustomResourceDefinition and an aggregated API.
> - Why scheduler plugins are preferred to extenders, and what running your own scheduler commits you to.
> - A decision guide: from a need to the extension point that fits it.

## Summary

Kubernetes is meant to be extended without changing its source code. There are many places to do so, and they look very different. But each of them answers the same four questions: *what* does it extend, *what is the contract*, *who calls it and when*, and *what happens if it fails*. This file is the map. It gives those four answers for every extension point and links the file that explains the mechanism.

One extension point has no other home in this series, so it is covered in depth here: the **aggregation layer**. It is the part of the API server that forwards a whole API group version to another server. That other server is called an **extension API server**, and the API it serves is an **aggregated API**. metrics-server is the best-known example.

Six facts carry the first half of this file:

1. **An `APIService` object claims a URL path.** With `spec.service` set, everything under `/apis/<group>/<version>` goes to that Service. Without it, the group version is served locally. Every built-in group version and every CustomResourceDefinition (CRD) version has a local APIService.
2. **The front does authentication and authorization, then vouches for the user.** It removes the user's own credential, writes the user's name and groups into HTTP headers, and proves its own identity with a client certificate.
3. **The extension server must check again.** It verifies that certificate, reads the headers, and asks the main API server whether the user may do this.
4. **Admission for these objects is the extension server's job.** The admission plugins of the main API server do not see the request.
5. **The data is yours.** Storage, backup, encryption and upgrades of an aggregated API are not covered by the cluster's etcd.
6. **One dead aggregated API blocks the deletion of every namespace.**

This file describes Kubernetes v1.38.0. For a new API type, start with a CRD ([[01 - Custom Resources and CRDs]]). Choose aggregation only if a CRD cannot do the job.

## The map

The page "Extending Kubernetes" separates *configuration* (flags, files, built-in policy objects) from *extensions* (programs that you run in addition). This file is about extensions. The page also names two ways in which Kubernetes calls you:

- **Webhook**: Kubernetes sends an HTTP request to your service and waits for the answer.
- **Binary plugin**: Kubernetes starts your program.

Two more exist in practice. Many node components talk **gRPC** (a remote procedure call protocol) over a Unix socket, a file through which two local programs talk. And some extensions are **Go code compiled in**: you build your own version of the component. Finally there is the most common form of all, in which Kubernetes does not call you: a **controller**, an ordinary client of the API.

```mermaid
flowchart TB
  subgraph CL["Client machine"]
    KP["kubectl plugins"]
    EP["exec credential plugins"]
  end
  subgraph CP["Control plane"]
    API["kube-apiserver"]
    SCH["kube-scheduler"]
    CCM["cloud-controller-manager"]
  end
  subgraph ND["Node"]
    KL["kubelet"]
    RT["container runtime"]
  end
  EP --> API
  API -- "HTTPS" --> WH["webhooks: authentication, authorization, admission, conversion"]
  API -- "HTTPS proxy" --> EXT["extension API servers"]
  API -- "gRPC" --> KMS["KMS plugin, token signer"]
  SCH -- "compiled in" --> SP["scheduler plugins"]
  SCH -- "HTTP" --> SE["scheduler extenders"]
  CCM -- "compiled in" --> CPI["cloud provider code"]
  KL -- "exec" --> CPP["credential provider plugins"]
  KL -- "gRPC" --> DP["device plugins, DRA drivers, CSI node plugins"]
  KL -- "gRPC (CRI)" --> RT
  RT -- "exec" --> CNI["CNI plugins"]
  CTL["your controllers, CSI sidecars"] -- "watch and write" --> API
```

The table is my summary. The third column is the reason why the failure modes differ so much.

| Extension point | Contract | Called by | If it fails |
|---|---|---|---|
| CRD | Declarative schema, no code | Nobody | Nothing extra can fail |
| Controller | Client of the API | Nobody; it watches | Objects are stored, but nothing happens |
| Aggregated API | HTTPS server that follows the API conventions | API server, per request | 503 for this group version. All namespace deletions hang |
| Admission webhook | HTTPS, `AdmissionReview` | API server, per matching write | `failurePolicy`: refuse or ignore |
| CEL admission policy | Expression in an API object | API server, in process | `failurePolicy` |
| Conversion webhook | HTTPS, `ConversionReview` | API server, per read or write in another version | The request fails |
| Authentication webhook | HTTPS, `TokenReview` | API server, per unknown token | 401 for these tokens |
| Authorization webhook | HTTPS, `SubjectAccessReview` | API server, per request | `failurePolicy`: no opinion or deny |
| Scheduler plugin | Go interface, compiled in | Scheduler, per pod and node | The pod is not scheduled, or the scheduler crashes |
| Scheduler extender | HTTP, JSON | Scheduler, per pod | The attempt fails, unless `ignorable` |
| Second scheduler | Client of the API | Nobody; it watches | Its own pods stay `Pending` |
| Cloud provider | Go interface, compiled in | cloud-controller-manager | New nodes stay tainted; new load balancers stay pending |
| CRI runtime | gRPC on a Unix socket | kubelet | The node becomes not ready |
| CNI plugin | Program: environment and JSON | Container runtime | New pods stay in `ContainerCreating` |
| CSI driver | gRPC on a Unix socket | Sidecars and kubelet | Volumes are not provisioned, attached or mounted |
| Device plugin | gRPC on a Unix socket | kubelet | The resource drops to 0 for new pods |
| DRA driver | gRPC, plus API objects | kubelet and scheduler | Pods with claims do not start |
| Credential provider | Program: JSON in and out | kubelet, per image pull | The pull continues without this credential |
| Exec credential plugin | Program: `ExecCredential` | Client library | The client cannot log in |
| kubectl plugin | Program on `PATH` | kubectl | Only this command fails |

## The aggregation layer

### The problem it solves

The original design proposal ("Aggregated API Servers", in the archive of design proposals) wanted to split the single API server. Anyone should be able to write an API server, and a cluster administrator should be able to add it to a running cluster, without a change to the Kubernetes repository. New APIs should feel like built-in ones: one address, one login, one `kubectl`.

The proposal also set two rules that still hold:

- **A group version belongs to exactly one server.** `v1` and `v2` of a group can come from different servers. Two resources of the same group version cannot. This keeps the routing simple: the first path segments decide.
- **The core API server must not depend on an aggregated server to start.** Otherwise a cluster could not boot, because the aggregated server is itself a pod.

Today the aggregator runs inside the `kube-apiserver` process, as the first of three servers in a row ([[01 - The API Server Request Path]]). **Documented:** until you register something, it does nothing.

CRDs came to the same need from the other side. They cover the common case, a new type stored like the built-in ones, without any server to run. Aggregation remains for what CRDs cannot do.

### The APIService object

`APIService` is cluster-scoped and belongs to `apiregistration.k8s.io/v1`. This one registers the group version `reports.example.com/v1alpha1`:

```yaml
apiVersion: apiregistration.k8s.io/v1
kind: APIService
metadata:
  name: v1alpha1.reports.example.com
spec:
  group: reports.example.com
  version: v1alpha1
  service:
    namespace: reports-system
    name: reports-api
    port: 443
  caBundle: Q0EtQlVORExF # placeholder: base64 of the PEM bundle
  groupPriorityMinimum: 1000
  versionPriority: 15
```

| Field | Meaning | Rules in v1.38.0 (`validation.go`, `defaults.go`, `types.go`) |
|---|---|---|
| `metadata.name` | Identity | Must be `<version>.<group>` |
| `spec.group`, `spec.version` | The path to claim | Only version `v1` may have an empty group (the core API) |
| `spec.service` | Where to send requests | Missing: local. Namespace and name are required, `port` defaults to 443 |
| `spec.caBundle` | CA certificates that may have signed the extension server's certificate | Missing: the system roots of the API server machine. Not allowed for a local APIService |
| `spec.insecureSkipTLSVerify` | Do not check the certificate | Strongly discouraged by the API reference. Cannot be combined with `caBundle` |
| `spec.groupPriorityMinimum` | Place of the group in discovery | 1 to 20000, higher first |
| `spec.versionPriority` | Place of the version within its group | 1 to 1000, higher first |

CA stands for certificate authority, the key that signs certificates. TLS (Transport Layer Security) is the encryption and identity layer under HTTPS. Only HTTPS is supported. The Service can be of type `ClusterIP`, `NodePort`, `LoadBalancer` or, unless endpoint routing is on, `ExternalName` (derived from `staging/src/k8s.io/apiserver/pkg/util/proxy/proxy.go`).

### Local APIServices

`kubectl get apiservices` prints far more than you registered. The column `SERVICE` tells the kinds apart (the format is derived from `ConvertToTable` in the registry code; the rows are illustrative):

```text
NAME                          SERVICE                      AVAILABLE                      AGE
v1.apps                       Local                        True                           40d
v1.data.example.com           Local                        True                           12d
v1beta1.metrics.k8s.io        kube-system/metrics-server   True                           40d
v1alpha1.reports.example.com  reports-system/reports-api   False (FailedDiscoveryCheck)   3h
```

| Source | Created by | Label `kube-aggregator.kubernetes.io/automanaged` | Priorities |
|---|---|---|---|
| Built-in group version | The API server, at start-up | `onstart` | A fixed table: core 18000, `apps` 17800, and so on |
| Version of a CRD that is served | A controller in the API server, continuously | `true` | 1000 and 100 |
| Aggregated API | You | None | You choose |

Why does the API server register itself with itself? With an object for every group version, routing, priority and discovery follow one rule, wherever the group is served.

The controller behind the first two rows compares the desired APIServices with the stored ones. It only touches APIServices that carry the label (derived from `checkAPIService` in `autoregister_controller.go`). Two consequences:

- If you delete the APIService of a CRD, it comes back. Do not edit managed ones.
- If an APIService without the label already exists for a group version, a CRD of the same group version does not replace it. Requests go to the Service, and the CRD's objects cannot be reached. Never let a CRD and an aggregated API share a group version.

> [!warning] Who may write APIServices decides who answers API requests
> The server behind an APIService receives the full requests for its group version, including bodies, together with the name and groups of the user. **Rule of thumb:** treat `create`, `update` and `patch` on `apiservices` like cluster administration, and review these objects like webhook configurations. Test it with `kubectl auth can-i create apiservices --as=<user>`.

### Priorities

Two numbers decide the order in which groups and versions are listed. Clients use the order when a request is ambiguous.

- **Groups** are sorted by the highest `groupPriorityMinimum` of any of their versions. The word "minimum" says this: another version of the group can lift the whole group. If two are equal, the name decides.
- **Versions** within a group are sorted by `versionPriority`. If two are equal, the usual rule applies: stable before beta before alpha, then the higher number. The first one is the *preferred version*.

This is not cosmetic. metrics-server serves a resource named `pods` in the group `metrics.k8s.io`, and its APIService asks for priority 100. The core group has 18000. So `kubectl get pods` means Pods. The API reference recommends values around 18000 for `*.k8s.io` groups and in the 2000s for platforms. **Rule of thumb:** for your own API, stay at or below 1000, the value of CRDs, and avoid resource names that exist in the core group. Test it with `kubectl get <plural>` and look which group answers.

## One request, step by step

Jane runs `kubectl get --raw /apis/metrics.k8s.io/v1beta1/namespaces/shop/pods`. She authenticates with a client certificate with the subject `CN=jane, O=shop-dev`.

```mermaid
sequenceDiagram
  participant J as "kubectl (jane)"
  participant A as "kube-apiserver"
  participant E as "extension API server"
  J->>A: "GET /apis/metrics.k8s.io/v1beta1/namespaces/shop/pods"
  A->>A: "1. authenticate, 2. authorize, audit"
  A->>A: "3. APIService: remote and Available?"
  A->>E: "4. same GET, front-proxy certificate, X-Remote-* headers"
  E->>E: "5. verify certificate, read headers"
  E->>A: "6. POST SubjectAccessReview (own token)"
  A-->>E: "allowed: true"
  E->>E: "7. serve from its own storage"
  E-->>A: "200, PodMetricsList"
  A-->>J: "200, PodMetricsList"
```

**1. Authentication at the front.** The API server treats this like any request ([[02 - Authentication]]). It gets the user `jane` with the groups `shop-dev` and `system:authenticated`. Then it deletes the `Authorization` header, if there was one, and every `X-Remote-*` header that the client sent (derived from `withAuthentication`). So a client cannot smuggle an identity through, and the extension server never sees the user's token.

**2. Authorization at the front.** May `jane` do `list` on `pods` in the group `metrics.k8s.io`, namespace `shop`? If not, she gets 403 here, and the extension server never hears of it. Impersonation, audit, and priority and fairness also happen here. If Jane had impersonated someone, the rest of the path would see only the impersonated user.

**3. Routing.** The path matches the proxy handler of `v1beta1.metrics.k8s.io`. If its condition `Available` is not `True`, the answer is 503 with the text `service unavailable`, without any attempt to connect.

**4. The proxied request.** The API server finds the target and sends the request there, with the same path, query and body.

| What is sent | Value | Purpose |
|---|---|---|
| Address | Cluster IP and port of the Service, or one ready endpoint with `--enable-aggregator-routing=true` | |
| TLS server name | `metrics-server.kube-system.svc` | The certificate of the extension server is checked against it |
| TLS client certificate | `--proxy-client-cert-file`, in kubeadm `CN=front-proxy-client` | "I am the front proxy" |
| `X-Remote-User` | `jane` | Name |
| `X-Remote-Group` | `shop-dev`, and once more with `system:authenticated` | One header per group |
| `X-Remote-Uid` | Absent here. Set if the user has a UID | Gate `RemoteRequestHeaderUID` (beta, on since v1.33) |
| `X-Remote-Extra-<key>` | `X-Remote-Extra-authentication.kubernetes.io%2Fcredential-id: X509SHA256=...` | Extra user fields. Characters that are not allowed in a header name are percent-encoded; letter case does not matter |
| `Audit-ID` | The ID of this request | Joins the audit logs of both servers |

There is no `Authorization` header. The user's identity travels as plain text, and all its credibility comes from the certificate beside it.

**5. Authentication at the extension server.** It checks that the client certificate was signed by the front-proxy CA, and that its common name is on the allowed list. Only then does it believe the headers. Where it knows the CA and the list from is explained in the next section.

**6. Authorization at the extension server.** It sends a `SubjectAccessReview`, an API object that asks "may this user do this?", to the main API server. It uses its *own* ServiceAccount token for this call. The question contains the user, groups, UID and extra fields from the headers, and the verb, group, resource and namespace.

**7. Execution.** For a write, the extension server first runs its own admission. Then it reads or changes its own storage and answers. The response goes back through the proxy.

**Limits on the way.** A discovery request (`/apis/<group>/<version>`) gets a deadline of 5 seconds in the proxy. The page "Kubernetes API Aggregation Layer" states the same number as a requirement. Upgraded connections such as WebSocket pass through too, which is why an aggregated API can offer something like `exec`. A redirect from the extension server is refused by default (`--aggregator-reject-forwarding-redirect`, default true).

### Why authorize twice?

It looks redundant. The front has just asked the same authorizer the same question. But the extension server listens on a Service address, so any pod may be able to reach it without the front. The source code of the delegating options carries an explicit warning: never assume that every incoming request has already been authorized. The aggregator does it today, but that is not guaranteed for the future.

The cost is small. The answer is cached for 10 seconds, both for "yes" and for "no". The effect is that a withdrawn permission can live 10 seconds longer.

## The chain of trust

Four different proofs are involved in this one request. If you know them, most failures explain themselves.

| Connection | The client proves itself with | The server checks it against | The server proves itself with | The client checks it against |
|---|---|---|---|---|
| User to API server | User certificate, token and so on | `--client-ca-file`, token authenticators | API server certificate | CA in the kubeconfig |
| API server to extension server | Front-proxy client certificate | Front-proxy CA and allowed names from the ConfigMap | Its serving certificate for `<service>.<namespace>.svc` | `spec.caBundle` of the APIService |
| Extension server to API server | ServiceAccount token | Service account key | API server certificate | CA in the pod's ServiceAccount volume |

### How the extension server learns whom to trust

It would be tedious to configure the front-proxy CA by hand in every extension server. So the API server publishes it. A controller inside `kube-apiserver` maintains the ConfigMap `extension-apiserver-authentication` in `kube-system`:

| Key | From the flag |
|---|---|
| `client-ca-file` | `--client-ca-file` |
| `requestheader-client-ca-file` | `--requestheader-client-ca-file` |
| `requestheader-allowed-names` | `--requestheader-allowed-names` |
| `requestheader-username-headers` | `--requestheader-username-headers` |
| `requestheader-group-headers` | `--requestheader-group-headers` |
| `requestheader-extra-headers-prefix` | `--requestheader-extra-headers-prefix` |
| `requestheader-uid-headers` | `--requestheader-uid-headers`, only if it is set |

The content is public information: certificates, not keys. The controller checks once per minute, and several API servers share the object. Each one merges its values with what is there, which is what makes a CA rotation across several API servers possible. After you retire a CA, check the ConfigMap's content yourself as the last step of the rotation ([[03 - Cluster PKI and Certificates]]).

The extension server watches the ConfigMap, so it follows changes without a restart.

### The delegating options

Nobody writes this logic by hand. The library `k8s.io/apiserver` contains it as `DelegatingAuthenticationOptions` and `DelegatingAuthorizationOptions`, and metrics-server and the sample API server use them. kube-scheduler and kube-controller-manager protect their own endpoints in the same way.

Authentication tries these in order (derived from `delegating.go`):

1. **Request headers** with a verified front-proxy certificate. The normal case.
2. **Client certificate** signed by the cluster's client CA. This serves callers who connect directly.
3. **Bearer token**, checked with a `TokenReview` at the main API server. The answer is cached for 10 seconds.
4. **Anonymous**, if no credential was presented. On by default.

Authorization, in order: members of `system:masters` are allowed at once. The paths `/healthz`, `/readyz` and `/livez` are allowed for everyone. Everything else becomes a SubjectAccessReview with a time limit of 10 seconds.

The ServiceAccount of the extension server needs two bindings for this. **Documented:**

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: reports-api-auth-delegator
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: system:auth-delegator
subjects:
  - kind: ServiceAccount
    name: reports-api
    namespace: reports-system
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: reports-api-auth-reader
  namespace: kube-system
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: extension-apiserver-authentication-reader
subjects:
  - kind: ServiceAccount
    name: reports-api
    namespace: reports-system
```

The first one allows `create` on `tokenreviews` and `subjectaccessreviews`. The second one allows reading exactly one ConfigMap, which is why it must be in `kube-system`. If it is missing, a server with the default options does not start: `unable to load configmap based request-header-client-ca-file: ...`. The option `--authentication-tolerate-lookup-failure` turns the error into a warning, with the effect that all requests may be treated as anonymous.

### The flags of the main API server

| Flag | kubeadm sets | Meaning |
|---|---|---|
| `--requestheader-client-ca-file` | `front-proxy-ca.crt` | CA of the front proxy |
| `--requestheader-allowed-names` | `front-proxy-client` | Accepted common names. Empty: any certificate of that CA |
| `--requestheader-username-headers` | `X-Remote-User` | Published to extension servers, and used by the API server for proxies in front of itself |
| `--requestheader-group-headers` | `X-Remote-Group` | The same |
| `--requestheader-extra-headers-prefix` | `X-Remote-Extra-` | The same |
| `--requestheader-uid-headers` | Not set | The same for UIDs |
| `--proxy-client-cert-file`, `--proxy-client-key-file` | `front-proxy-client.crt`, `.key` | The certificate that the API server presents. The files are reloaded when they change |
| `--enable-aggregator-routing` | Not set (default false) | Connect to an endpoint instead of the cluster IP |

**Documented:** if kube-proxy does not run on the machine of the API server, `--enable-aggregator-routing=true` is required, because nothing there translates the cluster IP.

> [!warning] Keep the header names standard
> The page "Configure the Aggregation Layer" says that these flags tell the API server which headers to use. In v1.38.0 the aggregator always *sends* the standard names. If you set the flags without them, extension servers look for the wrong headers. The API server warns at start: `API aggregation will not work`.

> [!danger] The front-proxy CA must sign nothing else
> Whoever holds a certificate that passes this check may claim to be any user, including a member of `system:masters`. **Documented:** do not reuse a CA from another context. If the front-proxy CA is the same as the client CA, two bad things meet. With a list of allowed names, ordinary client certificates match the wrong CA first, and users and kubelets can no longer log in. With an empty list, each of them is accepted as a front proxy. Use a separate CA *and* a list of names.

## Availability

### What is tested

For each APIService with a Service, the API server runs a check and writes the result to `status.conditions` with the type `Available` (derived from `remote_available_controller.go`):

| Check, in order | Status and reason if it fails |
|---|---|
| Does the Service exist? | `False`, `ServiceNotFound` |
| Can it be read? | `Unknown`, `ServiceAccessError` |
| Type `ClusterIP` only: does it have the port? | `False`, `ServicePortError` |
| Type `ClusterIP` only: can the EndpointSlices be read? | `Unknown`, `EndpointsAccessError` |
| Type `ClusterIP` only: are there EndpointSlices? | `False`, `EndpointsNotFound` |
| Type `ClusterIP` only: is an endpoint ready for this port? | `False`, `MissingEndpoints` |
| Does `GET /apis/<group>/<version>` answer with a 2xx status? | `False`, `FailedDiscoveryCheck` |
| Everything passed | `True`, `Passed` |

A local APIService is always `True` with the reason `Local`.

The last check is a real request through the same path as user traffic: same resolver, same client certificate, same CA check. It is sent as the user `system:kube-aggregator` in the group `system:masters`, so it does not depend on RBAC. Each request has 5 seconds. **Five are sent in parallel, and one success is enough.**

### When it is tested

- When the APIService, its Service or one of its EndpointSlices changes.
- Every 30 seconds in any case, because a broken network path creates no event.
- After a failure, again after 5 ms, 10 ms, 20 ms and so on, up to 30 seconds.

### What this means

**A green condition does not mean that every request works.** The check is generous on purpose. Otherwise one lost packet would switch off an API. The price is that one broken replica out of three stays invisible. The worked examples show the numbers.

**A red condition switches the API off completely.** While `Available` is not `True`, the proxy does not even try. This protects clients from waiting for a dead server. But it also means that an extension server that is merely too slow to answer discovery within 5 seconds is cut off from all traffic.

**Several API servers share one condition.** The check runs in every `kube-apiserver` process, without leader election, and all of them write the same status field (derived from `apiserver.go`; the controller is started by a post-start hook). If only one control plane machine cannot reach the pod network, the condition can flip back and forth. Each API server acts on the shared condition, so the healthy ones refuse requests as well. An APIService that alternates between `True` and `False` is a reason to test from *each* control plane machine.

## Discovery and OpenAPI

A client must learn that your API exists. **Discovery** is the list of groups, versions and resources ([[04 - The Kubernetes API - Objects, Groups and Versions]]). **OpenAPI** is the schema of the objects. The aggregator merges both.

**Aggregated discovery** (stable since v1.30, KEP-3352) returns everything in two documents, `/api` and `/apis`, if the client asks for the type `APIGroupDiscoveryList` in the `Accept` header. Before, each client had to send one request per group version. The name is unfortunate: "aggregated" here means "in one document", and it covers built-in types too.

To build the document, each API server fetches the discovery of every extension server and keeps it in memory (derived from `handler_discovery.go`):

1. It sends `GET /apis` with the new type and the last `ETag`, a short fingerprint of the content. An unchanged document costs only a 304 answer.
2. If the extension server does not know the new type, it falls back to the old document, `/apis/<group>/<version>`.
3. It stores the result under the Service, so several group versions of one server need one request.
4. It repeats this every minute. After an error it retries with growing pauses of 0.5 seconds up to one minute.

So a new resource in your server appears in the cluster's discovery after up to about a minute.

Each version in the document has a field `freshness`. If the fetch fails, it is `Stale`, and in v1.38.0 the list of resources is then empty. client-go turns this into an error for that group: `unable to retrieve the complete list of server APIs: metrics.k8s.io/v1beta1: stale GroupVersion discovery: metrics.k8s.io/v1beta1`. All other groups are still returned. What a program should do with such a partial result is in [[02 - Programming Against the API - client-go and Friends]].

The older `/apis` document without resources lists a group even if its server is down. Clients that use it notice the failure only when they ask for the group version, and get the 503.

**OpenAPI.** For version 3, the aggregator fetches the index `/openapi/v3` of each extension server once per minute, and forwards the request for a single group version. For version 2, it downloads the whole document and merges it. If a server offers only version 2, it is converted, which loses details. These requests come from the user `system:aggregator`. If this part fails, the API still works, but `kubectl explain` and client-side validation do not know your types.

## What a dead APIService breaks

An extension server is one more thing that can be down. The effect goes beyond its own API, because some controllers want a *complete* list of all types.

| Part of the cluster | Effect | Why |
|---|---|---|
| Requests to this group version | 503 | The proxy refuses |
| All other APIs | None | Routing is per group version |
| **Deleting any namespace** | **Hangs** with the condition `NamespaceDeletionDiscoveryFailure` | The namespace controller cannot prove that the namespace is empty. It deletes what it can and keeps the namespace |
| Garbage collector | Continues for all other groups. An object whose *owner* is in the dead group is not deleted | An owner that cannot be checked counts as unknown |
| ResourceQuota controller | Continues with the groups it can see | |
| `kubectl` | Prints an error about the group, and otherwise works | Partial discovery |
| HPA | Without `metrics.k8s.io` no scaling on CPU or memory | It reads the resource metrics API |

It is a common mistake to blame a dead aggregated API for a garbage collector that does nothing at all. In v1.38 it does not stop the collector as a whole. The details are in [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]] and [[06 - Troubleshooting Clusters and Nodes]].

The classic way to get there: someone uninstalls an add-on by deleting its namespace. The Deployment is gone, but the APIService is cluster-scoped and stays behind. From then on no namespace can be deleted, not even the add-on's own.

## Running an extension API server

### What to build on

**Documented** starting points are the sample API server, which lives in the Kubernetes repository (`staging/src/k8s.io/sample-apiserver`), and the project `apiserver-builder`. The second one deserves a look before you use it: its last commit is from April 2022, and its own README recommends CRDs with kubebuilder unless you absolutely need aggregation. For metrics adapters there is a special library, `kubernetes-sigs/custom-metrics-apiserver` (latest tag v1.37.0).

With `k8s.io/apiserver` you get the same filter chain, the same storage layer and the same handlers as the real API server. You supply the types, the validation and, if you like, other storage. In exchange you take on its release cycle: security fixes in the library reach you only when you rebuild.

### What must exist in the cluster

The page "Set up an Extension API Server" lists the steps. Grouped by purpose:

| Object | Purpose |
|---|---|
| Namespace, Deployment, Service, ServiceAccount | Run the server |
| Secret with certificate and key | Serve HTTPS as `<service>.<namespace>.svc` |
| The two bindings from above | Delegate authentication and authorization |
| ClusterRole for your own resources | Give *users* access. The default roles know nothing about your group |
| ClusterRole for the server | Read what its own plugins need: namespaces, webhook configurations, policies, flow schemas |
| APIService | Register the path. Create it last, or it is red from the start |

### Admission is not inherited

In the main API server, admission is called by the request handlers, and the proxy sits in front of them. So for an aggregated API, none of the admission plugins of `kube-apiserver` run: no webhooks, no policies, no ResourceQuota ([[01 - The API Server Request Path]]).

A server built with the recommended options of the library brings a small chain of its own: `NamespaceLifecycle`, both webhook plugins and the CEL policy plugins. (CEL is the Common Expression Language, a small language for checks.) It reads the *same* configuration objects from the main API server, so your cluster-wide rules can apply. But this is the choice of each server. metrics-server, for example, has no admission, because it has no writes. **Rule of thumb:** before you rely on a policy for an aggregated API, test that it refuses something.

### Storage is not inherited either

An extension server can use its own etcd, a database, or compute answers on request. It could also use the cluster's etcd, and then the usual warning about its size applies (documented). In every case ask three questions, because the answers of the main API server do not count:

- **Backup.** A snapshot of the cluster's etcd does not contain data stored elsewhere ([[07 - Backup, Restore and Disaster Recovery]]).
- **Encryption at rest.** `--encryption-provider-config` of `kube-apiserver` has no effect on it ([[08 - Secrets Management and Encryption at Rest]]).
- **Consistency.** Clients expect `resourceVersion`, watches and conflicts to work as usual. A custom storage must provide them, or not offer the verbs. metrics-server does not offer a watch.

## CRD or aggregated API

The page "Custom Resources" compares both in detail. This is my condensed decision table. "Yes" means the feature is available.

| Question | CRD | Aggregated API |
|---|---|---|
| Programming needed for the API itself | None | A server in Go, in practice |
| **Storage** | The cluster's etcd | Your choice, for example memory or a time-series database |
| **Validation** | OpenAPI schema, CEL rules, webhooks | Any code |
| Defaulting | Schema, webhooks | Any code |
| Several versions | Yes, conversion by webhook | Yes, conversion in code |
| **Subresources** | `status` and `scale` only | Any, for example `logs` or `exec` |
| **Protocols** | JSON, YAML; no protobuf, no strategic merge patch | Also protobuf, strategic merge patch, WebSocket |
| Object names | Must be a DNS subdomain name | Your rule |
| Objects that are computed when you read them | No | Yes |
| Admission, audit, encryption, backup | As for built-in types | Your work |
| **Operation** | Nothing to run. Fixes come with the Kubernetes upgrade | A highly available service with certificates, storage and its own upgrades |
| Failure | None added by the CRD | 503, blocked namespace deletions |
| **Examples** | cert-manager, Argo CD, Gateway API | metrics-server, adapters for custom and external metrics |

Read it from the bottom. The examples on the right share one property: their objects are not *stored desired state*. A `PodMetrics` object is a measurement, valid for seconds. In etcd, it would cost a write per pod per interval, for data that nobody needs tomorrow. That is the typical good reason for aggregation.

**Rule of thumb:** use a CRD unless you can name the row that rules it out. "We need complex validation" was once such a reason. With CEL rules and admission policies it rarely is one now. Test it: write the schema and the rules first, and see what is left.

## Extending the API server

### CRDs and controllers

- **Extends:** the set of types, and the automation that acts on them.
- **Contract:** a CRD is an API object with a schema. A controller is any program that watches objects and writes objects. There is no callback.
- **Called by:** nobody. The API server stores the objects, and the controller learns of them through its watch.
- **Failure:** if the controller is down, objects are accepted and nothing happens. `status` stops moving. Finalizers that only this controller removes keep objects from being deleted.
- **Read:** [[01 - Custom Resources and CRDs]], [[02 - Programming Against the API - client-go and Friends]], [[04 - Writing Controllers with controller-runtime]], [[08 - Operators - Patterns, Pitfalls and Lifecycle]].

This pair is the most robust extension of all, because Kubernetes never waits for your code. The same idea also works for built-in types. Several of them have a field that hands one object to another controller: `ingressClassName`, `loadBalancerClass` on a Service, `gatewayClassName`, `managedBy` on a Job, `schedulerName` on a Pod. If you want to *replace* a behaviour for some objects, look for such a field first.

### Conversion webhooks

- **Extends:** a CRD with several versions whose schemas differ by more than a version string.
- **Contract:** HTTPS. The API server sends a `ConversionReview` with a list of objects and the wanted version.
- **Called by:** the API server, whenever an object is read or written in a version other than the stored one.
- **Failure:** there is no failure policy. The request fails, reads included, and one bad object fails a whole list.
- **Read:** [[01 - Custom Resources and CRDs]].

### Admission webhooks and CEL policies

- **Extends:** what is accepted, and with which defaults.
- **Contract:** either an HTTPS service that answers an `AdmissionReview`, or a policy object with CEL expressions that runs inside the API server.
- **Called by:** the API server, for writes that match the rules, after authorization and before storage. Never for reads.
- **Failure:** `failurePolicy` decides. `Fail` (the default) turns an outage of your webhook into an outage of all matching writes. `Ignore` lets writes through unchecked.
- **Read:** [[05 - Admission Control, Webhooks and CEL Policies]], and [[10 - Policy Engines - Kyverno and Gatekeeper]] for ready-made engines.

A policy in CEL needs no server, no certificate and no network. **Rule of thumb:** write a webhook only if the decision needs data from outside the request, or a change that a policy cannot express.

### Authentication webhooks

- **Extends:** which bearer tokens are valid, and whom they stand for.
- **Contract:** HTTPS. The API server sends a `TokenReview` with the token. The answer holds name, UID, groups and extra fields.
- **Called by:** the API server, for tokens that no built-in authenticator before it has accepted. Results are cached.
- **Failure:** the token is not accepted, and the request ends with 401. Users with certificates and pods with ServiceAccount tokens do not notice.
- **Read:** [[02 - Authentication]]. For providers that speak OpenID Connect (OIDC), the built-in JWT authenticator needs no webhook at all.

### Authorization webhooks

- **Extends:** who may do what.
- **Contract:** HTTPS. The API server sends a `SubjectAccessReview`. The answer is allowed, denied or no opinion.
- **Called by:** the API server, at the webhook's place in the authorizer chain, for every request that got so far.
- **Failure:** with the flags, always "no opinion". In a configuration file you choose `NoOpinion` or `Deny` for each webhook. `Deny` makes your service part of the availability of the control plane.
- **Read:** [[03 - Authorization and RBAC]].

Both webhooks are configured with files or flags of `kube-apiserver`. On a managed control plane you can use them only if the provider offers it.

### Less common hooks in the API server

| Hook | Contract | Read |
|---|---|---|
| Key management service (KMS) plugin, for encryption at rest | gRPC on a Unix socket: `Status`, `Encrypt`, `Decrypt` | [[08 - Secrets Management and Encryption at Rest]] |
| External signer for ServiceAccount tokens (stable since v1.36) | gRPC on a Unix socket: `Sign`, `FetchKeys`, `Metadata` | [[04 - Service Accounts and Workload Identity]] |
| Audit webhook | HTTPS, batches of audit events | [[03 - Events, Audit Logs and Tracing]] |
| `ImagePolicyWebhook`, an admission plugin that is off by default | HTTPS, `ImageReview` | [[09 - Image and Supply Chain Security]] |
| Signers for CertificateSigningRequests | A controller that signs requests for its `signerName` | [[03 - Cluster PKI and Certificates]] |

## Extending the scheduler

kube-scheduler can be changed at four levels. Take the first one that is enough:

1. **Configuration.** Other weights, other scoring strategies, plugins switched on or off, several profiles in one process.
2. **A custom plugin** compiled into your own build.
3. **An extender**, an HTTP service beside the unchanged scheduler.
4. **A different scheduler** next to the default one.

**Documented:** almost all users never need to modify the scheduler.

### Scheduler plugins

- **Extends:** any step of placing a pod: queueing, filtering, scoring, reserving, waiting, binding.
- **Contract:** Go interfaces of the scheduling framework (`staging/src/k8s.io/kube-scheduler/framework/interface.go`), for example `FilterPlugin` and `ScorePlugin`. The code is **compiled in**. There is no way to load a plugin at run time.
- **Called by:** the scheduler, in its own process, for each pod, and for filter and score plugins also for each candidate node.
- **Failure:** an error ends the attempt, and the pod is tried again later. A crash takes the whole scheduler down. A slow plugin slows all pods.
- **Read:** [[01 - The Scheduler - Queue, Cycle and Framework]] for the extension points, [[02 - Scheduler Plugins One by One]] for the built-in ones.

An out-of-tree plugin, one that does not live in the Kubernetes repository, needs a small `main.go`. It takes the normal scheduler command and registers one more plugin (outline, after `cmd/scheduler/main.go` of `kubernetes-sigs/scheduler-plugins`):

```go
func main() {
	command := app.NewSchedulerCommand(
		app.WithPlugin(rackspread.Name, rackspread.New),
	)
	os.Exit(cli.Run(command))
}
```

`app` is `k8s.io/kubernetes/cmd/kube-scheduler/app`. The plugin's constructor receives its configuration and a handle to the scheduler's snapshot, informers and client. After that the plugin is enabled by name in a profile, like a built-in one.

What you take on:

- **You build kube-scheduler.** Your module depends on `k8s.io/kubernetes` itself, and its `go.mod` needs a `replace` line for the staging modules it uses. The scheduler-plugins repository shows a working set.
- **You rebuild for every Kubernetes version.** The scheduler must not be newer than the API server and at most one minor version older (documented). The repository's minor version names the Kubernetes version it is built with. The newest entry in its compatibility table on 2026-12-28 is v0.36.8, built with Kubernetes v1.36.8. That is two minor versions behind v1.38, so it is outside the supported skew for a v1.38 API server.
- **You own its security fixes.**

The repository offers finished plugins too, such as coscheduling (starting groups of pods together), capacity scheduling and load-aware scoring. You can use its image without writing code, within the same version limits.

### Scheduler extenders

- **Extends:** filtering, scoring, preemption and binding.
- **Contract:** HTTP `POST` with JSON to `<urlPrefix>/<verb>`. The types are in `staging/src/k8s.io/kube-scheduler/extender/v1`.
- **Called by:** the scheduler, *after* its own plugins for the same step.
- **Failure:** see the table. The time limit is `httpTimeout`, 5 seconds by default.
- **Read:** [[01 - The Scheduler - Queue, Cycle and Framework]].

| Field in `extenders[]` | Request, answer | When the call fails |
|---|---|---|
| `filterVerb` | The pod and the nodes that passed all filters; answer: the nodes that remain, and reasons for the others | The attempt fails, unless `ignorable: true` |
| `prioritizeVerb` | The pod and the remaining nodes; answer: 0 to 10 per node, multiplied by `weight` | The scores of this extender are left out |
| `preemptVerb` | The candidate nodes and victims; answer: a possibly smaller or changed set | Preemption ends with an error and removes no pods, unless `ignorable: true` |
| `bindVerb` | Pod name, namespace, UID and node; the extender itself creates the binding | The attempt fails. With `ignorable: true` the scheduler binds the pod itself |

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
extenders:
  - urlPrefix: https://license-extender.scheduling.svc:8443/v1
    filterVerb: filter
    prioritizeVerb: prioritize
    weight: 2
    enableHTTPS: true
    tlsConfig:
      caFile: /etc/kubernetes/license-extender-ca.crt
    httpTimeout: 1s
    nodeCacheCapable: true
    managedResources:
      - name: example.com/license
        ignoredByScheduler: true
```

- `managedResources` limits the calls to pods that ask for one of these resources. Without it, *every* pod goes through the extender.
- `ignoredByScheduler: true` tells the scheduler not to check this resource itself. It suits resources that belong to the cluster and not to a node, such as licences. The page "Resource Management for Pods and Containers" names this as the usual purpose of extenders.
- `nodeCacheCapable: true` sends only node names. Without it, each call carries the complete Node objects.
- Filter calls to several extenders run one after another, and each one sees what the previous one left. Only one extender may have a `bindVerb`.

> [!question] Verify the certificate check of your extender
> Always give a CA in `tlsConfig` together with `enableHTTPS`. Then test it: let the extender present a certificate from another CA, and check that the scheduler refuses the connection.

**Why plugins are preferred.** KEP-624, the design of the scheduling framework, lists the limits of extenders: few points where they can act, the cost of an HTTP call and JSON for each step, no way to learn that a pod was given up after all, and no access to the scheduler's cache. An extender remains useful for one case: you cannot replace the scheduler binary but can change its configuration, and few pods are affected.

### A second scheduler

- **Extends:** everything about placement, for the pods that ask for it.
- **Contract:** it is a client of the API. It watches pods whose `spec.schedulerName` is its own name, and creates bindings.
- **Called by:** nobody.
- **Failure:** its pods stay `Pending`. The other pods are not affected.
- **Read:** [[01 - The Scheduler - Queue, Cycle and Framework]].

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: train-1
  namespace: shop
spec:
  schedulerName: rack-aware
  containers:
    - name: train
      image: registry.example.com/train:2.0.1
```

**Documented**, from "Configure Multiple Schedulers" and "Running multiple schedulers":

- Run it as a Deployment with its own ServiceAccount, bound to the ClusterRoles `system:kube-scheduler` and `system:volume-scheduler`, and to the Role `extension-apiserver-authentication-reader`. The last one is the same binding as for an extension API server, because the scheduler also delegates the protection of its own endpoints.
- With leader election, give the Lease its own name. Otherwise it competes with the default scheduler, and only one of the two works.
- Separate schedulers do not coordinate. Two of them can fill the same node at the same time. Give each one its own set of nodes. Several *profiles* in one scheduler do not have this problem.

This is also the safest way to introduce your own plugin: run your build as a second scheduler for a few pods, and leave the default one untouched.

## Extending the client

### kubectl plugins and Krew

- **Extends:** the commands of `kubectl`, on one person's machine.
- **Contract:** an executable on `PATH` whose name starts with `kubectl-`. `kubectl-foo-bar` becomes `kubectl foo bar`. It gets the remaining arguments and the environment, and must read the kubeconfig itself.
- **Called by:** `kubectl`, if no built-in command has this name. On Linux and macOS, the plugin *replaces* the kubectl process, so its exit code is the one you see.
- **Failure:** only this command.
- **Read:** [[05 - kubectl and kubeconfig]].

Plugins cannot override a built-in command, and cannot add subcommands to one, except under `create` (documented). Since v1.37 a plugin finds the path of the calling binary in the variable `KUBECTL_PATH`, so it can call back the same version.

Krew is the plugin manager of the SIG CLI community (v0.5.0). **Documented:** the plugins in its index are not audited for security. A plugin runs with your credentials.

A plugin is a convenience, never a control. The page "Extending Kubernetes" says so: these extensions affect only one user's local environment and cannot enforce policies for a site.

### Exec credential plugins

- **Extends:** how a client logs in, for `kubectl` and every program that uses client-go.
- **Contract:** the kubeconfig names a command. It receives an `ExecCredential` object in the variable `KUBERNETES_EXEC_INFO` and prints one with a token or a client certificate. Stable since v1.22.
- **Called by:** the client library, before the first request, again when the credential has expired, and after a 401.
- **Failure:** the client gets no credential and reports an error such as `getting credentials: ...`. The cluster is not involved.
- **Read:** [[05 - kubectl and kubeconfig]] and [[02 - Authentication]].

**Documented:** almost every such plugin needs a counterpart on the server that understands the credential, usually a token webhook or an OIDC issuer.

Do not confuse it with the next one. The *exec credential plugin* logs a client in to the API server. The *kubelet credential provider* logs a node in to an image registry. Both are programs that print JSON.

## Extending the node

### Kubelet credential provider plugins

- **Extends:** how the kubelet gets passwords for image registries.
- **Contract:** a program in a fixed directory on each node. JSON on standard input (`CredentialProviderRequest` with the image name) and on standard output (`CredentialProviderResponse`). Stable since v1.26.
- **Called by:** the kubelet, before an image pull, if the image matches `matchImages` and no cached answer exists. Each run has one minute.
- **Failure:** the kubelet logs it and pulls without this credential, so the pod shows an authorization error from the registry. A missing program or an invalid configuration file stops the kubelet at start.
- **Read:** [[09 - Image and Supply Chain Security]], and [[04 - Service Accounts and Workload Identity]] for the variant with ServiceAccount tokens.

### Container runtimes: the CRI

- **Extends:** what runs containers. The CRI is the Container Runtime Interface.
- **Contract:** gRPC on a Unix socket, version `v1`, with the services `RuntimeService` and `ImageService`.
- **Called by:** the kubelet.
- **Failure:** the node becomes not ready. Running containers usually continue.
- **Read:** [[04 - Container Runtimes - CRI, containerd and runc]].

You will rarely write a runtime. A smaller hook is more useful: a **RuntimeClass** selects a different handler of the same runtime for some pods, for example a sandbox with stronger isolation ([[07 - Sandboxing and Runtime Security]]).

### Networks: CNI

- **Extends:** how a pod gets its network interface and address. CNI is the Container Network Interface.
- **Contract:** a program on the node. The operation is in environment variables, the configuration is JSON on standard input, and the result is JSON on standard output. **Documented:** the plugin must support CNI specification v0.4.0 or later, and v1.0.0 is recommended.
- **Called by:** the container runtime, not the kubelet, when a pod sandbox is created or removed.
- **Failure:** new pods stay in `ContainerCreating`. If the runtime finds no valid configuration, the node is not ready.
- **Read:** [[01 - The Network Model and CNI]] and [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

The program does only the attachment. NetworkPolicy, routes between nodes and address pools are the work of the agents that come with it, and these are ordinary controllers and DaemonSets.

### Storage: CSI

- **Extends:** which storage systems can provide volumes. CSI is the Container Storage Interface.
- **Contract:** gRPC on a Unix socket, with a controller part and a node part. Calls must be repeatable without harm.
- **Called by:** helper containers next to the driver (sidecars), which translate API objects into calls, and the kubelet for mounting.
- **Failure:** depends on the part. Without the controller part, new claims stay `Pending` and volumes are not attached. Without the node part, pods on that node cannot mount. Mounted volumes normally keep working.
- **Read:** [[03 - CSI and How Storage Drivers Work]].

### Devices: device plugins and DRA drivers

**Device plugins** (stable since v1.26):

- **Extends:** the countable resources of a node, such as `example.com/gpu`.
- **Contract:** gRPC on Unix sockets in `/var/lib/kubelet/device-plugins/`. The plugin calls `Register`; the kubelet then calls `ListAndWatch` and `Allocate`.
- **Called by:** the kubelet. The scheduler sees only a number.
- **Failure:** the number of usable devices drops to 0, and new pods wait. Running pods keep their devices.

**Dynamic Resource Allocation (DRA) drivers:**

- **Extends:** the same area, but devices are described with attributes and requested with a ResourceClaim.
- **Contract:** the driver publishes ResourceSlice objects, and serves `NodePrepareResources` and `NodeUnprepareResources` over gRPC.
- **Called by:** the kubelet for the preparation. The scheduler chooses the device from the API objects without asking the driver.
- **Failure:** pods with a claim are not started on this node until the driver answers.
- **Read for both:** [[08 - Devices, GPUs and Dynamic Resource Allocation]].

Take a device plugin if a plain count is enough. Take DRA if users must select by attributes, or if devices are shared or partitioned.

## Extending the cloud integration

- **Extends:** what Kubernetes knows about machines, load balancers and routes of a cloud.
- **Contract:** the Go interface `cloudprovider.Interface` in `staging/src/k8s.io/cloud-provider/cloud.go`, **compiled into** your own cloud-controller-manager. Each capability is optional: `InstancesV2`, `LoadBalancer`, `Routes`.
- **Called by:** the common control loops of the cloud-controller-manager, which your binary includes.
- **Failure:** new nodes keep the taint `node.cloudprovider.kubernetes.io/uninitialized` and receive no ordinary pods (documented). New Services of type `LoadBalancer` get no address. What exists keeps running.
- **Read:** [[04 - The Built-in Controllers and the Cloud Controller Manager]].

**Documented:** to build one, take the reference `main.go`, import your package, and let its `init` function call `cloudprovider.RegisterCloudProvider`.

You need this only if you *are* the platform. If all you want is a load balancer on your own hardware, a controller with a `loadBalancerClass` is much less work ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]).

## Which extension point fits?

Two questions narrow the choice before any table. *Does Kubernetes have to wait for your code?* If not, write a controller. *Can the rule be written as data?* If so, use a CRD schema, a CEL policy or a configuration field, and run nothing.

```mermaid
flowchart TB
  Q1{"What do you want to change?"}
  Q1 -- "Add a new type" --> T{"Is it stored desired state?"}
  T -- "yes" --> CRD["CRD and a controller"]
  T -- "no: computed, other storage or protocol" --> AA["Aggregated API"]
  Q1 -- "Refuse or change requests" --> P{"Can CEL express it?"}
  P -- "yes" --> CEL["Admission policy"]
  P -- "no" --> W["Admission webhook or policy engine"]
  Q1 -- "React to objects" --> C["Controller"]
  Q1 -- "Place pods differently" --> S{"Is configuration enough?"}
  S -- "yes" --> PR["Scheduler profile"]
  S -- "no" --> SP["Plugin, tried first as a second scheduler"]
  Q1 -- "Connect hardware, network or storage" --> N["Device plugin or DRA, CNI, CSI"]
```

| Need | Fits | Why | Status |
|---|---|---|---|
| A new kind that users create and a program acts on | CRD and controller | No server to run; storage, watch and RBAC for free | **Documented:** CRDs are easier to use |
| An API over data in another store, or computed at read time | Aggregated API | Only it allows custom storage | **Documented** |
| A subresource like `logs` or `exec` on your own type | Aggregated API | CRDs have only `status` and `scale` | **Documented** |
| An existing REST service with its own paths | None; leave it outside | Kubernetes paths and conventions are fixed | **Documented:** prefer a stand-alone API |
| "Refuse Pods without a team label" | ValidatingAdmissionPolicy | Runs in the API server, no outage of its own | Rule of thumb. Test: write it in CEL first |
| "Refuse unless our inventory system agrees" | Validating webhook | Needs data from outside | Rule of thumb. Test: stop the webhook and see what stops with it |
| Set defaults on built-in types | MutatingAdmissionPolicy, else a webhook | As above | Rule of thumb |
| Group members of a company directory log in | OIDC in the API server; exec plugin on the client | No custom server in the path | Rule of thumb. Test: check that the issuer offers the claims you need |
| Tokens in a private format | Authentication webhook | Nothing else can read them | **Documented** |
| Permissions from a central system | Authorization webhook | RBAC is a list inside the cluster | Rule of thumb. First ask whether a controller could write RBAC objects instead. Test: compare the delay you can accept |
| Pack nodes tighter, or spread more | Scheduler profile | Built-in plugins have the settings | **Documented:** almost nobody needs to modify the scheduler |
| Placement by a rule that no plugin knows | Scheduler plugin | Fast, full access to the state | **Documented** in KEP-624 as the successor of extenders |
| A cluster-wide counted resource, scheduler binary fixed | Extender with `managedResources` | Only affected pods pay for it | **Documented** use |
| Autoscale on a metric from your own system | Metrics adapter (aggregated API), usually KEDA or an existing one | The HPA reads these API groups | Rule of thumb. Only one server can serve `external.metrics.k8s.io` ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]) |
| Short-lived registry passwords on nodes | Kubelet credential provider | No stored Secret | **Documented** |
| New hardware on nodes | Device plugin for a count, DRA for attributes | See above | Rule of thumb |
| A storage or network product | CSI, CNI | The only contracts | **Documented** |
| A shortcut for your own typing | kubectl plugin | No cluster change | **Documented** |
| Enforce something for all users | Never a kubectl plugin | Clients can skip it | **Documented** |

Three more questions are worth asking about any candidate, all rules of thumb:

1. **What is the blast radius?** An admission webhook on Pods can stop the cluster. A controller cannot.
2. **Who upgrades it?** Compiled-in extensions are tied to each Kubernetes minor version. gRPC and API contracts are versioned separately and last longer.
3. **Does my platform allow it?** On a managed control plane you normally cannot change flags or files of the API server and the scheduler. What you install through the API (CRDs, controllers, admission configuration, APIServices, a second scheduler, node agents) usually works. Test on a small cluster of the same type before you design around it.

## Worked examples

> [!info] How these examples were built
> They are illustrative and were not run on a cluster. Behaviour, timers and messages are derived from the v1.38.0 source files named in the text. Names, addresses and hashes are made up.

### Example 1: registering an API, object by object

You apply the APIService `v1alpha1.reports.example.com` from above. The Deployment already runs with two replicas.

1. The API server validates it. The name must be `v1alpha1` + `.` + `reports.example.com`. It stores the object without any condition.
2. In every `kube-apiserver`, the registration controller sees the new object and installs a proxy handler for `/apis/reports.example.com/v1alpha1` and everything below. A handler for the group path `/apis/reports.example.com` follows. Until the condition is `True`, requests get 503 `service unavailable`.
3. The availability controller finds the Service, its port 443 and a ready endpoint. It sends five times `GET /apis/reports.example.com/v1alpha1` as `system:kube-aggregator`.
4. One answer is 200. The controller writes `Available=True`, reason `Passed`, message `all checks passed`.
5. The update of the object reaches the registration controller again. The handler now lets requests through.
6. The discovery controller fetches the resource list. `kubectl api-resources --api-group=reports.example.com` shows the new types.
7. Jane tries `kubectl get reports -n shop` and gets 403. Nobody has given her access: no default role contains your group. A ClusterRole with the label `rbac.authorization.k8s.io/aggregate-to-view: "true"` is the usual solution ([[03 - Authorization and RBAC]]).

### Example 2: one broken replica out of three

Three replicas are ready according to their probes. One of them has lost its storage and answers every API request with 500. The API server uses the cluster IP. Assume that each connection goes to a random replica, and that each request uses its own connection.

- One availability request fails with probability 1/3.
- The check is negative only if all five fail: (1/3)^5 = 1/243, about 0.4 percent.
- Users see one request in three fail.

So the condition stays `True` in more than 99 percent of the rounds, while a third of the traffic fails. In practice connections are reused, so the errors come in runs. The conclusion is the same: **monitor the error rate of the extension server itself, not only the condition.** And let the readiness probe test what the server needs to answer. Then the broken replica leaves the EndpointSlice.

### Example 3: how long until the API is marked as down?

**The last pod is deleted.** Its endpoint becomes not ready, the EndpointSlice changes, and the controller runs at once. `MissingEndpoints` appears after a moment.

**The server hangs**, but its probe still passes. No object changes. The controller notices at its next regular round:

- up to 30 s until the round starts,
- plus 5 s until the five requests time out,
- together up to about 35 s. During this time, client requests wait for their own time limits.

**It recovers** without a change of any object. The controller retries with doubling pauses from 5 ms, capped at 30 s, and the regular round comes every 30 s as well. So the API is back at most about 30 s after the server is.

### Example 4: the namespace that cannot be deleted

Someone removes an add-on with `kubectl delete namespace reports-system`.

1. The namespace gets a `deletionTimestamp`. The namespace controller asks for all namespaced types, to delete the content.
2. Discovery is still complete, so it deletes the Deployment, the Service and the rest.
3. Now the Service is gone. The APIService becomes `False (ServiceNotFound)`.
4. In the next round, discovery reports a failure for `reports.example.com/v1alpha1`. The controller deletes what else it can, sets `NamespaceDeletionDiscoveryFailure` to `True`, and does not remove the finalizer.
5. The namespace stays in `Terminating`. So does *every* other namespace that is deleted from now on.
6. `kubectl get apiservices` shows the culprit. Nobody needs this API any more, so `kubectl delete apiservice v1alpha1.reports.example.com` is right. At the next retry, discovery is complete, and all waiting namespaces are finished.

If the add-on had stored objects of its own in another database, they are still there. No Kubernetes controller knows about them.

### Example 5: what an extender adds to a score

Two nodes passed all filters. The plugins gave `node-a` 412 points and `node-b` 455. The extender from the example has `weight: 2` and answers 9 for `node-a` and 4 for `node-b`. The scheduler scales the range 0 to 10 up to its own 0 to 100, so each point counts 10:

| Node | Plugins | Extender | Sum |
|---|---|---|---|
| `node-a` | 412 | 9 × 2 × 10 = 180 | **592** |
| `node-b` | 455 | 4 × 2 × 10 = 80 | 535 |

`node-a` wins. If the extender does not answer within `httpTimeout`, its scores are left out, and `node-b` wins. The pod is scheduled either way, but differently, and only a log line at verbosity 5 says why. If the *filter* call times out, the whole attempt fails.

## Good practice

- **Documented: use a CA of its own for the front proxy**, and a list of allowed names.
- **Documented: use `caBundle`, not `insecureSkipTLSVerify`.** Without the check, the API server sends user identities and request bodies to whoever answers on that address. The published manifests of the sample API server and of metrics-server v0.9.2 set `insecureSkipTLSVerify: true`, so look at what you install.
- **Put the old and the new CA into `caBundle` during a rotation.** Rule of thumb: the certificate and the object are never changed in the same instant. Test: replace the certificate and watch the condition for a minute.
- **Run at least two replicas, on different nodes, with a PodDisruptionBudget.** Rule of thumb: an extension server is part of your control plane. Test: drain one of its nodes and delete an empty namespace at the same time.
- **Alert on `aggregator_unavailable_apiservice` and on the error rate of the server.** Rule of thumb: Example 2 shows why one of them is not enough. Test: scale the server to 0 for five minutes in a test cluster.
- **Delete the APIService before the server** when you uninstall. Rule of thumb from Example 4. Test: list the cluster-scoped objects of an add-on before you remove it.
- **Keep the extension server out of loops.** Rule of thumb: it must start without its own API and without a webhook that needs it. It should also not share a priority level with the requests that wait for it ([[04 - API Priority and Fairness]]). Test: stop everything and start it again in a test cluster.
- **Prefer extension points where Kubernetes does not wait for you.** Rule of thumb: a late controller is an inconvenience, and a late webhook is an outage.
- **List your extensions.** Rule of thumb: for each webhook, APIService, CRD, driver and scheduler, write down the owner, the version and the supported Kubernetes versions. Test: could you decide today whether the next upgrade is safe ([[06 - Upgrades, Version Skew and API Deprecations]])?

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| 503 with `service unavailable` | The APIService is not `Available` | Read the condition's reason and message |
| 503 with `error trying to reach service: ...` | The condition is green, but this connection failed | One bad replica, or a network path from this API server. The rest of the text names it |
| Reason `ServiceNotFound` | Leftover of an uninstalled add-on, or a wrong name | Delete the APIService, or correct `spec.service` |
| Reason `ServicePortError` | `spec.service.port` is a port of the *Service*, not of the container | Correct it |
| Reason `MissingEndpoints` | No ready pod, or the selector matches nothing | Check pods and readiness |
| `FailedDiscoveryCheck` with a timeout | The API server cannot reach the pod network or the cluster IP; a firewall or NetworkPolicy | Test from the control plane machine. Consider `--enable-aggregator-routing` |
| `FailedDiscoveryCheck` with an `x509` error | `caBundle` does not match, or the certificate lacks the DNS name `<service>.<namespace>.svc` as a subject alternative name | Issue a new certificate, or update the bundle |
| `FailedDiscoveryCheck` with status 401 | The extension server does not accept the front-proxy certificate: it expired, or the CA or name is not in the ConfigMap | Renew it, compare it with `extension-apiserver-authentication` |
| `FailedDiscoveryCheck` with status 403 | The request arrived as anonymous: the API server presents no front-proxy certificate | Set `--proxy-client-cert-file` and the key |
| All aggregated APIs fail at the same time | Something they share: front-proxy certificate, path to the pod network | Start there, not at the single servers |
| The user gets 403 from the extension server, but `can-i` says yes | The server cannot create SubjectAccessReviews | Bind `system:auth-delegator` |
| The server does not start: `unable to load configmap based request-header-client-ca-file` | The RoleBinding in `kube-system` is missing | Create it |
| `Available` flips between `True` and `False` | One of several API servers has no path, or the server is at its limit | Test from each control plane machine |
| Every namespace hangs in `Terminating` | A dead APIService | Repair or delete it |
| A new resource of your server is missing in `kubectl api-resources` | The API server refreshes its discovery cache once per minute | Wait a minute, then read the condition |
| A policy has no effect on an aggregated type | Admission of the main API server does not see it | Check what the extension server supports |
| Objects of a CRD have vanished, and another server answers | An APIService with a Service has the same group version | Remove one of the two |
| Pods stay `Pending` without any event | `schedulerName` names a scheduler that does not run | Start it, or recreate the pods with a correct name |
| Your scheduler build works, and fails after an upgrade | Version skew, or changed framework interfaces | Rebuild for the new minor version |

## Debugging

Start with the list and read the reason. The column shows it directly:

```bash
kubectl get apiservices
kubectl get apiservice v1beta1.metrics.k8s.io -o yaml
kubectl get --raw /apis/metrics.k8s.io/v1beta1
```

The third command takes the same path as the check. A JSON list of resources means that everything up to discovery works.

**Then find the side.** Three questions separate the cases:

1. *Does the extension server see the request?* Look in its log or audit log for the `Audit-ID` of the request. If it is missing there, the problem lies before it: condition, network, TLS.
2. *Who refused?* 401 and 403 can come from either server. The audit log of the main API server records the user, the decision and the response code ([[03 - Events, Audit Logs and Tracing]]). If its annotation says `allow`, the 403 came from the extension server.
3. *Is it one or all?* Compare the other APIServices.

**Trust problems.** Compare what the API server presents with what extension servers expect:

```bash
kubectl -n kube-system get configmap extension-apiserver-authentication -o yaml
openssl x509 -in /etc/kubernetes/pki/front-proxy-client.crt -noout -subject -issuer -enddate
```

The issuer must be a CA in `requestheader-client-ca-file`, and the common name must be in `requestheader-allowed-names`. The path is the one of kubeadm.

**Metrics** of `kube-apiserver`, all ALPHA in v1.38.0:

| Metric | Meaning |
|---|---|
| `aggregator_unavailable_apiservice{name}` | 1 while the APIService is not available |
| `aggregator_unavailable_apiservice_total{name,reason}` | Number of changes to unavailable |
| `apiserver_kube_aggregator_x509_missing_san_total` | Connections with a certificate without subject alternative names |

**Log lines** of `kube-apiserver`: `changing APIService availability` with old status, new status and reason, at verbosity 2; and `v1beta1.metrics.k8s.io failed with: failing or missing response from https://...`, which contains the target address. The address tells you whether the cluster IP or an endpoint is used.

For the other extension points, use the debugging section of the linked file. A general order that works for all of them: is the extension registered, does the caller reach it, does it answer, and is the answer accepted?

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Header names | The flags `--requestheader-*-headers` tell the API server which headers to use for the user (Configure the Aggregation Layer) | The aggregator always sends `X-Remote-User`, `X-Remote-Group`, `X-Remote-Extra-` (`client-go/transport/round_trippers.go`). The flags are published, and are used for incoming proxies | Always include the standard names |
| UID | The same page lists user, group and extra | `X-Remote-Uid` is sent too (gate `RemoteRequestHeaderUID`, beta, on). An extension server reads it only if `--requestheader-uid-headers` is set | Without the flag, the extension server sees no UID |
| Name of an APIService | "A valid path segment name" (same page) | Must be exactly `<version>.<group>` (`apiregistration/validation/validation.go`) | Other names are refused |
| Certificate of the extension server | It should have the Service's DNS name as common name (Set up an Extension API Server) | Common names have been ignored for this since v1.19 (`CHANGELOG-1.19.md`). The name must be a subject alternative name | A certificate with only a common name gives an `x509` error |
| Permissions of an extender | Only filtering and prioritizing can be affected (Extending Kubernetes) | `preemptVerb` and `bindVerb` exist as well (`kube-scheduler/config/v1/types.go`; also in the configuration reference) | An extender can do a little more than the overview says |
| Configuration of an extender | An example with `"kind": "Policy"` and the filter `PodFitsResources` (Resource Management for Pods and Containers) | There is no such kind. Extenders are in `KubeSchedulerConfiguration` (`pkg/scheduler/apis/config`), and the plugin is `NodeResourcesFit` | Do not copy the example |
| Environment of a kubectl plugin | The mechanism creates no plugin-specific variables (Extend kubectl with plugins) | `KUBECTL_PATH` is set since v1.37 (`kubectl/pkg/cmd/plugin.go`) | You may use it, but not rely on it with older versions |
| In-tree cloud providers | Providers in Kubernetes core can be run as a DaemonSet (Cloud Controller Manager Administration) | No provider is left in the core repository; see [[04 - The Built-in Controllers and the Cloud Controller Manager]] | Use your provider's own project |

## Checklist

- [ ] For each new API type I can say why a CRD is or is not enough.
- [ ] Every APIService in my cluster has a known owner, and all of them are `True`.
- [ ] No APIService uses `insecureSkipTLSVerify`, or I know why.
- [ ] The front-proxy CA signs only front-proxy certificates, and `--requestheader-allowed-names` is not empty.
- [ ] I know when `front-proxy-client.crt` expires.
- [ ] Extension servers have several replicas and a PodDisruptionBudget.
- [ ] An alert exists for unavailable APIServices, and one for the error rate behind them.
- [ ] I know where each aggregated API stores its data, and who backs it up.
- [ ] I know which admission rules an aggregated API follows.
- [ ] Only administrators can write `apiservices` and webhook configurations.
- [ ] Custom scheduler builds match the minor version of the API server, or are one behind.
- [ ] Separate schedulers have separate nodes.
- [ ] Every extension is on a list with owner, version and supported Kubernetes versions.

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **Follow the identity.** Install metrics-server and find the `X-Remote-*` headers' effect: query the metrics API as a user without permission, once through the API server and once directly at the Service. Goal: explain which server refuses in each case. Observe the audit log.
2. **Break the check in three ways.** Cause `ServicePortError`, `MissingEndpoints` and `FailedDiscoveryCheck` one after another. Observe the condition, the client's error text, and how long the change takes.
3. **Block a namespace.** Leave an APIService behind without its Service, and delete an unrelated empty namespace. Goal: release it without touching the namespace itself.
4. **Two schedulers.** Run a second kube-scheduler under another name, and create one pod for each. Then stop the second one. Observe which pods wait, and what `kubectl describe` tells you about them.

## Sources

Kubernetes documentation (kubernetes.io):

- Extending Kubernetes, `/docs/concepts/extend-kubernetes/`
- Kubernetes API Aggregation Layer, `/docs/concepts/extend-kubernetes/api-extension/apiserver-aggregation/`
- Custom Resources, `/docs/concepts/extend-kubernetes/api-extension/custom-resources/`
- Configure the Aggregation Layer, `/docs/tasks/extend-kubernetes/configure-aggregation-layer/`
- Set up an Extension API Server, `/docs/tasks/extend-kubernetes/setup-extension-api-server/`
- APIService, `/docs/reference/kubernetes-api/apiregistration/api-service-v1/`; kube-apiserver, `/docs/reference/command-line-tools-reference/kube-apiserver/`
- The Kubernetes API, section on discovery, `/docs/concepts/overview/kubernetes-api/`
- Configure Multiple Schedulers, `/docs/tasks/extend-kubernetes/configure-multiple-schedulers/`; Running multiple schedulers, `/docs/concepts/scheduling-eviction/running-multiple-schedulers/`
- Scheduling Framework, `/docs/concepts/scheduling-eviction/scheduling-framework/`; kube-scheduler Configuration (v1), `/docs/reference/config-api/kube-scheduler-config.v1/`
- Resource Management for Pods and Containers, section "Cluster-level extended resources", `/docs/concepts/configuration/manage-resources-containers/`
- Extend kubectl with plugins, `/docs/tasks/extend-kubectl/kubectl-plugins/`
- Authenticating, section "client-go credential plugins", `/docs/reference/access-authn-authz/authentication/`
- Configure a kubelet image credential provider, `/docs/tasks/administer-cluster/kubelet-credential-provider/`
- Device Plugins, `/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/`; Network Plugins, `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`
- Cloud Controller Manager Administration, `/docs/tasks/administer-cluster/running-cloud-controller/`; Developing Cloud Controller Manager, `/docs/tasks/administer-cluster/developing-cloud-controller-manager/`
- Version Skew Policy, `/releases/version-skew-policy/`

KEPs (the GitHub repository `kubernetes/enhancements`): 624 Scheduling Framework; 3352 Aggregated Discovery; 541 External credential providers; 2133 Kubelet Credential Providers; 2395 Removing In-Tree Cloud Providers.

Design history: "Aggregated API Servers" and "Scheduler extender" in the GitHub repository `kubernetes/design-proposals-archive` (read 2026-12-28).

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/kube-aggregator/pkg/apis/apiregistration/v1/types.go`, `v1/defaults.go`, `v1/helper/helpers.go`, `validation/validation.go`
- `staging/src/k8s.io/kube-aggregator/pkg/apiserver/apiserver.go`, `handler_proxy.go`, `handler_apis.go`, `handler_discovery.go`, `resolvers.go`, `apiservice_controller.go`
- `staging/src/k8s.io/kube-aggregator/pkg/controllers/status/remote/remote_available_controller.go`, `status/local/`, `status/metrics/metrics.go`, `autoregister/autoregister_controller.go`, `openapi/`, `openapiv3/`
- `staging/src/k8s.io/kube-aggregator/pkg/registry/apiservice/etcd/etcd.go` (table output)
- `pkg/controlplane/apiserver/aggregator.go`, `cmd/kube-apiserver/app/aggregator.go` (priorities), `pkg/controlplane/controller/crdregistration/crdregistration_controller.go`
- `pkg/controlplane/controller/clusterauthenticationtrust/cluster_authentication_trust_controller.go`
- `staging/src/k8s.io/apiserver/pkg/server/options/authentication.go`, `authorization.go`, `admission.go`, `recommended.go`; `pkg/authentication/authenticatorfactory/delegating.go`, `pkg/endpoints/filters/authentication.go`, `pkg/util/proxy/proxy.go` in the same module
- `staging/src/k8s.io/client-go/transport/round_trippers.go`, `discovery/aggregated_discovery.go`, `plugin/pkg/client/auth/exec/exec.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`, `namespace_policy.go`; `cmd/kubeadm/app/phases/controlplane/manifests.go`
- `staging/src/k8s.io/sample-apiserver/`
- `pkg/scheduler/extender.go`, `schedule_one.go`, `apis/config/validation/validation.go`; `staging/src/k8s.io/kube-scheduler/extender/v1/types.go`, `config/v1/types.go`, `framework/interface.go`; `cmd/kube-scheduler/app/server.go`
- `staging/src/k8s.io/kubectl/pkg/cmd/plugin.go`, `pkg/credentialprovider/plugin/plugin.go`, `staging/src/k8s.io/cloud-provider/cloud.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects (read 2026-12-28): the GitHub repositories `kubernetes-sigs/scheduler-plugins` at tag v0.36.8 (`cmd/scheduler/main.go`, `go.mod`) and its README on the default branch; `kubernetes-sigs/metrics-server` at tag v0.9.2 (`manifests/base/`, `cmd/metrics-server/app/options/options.go`); `kubernetes-sigs/apiserver-builder-alpha`, default branch (README, last commit 2022-04-04); the release tags of `kubernetes-sigs/krew` and `kubernetes-sigs/custom-metrics-apiserver`.

## Self-check questions

1. Jane authenticates with a bearer token. Does the extension API server receive this token? How does it know who she is, and why does it believe it?
2. An attacker's pod connects directly to the Service of an extension API server and sends `X-Remote-User: admin`. What happens with a server that uses the default delegating options?
3. An APIService is `Available=True`, but every third request fails. How is that possible?
4. You delete the namespace of an add-on, and now no namespace in the cluster can be deleted. What do you look at first, and why does one API affect all namespaces?
5. A ValidatingAdmissionPolicy requires a label on all objects in the cluster. Does it apply to the objects of an aggregated API?
6. Why does metrics-server use aggregation and not a CRD?
7. Your team wants to prefer nodes with free licences for some pods. The control plane is managed, and you cannot change the scheduler's configuration. Which options from this file remain?
8. A colleague wants to forbid `:latest` images with a kubectl plugin that checks manifests. What do you answer?

> [!success]- Answers
> 1. No. The main API server removes the `Authorization` header after it has authenticated her. It sends her name and groups in `X-Remote-User` and `X-Remote-Group`. The extension server believes them because the connection uses a client certificate that was signed by the front-proxy CA and carries an allowed name.
> 2. The headers have no effect, because the connection has no valid front-proxy certificate. Without any credential the request counts as anonymous. The server then asks the main API server whether `system:anonymous` may do this, and normally answers 403.
> 3. The check sends five requests and needs only one success. A single broken replica out of three almost never makes all five fail. The condition says "reachable", not "healthy".
> 4. At `kubectl get apiservices`. The APIService is cluster-scoped and was left behind without its Service. The namespace controller needs a complete list of types to be sure that a namespace is empty. While one group does not answer, it cannot be sure for any namespace.
> 5. Only if the extension server runs the policy plugin itself. The admission plugins of the main API server do not see proxied requests. A server built with the recommended library options can read the same policies; others may have no admission at all. Test it.
> 6. Its objects are measurements that are computed from memory at read time. A CRD would write each value to etcd, for data that is worthless after some seconds. Custom storage is possible only with aggregation.
> 7. A second scheduler, installed as a Deployment, with your own plugin or with an extender in *its* configuration, on its own set of nodes. Or no scheduler change at all: a controller that labels nodes, together with preferred node affinity in the pods. The second one is much less work, if labels can follow the licences fast enough.
> 8. A plugin affects only people who use it. Other clients, controllers and pipelines go around it. A rule for everyone belongs on the server: a ValidatingAdmissionPolicy. The plugin can still be useful as an early hint.

**Next:** [[02 - Writing Admission Webhooks]]
