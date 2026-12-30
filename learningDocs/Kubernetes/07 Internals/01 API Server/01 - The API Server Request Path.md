#kubernetes #internals

# The API Server Request Path

> [!abstract] What you will learn
> - How one `kube-apiserver` process contains three servers, and how a request is passed between them.
> - Every filter a request passes before it reaches an API handler, in the exact order of v1.38.0, with the answer each filter gives when it refuses.
> - How a URL becomes a handler, and how a request body becomes an object in memory.
> - What the registry `Store` and its strategy hooks do for create, update, patch, apply and delete, and in which order.
> - Where conflicts are detected, which ones the server retries by itself, and which ones reach the client.
> - How long a request may take, how many may run at once, and which of several timers fires first.
> - What `/livez` and `/readyz` really check, and which metrics show each step.
> - The file and function names for all of this, so that you can open the code and follow along.

## Summary

The API server is an HTTP server. A request first passes a chain of **filters**: small handlers wrapped around each other that apply to every request, such as authentication, audit and authorization. A request that survives reaches a **handler** that was generated for one resource and one verb. For stored types, that handler works on a **registry**, the code that knows how to create, change and delete objects of a type and that talks to the storage layer.

A write goes through these stages:

1. **Filters** decide who is asking, record the request, limit the load, and decide whether the action is allowed. The object itself has not been read yet.
2. **Decoding** turns the body into an object of the version in the URL, fills in defaults, and converts it to an internal version.
3. **Mutating admission** may change it.
4. **The registry** resets the fields that the client may not set, and validates the result.
5. **Validating admission** has the last word.
6. **Storage** converts the object to its storage version and writes it to etcd in one conditional transaction.
7. **The response** is converted back to the version that the client asked for.

The most important fact for updates and patches: stages 3 to 6 run inside a **read-modify-write loop**. If another writer gets in between, the server repeats the loop with the newer object. A client sees a conflict only when it named a version (or a UID) itself.

The process is really three servers in a row: the **aggregator** in front, then the **kube-apiserver** proper with the built-in types, then the **apiextensions server** for custom resources. Only the first one applies the filters.

This file describes Kubernetes v1.38.0. The library layer (types, codecs, conversion) is in [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]], the storage layer in [[03 - Storage, Resource Versions and the Watch Cache]], and load control in [[04 - API Priority and Fairness]].

> [!info] How paths are written here
> Most of the code lives in the library `k8s.io/apiserver`, in the repository under `staging/src/k8s.io/apiserver/pkg/`. This file shortens that prefix to `apiserver/`. So `apiserver/server/config.go` means `staging/src/k8s.io/apiserver/pkg/server/config.go`. All other paths are written in full from the root of the `kubernetes/kubernetes` repository. Unless a documentation page is named, statements about behaviour are derived from the named code.

## One process, three servers

### How the chain is built

`Run` in `cmd/kube-apiserver/app/server.go` builds the configuration (`NewConfig`), completes it, calls `CreateServerChain`, and then starts the result. `CreateServerChain` creates the servers from back to front, because each one needs to know the next:

| Step | Server | Built by | What it serves | Its delegate |
|---|---|---|---|---|
| 1 | Not-found handler | `notfoundhandler.New` | The final 404 or 503 | none |
| 2 | apiextensions server | `config.ApiExtensions.New` (`staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/apiserver.go`) | CustomResourceDefinitions, and every custom resource | The not-found handler |
| 3 | kube-apiserver | `config.KubeAPIs.New` (`pkg/controlplane/instance.go`) | The built-in types | The apiextensions server |
| 4 | Aggregator | `CreateAggregatorServer` (`pkg/controlplane/apiserver/aggregator.go`) | APIService objects, group discovery under `/apis`, and the proxy to extension API servers | The kube-apiserver |

The aggregator is returned and run. The others are never exposed on their own.

All three share one generic configuration (`BuildGenericConfig` in `pkg/controlplane/apiserver/config.go`), with the same authenticator, authorizer, audit backend and limits. Each is a `GenericAPIServer`, the reusable server from the library. That is also what an extension API server is built from.

Why three and not one? Each server owns a different source of truth about which paths exist. The built-in types are fixed at start-up. Custom resources change whenever a CustomResourceDefinition does. Aggregated APIs change with APIService objects and are served by another process. Delegation keeps these apart, and lets the same library serve all of them. This explanation is mine. The code comments describe only the mechanism.

### How a request is delegated

Every `GenericAPIServer` has an `APIServerHandler` (`apiserver/server/handler.go`) with these parts:

- `FullHandlerChain`: all filters, and then the director. This is what the listening server calls.
- `Director`: chooses between two routers.
- `GoRestfulContainer`: the router for generated API routes, using the library go-restful. Each group version is one web service with a root path such as `/apis/apps/v1`.
- `NonGoRestfulMux`: a plain path map (`PathRecorderMux`) for everything else: health, metrics, the aggregator's proxy paths, and the custom resource handler.

`director.ServeHTTP` checks whether the path belongs to a registered web service. If so, go-restful handles it. If not, the path map does. When the path map finds nothing, it calls its **not-found handler**, and that is the `UnprotectedHandler()` of the next server.

`UnprotectedHandler()` returns the next server's `Director`, not its `FullHandlerChain`. So **the filters run exactly once**, in the aggregator. A comment in `apiserver/server/config.go` gives the reason: to avoid authenticating and authorizing twice.

```mermaid
flowchart TD
  C["Client"] --> F["Aggregator: full filter chain"]
  F --> A{"Aggregator: which APIService owns the path?"}
  A -- "spec.service is set" --> X["Proxy to an extension API server"]
  A -- "local, or none" --> K{"kube-apiserver: a web service for this group version?"}
  K -- "yes" --> B["Generated handler for a built-in type"]
  K -- "no" --> E{"apiextensions: a served CRD for this resource?"}
  E -- "yes" --> R["Custom resource handler"]
  E -- "no" --> N["Not-found handler: 404, or 503 during start-up"]
```

Three requests as examples:

- **`/apis/apps/v1/namespaces/shop/deployments`**. The aggregator has a proxy handler for `/apis/apps/v1/`, because an APIService object exists for every group version. Its `spec.service` is empty, so `proxyHandler.ServeHTTP` (`staging/src/k8s.io/kube-aggregator/pkg/apiserver/handler_proxy.go`) treats it as **local** and calls the delegate. The kube-apiserver has a web service at that root, so it answers.
- **`/apis/example.com/v1/namespaces/shop/widgets`**, a custom resource. It is local for the aggregator as well. The kube-apiserver knows no such web service and falls through. The apiextensions server has registered `crdHandler` for everything under `/apis/`. `crdHandler.ServeHTTP` (`customresource_handler.go`) looks for a CustomResourceDefinition named `widgets.example.com`, checks its scope, version and status, and then calls the same handler functions that built-in types use.
- **`/apis/metrics.k8s.io/v1beta1/nodes`**, when an extension server is registered. The APIService names a Service, so the aggregator proxies the request and the delegates never see it.

Who creates the local APIServices? A controller in the aggregator does it at start-up for the built-in group versions (`apiServicesToRegister`). Another one does it for each CustomResourceDefinition (`crdRegistrationController`).

### The aggregation layer in outline

For an APIService with a Service, `proxyHandler` does the following:

1. If the APIService's condition `Available` is not true, it answers 503 with `service unavailable`.
2. It resolves the Service. By default it uses the cluster IP. With `--enable-aggregator-routing` it picks an endpoint directly.
3. It sends the user's name, groups, UID and extra fields in `X-Remote-*` headers, and proves its own identity with the client certificate from `--proxy-client-cert-file`.
4. It keeps the audit ID, so that both servers log the same one. A discovery request for a group version gets a deadline of 5 seconds.

The aggregator has already authenticated and authorized the user, counted the request against its limits, and audited it. An extension server built from the same library then applies its own filters. Admission in `kube-apiserver` does **not** run for these requests, because admission is called by the handlers, and the proxy sits in front of them. How to run such a server is in [[01 - API Aggregation and Other Extension Points]].

### The peer proxy

With several API servers of different versions, a request can reach one that does not know the resource. When the gate `UnknownVersionInteroperabilityProxy` (beta since v1.36, on by default) is on **and** `--peer-ca-file` is set, the aggregator gets one more handler between the filters and its director (`peerProxy.WrapHandler`, added in `CreateAggregatorConfig`). If this server cannot serve the resource but a peer can, the request is forwarded once. The documentation calls this the Mixed Version Proxy (KEP-4020).

