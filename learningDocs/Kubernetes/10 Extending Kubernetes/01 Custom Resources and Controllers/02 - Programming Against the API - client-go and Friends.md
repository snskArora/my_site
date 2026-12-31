#kubernetes #extending

# Programming Against the API - client-go and Friends

> [!abstract] What you will learn
> - What client-go is made of, and which client to choose for which job.
> - How a client finds and authenticates to the API server, inside and outside a cluster.
> - Which limits, timeouts and retries a client applies without telling you, and what they cost.
> - How to change an object safely: read-update-retry, patch, or typed server-side apply.
> - How to read large collections and follow changes, and what one informer start sends.
> - How to test for API errors, and which of them you may retry.
> - What fake clients do not emulate, and which bugs they therefore hide.
> - How client-go versions relate to server versions, and what "officially supported" means for other languages.

## Summary

Every Kubernetes client is an HTTPS client that sends JSON or protobuf (a compact binary encoding) to a set of URLs ([[04 - The Kubernetes API - Objects, Groups and Versions]]). You can do it with `curl`. A client library adds the parts that are tedious or easy to get wrong: credentials that rotate, connection reuse, retries, typed objects, and a local cache fed by a watch.

**client-go** is the Go library for this. Kubernetes' own components use it too. It offers several clients over one shared core:

| You have | Use | You get |
|---|---|---|
| Built-in types known when you compile | Typed clientset, package `kubernetes` | Go structs, checked by the compiler |
| A type known only at run time, or no Go types | Dynamic client, package `dynamic` | `Unstructured` objects, which are nested maps |
| Interest in metadata only (labels, owners) | Metadata client, package `metadata` | `PartialObjectMetadata`, much smaller answers |
| A need to react to every change | Informers, packages `informers` and `tools/cache` | A local copy that is kept up to date |
| A controller to write | controller-runtime, built on all of this | [[04 - Writing Controllers with controller-runtime]] |

Five facts explain most surprises:

1. **A client limits itself.** With default settings it sends 5 requests per second after a burst of 10. This is separate from the server's own protection.
2. **Some failures are retried for you, others never are.** A 429 with a `Retry-After` header is retried up to 10 times. A 409 conflict is always yours to handle.
3. **A read is a snapshot.** An update based on it can be refused, and you must then read again.
4. **Apply needs different Go types.** Ordinary structs cannot say "I have no opinion on this field".
5. **A fake client is a map with methods.** It has no defaulting, no validation and no conflicts.

This file describes client-go v0.38.0, which matches Kubernetes v1.38.0. Unless a path starts elsewhere, file names are relative to `staging/src/k8s.io/client-go` in the Kubernetes repository.

> [!info] About the Go fragments
> All fragments are illustrative and were not run. Their identifiers were checked against the v1.38.0 source. Imports are left out. The aliases are the usual ones: `metav1` for `k8s.io/apimachinery/pkg/apis/meta/v1`, `corev1` and `appsv1` for the packages in `k8s.io/api`, `apierrors` for `k8s.io/apimachinery/pkg/api/errors`, and `corev1ac` and `appsv1ac` for the packages in `k8s.io/client-go/applyconfigurations`.

## The layers of client-go

```mermaid
flowchart TB
  A["Your program"] --> I["Informers and listers: local cache"]
  A --> T["Typed clientset"]
  A --> D["Dynamic and metadata clients"]
  A --> DI["Discovery client and RESTMapper"]
  I --> T
  I --> D
  T --> R["rest.RESTClient: rate limiter, retries, encoding"]
  D --> R
  DI --> R
  R --> TR["transport: credentials, TLS, HTTP/2 connections"]
  TR --> S["kube-apiserver"]
```

- **`rest.Config`** holds the settings: address, credentials, limits. It is plain data, and nothing connects when you create it.
- **`rest.RESTClient`** is made from a config for one API group and version. Each call builds a `Request`, waits for the rate limiter, sends it, retries where allowed, and decodes the answer.
- **The transport** adds credentials and holds the connections.
- **The clients on top** are thin. The typed `Get` for a Deployment is one short chain of calls that ends in `Do(ctx).Into(result)` (`gentype/type.go`).