### 404 or 503: the start-up race

A 404 is dangerous when it is wrong. The garbage collector and the namespace controller take "not found" as proof that something is gone. But a server that has just started does not yet know all paths, because custom resources and APIServices arrive through informers.

So the filter `WithMuxAndDiscoveryComplete` marks every request that arrives before all paths are installed. If such a request ends in the not-found handler, it gets **503** with `the request has been made before all known HTTP paths have been installed, please try again` and `Retry-After: 5`, instead of 404. The signals it waits for are registered as `CRDInformerHasNotSynced` and `APIServiceRegistrationControllerInitiated`. The mark is set on arrival, not at the end. Otherwise a request could be judged by a state that changed while it was running.

## The filter chain

### Reading DefaultBuildHandlerChain

The function `DefaultBuildHandlerChain` in `apiserver/server/config.go` starts with the innermost handler and wraps it again and again:

```go
handler = genericapifilters.WithAuthorization(handler, ...)
// ... many more ...
handler = genericapifilters.WithAuthentication(handler, ...)
// ... many more ...
handler = genericapifilters.WithAuditInit(handler)
return handler
```

The last wrapper is the outermost one, so it runs first. **Read the function from bottom to top to get the order of a request.** The table below has already been turned around.

### All filters in request order

Filters marked "optional" are added only when the named condition holds. `endpoints` means `apiserver/endpoints/filters/`, and `server` means `apiserver/server/filters/`.

| # | Filter | Where | What it does | When it refuses |
|---|---|---|---|---|
| 1 | `WithAuditInit` | endpoints | Takes the `Audit-ID` header or creates an ID. Sends it back in the response | never |
| 2 | `WithPanicRecovery` | server | Catches a crash in any later step | 500, `This request caused apiserver to panic. Look in the logs for details.` |
| 3 | `WithMuxAndDiscoveryComplete` | endpoints | Marks early requests (see above) | never by itself |
| 4 | `WithEndpointLoadMetrics` | `apiserver/server/loadmetrics` | Optional: load reports for load balancers. Needs the alpha gate `RequestCostAggregation` and `--enable-endpoint-load-metrics` | never |
| 5 | `WithRequestReceivedTimestamp` | endpoints | Stores the arrival time. Deadlines and latency metrics start here | never |
| 6 | `WithRequestInfo` | endpoints | Parses the URL into verb, group, resource, namespace and name | 500 if the path cannot be parsed |
| 7 | `WithRoutine` | `apiserver/server/routine` | Optional (gate `APIServingWithRoutine`, alpha, off): saves stack memory for watches | never |
| 8 | `WithLatencyTrackers` | endpoints | Prepares timers for webhooks, etcd, encoding and so on. Not for watches | never |
| 9 | `WithHTTPLogging` | server | At log verbosity 3 and above, logs one `HTTP` line per request | never |
| 10 | `WithRetryAfter` | server | Optional (`--shutdown-send-retry-after`): refuses new requests during shutdown | 429, `Retry-After: 5` |
| 11 | `WithHSTS` | server | Adds a `Strict-Transport-Security` header if configured | never |
| 12 | `WithCacheControl` | endpoints | Adds `Cache-Control: no-cache, private` | never |
| 13 | `WithProbabilisticGoaway` | server | Optional (`--goaway-chance`): asks a random HTTP/2 client to reconnect | never |
| 14 | `WithWatchTerminationDuringShutdown` | server | Optional (`--shutdown-watch-termination-grace-period`): counts watches so that shutdown can wait for them | 503, `Retry-After: 1` |
| 15 | `WithWaitGroup` | server | Counts running short requests, so that shutdown can wait for them | 503, `apiserver is shutting down`, `Retry-After: 1` |
| 16 | `WithRequestDeadline` | endpoints | Sets the deadline, from `?timeout=` or `--request-timeout` | 400 for a malformed `timeout` |
| 17 | `WithTimeoutForNonLongRunningRequests` | server | Runs the rest in another goroutine. Answers for it when the deadline passes | 504 |
| 18 | `WithWarningRecorder` | endpoints | Lets later code add `Warning` headers | never |
| 19 | `WithCORS` | server | Active only with `--cors-allowed-origins`. Answers browser preflight requests | 204 for a preflight from an allowed origin |
| 20 | `WithAuthentication` | endpoints | Finds the user. Removes the credential from the request | 401 |
| 21 | `WithTracing` | endpoints | Starts a trace span if tracing is configured | never |
| 22 | `WithAudit` | endpoints | Evaluates the audit policy and emits audit events | 500 if an event cannot be created or stored |
| 23 | `WithConstrainedImpersonation` | `endpoints/filters/impersonation` | Switches to another user if `Impersonate-*` headers ask for it. Replaces `WithImpersonation` since the gate `ConstrainedImpersonation` (beta, on since v1.36) | 403, or 400 if groups or extra fields are given without a user name |
| 24 | `WithPriorityAndFairness` | server | Queues or rejects under load. `WithMaxInFlightLimit` takes its place if priority and fairness is disabled | 429 with `Retry-After` |
| 25 | `WithAuthorization` | endpoints | Asks the authorizers. With the alpha gate `ConditionalAuthorization` a variant is used | 403, or 500 if nobody allowed it and an authorizer failed |

Between these, the pair `TrackStarted` and `TrackCompleted` (`apiserver/endpoints/filterlatency`) measures single filters: `authentication`, `audit`, `constrainedimpersonation`, `priorityandfairness` and `authorization`. The result is the metric `apiserver_request_filter_duration_seconds`.

After filter 25 there may be two more handlers, both only in the aggregator: a storage version check (`WithStorageVersionPrecondition`, needs the alpha gate `StorageVersionAPI`), and the peer proxy. Then the director takes over.

**Admission is not in this list.** It needs the decoded object, so the handlers call it.

### Why this order

The order is a design, not an accident. Some reasons are in code comments, marked (c). The others are my reading of the dependencies.

- **The audit ID comes first**, so that even a crash can be matched to a request. The panic handler logs it.
- **Request info comes early**, because nearly every later filter asks "is this a watch?" or "which resource?".
- **The deadline comes before authentication.** Authentication may call a webhook or an identity provider, and that must be bounded too.
- **The warning recorder is inside the timeout filter**, so that adding headers is thread-safe (c). When a timeout fires, the inner goroutine keeps running, but its writes go nowhere.
- **CORS comes before authentication**, because a browser sends its preflight request without credentials.
- **Tracing comes after authentication**, so that an authenticated client may influence sampling (c).
- **Audit comes after authentication and before authorization.** Audit needs the user, and refused requests are what an auditor wants to see. A failed authentication never reaches filter 22, so it has a separate audit wrapper (`WithFailedAuthenticationAudit`).
- **Audit comes before impersonation**, so that the event can name both the real and the assumed user.
- **Load control comes after impersonation**, because it sorts requests by user. It comes before authorization, so a flood of requests that will be refused is limited as well.

[[02 - Authentication]] and [[03 - Authorization and RBAC]] describe those two filters in depth. [[03 - Events, Audit Logs and Tracing]] covers audit and tracing.

> [!warning] Requests refused by a filter are missing from the main request metric
> `apiserver_request_total` is counted by a wrapper around each generated handler (`InstrumentRouteFunc`), which is behind all filters. A 401, or a 403 from the authorization filter, never gets there. A 403 from admission does, because admission runs in the handler. A 429 is counted explicitly by the load filter. A dashboard that looks for 401 and 403 in `apiserver_request_total` misses these refusals. Use the authentication and authorization metrics listed under Debugging.

### Request info

`NewRequestInfo` in `apiserver/endpoints/request/requestinfo.go` works on the path alone, with no knowledge of which resources exist.

| Request | Result |
|---|---|
| `POST /apis/apps/v1/namespaces/shop/deployments` | verb `create`, group `apps`, resource `deployments`, namespace `shop`, no name |
| `GET /api/v1/namespaces/shop/pods/web-0/log` | verb `get`, resource `pods`, subresource `log`, name `web-0` |
| `GET /api/v1/pods` | verb `list` |
| `GET /api/v1/pods?watch=1` | verb `watch` |
| `DELETE /api/v1/namespaces/shop/pods` | verb `deletecollection` |
| `GET /api/v1/namespaces/shop` | verb `get`, resource `namespaces`, name `shop`, and also namespace `shop` |
| `GET /healthz` | not a resource request, verb `get`, path `/healthz` |