The Go types come from separate modules. `k8s.io/api` has the objects, and `k8s.io/apimachinery` has the shared machinery such as `metav1`, errors and `Unstructured` ([[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]).

## Getting a configuration

```go
func newClient(kubeconfig string) (kubernetes.Interface, error) {
	var cfg *rest.Config
	var err error
	if kubeconfig == "" {
		cfg, err = rest.InClusterConfig()
	} else {
		cfg, err = clientcmd.BuildConfigFromFlags("", kubeconfig)
	}
	if err != nil {
		return nil, err
	}
	cfg.UserAgent = "shop-scaler/1.4.0"
	cfg.QPS = 20
	cfg.Burst = 40
	return kubernetes.NewForConfig(cfg)
}
```

Create the client once, at start-up, and share it. A clientset is safe to use from many goroutines (derived: it holds only a REST client and a rate limiter around Go's `http.Client`, which is documented as safe for concurrent use).

### Inside a pod

`rest.InClusterConfig` does four things (`rest/config.go`):

1. It reads `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT`, which the kubelet sets in every container. If one is missing, it returns `ErrNotInCluster`.
2. It reads the token from `/var/run/secrets/kubernetes.io/serviceaccount/token`. If that fails, it returns the error. This is what you see with `automountServiceAccountToken: false`.
3. It uses `ca.crt` from the same directory to verify the server. If that file cannot be loaded, it only logs an error, and the first request fails later in the TLS handshake.
4. It sets both `BearerToken` and `BearerTokenFile`. The file wins, and client-go reads it again about once a minute. [[04 - Service Accounts and Workload Identity]] explains the token itself.

> [!warning] Keep the file, not the string
> If you build your own config and copy only `BearerToken`, the client keeps using the first token. It starts to fail when that token expires. Copy a config with `rest.CopyConfig`, which keeps both fields.

The pod's ServiceAccount needs permissions. The rest of this file uses this Role:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: shop-scaler
  namespace: shop
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch", "update", "patch"]
```

Give an informer both `list` and `watch`, even though the normal start needs only a watch. It falls back to a list if streaming fails.

### Outside a cluster

`BuildConfigFromFlags("", path)` loads exactly that kubeconfig. If both arguments are empty, it tries the in-cluster configuration first and then an empty default. It does *not* look at `KUBECONFIG` or `~/.kube/config`. For kubectl's loading rules use `clientcmd.NewNonInteractiveDeferredLoadingClientConfig` with `clientcmd.NewDefaultClientConfigLoadingRules()`. The rules are explained in [[05 - kubectl and kubeconfig]].

A kubeconfig can name a **credential plugin**, a program that prints a token or a certificate. client-go supports the `exec` form without any extra import, and keeps one authenticator per plugin configuration in the process. The older built-in providers need an import. Of those only `oidc` still works. The `azure` and `gcp` packages contain nothing but an error message that names the replacement (`plugin/pkg/client/auth/`).

### What the config defaults to

| Field | If unset | Consequence |
|---|---|---|
| `QPS` (requests per second) | 5 | A steady 5 requests per second |
| `Burst` | 10, but required by a clientset if you set `QPS` | `NewForConfig` returns an error if `QPS` is above 0 and `Burst` is not |
| `Timeout` | None | A request can wait as long as its context allows |
| `UserAgent` | `<binary>/<version> (<os>/<arch>) kubernetes/<commit>` | Your program appears in audit logs under its file name |
| `ContentType` | JSON, but built-in typed clients ask for protobuf | See below |
| `MinConnectionPoolSize` | One shared transport | Usually one HTTP/2 connection |

Typed clients for built-in kinds prefer protobuf (`gentype.PrefersProtobuf`). The dynamic client always uses JSON. One side effect: strict field validation has no effect on a protobuf body, because unknown fields cannot be recognized there.

> [!warning] Do not set `rest.Config.Timeout` on a client that watches
> The value becomes `http.Client.Timeout`, which in Go covers reading the whole response body. A watch is one very long body, so it is cut each time the timeout ends. If the initial stream of an informer takes longer than the timeout, the partial result is thrown away and the cache never syncs (derived from `rest/transport.go` and `tools/cache/reflector.go`). Limit single calls with `context.WithTimeout` instead.

### Connections

client-go keeps a cache of transports, keyed by the TLS settings (`transport/cache.go`). Two clients with the same settings share connections. HTTP/2 carries many requests over one connection ([[36 - HTTP 2 and HTTP 3]]), and the API server allows 100 concurrent streams per connection by default. Two consequences follow:

- All requests of a process usually go to *one* API server, even if there are three behind a load balancer.
- A dead connection is found by a health check: a ping after 30 seconds without data, and 15 seconds to answer. The environment variables `HTTP2_READ_IDLE_TIMEOUT_SECONDS` and `HTTP2_PING_TIMEOUT_SECONDS` change this.

`MinConnectionPoolSize` above 1 spreads requests over several independent transports. It is new in v0.38 (gate `ClientsAllowConnectionPool`, beta, on). It helps very busy clients. Most programs do not need it.

A config with a `Proxy` function cannot be cached, and one with a custom `Dial` function gets a new cache key each time. If you create clients repeatedly from such a config, each one opens its own connections.

## The client-side rate limiter

### How it works

The limiter is a **token bucket**. The bucket starts with `Burst` tokens and gains `QPS` tokens per second, up to `Burst`. Every request takes one token, and waits if there is none (`util/flowcontrol/throttle.go`). So for `n` requests that are ready at once, the last one leaves after:

```text
wait = max(0, (n - Burst) / QPS) seconds
```

Four details matter in practice.

**The bucket may not be where you think.** With `QPS` unset, `kubernetes.NewForConfig` does not create a limiter. Each of the 56 group-version clients inside the clientset then creates its *own* bucket of 5 and 10. With `QPS` set above 0, the clientset creates one bucket, and all groups share it. Setting `QPS: 5, Burst: 10` explicitly is therefore *stricter* than leaving both unset (`kubernetes/clientset.go`, `rest/config.go`). To share a bucket between several clients, set `rest.Config.RateLimiter`.

**Opening a watch takes no token.** `Request.Watch` skips the limiter on its first attempt. Informers that start with a streaming list are therefore not slowed down by it.

**A deadline turns waiting into an error.** If the wait would exceed the context's deadline, the call fails at once, without being sent: `client rate limiter Wait returned an error: rate: Wait(n=1) would exceed context deadline`. No server ever saw this request, and `IsTooManyRequests` is false for this error.

**It counts requests, not cost.** A `Get` of one ConfigMap and a list of 100,000 Pods both take one token.

### Client-side limit and server-side fairness

| | Client-side limiter | API Priority and Fairness |
|---|---|---|
| Where | In each client object of each process | In each API server |
| Measures | Requests per second | Requests in progress, weighted by estimated cost |
| Knows about other clients | No | Yes, that is its purpose |
| When the limit is reached | Waits silently | Queues, then answers 429 with `Retry-After` |
| Can be turned off by | The program (`QPS: -1`) | The cluster administrator |

The client-side limit is older. It protects the server from one honest but busy client. It cannot protect it from a thousand clients that each stay within 5 per second, and it slows a client down even if the server is idle. [[04 - API Priority and Fairness]] solves both problems on the server. KEP-1040 records that fairness makes it possible to disable client-side limiting without crashing the API servers. It also says that this "falls a bit short of saying that we would actually want to disable" it, because an overloaded control plane still becomes slow.

**Rule of thumb:** a controller with a handful of informers should raise the limit rather than remove it. kube-controller-manager uses 20 and 30 per controller client, while the kubelet and the scheduler use 50 and 100. To test a value, watch the limiter's waiting time under your heaviest load, and the 429 answers in the client metrics.

## Retries that happen for you

`Request.request` sends a request again in exactly these cases (`rest/request.go`, `rest/with_retry.go`):

| What happened | `GET` | Writes | Wait before the next try |
|---|---|---|---|
| 429 or any 5xx **with** a `Retry-After` header | Yes | Yes | The header's value |
| Connection reset, closed early, or HTTP/2 connection lost | Yes | **No** | 1 second |
| 429 or 5xx without the header | No | No | |
| Connection refused, DNS failure, TLS error | No | No | |
| Any other status, such as 409, 404 or 422 | No | No | |

- There are at most 10 retries, so 11 attempts. `Request.MaxRetries` changes this for calls built by hand.
- Every retry also takes a token from the client-side limiter.
- `rest.Config.Timeout` covers all attempts together, not each one.
- The final error is the last answer. If an earlier attempt failed in another way, the text ends with `error from a previous attempt: ...`.

**Why writes are not retried after a lost connection:** the server may have executed the request before the connection broke. The source says it plainly: write operations "are not idempotent". A second `POST` with `generateName` would create a second object. After such an error you do not know the result, so read the state again and decide.

**Why the header decides:** with `Retry-After` the server itself asks for another attempt, and says when. An eviction that a PodDisruptionBudget blocks shows the other case. It is also a 429, but normally without the header, so client-go returns it at once and the caller decides ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

## Typed clients

A **clientset** has one method per group and version, then one per resource:

```go
deploy, err := client.AppsV1().Deployments("shop").Get(ctx, "web", metav1.GetOptions{})
```

An empty namespace in `Deployments("")` means all namespaces, for list and watch. Each resource has the methods `Create`, `Update`, `Delete`, `DeleteCollection`, `Get`, `List`, `Watch`, `Patch` and `Apply`, and `UpdateStatus` and `ApplyStatus` where the type has a status.

The clients are generated by `client-gen` from the Go types. You can generate the same for your own custom resources, or use the dynamic client or controller-runtime.

> [!warning] An old typed client can delete new fields
> A typed client drops every field that its structs do not have. If it reads an object and sends it back with `Update`, those fields are gone. The API Concepts page warns about this for client-go. A program built with v0.34 that updates a Deployment on a v1.38 server can remove a setting introduced in between. Use `Patch` or `Apply`, which send only what you mean to change, or keep the library current.

## The dynamic client

The dynamic client needs a **GVR** (group, version, resource, the URL form of a type) and works with `unstructured.Unstructured`, a wrapper around `map[string]interface{}`.

```go
widgets := schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}

obj, err := dyn.Resource(widgets).Namespace("shop").Get(ctx, "blue", metav1.GetOptions{})
if err != nil {
	return err
}
size, found, err := unstructured.NestedInt64(obj.Object, "spec", "size")
if err != nil {
	return err
}
if !found || size < 3 {
	if err := unstructured.SetNestedField(obj.Object, int64(3), "spec", "size"); err != nil {
		return err
	}
	_, err = dyn.Resource(widgets).Namespace("shop").Update(ctx, obj, metav1.UpdateOptions{FieldManager: "widget-sizer"})
}
return err
```

What to know:

- **Unknown fields survive.** Everything the server sent is in the map. A generic tool that reads and writes objects should work this way.
- **Numbers are `int64` or `float64`.** If you put a plain `int` into the map, `DeepCopy` panics with `cannot deep copy int`. The same holds for a `[]map[string]interface{}`; use `[]interface{}`.
- **`found` matters.** `NestedInt64` returns 0 for a missing field. An error means that the field has another type.
- **You can convert.** `runtime.DefaultUnstructuredConverter.FromUnstructured` fills a typed struct, and `ToUnstructured` does the reverse. The way through a struct loses unknown fields again.
- **There is no compile-time help.** A misspelled field is stored in the map without complaint. Set `FieldValidation: metav1.FieldValidationStrict` in the options of a create, update or patch to have the server reject it. This works because the dynamic client sends JSON.

The **metadata client** takes a GVR as well and returns only `metadata`. It can get, list, watch, patch and delete, but not create or update. The garbage collector works like this, because it needs owner references of every type and nothing else.

## Discovery and the RESTMapper

A manifest says `kind: Deployment`. A URL needs `deployments`. The mapping between them is not a spelling rule that a client can compute. It is data that the server publishes through **discovery** ([[04 - The Kubernetes API - Objects, Groups and Versions]]).

**The aggregated format.** The discovery client asks `/api` and `/apis` with an `Accept` header for `APIGroupDiscoveryList` in `apidiscovery.k8s.io/v2` (stable since v1.30). Two requests return all groups, versions and resources. A server that does not know the format answers with the old one, and the client then fetches one more document per group version. KEP-3352 gives up to 80 requests as the reason for the change. The discovery client has its own defaults: a burst of 300 and a timeout of 32 seconds.

**Caches.** Discovery changes rarely, so clients cache it:

| Cache | Package | Becomes stale when |
|---|---|---|
| In memory | `discovery/cached/memory` | A type appears later. It never expires by itself |
| On disk | `discovery/cached/disk` | The time to live that the caller chose ends. kubectl uses this one |

**The RESTMapper** turns a kind into a GVR and a scope:

```go
cached := memory.NewMemCacheClientWithContext(client.Discovery())
mapper := restmapper.NewDeferredDiscoveryRESTMapperWithContext(cached)

mapping, err := mapper.RESTMappingWithContext(ctx, schema.GroupKind{Group: "example.com", Kind: "Widget"}, "v1")
if meta.IsNoMatchError(err) {
	mapper.ResetWithContext(ctx)
	mapping, err = mapper.RESTMappingWithContext(ctx, schema.GroupKind{Group: "example.com", Kind: "Widget"}, "v1")
}
if err != nil {
	return err
}
namespaced := mapping.Scope.Name() == meta.RESTScopeNameNamespace
```

The second attempt is not decoration. The mapper repeats discovery by itself only if its cache reports that it is not *fresh*. The memory cache reports itself as fresh as soon as it has been filled once, so a CustomResourceDefinition installed afterwards stays unknown until somebody calls `Reset`. The source notes that this client "will NOT resort to live lookups on cache misses". Limit how often you reset, because each reset causes a full discovery.

**Partial failure.** One broken aggregated API must not hide all others, so discovery can return results *and* an error. Test with `discovery.IsGroupDiscoveryFailedError`. The RESTMapper drops this error: a kind from the failed group then looks as if it did not exist ([[01 - API Aggregation and Other Extension Points]]).

## Changing objects

There are three ways to change part of an object. They differ in what happens when somebody else changes it too.

| | Read, then `Update` | `Patch` | `Apply` |
|---|---|---|---|
| Sends | The whole object | Only the difference | Every field you own |
| Needs a read first | Yes | No | No |
| Someone changed another field | 409, you retry | Works | Works |
| Someone changed the same field | 409, you retry | Overwrites silently, unless you add a condition | 409 that names the other manager, unless forced |
| New value may depend on the old one | Yes | Only with a JSON patch `test` | No |
| Object does not exist | 404 | 404 | Created |

### Update with retry

An update carries the `resourceVersion` of the object you read. If the object has changed since, the server answers 409. This is optimistic concurrency: nobody holds a lock, and the loser tries again.

```go
err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
	d, err := client.AppsV1().Deployments("shop").Get(ctx, "web", metav1.GetOptions{})
	if err != nil {
		return err
	}
	if d.Annotations == nil {
		d.Annotations = map[string]string{}
	}
	d.Annotations["example.com/reviewed"] = "true"
	_, err = client.AppsV1().Deployments("shop").Update(ctx, d, metav1.UpdateOptions{FieldManager: "shop-reviewer"})
	return err
})
```

The two ready-made backoffs in `util/retry/util.go`:

| Variable | Attempts | Waits between them, before jitter | Total wait | Meant for |
|---|---|---|---|---|
| `DefaultRetry` | 5 | 10, 10, 10, 10 ms | 40 to 44 ms | Several clients that change the same resource |
| `DefaultBackoff` | 4 | 10, 50, 250 ms | 310 to 341 ms | An unrelated change to an object that controllers manage actively |

Jitter adds up to 10% to each wait. When the attempts are used up, you get the last conflict error.

Rules for the function you pass:

- **Read inside it.** If you read outside, or from an informer's cache, all attempts send the same old version and fail.
- **Decide inside it.** Check again whether the change is still needed.
- **Do not clear `resourceVersion` to make the error go away.** For many built-in kinds an update without it is accepted unconditionally, and you overwrite somebody's change without a trace.
- **Do not use it around `Apply`.** An apply conflict is a 409 with the same reason, so `IsConflict` is true, but repeating the same request cannot solve it.

In a controller, return the error and let the queue call you again ([[01 - Controllers, Informers and the Reconciliation Loop]]).

### Typed server-side apply

With server-side apply you send the fields you want to own, and the server merges them and records you as their **field manager** ([[06 - Declarative Management and Server-Side Apply]]). A field you leave out means "I have no opinion", or "I give it up" if you owned it.

Ordinary Go structs cannot express this. A `HorizontalPodAutoscalerSpec` with only `minReplicas` set still encodes `maxReplicas: 0`, because required fields have no "unset" state. The package documentation uses this example, and warns that it tells the autoscaler to scale down to zero. So client-go generates a second family of types, the **apply configurations**, in which every field is a pointer. KEP-2155 chose builder functions over plain structs with pointers, among other reasons because enumeration values are awkward to turn into pointers.

```go
cfg := appsv1ac.Deployment("web", "shop").
	WithSpec(appsv1ac.DeploymentSpec().
		WithReplicas(5))

_, err := client.AppsV1().Deployments("shop").Apply(ctx, cfg, metav1.ApplyOptions{
	FieldManager: "shop-scaler",
	Force:        true,
})
```

The constructor fills in name, namespace, kind and version. The request is a `PATCH` with the content type `application/apply-patch+yaml`, and its body contains nothing but those four and `spec.replicas`.

**The field manager is an identity, and it must be chosen with care.**

| Choice | Result |
|---|---|
| Empty | `Apply` is refused: `fieldManager: Required value: is required for apply patch`. For `Update` and `Patch` the server uses the part of the user agent before the first `/`, so renaming your binary renames the manager |
| One stable name per reconcile loop | Right. The package documentation asks for a name unique to the loop |
| The same name for two loops that apply to one object | Each apply drops the fields that only the other one sends. The two fight |
| A name with a version or a pod name in it | After an upgrade, the old manager still owns its fields. A field that the new version no longer sends is never removed |

**Force.** The documentation strongly recommends that controllers always force conflicts on objects that they own and manage, because they cannot negotiate. A tool that a person runs should not force by default.

**Extract, modify, apply.** An older controller with many separate code paths may not be able to rebuild its complete intent. `appsv1ac.ExtractDeployment(deploy, "shop-scaler")` returns what this manager owns now, as an apply configuration that you can change and send. It reads `managedFields`. If a transform in your informer, or the alpha option `DropManagedFields`, has removed them, the result is almost empty, and applying it gives up everything you owned.

**The object may be gone.** Apply creates a missing object. For the Deployment above the server would refuse, because the spec is incomplete. For a ConfigMap you would create a new object that contains only your part.

## Reading collections

### Pages

A list without `limit` returns everything in one answer. The documentation's estimate is about 2 KiB per Pod as JSON, so 10,000 Pods make 20 MB, and the decoded objects need more. With `limit` the server sends a page and a `continue` token. All pages show the same moment ([[03 - Storage, Resource Versions and the Watch Cache]]).

```go
opts := metav1.ListOptions{Limit: 500}
for {
	page, err := client.CoreV1().Pods("").List(ctx, opts)
	if err != nil {
		return err
	}
	for i := range page.Items {
		inspect(&page.Items[i])
	}
	if page.Continue == "" {
		return nil
	}
	opts.Continue = page.Continue
}
```

A token stops working when its version is no longer available, by default after about 5 minutes according to the documentation. In v1.38.0 the real window is 5 to 10 minutes, as derived in [[03 - Storage, Resource Versions and the Watch Cache]]. The server then answers 410 with the reason `Expired`. The helper in `tools/pager` deals with this in two different ways:

| Method | Default page and buffer | If the token expires |
|---|---|---|
| `List` | 500 | Sends one full, unlimited list instead (`FullListIfExpired`) |
| `EachListItem` | 500, and up to 10 pages fetched in advance | Returns the error. You have already processed some items |

Two traps:

- `limit` is ignored when `resourceVersion` is `"0"` and the watch cache answers. You get everything at once.
- `EachListItem` does not clear `resourceVersion` for the second page, although `List` does. If you pass a version other than `"0"`, the second page fails with `specifying resource version is not allowed when using continue` (derived from `tools/pager/pager.go` and `staging/src/k8s.io/apiserver/pkg/storage/interfaces.go`). Leave the version empty.

### Which version you ask for

| `resourceVersion` in a get or list | Meaning | Use it for |
|---|---|---|
| Not set | The most recent state | The default, and every decision that must be right |
| `"0"` | Anything the server has cached, possibly old | Cheap reads where age does not matter |
| A value | For a get, at least as new as this. For a list, `resourceVersionMatch` chooses between at least as new (`NotOlderThan`) and exactly this (`Exact`) | Reading your own write from any server |

Never treat the string as a time, and do not compare the versions of two different resource types. Within one type, versions can be ordered as integers of any length (required for conformance since v1.35). Use `resourceversion.CompareResourceVersion` from `k8s.io/apimachinery/pkg/util/resourceversion`. Do not parse them into an `int64`.

## Following changes

### Informers from the client's side

An informer keeps a local copy of a collection. You read from it through a **lister**, without a request.

```go
factory := informers.NewSharedInformerFactoryWithOptions(client, 0, informers.WithNamespace("shop"))
deployments := factory.Apps().V1().Deployments()
lister := deployments.Lister()