Rules behind the table:

- Fewer than three path segments, or a first segment other than `api` or `apis`, means a non-resource request. Its verb is the HTTP method in lower case.
- A `get` without a name becomes `list` or `watch`. A `delete` without a name becomes `deletecollection`.
- A list or watch with the field selector `metadata.name=x` gets the name `x`. This is why RBAC `resourceNames` can apply to it.
- On a POST the name is unknown here, because it is in the body. No filter can use it. The same is true for everything else in the body.

### Long-running requests

A request is **long-running** if its verb is `watch` or `proxy`, if its subresource is `attach`, `exec`, `proxy`, `log` or `portforward`, or if its path starts with `/debug/pprof/` (`BasicLongRunningRequestCheck`, configured in `BuildGenericConfig`).

Long-running requests skip the deadline, the timeout filter and the short-request wait group. The load filter handles a watch only until it is initialised, and lets the others pass. Note that **every** log request is in this class, not only `kubectl logs -f`.

## From a URL to a handler

The routes of built-in types are generated once, at start-up:

1. `StorageProviders` (`pkg/controlplane/instance.go`) lists one provider per API group. Each provider returns a map from version and resource name to a **storage** object. The name is old. It means "the thing that implements the verbs", and not every one stores something.
2. `InstallAPIs` (`pkg/controlplane/apiserver/apis.go`) skips disabled groups, removes kinds that this release no longer serves, and hands the rest to `InstallLegacyAPIGroup` (for `/api`) or `InstallAPIGroups` (for `/apis`).
3. `registerResourceHandlers` (`apiserver/endpoints/installer.go`) looks at each storage object and asks which Go interfaces it implements: `rest.Creater`, `rest.Lister`, `rest.Watcher`, `rest.Patcher` and so on. **The interfaces decide the verbs.** A type without `rest.Updater` simply has no PUT route.
4. For each verb it registers a route. The handler is wrapped in the request metrics, and in a warning if the API version is deprecated.

Each handler gets a `RequestScope` (`apiserver/endpoints/handlers/rest.go`): the serializer, the converter, the defaulter, the resource and kind of this URL, the field manager, and the size limit. `HubGroupVersion` in it names the **internal version**, the single in-memory form that all served versions convert to and from.

Custom resources get no generated routes. `crdHandler` keeps a map of serving information per CustomResourceDefinition, builds it on first use, and picks the handler function by verb. The functions are the same: `CreateResource`, `UpdateResource`, `PatchResource`, `DeleteResource`, `GetResource`, `ListResource`. So nearly everything below is true for custom resources too. The differences are the object type (`Unstructured`), the validation (from the schema) and the patch formats (no strategic merge patch).

> [!info] A detail that explains slow first creates
> In the first 2 seconds after a CustomResourceDefinition is established, `crdHandler` delays each create by 2 seconds. A comment gives the reason: in a cluster with several API servers, another server may not know the new type yet, and the follow-up request would get a 404.

## Decoding a write

Create, update and patch begin alike. The order here is from `createHandler` in `apiserver/endpoints/handlers/create.go`:

1. **Name and namespace** from the URL.
2. **A deadline of 34 seconds** for the rest (`requestTimeoutUpperBound`), or less if the request already has less.
3. **The output format**, from the `Accept` header. 406 if the server cannot produce it. Failing now is better than failing after the write.
4. **The input format**, from `Content-Type`. 415 if unknown.
5. **The body**, up to 3 MiB (`MaxRequestBodyBytes`). 413 if larger. A comment explains the number: etcd's recommended request size is 1.5 MB, and JSON is allowed to be twice as large as the stored form.
6. **The options** (`dryRun`, `fieldManager`, `fieldValidation`), from the query. 400 or 422 if invalid.
7. **Decoding** into the version in the URL.
8. **Defaulting**: empty fields of this version get their default values.
9. **Conversion** to the internal version.
10. **A version check.** If the body says another `apiVersion` than the URL, the answer is 400 with `the API version in the data (...) does not match the expected API version (...)`.

Steps 7 to 9 are one call, `decoder.Decode`. The codec from `DecoderToVersion` decodes, then defaults, then converts (`Decode` in `staging/src/k8s.io/apimachinery/pkg/runtime/serializer/versioning/versioning.go`).

**Defaults are applied before conversion, on the external version.** So two versions of one API can have different defaults, and the internal version needs none. It also means that admission and validation always see the defaulted object.

### Strict field validation

An unknown or duplicate field is not an error for the plain decoder. With `fieldValidation=Warn` or `Strict` the handler uses the strict one, which returns the object **and** a list of such fields.

| `fieldValidation` | Unknown or duplicate field |
|---|---|
| `Ignore` | Dropped silently |
| `Warn` (the server's default) | Dropped, with one `Warning` header each |
| `Strict` (what kubectl sends by default) | The request is refused |

The feature is stable since v1.27 (KEP-2885). The documentation gives 400 as the answer to `Strict`. That is right for create and update. For patches the code differs, see the table under Debugging.

### System fields and field ownership

Still in the handler, and before admission:

- `rest.WipeObjectMetaSystemFields` clears `uid`, `creationTimestamp`, `deletionTimestamp`, `deletionGracePeriodSeconds` and `selfLink` on create.
- `EnsureObjectNamespaceMatchesRequestNamespace` fills in the namespace from the URL. It answers 400 if the object names another one.
- `scope.FieldManager.UpdateNoErrors` computes `metadata.managedFields`. If the client gave no `fieldManager`, the name is the part of the `User-Agent` before the first `/`. As the function name says, a failure here does not fail the request.

## The registry: Store and strategies

### One Store, many strategies

The handler now calls the storage object. For almost all stored types that is a `Store` from `apiserver/registry/generic/registry/store.go`, a single implementation of all verbs. What differs between types is in the **strategy**, a small object with hooks. The Deployment one is in `pkg/registry/apps/deployment/strategy.go`.

| Hook | Called on | Purpose | What it does for a Deployment |
|---|---|---|---|
| `GenerateName` | create | Name from `generateName` | Prefix plus random characters |
| `PrepareForCreate` | create | Reset what the client may not set | Empties `status`, sets `generation` to 1, drops fields of disabled features |
| `Validate` | create | Check the whole object | `ValidateDeployment` |
| `WarningsOnCreate` | create | Advice, not errors | For example a name that is not a DNS label |
| `PrepareForUpdate` | update | The same with the old object at hand | Restores `status`, raises `generation` if spec or annotations changed |
| `ValidateUpdate` | update | Check the change, such as immutable fields | `ValidateDeploymentUpdate` |
| `WarningsOnUpdate` | update | Advice | Pod template warnings |
| `Canonicalize` | both | Bring the object into a standard form after validation | Nothing |
| `AllowCreateOnUpdate` | update | May a PUT create the object? | No |
| `AllowUnconditionalUpdate` | update | May a PUT omit `resourceVersion`? | Yes |

This is where the split between `spec` and `status` is enforced. The `status` endpoint uses the same `Store` with a second strategy. The main strategy copies the old `status` over the new one, and the status strategy copies the old `spec`. Nothing is refused. **What you send in the other half is dropped without a word.**

Dropping the fields of disabled features happens here as well. A field whose gate is off disappears without an error, unless the stored object already uses it.

The `Store` has a second kind of hook, for work outside the object: `BeginCreate`, `AfterCreate`, `BeginUpdate`, `AfterUpdate` and `AfterDelete`. `BeginCreate` returns a function that is called with success or failure at the end. The code warns: "Almost nobody should use this hook". Services do: `beginCreate` in `pkg/registry/core/service/storage/storage.go` allocates the cluster IP and node ports, and gives them back if the create fails.

### Create

`Store.Create` calls `create` once, or up to 8 times if the name comes from `generateName` and is already taken (KEP-4420).

1. `FillObjectMetaSystemFields` sets a new `uid` and the `creationTimestamp`. A missing name is generated.
2. `BeginCreate`, if the type has one.
3. `rest.BeforeCreate` (`apiserver/registry/rest/create.go`): `PrepareForCreate`, validation, `WarningsOnCreate`, `Canonicalize`. Validation errors are collected and returned together as one 422.
4. `createValidation`: **validating admission**, on a deep copy, so that it cannot change what is stored.
5. `Storage.Create`: encode in the storage version, encrypt if configured, and one etcd transaction with the condition "this key does not exist".
6. If the key exists: 409 `AlreadyExists`. If the existing object is being deleted, the message starts with `object is being deleted:`.
7. The finish function of step 2, then `AfterCreate`.

The object returned to the client is decoded from the bytes that were just stored. So the answer shows what a later read would show.

### Validation, by hand and declared

`ValidateCreate` first runs the strategy's handwritten `Validate`. If that found nothing, it checks the common metadata. Then, if the strategy supports it, **declarative validation** runs. Its rules are comments on the API types, such as `+k8s:minimum=1`, from which code is generated (KEP-5073, stable since v1.36).

| Tag form | Effect in v1.38 |
|---|---|
| No prefix | Always enforced |
| `+k8s:beta` | Enforced while the gate `DeclarativeValidationBeta` (beta, on) is on |
| `+k8s:alpha` | Only compared with the handwritten result, never enforced |

Declarative rules run on the **version in the request**, not on the internal one. Differences between the two kinds of validation are logged and counted in `apiserver_validation_declarative_validation_mismatch_total`. [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]] shows the generated code.

### Update and the read-modify-write loop

`Store.Update` receives no finished object. It receives a **recipe**, `rest.UpdatedObjectInfo`: a function that produces the new object from the current one. For a PUT, the recipe is "take the body, compute field ownership, run mutating admission". For a patch, it is "apply the patch to the current object, run mutating admission".

`Update` passes a callback to `GuaranteedUpdate`, whose loop is in `apiserver/storage/txn.go`:

```mermaid
flowchart TD
  S["Current object, from the watch cache or etcd"] --> P{"Preconditions met (UID)?"}
  P -- "no" --> Q{"Was the copy possibly stale?"}
  Q -- "yes, and etcd has a newer one" --> S
  Q -- "no" --> E["Error to the client"]
  P -- "yes" --> U["Recipe: PUT body or patch, field ownership, mutating admission"]
  U --> V{"resourceVersion check"}
  V -- "differs" --> Q
  V -- "equal or not given" --> B["BeforeUpdate: PrepareForUpdate, validation"]
  B --> W["Validating admission"]
  W --> C["Encode in the storage version"]
  C --> D{"Bytes identical to what is stored?"}
  D -- "yes" --> O["Return, nothing is written"]
  D -- "no" --> T{"etcd: write only if the revision is unchanged"}
  T -- "won" --> K["Done"]
  T -- "lost" --> S
```

What follows from this loop:

- **Losing a race is not an error.** If the transaction fails because somebody else wrote first, the loop starts again with the newer object. There is no counter. The loop ends when the write succeeds, when a step returns an error, or when the deadline cancels it.
- **Everything inside the loop is repeated**, including both admission phases. A webhook may be called several times for one request.
- **A stale cache does not produce a false conflict.** When a step fails and the starting object came from a cache, `refreshOnError` reads the current state. If it is newer, the loop runs again. Only an error against current data is returned.
- **A write that changes nothing is not written.** If the encoded bytes are equal, there is no etcd write, no new `resourceVersion` and no watch event. Changes that touch only timestamps in `managedFields` are removed first, to make this work (`IgnoreManagedFieldsTimestampsTransformer`).
- **Mutating admission runs before the version check.** So a PUT with a stale `resourceVersion` still calls the mutating webhooks, and only then gets its 409.

The version check in the callback decides between three cases:

| `resourceVersion` in the new object | `AllowUnconditionalUpdate` | Result |
|---|---|---|
| Equal to the current one | any | Continue |
| Different | any | 409 `Conflict`: `the object has been modified; please apply your changes to the latest version and try again` |
| Empty | true | Takes the current version. The PUT overwrites whatever is there |
| Empty | false | 422, `metadata.resourceVersion: ... must be specified for an update` |

The **UID** works as a precondition too. If the body of a PUT contains `metadata.uid`, it must match the stored object. This protects a controller from updating a new object that has the same name as the one it knew. The answer is a 409 with `Precondition failed: UID in precondition: ..., UID in object meta: ...`.

`rest.BeforeUpdate` protects system fields. The old `generation` is restored before `PrepareForUpdate` may raise it. `creationTimestamp` and `deletionTimestamp` are copied from the old object. An update can never undo a deletion.

**Create through update.** If no object exists and creation is allowed (by the strategy, or because this is an apply), the callback follows the create path instead: system fields, `BeginCreate`, `BeforeCreate`, validating admission. The validating function is wrapped in `withAuthorization` (`apiserver/endpoints/handlers/update.go`), so the user also needs the verb `create`. The status code is then 201.

> [!info] A difference in the commit hook
> On `Create`, the finish function is called after the etcd write. On `Update`, it is called at the end of the callback, **before** the write. This matters only if you write a type with `BeginUpdate`: success there means "the object was accepted", not "it was stored".

### Dry run

With `dryRun=All`, every step above runs. Only the last layer differs: `DryRunnableStorage` (`apiserver/registry/generic/registry/dryrun.go`) checks that the key is free, or computes the update once, and copies the result instead of writing it. A dry run therefore finds validation and admission errors. It does not prove that the real write will win a race.

## Patch and apply

`PatchResource` in `apiserver/endpoints/handlers/patch.go` chooses a mechanism by `Content-Type`. All of them end in `Store.Update` with a recipe of three steps: `applyPatch`, `applyAdmission`, and removing duplicate owner references.

| `Content-Type` | Mechanism | Works on | If the object does not exist |
|---|---|---|---|
| `application/json-patch+json` | `jsonPatcher` | JSON of the version in the URL | 404 |
| `application/merge-patch+json` | `jsonPatcher` | The same | 404 |
| `application/strategic-merge-patch+json` | `smpPatcher` | Field maps, with merge keys from the Go type. Built-in types only | 404 |
| `application/apply-patch+yaml` | `applyPatcher` | Typed values and field ownership | Created |

**Why a patch rarely conflicts.** The patched object starts as a copy of the current one, so it carries the current `resourceVersion`. The version check passes by construction. If the write then loses a race, the loop applies the same patch to the newer object. A patch conflicts only if you put `metadata.resourceVersion` or `metadata.uid` into it.

**The round trip of a JSON patch.** The current object is encoded in the version of the URL, the patch is applied to that JSON, and the result is decoded again, with defaulting. A patch that sets a field to `null` therefore often brings back its default. For the strategic merge patch, `applyPatchToObject` calls the defaulter itself for the same effect.

**Limits.** A JSON patch may have at most 10,000 operations. The copy operations in it may add at most 3 MiB.

### Server-side apply inside the server

[[06 - Declarative Management and Server-Side Apply]] explains the rules of ownership. Here is where they run. `applyPatcher.applyPatchToCurrentObject` calls `FieldManager.Apply`, a stack of small managers in `staging/src/k8s.io/apimachinery/pkg/util/managedfields/internal/`:

1. `fieldmanager.go`: read `managedFields` from the live object. The patch itself must not contain any.
2. `skipnonapplied.go`: if the object has no tracked fields yet, give all existing ones to the manager `before-first-apply`.
3. `structuredmerge.go`: check that the patch has the `apiVersion` of the URL (400 otherwise). Convert the live object to that version. Turn both into typed values using the OpenAPI schema.
4. The merge library compares field sets, finds conflicts, removes fields that this manager gave up, and returns the merged object and the new ownership.
5. The result gets defaults and is converted to the internal version.
6. `managedFields` is encoded back into the object.

An ownership conflict is a 409 from step 4. It is different from the 409 of the version check, and the loop does not retry it.

From here on an apply is an ordinary update. Mutating admission, `PrepareForUpdate`, validation, validating admission and the conditional write follow as above. **Ownership is decided before admission runs**, so a value that a webhook changes later was not part of the conflict check.

### When the object is too large for etcd

`managedFields` can be large. If etcd refuses an object because of its size, create, update and the first three patch types try once more **without** `managedFields` (`isTooLargeError`). An apply does not do this, because it depends on that data. The visible effect is an object that has lost its ownership history.