factory.StartWithContext(ctx)
if err := factory.WaitForCacheSyncWithContext(ctx).AsError(); err != nil {
	return err
}

cached, err := lister.Deployments("shop").Get("web")
if err != nil {
	return err
}
mine := cached.DeepCopy()
```

- Call `Lister()` or `Informer()` **before** the start. The factory starts only what has been requested. Afterwards you must start it again.
- Wait for the sync. An empty cache looks like an empty cluster.
- Copy before you change. The lister returns a pointer into the shared cache.
- The cache lags behind the server. Use it to decide *what to look at*. For the write, rely on the conflict check.
- To stop, cancel the context **first** and then call `factory.Shutdown()`. It waits until all informers have ended, so without the cancellation it blocks for ever.

For types without Go structs use `dynamicinformer.NewDynamicSharedInformerFactory`, and for metadata only `metadatainformer.NewSharedInformerFactory`. The mechanism inside is described in [[01 - Controllers, Informers and the Reconciliation Loop]].

### The start is one request now

Since v1.35 informers request the initial state as part of the watch, a **streaming list**. In v1.38 this is stable on both sides, and the client gate `WatchListClient` is locked on. The server sends all existing objects as `ADDED` events, then a bookmark with the annotation `k8s.io/initial-events-end: "true"`, and then continues with live changes on the same connection. The server does not need to build one large response in memory. That was the reason for the change.

You do not get this from `List`. It is what reflectors and informers do. A client that declares that it does not support streaming, as all fake clientsets do, makes the reflector use the classic list.

### A bare watch, and when it is enough

A plain `Watch` call ends without warning: after the timeout, when the server restarts, or when the connection breaks. Choose a tool by what must survive:

| Tool (`tools/watch`) | Survives a closed stream | Survives 410 | Sees every change | Use for |
|---|---|---|---|---|
| `Watch` on a client | No | No | While it lasts | Almost nothing |
| `NewRetryWatcherWithContext`, `Until` | Yes | No, it stops with the error | Yes | Tests that check an order of events |
| `UntilWithSync` | Yes | Yes, it lists again | No, it may skip some | A command that waits for a state |
| Informer | Yes | Yes | No | Everything that runs for long |

`RetryWatcher` refuses to start from `""` or `"0"`. It needs the version of a list or an object.

If you do read a watch yourself, handle the error event. An expired watch arrives as an HTTP 200 whose stream contains an `ERROR` event with code 410:

```go
for event := range w.ResultChan() {
	if event.Type == watch.Error {
		err := apierrors.FromObject(event.Object)
		if apierrors.IsResourceExpired(err) || apierrors.IsGone(err) {
			return errStartAgainWithList
		}
		return err
	}
	handle(event)
}
return errWatchClosed
```

Test for both. `IsGone` alone is false for the reason `Expired`, although the HTTP code is the same.

## Errors: test by reason

An API error is a `*StatusError` that contains a `metav1.Status` with a `code`, a `reason` and a message. Test the reason with the helpers in `k8s.io/apimachinery/pkg/api/errors`, never the text. They also work on errors wrapped with `%w`.

| Helper | Code and reason | Typical cause | Correct reaction |
|---|---|---|---|
| `IsNotFound` | 404 `NotFound` | Deleted, or not yet created | Often fine. For a delete it means done |
| `IsAlreadyExists` | 409 `AlreadyExists` | Create of an existing name | Read it, and check that it is yours |
| `IsConflict` | 409 `Conflict` | Old `resourceVersion`, or an apply conflict | Read again and decide. For apply: force or give way |
| `IsInvalid` | 422 `Invalid` | Validation failed | Do not retry. Fix the object |
| `IsBadRequest` | 400 `BadRequest` | Malformed request or body | Do not retry |
| `IsUnauthorized` | 401 `Unauthorized` | Credential missing or expired | Renew it. In a pod, check that the token comes from the file |
| `IsForbidden` | 403 `Forbidden` | RBAC, quota or admission | Do not retry quickly. Report it |
| `IsResourceExpired` | 410 `Expired` | Old version or `continue` token | List again |
| `IsTooManyRequests` | 429 `TooManyRequests` | Overload, or an eviction blocked by a budget | Wait, see below |
| `IsServerTimeout`, `IsTimeout` | 500 `ServerTimeout`, 504 `Timeout` | The server gave up | The result of a write is unknown. Read, then decide |
| `IsServiceUnavailable` | 503 `ServiceUnavailable` | Server or aggregated API is down | Retry with backoff |
| `IsInternalError` | 500 `InternalError` | Includes failing webhooks | Retry with backoff |

`SuggestsClientDelay(err)` returns the number of seconds that the server asked for. A 409 has two reasons, so do not test the code alone.

By the time you see a 429 that carried `Retry-After`, client-go has already tried 11 times. Do not start again at once. Wait longer, or give the work back to a queue.

### Waiting helpers

`k8s.io/apimachinery/pkg/util/wait` contains the loops, so you do not have to write them:

- `PollUntilContextTimeout(ctx, interval, timeout, immediate, condition)` checks a condition at an interval. The condition returns `(done, err)`, and any error ends the loop. Return `false, nil` for an error that you want to tolerate.
- `ExponentialBackoffWithContext(ctx, backoff, condition)` waits longer each time. `Steps` is the maximum number of attempts, not of waits.
- The older `Poll`, `PollImmediate` and `PollUntil` are deprecated, because they hide the context's error.
- `wait.Interrupted(err)` tells you that the time ran out, rather than that the condition failed.

Polling is right for a short wait in a test or a command. For anything that runs continuously, use an informer.

## Feature gates of the library

client-go has its own feature gates. A program of your own sets them through environment variables named `KUBE_FEATURE_<Name>`:

```bash
KUBE_FEATURE_AtomicFIFO=false ./shop-scaler
```

They are read once, at the first use. The name is case-sensitive. A value that is not a boolean is ignored and logged, and so is an attempt to change a locked gate. Kubernetes components replace this mechanism, and use their `--feature-gates` flag instead. Your program can do the same with `features.ReplaceFeatureGates` (`features/envvar.go`, `features/features.go`).

| Gate (`features/known_features.go`) | Stage in v1.38 | Default | Effect |
|---|---|---|---|
| `WatchListClient` | Stable, locked | on | Informers start with a streaming list |
| `InOrderInformers` | Stable since 1.36, locked | on | Events are processed in the order of arrival |
| `InformerResourceVersion` | Stable since 1.35 | on | An informer can report the version it has reached |
| `WatchListClientConcurrentDecoding` | Beta since 1.38 | on | Decodes the initial stream in parallel |
| `AtomicFIFO`, `UnlockWhileProcessingFIFO` | Beta since 1.36 | on | Informer queue internals |
| `InOrderInformersBatchProcess` | Beta since 1.35 | on | Processes events in batches |
| `ClientsAllowCARotation` | Beta since 1.36 | on | Re-reads a CA file about every 5 minutes |
| `ClientsAllowTLSCacheGC` | Beta since 1.36 | on | Frees transports that nobody uses |
| `ClientsAllowConnectionPool`, `ClientsAllowConnectionPoolFailureAvoidance` | Beta since 1.38 | on | Makes `MinConnectionPoolSize` work, and tries another pool member if connecting fails |
| `ClientsAllowCBOR`, `ClientsPreferCBOR` | Alpha since 1.32 | off | CBOR (a binary form of JSON) in place of JSON |
| `ManagedFieldsOptOutClient` | Alpha since 1.38 | off | Makes `DropManagedFields` ask the server to leave out `managedFields`. The server needs `ManagedFieldsOptOut` |

## Testing with fake clients

`k8s.io/client-go/kubernetes/fake` contains a clientset that implements `kubernetes.Interface` in memory. Behind it is an **object tracker**, a map from resource, namespace and name to an object. Every call is also recorded as an *action*, and you can insert *reactors* that answer in its place.

```go
client := fake.NewClientset(&appsv1.Deployment{
	ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop"},
})
attempts := 0
client.PrependReactor("update", "deployments", func(clienttesting.Action) (bool, runtime.Object, error) {
	attempts++
	if attempts == 1 {
		gr := schema.GroupResource{Group: "apps", Resource: "deployments"}
		return true, nil, apierrors.NewConflict(gr, "web", errors.New("simulated"))
	}
	return false, nil, nil
})
```

This is the best use of a fake: produce an error that a real server rarely gives you, and check that your code survives it. Without such a reactor the retry path is never tested, because the fake never produces a conflict.

What the tracker does not emulate (from `testing/fixture.go`, `gentype/fake.go` and the generated clientset):

| A real server | The fake | The bug it hides |
|---|---|---|
| Fills defaults and validates | Stores what it gets | Invalid objects, reliance on defaults |
| Checks permissions and runs admission | Allows everything | Missing RBAC rules, webhook changes |
| Sets `resourceVersion`, `uid`, `generation` and timestamps | Leaves them as you wrote them | Logic based on `generation`, owner references with an empty UID |
| Refuses an old `resourceVersion` | Accepts every update | Lost updates |
| Turns `generateName` into a name | Stores an empty name. A second create gives `AlreadyExists` | Code that reads the generated name from the answer |
| Separates `status` and `spec` writes | `UpdateStatus` replaces the whole object | Writing `spec` through the status endpoint |
| Honours finalizers and grace periods, and collects dependents | Deletes at once, and only this object | Finalizer and ownership logic |
| Applies field selectors | Ignores them in lists. Watches ignore label selectors too | Selectors that are wrong |
| Honours `limit` and `continue` | Returns everything | Broken page loops |
| Does not store a dry run | Stores it | Dry runs that are not dry |
| Executes `DeleteCollection` | Does nothing and reports success | Clean-up that never happens |

There are two constructors. `NewSimpleClientset` treats an apply as a strategic merge patch and fails if the object is missing. `NewClientset` tracks field managers, so apply works, including creation and conflicts. For custom resources this works only with a clientset that was generated for them with an embedded OpenAPI schema ([[03 - Code Generation and Typed Clients]]).

**Rule of thumb:** use fakes for the decisions of your own code, and a real API server for everything that depends on API behaviour. The envtest package starts one without nodes ([[04 - Writing Controllers with controller-runtime]]).

## Versions and compatibility

**The scheme.** `k8s.io/client-go` v0.x.y contains the code of Kubernetes v1.x.y. So v0.38.0 belongs to v1.38.0. Each release also has the tag `kubernetes-1.x.y`. The leading 0 is a statement: Go APIs may change in incompatible ways between minor versions. Such changes are usually not in the Kubernetes release notes. `CHANGELOG.md` in the library lists some of them. Keep `k8s.io/api`, `k8s.io/apimachinery` and `k8s.io/client-go` at the same version. v0.38.0 requires Go 1.27.

**Library and cluster.** The README does not state a maximum distance in versions. It describes what to expect:

| Relation | What works |
|---|---|
| Same minor version | The same features and API objects on both sides |
| client-go is newer | Everything both have. Your client may offer APIs that the server lacks, and calls to them give 404. New fields are dropped or rejected by the older server |
| The cluster is newer | Everything both have. New APIs and fields are invisible, and removed APIs give 404 |

The practical limits are therefore API removals ([[06 - Upgrades, Version Skew and API Deprecations]]) and the lost-field problem of `Update`. A client that uses only stable APIs works for many releases. Alpha APIs may vanish or change in any release.

**Maintenance.** The README promises at least six months for a branch, bug fixes but no new features. **Rule of thumb:** follow the oldest cluster version that you support or one version later, and run your integration tests against the oldest and the newest server.

## Leader election

`tools/leaderelection` lets several replicas agree on one active instance through a Lease. The package comment says that it "does not guarantee that only one client is acting as a leader". Give its Lease calls a client of their own, so that a busy workload client cannot use up the tokens a renewal needs. Everything else is in [[02 - Leader Election and Leases]].

## Other languages

The Client Libraries page lists nine languages as **officially supported**: C, .NET, Go, Haskell, Java, JavaScript, Perl, Python and Ruby. It says what that means: these libraries are "officially maintained by Kubernetes SIG API Machinery", the special interest group that also owns the API server's libraries. It does not say that they are equal in features, in release rhythm or in supported server versions. Check each repository for its own compatibility table.

The same page lists many **community-maintained** libraries, among them `kube` for Rust and the Fabric8 client for Java. They are "provided and maintained by their authors, not the Kubernetes team". That says who is responsible, not how good they are.

Whatever the language, ask the same questions, because the answers lie in the API and not in Go:

1. Does it read the service account token file again, or only once?
2. Does it have a client-side rate limit, and does it respect `Retry-After`?
3. Does it offer an informer or something similar that handles 410 and reconnects?
4. Can it do server-side apply without sending unset fields?
5. Does it keep unknown fields when it writes an object back?

For a small script, `kubectl` with JSON output or `kubectl proxy` with an HTTP library is often enough. The documentation describes the proxy as a sidecar for this purpose.

## Worked examples

> [!info] These examples are illustrative
> They were computed from the documentation and the v1.38.0 source code. Nothing was captured from a cluster. Latencies and object counts are assumptions.

### Example 1: a burst at the default limit

A program starts 100 goroutines, and each one gets one ConfigMap. `QPS` and `Burst` are unset, so the bucket holds 10 tokens and gains one every 200 ms. All requests go to core `v1`, so they share one bucket.

| Request | Leaves after |
|---|---|
| 1 to 10 | 0 s |
| 11 | (11 - 10) / 5 = 0.2 s |
| 50 | 40 / 5 = 8 s |
| 100 | 90 / 5 = **18 s** |

One request after the other is no better. With 20 ms per call, the tokens are gone after about 0.2 s, and the total is again about 18 s. The server was idle the whole time.

| Variation | Last request leaves after | Why |
|---|---|---|
| 50 ConfigMaps and 50 Deployments, limits unset | 40 / 5 = 8 s | Two group versions, two buckets |
| The same with `QPS: 5, Burst: 10` set explicitly | 18 s | One shared bucket |
| `QPS: 50, Burst: 100` | 0 s | The burst covers all |
| Each call has a deadline of 10 s, limits unset | About 60 are sent, about 40 fail at once | (n - 10) / 5 must stay below 10 |

The better fix is no request at all: one informer on ConfigMaps costs one request and then answers all 100 reads from memory.

### Example 2: what one informer start sends

An informer for Pods in all namespaces starts with an empty cache.

**The normal path in v1.38** is a single request:

```text
GET /api/v1/pods?allowWatchBookmarks=true&resourceVersionMatch=NotOlderThan&sendInitialEvents=true&timeout=7m12s&timeoutSeconds=432&watch=true
```

`timeoutSeconds` is random between 300 and 600. client-go sends the same value again as `timeout`. There is no `resourceVersion`, which asks for the most recent state.

```mermaid
sequenceDiagram
  participant I as Informer
  participant A as API server
  I->>A: "GET pods, watch=true, sendInitialEvents=true"
  A-->>I: "ADDED, once per existing Pod"
  A-->>I: "BOOKMARK, initial-events-end"
  Note over I: "replace the cache, HasSynced is true"
  A-->>I: "ADDED, MODIFIED, DELETED as they happen"
  A-->>I: "stream ends after 432 s"
  I->>A: "GET pods, watch=true, resourceVersion=last seen"