## Delete

`DeleteResource` (`apiserver/endpoints/handlers/delete.go`) reads `DeleteOptions` from the body, or from the query if the body is empty. `Store.Delete` then decides between three outcomes: remove the object now, mark it and wait, or do nothing because it is already marked.

1. Read the object. 404 if it is missing.
2. `rest.BeforeDelete` (`apiserver/registry/rest/delete.go`): check the preconditions `uid` and `resourceVersion` (409 if they differ). Ask the strategy whether this type supports graceful deletion. In v1.38.0 only Pods do.
3. If a graceful deletion is already pending and the new request does not shorten it, return without a change.
4. `deletionFinalizersForGarbageCollection`: translate `propagationPolicy` into a finalizer. `Orphan` adds `orphan`, `Foreground` adds `foregroundDeletion`, and `Background` removes both.
5. If the deletion is graceful, or the object has finalizers, or step 4 changed them: run `updateForGracefulDeletionAndFinalizers`. This is an **update** through `GuaranteedUpdate`. It calls delete admission first, then sets `deletionTimestamp` and `deletionGracePeriodSeconds`.
6. If nothing holds the object back: `Storage.Delete`, again with preconditions and admission. Then `AfterDelete`.

| Object | What a DELETE does |
|---|---|
| ConfigMap without finalizers | Removed at once |
| Any object with a finalizer | `deletionTimestamp` is set, `generation` rises if the type uses it, the object stays |
| Pod on a node, 30 s grace period | `deletionTimestamp` is set to now plus 30 s. The kubelet sends the final delete later |
| Pod without a node, or already finished | The grace period becomes 0, so the Pod is removed at once |

**Who removes an object with finalizers?** No background job does. When a controller removes the last finalizer, that is a normal update. In the callback of `Store.Update`, `ShouldDeleteDuringUpdate` sees three things: no finalizers in the new object, a `deletionTimestamp` in the old one, and no remaining grace period. It stops the update and deletes the object instead (`deleteWithoutFinalizers`). The controller that sent the update gets a normal 200.

A `deletecollection` lists the matching objects in pages of 10,000 and deletes them one by one, each with its own admission, using `--delete-collection-workers` workers (default 1). It is not atomic. If it fails in the middle, some objects are gone.

The status code is 200 in nearly all cases, **also when the object is only marked**. 202 is returned only if the old option `orphanDependents: false` was used. Programs should look at the returned object or read it again.

What controllers do with finalizers and owner references is in [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]].

## Reads

**Get** (`GetResource` in `apiserver/endpoints/handlers/get.go`) negotiates the format, decodes `GetOptions` and calls `Store.Get`. **List and watch** share `ListResource`. It decodes and validates `ListOptions`, converts field selector names to the internal form, turns a name into the selector `metadata.name`, and then calls `handleList` or `handleWatch`.

- There is no admission for reads.
- Reads have no 34-second limit. A list is bounded only by the outer deadline.
- `Store.List` and `Store.Watch` turn selectors into a predicate and pass it down. Whether the watch cache or etcd answers is decided below, in [[03 - Storage, Resource Versions and the Watch Cache]].
- A watch gets a lifetime. It is `timeoutSeconds` if the client sent it. Otherwise it is random between one and two times `--min-request-timeout` (1800), so 30 to 60 minutes. The random part keeps clients from reconnecting all at once. Watches ignore `?timeout=`.

`connect` requests (`exec`, `attach`, `port-forward`, `proxy`) go through `ConnectResource`. It runs both admission phases with the operation `CONNECT` and then hands over the connection. `kubectl logs` is different: it is a `get` on the subresource `log`, so there is no admission.

## The response

`transformResponseObject` (`apiserver/endpoints/handlers/response.go`) writes the answer:

1. If the client asked for a `Table` or `PartialObjectMetadata` in `Accept`, build it. `kubectl get` uses tables.
2. Negotiate the format, and convert the object from the internal version to the version in the URL.
3. Record the object for audit, if the policy level asks for responses.
4. Encode and send. Answers over 128 KiB are compressed with gzip if the client accepts it (gate `APIResponseCompression`, beta, on).

**Status codes.** A create gives 201. An update or patch gives 200, or 201 if it created the object.

**Errors** go through `ErrorToAPIStatus` (`apiserver/endpoints/handlers/responsewriters/status.go`). An error that is already an API error keeps its code. A storage conflict becomes 409. **Any other Go error becomes a 500** with the text as its message. So a 500 may only mean that some code did not classify its error.

**Warnings** are HTTP headers with code 299: `Warning: 299 - "text"`. They come from deprecated API versions, from unknown fields in `Warn` mode, from strategies, from admission, and from CustomResourceDefinitions. Equal texts are sent once. If all of them together exceed 4,096 characters, each one is cut to 256. A warning never changes the result, and clients print it to people (KEP-1693).

## Time limits

Several timers cover one request:

| Limit | Default | Starts | Applies to | Result |
|---|---|---|---|---|
| `--request-timeout` | 60 s | Arrival | Short requests | 504, `Timeout: request did not complete within the allotted timeout` |
| `?timeout=` in the URL | unset | Arrival | Short requests. Can only shorten the limit above | the same |
| Queue wait in priority and fairness | A quarter of the deadline, so 15 s | Arrival | Requests that must queue | 429 |
| Handler limit | 34 s, fixed | Start of the handler | create, update, patch, delete | 504, `Timeout: request did not complete within requested timeout - context deadline exceeded` |
| `--min-request-timeout` | 1800 s | Start of the watch | watch | The stream ends normally |

The two 504 messages differ in a few words. With default flags, `requested timeout` means the handler limit and `allotted timeout` means the outer one. If the outer deadline is shorter than 34 s, both timers watch the same moment, and either text can appear on a write.

> [!warning] A timeout does not mean that nothing happened
> When a deadline passes, the client gets a 504, but the goroutine that does the work is not killed. It sees a cancelled context and normally stops. If the etcd write was already on its way, the object may be stored. After a 504 on a write, read the object before you try again. The metric `apiserver_request_post_timeout_total` counts how such work ended.

If the deadline passes after the response has begun, the server cannot send a 504 any more. It aborts the connection or stream (`http.ErrAbortHandler`), which `apiserver_request_aborts_total` counts. This can happen when a large list goes to a slow client.

## Concurrency limits

| Flag | Default | With priority and fairness (the default) | Without it |
|---|---|---|---|
| `--max-requests-inflight` | 400 | Both flags are **added up** to the total number of seats: 600 | Limit for `get` and `list` |
| `--max-mutating-requests-inflight` | 200 | | Limit for all other verbs |
| `--enable-priority-and-fairness` | true | | |

`WithMaxInFlightLimit` is the simple version: two counters. If a counter is full, the request is refused at once with 429 and `Retry-After: 1`. Members of `system:masters` pass anyway. Long-running requests, including watches, are not counted at all.

Priority and fairness replaces the two counters with queues per priority level, so that one noisy client cannot take everything. The limits belong to **one** API server process. Two servers have twice the capacity, if the load is spread evenly. [[04 - API Priority and Fairness]] explains the queues and how to tune them.

On an HTTP/2 connection, a client may have 100 streams open at once unless `--http2-max-streams-per-connection` says otherwise.

## Health endpoints

`/livez` answers "should this process be restarted?". `/readyz` answers "should it get traffic?". `/healthz` is deprecated since v1.16. The status code is 200 or 500. The body lists the checks with `?verbose`, and always when a check fails. The body says only `reason withheld` for a failed check. The reason is in the server's log at verbosity 2 and above, and in the answer of the single check's own path, such as `/readyz/etcd`.

| Check | `/livez` | `/readyz` | Fails when |
|---|---|---|---|
| `ping` | yes | yes | never |
| `log` | yes | yes | The log could not be flushed for 2 minutes |
| `etcd` | yes | yes | etcd does not answer within 2 s (`--etcd-healthcheck-timeout`) |
| `loopback-serving-certificate` | yes | no | The internal certificate has expired |
| `poststarthook/<name>` | yes | yes | This start-up task has not finished |
| `autoregister-completion` | yes | yes | Some built-in APIService has not been seen as available since the start |
| `etcd-readiness` | no | yes | Like `etcd`, with `--etcd-readycheck-timeout` |
| `informer-sync` | no | yes | An internal informer has not synced |
| `shutdown` | no | yes | Shutdown has begun |

**Post-start hooks** are start-up tasks that run after the port is open. Each gets a check of its own. Examples are `rbac/bootstrap-roles` (create the default roles), `crd-informer-synced`, `apiservice-registration-controller`, and `storage-readiness` (wait for the watch caches, but at most `--storage-initialization-timeout`, 1 minute). If a hook returns an error, the whole process exits.

Since the aggregator answers on the port, it collects the checks of the other two servers (`completedConfig.New` in `apiserver/server/config.go`).

> [!warning] --livez-grace-period covers fewer hooks than its description says
> The flag promises that `/livez` ignores unfinished post-start hooks for the given time. In v1.38.0 the checks of the two inner servers are handed to the aggregator **without** this delay (`AddHealthChecks`, delay 0). Only the aggregator's own hooks get it. So a slow `rbac/bootstrap-roles` or `crd-informer-synced` makes `/livez` fail even during the grace period. Do not rely on the flag to protect a slow start. Use a startup probe with enough attempts. kubeadm configures one.

RBAC lets everybody, even anonymous users, read `/livez`, `/readyz` and `/healthz` themselves (role `system:public-info-viewer`). A single check such as `/livez/etcd` is a different path and needs its own permission.

`?exclude=<name>` skips a check. For `etcd` and `etcd-readiness` the group name also covers the extra checks that `--etcd-servers-overrides` creates.

## Starting and stopping

**Start** (`PrepareRun`, then `RunWithContext`, in `apiserver/server/genericapiserver.go`): install OpenAPI and the health endpoints, open the port, run all post-start hooks in parallel. The port accepts requests before the hooks are done. That is why `/readyz` exists, and why early requests are marked.

**Stop**, after SIGTERM:

1. `/readyz` fails at once. `/livez` stays good.
2. Normal service continues for `--shutdown-delay-duration` (default 0). The pre-shutdown hooks run at the same time. One of them removes this server from the endpoints of the `kubernetes` Service.
3. New requests are refused. By default the listener closes. With `--shutdown-send-retry-after` it stays open and answers 429.
4. The server waits for running short requests, and for watches if `--shutdown-watch-termination-grace-period` is set.
5. The audit backend is flushed, and the process exits.

With the default delay of 0, a load balancer has no time to notice step 1. [[05 - High Availability Control Planes]] discusses useful values.

## Worked examples

> [!info] How these examples were built
> All examples are illustrative. The steps follow the v1.38.0 source as cited. Nothing was run on a cluster. The objects belong to the running example of this series: Deployment `web` in namespace `shop`.

### Example 1: one create, end to end

The request is `POST /apis/apps/v1/namespaces/shop/deployments?fieldManager=kubectl-client-side-apply&fieldValidation=Strict` with a JSON body.

| # | What happens | File | Function |
|---|---|---|---|
| 1 | The aggregator's full chain is called | `apiserver/server/handler.go` | `APIServerHandler.ServeHTTP` |
| 2 | An audit ID is set, the arrival time stored | `apiserver/endpoints/filters/audit_init.go`, `request_received_time.go` | `WithAuditInit`, `WithRequestReceivedTimestamp` |
| 3 | verb `create`, group `apps`, resource `deployments`, namespace `shop`, no name | `apiserver/endpoints/request/requestinfo.go` | `NewRequestInfo` |
| 4 | Deadline: arrival plus 60 s | `apiserver/endpoints/filters/request_deadline.go` | `WithRequestDeadline` |
| 5 | The rest moves to a second goroutine | `apiserver/server/filters/timeout.go` | `timeoutHandler.ServeHTTP` |
| 6 | The user is found, the credential removed | `apiserver/endpoints/filters/authentication.go` | `withAuthentication` |
| 7 | Audit event, stage `RequestReceived` | `apiserver/endpoints/filters/audit.go` | `WithAudit` |
| 8 | A seat is taken, perhaps after waiting | `apiserver/server/filters/priority-and-fairness.go` | `priorityAndFairnessHandler.Handle` |
| 9 | "May this user create deployments in `shop`?" | `apiserver/endpoints/filters/authorization.go` | `withAuthorization` |
| 10 | The aggregator finds a local APIService `v1.apps` | `staging/src/k8s.io/kube-aggregator/pkg/apiserver/handler_proxy.go` | `proxyHandler.ServeHTTP` |
| 11 | The kube-apiserver finds the web service `/apis/apps/v1` | `apiserver/server/handler.go` | `director.ServeHTTP` |
| 12 | The generated POST route: metrics, then the handler | `apiserver/endpoints/installer.go` | `restfulCreateResource` |
| 13 | A 34 s limit, formats, body, options | `apiserver/endpoints/handlers/create.go` | `createHandler` |
| 14 | JSON to `apps/v1`, defaults (such as `revisionHistoryLimit: 10`), conversion to internal | `.../serializer/versioning/versioning.go` | `codec.Decode` |
| 15 | System fields cleared, `managedFields` computed | `apiserver/registry/rest/meta.go`, `create.go` | `WipeObjectMetaSystemFields`, `UpdateNoErrors` |
| 16 | Mutating admission | `create.go` | `mutatingAdmission.Admit` |
| 17 | `uid` and `creationTimestamp` | `apiserver/registry/generic/registry/store.go` | `Store.create` |
| 18 | `status` emptied, `generation: 1`, validation, warnings | `apiserver/registry/rest/create.go`, `pkg/registry/apps/deployment/strategy.go` | `BeforeCreate`, `PrepareForCreate`, `Validate` |
| 19 | Validating admission, ending with quota | `apiserver/registry/rest/create.go` | `AdmissionToValidateObjectFunc` |
| 20 | Encoded in the storage version, written if the key `/registry/deployments/shop/web` is free | `apiserver/storage/etcd3/store.go` | `store.Create` |
| 21 | Internal object back to `apps/v1` JSON, status 201 | `apiserver/endpoints/handlers/response.go` | `transformResponseObject` |
| 22 | Metrics are recorded, then the final audit event `ResponseComplete` | `apiserver/endpoints/metrics/metrics.go`, `audit.go` | `MonitorRequest`, `WithAudit` |

The object was in four forms: JSON on the wire, `apps/v1` in memory, internal in memory, and bytes of the storage version. Admission webhooks add a fifth, the version that the webhook asked for.

### Example 2: one patch that loses a race

Alice sends a strategic merge patch that sets the image of `web` to `registry.example.com/web:1.4.3`. At the same moment the Deployment controller updates `status`. The stored object is at version 5000.

1. `PatchResource` checks the `Content-Type`, sets the 34 s limit, reads the body and records the patch for audit.
2. `patcher.patchResource` selects `smpPatcher` and builds the recipe `applyPatch`, `applyAdmission`, owner reference cleanup.
3. `Store.Update` calls `GuaranteedUpdate`. The current object has version 5000.
4. **Round 1.** `applyPatch` converts it to `apps/v1`, merges the container by its key `name`, applies defaults, converts back and updates `managedFields`. `applyAdmission` runs mutating admission with operation `UPDATE`.
5. The patched object still carries version 5000, so the version check passes. `PrepareForUpdate` sees a changed spec and sets `generation` from 7 to 8. Validation and validating admission pass.
6. The transaction says "write if the revision is still 5000". The controller was faster, and the object is now at 5010. The transaction fails and returns the newer object.
7. **Round 2.** The same patch is applied to version 5010. Admission runs again. `generation` is again 7 plus 1, because the controller's status write did not change it. The transaction "if still 5010" succeeds.
8. The answer is 200 with the new object. Alice never learns about the race. The controller's status is kept, because round 2 started from it.

A PUT with version 5000 would have passed round 1 as well and lost the same race. In round 2 its version check against 5010 fails. The data is current, so the 409 goes to the client.

Counting webhook calls: with two matching mutating webhooks (`reinvocationPolicy: Never`) and one validating webhook, this one request made 2 × (2 + 1) = 6 calls.

### Example 3: one server-side apply

A pipeline sends `PATCH .../deployments/web?fieldManager=pipeline&force=false` with `Content-Type: application/apply-patch+yaml`.