```

**The fallback path** is two requests:

```text
GET /api/v1/pods?limit=500&resourceVersion=0
GET /api/v1/pods?allowWatchBookmarks=true&resourceVersion=<from the list>&timeout=...&timeoutSeconds=...&watch=true
```

The `limit` has no effect here, because the version is `0` and the watch cache answers.

| A controller with 10 informers | Requests at start | Tokens taken from the client-side limiter |
|---|---|---|
| Streaming | 10 | 0 |
| Fallback | 20 | 10, one per list |

After that, each informer opens a new watch every 5 to 10 minutes. That is 6 to 12 requests per hour and type, whatever the number of objects.

### Example 3: conflict retry in numbers

One attempt with `RetryOnConflict` is a `GET` and a `PUT`. Assume 10 ms for each.

| | Requests | Time |
|---|---|---|
| No conflict | 2 | 20 ms |
| One conflict | 4 | 40 ms + 10 ms wait = 50 ms |
| All five attempts of `DefaultRetry` fail | 10 | 100 ms + 40 to 44 ms = about 145 ms |
| All four attempts of `DefaultBackoff` fail | 8 | 80 ms + 310 to 341 ms = about 400 ms |

Two conclusions:

- A complete failure costs 10 requests, which is the whole default burst if both go to the same bucket. Whatever your program does next in that group version waits 200 ms per request.
- Suppose `N` clients read and write in step. In each round exactly one update wins. In the worst case five rounds serve five clients, so with more than five, somebody runs out of attempts. If this happens, more retries are the wrong answer. Use a patch or an apply, or stop having many writers for one object.

### Example 4: polling or watching

200 agents each need to know about Pods in a cluster with 5,000 Pods of about 2 KiB. 20 Pods change per second.

| | Poll the full list every 5 s | Watch |
|---|---|---|
| Requests per second, all agents | 200 / 5 = 40 | About 0.3 to 0.7 (one per 5 to 10 minutes each) |
| Data per second, all agents | 40 × 5,000 × 2 KiB = about 390 MiB | 200 × 20 × 2 KiB = about 8 MiB |
| Delay until a change is seen | Up to 5 s | Normally far below a second |
| Changes that are missed | Everything that comes and goes within 5 s | None while connected. After a gap, the state is still correct |

If each agent needs only the Pods of its own node, a field selector on `spec.nodeName` reduces the watch traffic by about the number of nodes.

### Example 5: the wrong field manager

Version 1 of a tool applies `spec.replicas` and the annotation `example.com/team` as the manager `scaler-v1`. Version 2 no longer needs the annotation, and its author put the version into the name: `scaler-v2`.

| Step | Owner of `replicas` | Owner of the annotation |
|---|---|---|
| v1 applies both | `scaler-v1` | `scaler-v1` |
| v2 applies `replicas: 5`, forced, value changed | `scaler-v2` | `scaler-v1` |
| Result | Correct | **The annotation stays for ever** |

With one constant name, the second apply would have left out a field that the same manager owned before. The server would then have removed the annotation. To repair the object, apply once as `scaler-v1` with only the identifying fields.

## Good practice

- **Create each client once and share it.** Rule of thumb: every new clientset brings new, full token buckets, so a client per request switches off your own limit and builds 57 small clients each time. To test it, look for constructors in request handlers.
- **Set `UserAgent` and a fixed `FieldManager`.** Rule of thumb: audit logs, server-side flow control and `managedFields` can only name you if you have a name. To test it, look at `metadata.managedFields` of an object that you changed.
- **Set `QPS` and `Burst` on purpose.** Rule of thumb: the default suits a small tool, not a controller. To test it, measure the limiter's waiting time.
- **Pass a context with a deadline to every call that is not a watch.** Rule of thumb: there is no default timeout. To test it, block the API server's address in a test network, and check that the program notices.
- **Use an informer for repeated reads, and a page size for single large ones.** Documented: chunks reduce the size of each response and let you process results step by step.
- **Handle 410 and 429.** Documented: clients must be able to tolerate 410, and should respect `Retry-After` and use exponential backoff on 429.
- **Prefer apply for what you own, and force it in controllers.** Documented as strongly recommended for objects that the controller owns and manages.
- **Compare before you write.** Rule of thumb: an unchanged object needs no request. To test it, let the program idle and count its writes.
- **Handle server warnings.** Rule of thumb: a deprecation warning is the cheapest notice of a later removal. Warnings about deprecated APIs go to the log by default. In a test run, set `rest.Config.WarningHandlerWithContext` to a handler that collects them, and fail the build on them.

### Common mistakes and their price

| Mistake | Price |
|---|---|
| Polling with full lists | Load grows with clients × objects, and you still miss short-lived states (example 4) |
| Lists without a limit | One large answer in the memory of both sides, and up to 10 seats of server concurrency |
| `resourceVersion: "0"` where correctness matters | You may read a state older than one you have already seen |
| Updating from an informer's cached object in a retry loop | Every attempt fails with 409 |
| Clearing `resourceVersion` after a 409 | Somebody else's change is lost silently |
| Reading a watch without handling `ERROR` and the end of the stream | The program goes on with a state that never changes again |
| A tight loop around a 429 | 11 more requests each time, at the worst moment |
| A new client or informer per request | No effective rate limit, and with informers a full copy of the data and an open stream each time |
| An unstable or shared field manager | Fields that are never cleaned up, or two loops that undo each other (example 5) |

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| The program is slow, the API server is idle, the log says `client-side throttling, not priority and fairness` | The client-side limiter | Use a cache, then raise `QPS` and `Burst` |
| `rate: Wait(n=1) would exceed context deadline` | The same, together with a short deadline | The same. This is not a server timeout |
| `burst is required to be greater than 0 when RateLimiter is not set and QPS is set to greater than 0` | Only `QPS` was set | Set `Burst` too |
| `unable to load in-cluster configuration, KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT must be defined` | Not running in a pod | Use a kubeconfig for local runs |
| Works for hours, then only 401 | The token was copied as a string | Set `BearerTokenFile` |
| `the object has been modified; please apply your changes to the latest version and try again` | Normal conflict | Read again and retry |
| The same after all retries | The function reads from a cache, or there are too many writers | Read live, or use apply |
| A watch ends after exactly N seconds, or an informer never syncs | `rest.Config.Timeout` is set | Remove it, and use contexts |
| `no matches for kind ...` right after a CustomResourceDefinition was installed | Cached discovery | Reset the mapper |
| A field disappears whenever your tool writes | An old typed client, or a shared field manager | Update the library, patch, or separate the managers |
| `cannot deep copy int` | Plain Go integers in an `Unstructured` | Use `int64` |
| A page loop fails with 410 | Processing took longer than the token lives | Smaller work per page, or start again |
| Tests pass, the cluster answers 422 or 403 | The fake client checks nothing | Test against a real API server |

## Debugging

**See the requests.** client-go logs through klog. At verbosity 6 it logs each request with its result and duration, and at 8 also bodies. A program must register the klog flags to offer `-v`. Set the level before you create the client, because the logging layer is added at that moment and only from level 6 up. The levels are described in [[05 - kubectl and kubeconfig]].

**Find the throttle.** The message is `Waited before sending request`, with a `delay` and a `reason`:

| `reason` | Meaning |
|---|---|
| `client-side throttling, not priority and fairness` | Your own limiter |
| `retries: ..., retry-after: ...s - retry-reason: due to server-side throttling, FlowSchema UID: ...` | The server sent 429. The UID leads to the FlowSchema |
| `... retry-reason: due to retryable error, error: ...` | A broken connection on a `GET` |

Waits above 50 ms are logged at verbosity 3. Waits above one second also appear at the default verbosity, but at most once in 10 seconds. A single line can therefore stand for hundreds of slow requests.

**Metrics.** client-go only defines hooks. The series below exist if the program registers them, as Kubernetes components do through `k8s.io/component-base/metrics/prometheus/restclient`. All are alpha:

| Metric | Question it answers |
|---|---|
| `rest_client_rate_limiter_duration_seconds` | How long do requests wait for the client's own limiter? |
| `rest_client_requests_total`, by code and method | How many 409, 429 and 5xx answers, and `<error>` for none at all? |
| `rest_client_request_retries_total` | How much of the traffic is retries? |
| `rest_client_request_duration_seconds` | How long do calls take? This includes the wait for the limiter and all retries |
| `rest_client_transport_create_calls_total` | Are transports reused (`hit`), or created all the time (`miss`, `uncacheable`)? |

**Look from the other side.** The API server's audit log shows the user agent, verb and URL of every request ([[03 - Events, Audit Logs and Tracing]]). It answers "is it really a watch?" and "how often does it list?" without access to the program.

**Questions in order.** Did the request leave the process? Look at the limiter and the connection. Did it reach the handler? Look for 401, 403 and 429. Was the content refused? Look for 409 and 422. Was it accepted but has no effect? Then the answer is in `managedFields` or in another controller.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Officially supported languages | Nine (Client Libraries). Six, without C, Perl and Ruby (Access Clusters Using the Kubernetes API) | Not decidable from the code | The two pages disagree. This file uses the dedicated page |
| Which tag to install | `go get k8s.io/client-go@kubernetes-<version>` (Access Clusters Using the Kubernetes API) | `README.md` recommends the `v0.x.y` tags for v1.17 and later. Both point to the same code | Use `v0.38.0` |
| Where the Go types are | "client-go defines its own API objects" (same page) | They are in the module `k8s.io/api` (`go.mod`) | Import objects from `k8s.io/api`, and clients from client-go |
| Port variable in a pod | `KUBERNETES_SERVICE_PORT_HTTPS` (Accessing the Kubernetes API from a Pod) | `InClusterConfig` reads `KUBERNETES_SERVICE_PORT` (`rest/config.go`) | If you set these by hand, for example in a test, set the second one |
| Compatibility matrix | The table in `README.md` ends at 1.34 | The tag is v0.38.0 | Use the meaning of the symbols, not the rows |
| Errors in `RetryOnConflict` | The code comment says that the error must be returned unwrapped (`util/retry/util.go`) | `IsConflict` also finds wrapped errors (`staging/src/k8s.io/apimachinery/pkg/api/errors/errors.go`) | Wrapping with `%w` works. Wrapping with `%v` does not |
| Fake client and informers | The example's comment says that writes between the list and the watch are missed (`examples/fake-client/main_test.go`) | The tracker keeps list versions and replays later changes to the new watch (`testing/fixture.go`) | The extra synchronization in the example is no longer needed for the built-in tracker |

## Checklist

- [ ] One client per process and configuration, created at start-up.
- [ ] `UserAgent`, `QPS`, `Burst` and `FieldManager` are set on purpose.
- [ ] `rest.Config.Timeout` is not set on a client that watches. Other calls have a context with a deadline.
- [ ] In a pod, the token comes from the file.
- [ ] Repeated reads come from an informer, and large single reads use pages.
- [ ] Every read-modify-write reads again on conflict, or is an apply.
- [ ] Errors are tested with the helpers, never by text.
- [ ] Lost connections on writes lead to a new read, not to a blind retry.
- [ ] 410 leads to a new list, and 429 to a longer wait.
- [ ] Cached objects are copied before they are changed.
- [ ] Tests simulate conflicts, and API behaviour is tested against a real API server.
- [ ] The version of client-go fits the oldest and the newest cluster that you support.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Feel the throttle.** Goal: tell the two kinds of throttling apart. Write a program that reads 100 ConfigMaps in parallel with default settings, and measure when each call returns. Then set `QPS` and `Burst` explicitly to the default values and spread the calls over two API groups. Observe how the total time changes, and explain it.
2. **Lose an update.** Goal: see what the conflict protects. Let two programs add different annotations to one object, first with a correct retry loop, then with the `resourceVersion` cleared. Observe which annotations survive in each case.
3. **Count an informer's requests.** Goal: check example 2. Start an informer with the request log turned on, and let it run for 15 minutes. Observe the parameters of the first request and of the ones that follow.
4. **Catch the fake.** Goal: know the limits of your tests. Write a unit test that passes with a fake clientset although a real server would reject the operation. Find three different reasons.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Client Libraries: `/docs/reference/using-api/client-libraries/`
- Kubernetes API Concepts: `/docs/reference/using-api/api-concepts/`
- Server-Side Apply: `/docs/reference/using-api/server-side-apply/`
- Accessing the Kubernetes API from a Pod: `/docs/tasks/run-application/access-api-from-pod/`
- Access Clusters Using the Kubernetes API: `/docs/tasks/administer-cluster/access-cluster-api/`
- The Kubernetes API (discovery): `/docs/concepts/overview/kubernetes-api/`
- Feature Gates (`WatchListClient`, `WatchListClientConcurrentDecoding`): `/docs/reference/command-line-tools-reference/feature-gates/`
- Introducing Feature Gates to Client-Go (blog, 2024-08-12): `/blog/2024/08/12/feature-gates-in-client-go/`

KEPs (the GitHub repository `kubernetes/enhancements`):

- KEP-1040, Priority and Fairness for API Server Requests (relation to client-side limits)
- KEP-2155, Apply for client-go's typed client (stable in v1.21)
- KEP-3157, Allow informers for getting a stream of data instead of chunking (stable in v1.38)
- KEP-3352, Aggregated Discovery (stable in v1.30)
- KEP-5958, Client Opt-out for managedFields in API Response (alpha in v1.38)

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0, under `staging/src/k8s.io/client-go/`:

- `README.md`, `INSTALL.md`, `CHANGELOG.md`, `go.mod`
- `rest/config.go`, `rest/client.go`, `rest/request.go`, `rest/with_retry.go`, `rest/transport.go`
- `transport/cache.go`, `transport/connection_pool.go`, `transport/ca_rotation.go`, `transport/round_trippers.go`, `transport/token_source.go`, `plugin/pkg/client/auth/`
- `util/flowcontrol/throttle.go`, `util/retry/util.go`, `util/apply/apply.go`
- `kubernetes/clientset.go`, `gentype/type.go`, `gentype/fake.go`, `dynamic/simple.go`, `metadata/interface.go`
- `discovery/discovery_client.go`, `discovery/aggregated_discovery.go`, `discovery/cached/`, `restmapper/discovery.go`
- `applyconfigurations/doc.go`, `applyconfigurations/apps/v1/deployment.go`
- `tools/clientcmd/client_config.go`, `tools/cache/reflector.go`, `tools/pager/pager.go`, `tools/watch/`, `tools/leaderelection/leaderelection.go`, `informers/factory.go`
- `features/known_features.go`, `features/envvar.go`, `features/features.go`
- `testing/fixture.go`, `testing/fake.go`, `kubernetes/fake/clientset_generated.go`, `examples/`

Elsewhere in the same repository:

- `staging/src/k8s.io/apimachinery/pkg/`: `api/errors/errors.go`, `util/wait/backoff.go`, `util/wait/poll.go`, `util/net/http.go`, `util/resourceversion/`, `runtime/converter.go`, `apis/meta/v1/unstructured/helpers.go`, `apis/meta/v1/validation/validation.go`
- `staging/src/k8s.io/apiserver/pkg/`: `endpoints/handlers/create.go` (default field manager), `storage/interfaces.go` (list options), `server/secure_serving.go` (HTTP/2 streams)
- `staging/src/k8s.io/component-base/metrics/prometheus/restclient/metrics.go`, `pkg/registry/core/pod/storage/eviction.go`, `vendor/golang.org/x/time/rate/rate.go`

## Self-check questions

1. A tool with default settings sends 60 `GET` requests for Pods at once. When does the last one leave, and which component delayed it?
2. Why can setting `QPS: 5` and `Burst: 10` make a program slower than leaving both unset?
3. A `POST` fails with "connection reset by peer". Why does client-go not retry it, and what should you do?
4. Your `RetryOnConflict` loop fails five times in a row, although only one other client writes to the object, about once a minute. What is the likely bug?
5. Why does server-side apply have its own Go types?
6. How many requests does an informer send when it starts on v1.38, and what marks the end of the initial state?
7. Your unit test with a fake clientset calls `DeleteCollection` and gets no error. What does this prove?
8. Your program finds a kind through a RESTMapper with a memory cache. The CustomResourceDefinition was installed one minute after the start. What happens, and what is the fix?

> [!success]- Answers
> 1. After (60 - 10) / 5 = 10 seconds. The client-side limiter in the program delayed it. The API server did not see the request before.
> 2. Without values, each group-version client inside the clientset has its own bucket. With an explicit `QPS`, the clientset creates one bucket for all of them.
> 3. The server may have executed the request before the connection broke, and writes are not idempotent. Read the current state, for example by name, and then decide whether to send it again.
> 4. The function does not read the object live. It probably reads it outside the function or from an informer's cache, so each attempt sends the same old `resourceVersion`.
> 5. In the ordinary structs a required field always has a value, such as 0. Apply must be able to leave a field out, because every field that is sent is a claim of ownership. In the apply configurations every field is a pointer and can be unset.
> 6. One, a watch with `sendInitialEvents=true`. A bookmark event with the annotation `k8s.io/initial-events-end: "true"` marks the end.
> 7. Nothing. The tracker does not implement this action. The fake returns success and deletes nothing.
> 8. The mapper returns a "no match" error, and goes on doing so, because the memory cache counts as fresh once it is filled. Call the mapper's reset after a no-match error, with a limit on how often.

**Next:** [[03 - Code Generation and Typed Clients]]