1. `newApplyPatcher` is chosen, and `forceAllowCreate` is set.
2. If `web` does not exist, `Store.Update` calls the callback with an empty object. `applyPatch` finds no UID and calls `createNewObject`, which applies the patch to an empty Deployment. The request continues on the create path, asks the authorizer for `create`, and ends with 201.
3. If it exists, `FieldManager.Apply` merges. Suppose the manifest says `replicas: 3` and a HorizontalPodAutoscaler has set 5. The field belongs to another manager and the value differs, so the call returns a conflict. The loop ends, and the client gets 409. Admission was never called.
4. If the pipeline leaves `replicas` out, there is no conflict. The merged object continues with mutating admission, validation and the conditional write, exactly like the patch in Example 2.
5. If the pipeline applies the same manifest again, the encoded object is identical apart from a timestamp, and that change is ignored. Nothing is written, and `resourceVersion` stays the same.

### Example 4: which timer fires?

Default flags. A create waits 10 s in a queue, and five mutating webhooks then hang for 10 s each with `failurePolicy: Ignore`.

- Arrival: 0 s. Outer deadline: 60 s. Latest end of the queue wait: 60 / 4 = 15 s.
- The request leaves the queue at 10 s. This is less than 15 s, so it is not rejected.
- The handler starts at about 10 s. Its own limit ends at 10 + 34 = 44 s.
- The webhooks would need 5 × 10 = 50 s, until 60 s.
- 44 s comes first. The client gets a 504 with `request did not complete within requested timeout - context deadline exceeded`.

The latest possible end of a write is about 15 + 34 = 49 s, plus the time that authorization takes after the queue. So with default flags a write is normally ended by the inner limit. A 504 with the text `within the allotted timeout` points to a **read**, to an aggregated API, or to a client that sent a short `?timeout=`.

With `--request-timeout=30s`, the outer deadline of 30 s ends everything, because the handler limit can only shorten it. The queue wait is then at most 7.5 s.

### Example 5: the way of an unknown path

`GET /apis/example.com/v1/gadgets`, where no such CustomResourceDefinition exists:

1. All filters run. The request info says verb `list`, group `example.com`, resource `gadgets`. **Authorization comes first**: a user without that permission gets 403, not 404.
2. For a permitted user, the aggregator has no APIService for `example.com/v1`, and its path map falls through.
3. The kube-apiserver has no web service with that root, and falls through.
4. `crdHandler` looks for `gadgets.example.com`, does not find it, and calls its delegate.
5. The not-found handler answers 404, or 503 if the request came in before the informers had synced.

So a 403 for a misspelled resource is normal for a user with few rights. It says nothing about whether the resource exists.

## Good practice

- **Prefer patch or apply over get-modify-put in automation (Rule of thumb).** The server resolves races for you. Test: count 409 answers of your client in `apiserver_request_total`.
- **Send `resourceVersion` whenever your change depends on what you read (Documented).** The documentation makes this the client's job. A PUT without it silently overwrites most built-in types.
- **Treat webhooks as code that may run several times per request (Rule of thumb).** The loop repeats admission. Make them free of side effects. [[05 - Admission Control, Webhooks and CEL Policies]] has the details.
- **Probe `/livez` for restarts and `/readyz` for traffic (Documented).** Never use `/readyz` as a liveness probe. It fails on purpose during shutdown.
- **Give the control plane a slow-start allowance with a startup probe (Rule of thumb).** See the warning about `--livez-grace-period`. Test: read how long the post-start hooks take after a restart.
- **Set `--shutdown-delay-duration` to longer than your load balancer needs to see a failing `/readyz` (Rule of thumb).** Test: restart one API server while a client sends steady requests, and count errors.
- **Consider `--goaway-chance=.001` behind a load balancer (Documented as a starting point).** HTTP/2 clients keep one connection for a long time, so a restarted server otherwise stays idle. Do not use it with a single API server.
- **Do not raise `--request-timeout` to fix slow writes (Rule of thumb).** Writes are bounded by the fixed 34 s. Find the slow webhook or the slow disk.
- **Do not raise the in-flight limits before you know what fills them (Rule of thumb).** More parallel requests need more memory. Look at the flow control metrics first.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| 401 with no reason | Authentication failed. The reason is only in the server log | Search for `Unable to authenticate the request` |
| 403 although the resource does not exist | Authorization runs before routing | Check the spelling, then the rights |
| 404 right after a CustomResourceDefinition was created | It is not established yet, or this API server has not seen it | Wait for the condition `Established`, then retry |
| 503, `the request has been made before all known HTTP paths have been installed` | The server is starting | Retry. Send traffic only to servers whose `/readyz` is good |
| 503, `service unavailable`, for one API group | The APIService is not `Available` | Repair the extension server, or delete a leftover APIService |
| 409, `the object has been modified` | A PUT with an old `resourceVersion` | Read again and reapply the change, or use a patch |
| 409, `Apply failed with ... conflict` | Another field manager owns the field | Decide who owns it. A retry does not help |
| 409, `object is being deleted: ...` on create | An old object with this name still has finalizers | Find the controller that should remove them |
| 413 | The body is larger than 3 MiB | Split the object. Do not store files in ConfigMaps |
| 422 | Validation failed. All errors are listed | Fix the listed fields |
| 429 | Load protection refused the request | Honour `Retry-After`. Find the busy client |
| 500, `failed to create typed patch object` | A server-side apply contains an unknown or wrongly typed field | Fix the manifest |
| 504 after about 34 s on writes | Slow admission webhooks, or a slow etcd | Compare the webhook and etcd latency metrics |
| 504 after 60 s on lists | A very large list | Use pages (`limit`), or a watch-based client |
| A field you sent is missing, without an error | Its feature gate is off, or it belongs to `status`, or it is unknown and `fieldValidation` is `Ignore` | Send `fieldValidation=Strict`, and check the gate |
| `managedFields` of a large object is empty | The server dropped it to fit into etcd | Make the object smaller |
| API server restarts in a loop while starting | `/livez` fails until the post-start hooks end | Read `/livez?verbose`, and extend the startup probe |

## Debugging

### Follow one request

1. **From the client**: `kubectl -v=8` shows the URL, the status and the headers. The header `Audit-Id` is the key to everything else.
2. **In the audit log**: search for that ID. If a request took more than 500 ms, the event carries annotations such as `apiserver.latency.k8s.io/etcd`, `.../mutating-webhook`, `.../validating-webhook`, `.../apf-queue-wait`, `.../authentication`, `.../serialize-response-object` and `.../total`. They tell you which stage was slow.
3. **In the server log**, at verbosity 3: one `HTTP` line per request with `verb`, `URI`, `latency`, `userAgent`, `audit-ID`, `srcIP` and `resp`, plus the priority level (`apf_pl`), the flow schema (`apf_fs`), and `fl_<filter>` for a filter that took over 100 ms.
4. **At verbosity 5**, the director logs which server and which router took the path, for example `satisfied by gorestful with webservice /apis/apps/v1`. This settles any question about delegation. Verbosity 5 is very noisy.

```bash
kubectl get --raw='/readyz?verbose'
kubectl get --raw='/livez?verbose&exclude=etcd'
kubectl get apiservices
kubectl get --raw=/metrics | grep apiserver_request_terminations_total
```

### Key metrics

| Metric | Stage | What it tells you |
|---|---|---|
| `apiserver_request_total` | stable | Handled requests by verb, resource and code. 401 and 403 from filters are missing |
| `apiserver_request_duration_seconds` | stable | Time from arrival to the end of the handler |
| `apiserver_request_sli_duration_seconds` | alpha | The same without webhook time and queue time. Shows whether the server itself is slow |
| `apiserver_current_inflight_requests` | stable | Highest number running in the last second, `readOnly` and `mutating` |
| `apiserver_longrunning_requests` | stable | Open watches, exec sessions and log streams |
| `apiserver_response_sizes` | stable | Sizes of `get` and `list` answers |
| `apiserver_requested_deprecated_apis` | stable | Deprecated versions that somebody still uses |
| `apiserver_request_terminations_total` | alpha | Requests that the server gave up: 429, 504 and proxy errors |
| `apiserver_request_aborts_total` | alpha | Responses cut off in the middle |
| `apiserver_request_post_timeout_total` | alpha | How work ended after its client had got a 504 |
| `apiserver_request_filter_duration_seconds` | alpha | Time in each measured filter |
| `authentication_attempts`, `authorization_attempts_total` | alpha | Results of these two filters. Look here for 401 and 403 |
| `etcd_request_duration_seconds` | alpha | Storage latency by operation and type |
| `kubernetes_healthcheck` | stable | Result of each health check, by `name` and `type` |

Requests to an aggregated API are not in the aggregator's `apiserver_request_total`. The proxy handler records only its own failures, with the component label of the aggregator. The extension server counts the rest.

How to build dashboards and alerts from these is in [[02 - Metrics and Monitoring]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Order of validation and admission | "Controlling Access to the Kubernetes API": an object is validated after it has passed all admission controllers | Validation runs between mutating and validating admission (`apiserver/registry/generic/registry/store.go`) | A validating webhook is never called for an invalid object |
| `--livez-grace-period` | kube-apiserver reference: `/livez` assumes that unfinished post-start hooks will succeed until this time has passed | The delay is lost for the hooks of the two inner servers (`apiserver/server/config.go`, `healthz.go`) | Protect slow starts with a startup probe |
| Status code of `fieldValidation=Strict` | "Kubernetes API Concepts": 400 for POST, PUT and PATCH | 400 for create and update. 422 for JSON, merge and strategic merge patches. For apply: 400 for duplicate fields, and an unknown field fails earlier, as an unclassified error with 500 (`apiserver/endpoints/handlers/patch.go`, `managedfields/internal/structuredmerge.go`) | Do not test for 400 alone |
| `--http2-max-streams-per-connection` | kube-apiserver reference: zero means Go's default | Zero means 100, set explicitly (`apiserver/server/secure_serving.go`) | Plan with 100 streams per connection |
| Names of health checks | "Kubernetes API health endpoints" shows `poststarthook/watch-cache-initialization`, `start-kube-apiserver-admission-initializer` and `apiservice-status-available-controller` | Now `storage-readiness`, `start-apiserver-admission-initializer`, and separate `apiservice-status-local-available-controller` and `...-remote-...` | Take names from `?verbose` on your server, not from the page |
| Metric `field_validation_request_duration_seconds` | "Kubernetes Metrics Reference" lists it as a latency distribution | The code selects the label but never records a value (`MonitorRequest` in `apiserver/endpoints/metrics/metrics.go`) | Do not build an alert on it |

## Checklist

- [ ] I can name the three servers and say which one applies the filters
- [ ] I read `DefaultBuildHandlerChain` from bottom to top
- [ ] I know that admission runs in the handler, after authorization and decoding
- [ ] Liveness probes use `/livez`, load balancers use `/readyz`, and a startup probe covers slow starts
- [ ] `--shutdown-delay-duration` fits the load balancer's check interval
- [ ] The sum of webhook timeouts stays well below 34 s
- [ ] Clients honour `Retry-After` on 429 and 503
- [ ] Clients read before they retry a write that ended in 504
- [ ] Automation uses patch or apply, or handles 409 with a fresh read
- [ ] Dashboards take 401 and 403 from the authentication and authorization metrics
- [ ] Audit logging is on, and I can find one request by its `Audit-Id`

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Watch the loop at work.** Install a mutating webhook that sleeps for 3 seconds and logs each call. Patch one object from two terminals at the same time. Observe how many calls the two requests caused, and explain the number.
2. **Find the timer.** Make requests that end with each of the two 504 messages. Observe the elapsed times, and compare them with the table of limits.
3. **Lose a field.** Send a `status` in a PUT to the main endpoint of a Deployment, then a `spec` change to its `/status` endpoint. Observe the answers and the stored object.
4. **Read the chain.** Open `apiserver/server/config.go` at tag v1.38.0 and write down the filter order without looking at the table here. Then compare.

## Sources

Documentation (kubernetes.io):

- "Controlling Access to the Kubernetes API", /docs/concepts/security/controlling-access/
- "Kubernetes API Concepts", /docs/reference/using-api/api-concepts/ (field validation, dry run)
- "Kubernetes API health endpoints", /docs/reference/using-api/health-checks/
- "Declarative API Validation", /docs/reference/using-api/declarative-validation/
- "Server-Side Apply", /docs/reference/using-api/server-side-apply/
- "Kubernetes API Aggregation Layer", /docs/concepts/extend-kubernetes/api-extension/apiserver-aggregation/
- "Mixed Version Proxy", /docs/concepts/architecture/mixed-version-proxy/
- "kube-apiserver", /docs/reference/command-line-tools-reference/kube-apiserver/ (flags and defaults)
- "Kubernetes Metrics Reference", /docs/reference/instrumentation/metrics/

Enhancement proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-555 "Apply"
- KEP-1040 "Priority and Fairness for API Server Requests"
- KEP-1693 "Warning mechanism for use of deprecated APIs"
- KEP-2885 "Server Side Unknown Field Validation"
- KEP-4020 "Unknown Version Interoperability Proxy"
- KEP-4420 "Retry Generate Name"
- KEP-5073 "Declarative Validation"

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `cmd/kube-apiserver/app/server.go`, `config.go` (server chain)
- `pkg/controlplane/instance.go`, `pkg/controlplane/apiserver/config.go`, `server.go`, `apis.go`, `aggregator.go`
- `staging/src/k8s.io/kube-aggregator/pkg/apiserver/apiserver.go`, `handler_proxy.go`
- `staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/apiserver.go`, `customresource_handler.go`
- `staging/src/k8s.io/apiserver/pkg/server/config.go`, `handler.go`, `genericapiserver.go`, `healthz.go`, `hooks.go`, `secure_serving.go`, `storage_readiness_hook.go`
- `staging/src/k8s.io/apiserver/pkg/server/filters/`, `staging/src/k8s.io/apiserver/pkg/endpoints/filters/`, `staging/src/k8s.io/apiserver/pkg/server/healthz/healthz.go`
- `staging/src/k8s.io/apiserver/pkg/endpoints/request/requestinfo.go`, `endpoints/installer.go`, `endpoints/handlers/`, `endpoints/metrics/metrics.go`
- `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`, `dryrun.go`, and `registry/rest/create.go`, `update.go`, `delete.go`, `meta.go`, `validate.go`
- `staging/src/k8s.io/apiserver/pkg/storage/txn.go`, `storage/etcd3/store.go`, `storage/errors/storage.go`
- `staging/src/k8s.io/apimachinery/pkg/util/managedfields/internal/`
- `pkg/registry/apps/deployment/strategy.go`, `pkg/registry/core/pod/strategy.go`, `pkg/registry/core/service/storage/storage.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A request for a custom resource passes three servers. How many times is it authenticated, and why?
2. In `DefaultBuildHandlerChain`, `WithAuthorization` appears near the top and `WithPanicRecovery` near the bottom. Which one runs first?
3. Two clients patch different fields of one Deployment at the same moment. Neither gets an error. What happened inside the server?
4. A PUT with an old `resourceVersion` gets a 409. Was the mutating webhook called?
5. You send a full Deployment with a changed `status` to its main endpoint. What is the answer, and what is stored?
6. Your dashboard shows no 403 in `apiserver_request_total`, but users complain about "forbidden". Why?
7. A create fails with 504 after 34 seconds. May you simply send it again?
8. A controller removes the last finalizer from an object with a `deletionTimestamp`. Which component deletes the object?

> [!success]- Answers
> 1. Once. Only the aggregator runs the full filter chain. Delegation goes to the `UnprotectedHandler` of the next server, which is its director without filters.
> 2. `WithPanicRecovery`. Each line wraps the handler built so far, so the last one is the outermost and runs first.
> 3. Both ran the read-modify-write loop. One write won. The transaction of the other one failed because the revision had changed, so the server applied that patch to the newer object, ran admission and validation again, and wrote it.
> 4. Yes. Mutating admission is part of producing the new object, and this happens before the version check in `Store.Update`.
> 5. 200. `PrepareForUpdate` copies the old `status` over the one you sent. The spec change is stored, the status change is dropped.
> 6. The metric is recorded around the generated handlers, behind the filters. A refusal by the authorization filter never gets there. Look at `authorization_attempts_total` or the audit log.
> 7. Not blindly. The write may have reached etcd. Read the object first. With a fixed name, a second create would give 409 `AlreadyExists`. With `generateName`, it could create a second object.
> 8. The API server itself, during that update. `ShouldDeleteDuringUpdate` sees that nothing holds the object any more, and the update becomes a delete.

**Next:** [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]
