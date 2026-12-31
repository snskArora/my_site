#kubernetes #extending #internals

# Building an Extension API Server

> [!abstract] What you will learn
> - What an extension API server can do that a CustomResourceDefinition cannot, and what you pay for it.
> - How to build a server on `k8s.io/apiserver` in four stages: the smallest one that works, a resource computed on request, a resource in etcd, and a resource whose data lives in another system.
> - What each `rest.Storage` interface gives to clients, shown with the real answer when it is missing.
> - What `resourceVersion`, bookmarks and the error 410 must mean, and how a real informer goes wrong, often silently, when you break the rules.
> - How to test the server behind a real aggregator without a cluster network, including delegated authentication and authorization.
> - What the library gives you for admission, fairness, audit, metrics and health, and what you must switch on yourself.
> - How to rotate certificates, shut down without silent watches, run several replicas, and upgrade the library.

## Summary

An **extension API server** is your own HTTPS server that owns one or more API group versions. The main API server forwards requests to it. [[01 - API Aggregation and Other Extension Points]] explains that forwarding: the `APIService` object, the headers, the chain of trust and the `Available` condition. This chapter is about the server itself.

The library `k8s.io/apiserver` is the same code that kube-apiserver is built from. It gives you the filter chain, the HTTP handlers, patches, server-side apply, tables, discovery, OpenAPI and an etcd storage layer. You supply three things: the types, a **storage** for each resource, and the wiring. That division leads to the main facts of this chapter:

1. **A storage is any Go value with the right methods.** The library looks at the value once, at start, and creates one route per interface it finds. A missing interface is a missing verb, with a 404 or a 405 for the client.
2. **Computed objects are easy, as long as nobody watches them.** `get` and `list` need no history. A watch does.
3. **A watch is a promise about order.** A client that comes back with version N must get every change after N, or the error 410. Anything else makes caches wrong without an error message.
4. **You must refuse for yourself.** The server must check identity and permission on its own, because its port can be reached without the aggregator.
5. **Some defaults do not suit a pod.** With the default settings, one open watch keeps the process alive for a minute after SIGTERM, and `/readyz` does not wait for the storages to fill.
6. **You take over a release cycle.** The library promises no compatibility. Between v0.37 and v0.38, the code of this chapter broke in three places.

If a CRD can do the job, use a CRD ([[01 - Custom Resources and CRDs]]). The next section shows how to decide.

### What was run

Everything here was compiled and tested. All output is real. It is shortened only where the text says so, and long JSON answers are cut to the fields that matter.

| Item | Version or value |
|---|---|
| Libraries | `k8s.io/apiserver`, `apimachinery`, `api`, `client-go`, `component-base`, `kube-aggregator`, `code-generator`: all v0.38.0 |
| Main API server and etcd | kube-apiserver v1.38.0 and etcd 3.7.3 as local processes on 127.0.0.1, started by envtest from controller-runtime v0.25.3 |
| Go | 1.27.4 |
| Tests | 29 test functions with their subtests, all passing, and passing again with the race detector |
| Machine | Laptop, AMD Ryzen 7 7445HS, 14 GiB of memory, Linux 6.12, shared with other work |

**Not run:** a real cluster. envtest has no Service network, no pods, no kubelet and no built-in controllers. So the Deployment, its probes, the cluster IP and the deletion of a namespace were not exercised. The manifests were only sent to the API server with strict field validation. `kubectl` was not run either; the tests send the same HTTP requests.

## When it is worth its cost

### What a CRD cannot do

A CRD covers the common case: an object that a user writes, stored in the cluster's etcd, with a schema, CEL rules, `status` and `scale`. The page "Custom Resources" compares both ways feature by feature. Only these rows are reasons to write a server:

| You need | Why a CRD cannot do it | In this chapter |
|---|---|---|
| Objects that are **computed** when somebody reads them | A custom resource exists only if somebody wrote it to etcd | `namespacereports` |
| Data that **another system owns** | The same. A copying controller would write every change to etcd, and would always lag | `queues` |
| A **subresource** other than `status` and `scale` | The schema of a CRD knows only these two | `namespacereports/csv` |
| Another **protocol or media type** on a Kubernetes path: a stream, a file, WebSocket, protobuf | Custom resources are served as JSON and YAML, by the standard handlers only | `namespacereports/csv` |
| Object names that are not DNS subdomain names | The API server checks the names of custom resources | Not shown |
| **Strategic merge patch** | It needs the Go types, which the API server does not have for custom resources | `budgets` |
| Your own **etcd**, for isolation or size | Custom resources share the cluster's | `budgets` |

And these are *not* reasons, although people often give them:

- **Complex validation.** CEL rules, admission policies and, at the end, a webhook cover it.
- **Fixed columns or selectable fields.** A CRD has `additionalPrinterColumns` and `selectableFields`.
- **Several versions.** A CRD needs a conversion webhook for this, which is still less work than a server.

The resource `budgets` in this chapter is an honest example of the second kind. Taken alone it should be a CRD. It is here because you must see what a stored resource needs, and because a server that exists anyway may well own one.

### What it costs

| Cost | How large |
|---|---|
| Code | The example has about 1,400 lines of Go without the types, the generated files and the tests. A CRD for `budgets` is one YAML file |
| A process on the request path | Its failures reach further than its own API: see "Deployment and availability" |
| Size | The stripped binary has 79 MiB and used 80 MB of memory at idle in the test. 116 flags, nearly all from the library |
| Upgrades | A new minor version of the library every four months, with changes that break compilation |
| Security | Its own port, certificates, permissions, audit log and fixes. The Go module graph has 190 modules |

**Rule of thumb:** name the row of the first table that you need, in one sentence. If you cannot, write a CRD. Test it: write the CRD first, and list what is missing after a day.

## The example

The group is `reports.example.com/v1alpha1`, the one that [[01 - API Aggregation and Other Extension Points]] registers. The server runs as `reports-api` in the namespace `reports-system`.

| Resource | Scope | Data comes from | Verbs |
|---|---|---|---|
| `namespacereports` | Cluster | Computed from the Pods of a namespace, for each request | `get`, `list` |
| `namespacereports/csv` | Cluster | The same, as text | `get` |
| `budgets`, `budgets/status` | Namespace | etcd | All |
| `queues` | Namespace | A message broker outside the cluster | `get`, `list`, `watch` |

```mermaid
flowchart LR
  C["Client"] --> A["kube-apiserver with aggregator"]
  A -- "front-proxy certificate, X-Remote-* headers" --> R["reports-api"]
  R -- "SubjectAccessReview, TokenReview" --> A
  R -- "watch Pods, Namespaces, policies" --> A
  R --> E["etcd"]
  R --> B["message broker"]
```

```text
reports/
  smallest/                 stage 1, one file
  cmd/reports-api/          the main function
  pkg/apis/reports/         types.go (internal), v1alpha1/, install/, validation/
  pkg/generated/openapi/    written by openapi-gen
  pkg/registry/             one storage per resource, and the table helper
  pkg/feed/                 list and watch for data that is not in etcd
  pkg/admission/            one admission plugin
  pkg/server/               options and wiring
  deploy/                   manifests
  test/                     tests behind a real aggregator
```

## Stage 1: the smallest server

This server installs the group with one resource that knows one verb. It checks nobody's identity, so it is for reading and for tests on 127.0.0.1 only. The storage:

```go
// hello is a storage with a single verb: get.
type hello struct{}

func (hello) New() runtime.Object     { return &reports.NamespaceReport{} }
func (hello) Destroy()                {}
func (hello) NamespaceScoped() bool   { return false }
func (hello) GetSingularName() string { return "namespacereport" }

func (hello) Get(ctx context.Context, name string, _ *metav1.GetOptions) (runtime.Object, error) {
	return &reports.NamespaceReport{ObjectMeta: metav1.ObjectMeta{Name: name}, Timestamp: metav1.Now()}, nil
}
```

And the server:

```go
func newServer(listener net.Listener) (*genericapiserver.GenericAPIServer, error) {
	// 1. The types, and the codecs that read and write them.
	scheme := runtime.NewScheme()
	install.Install(scheme)
	metav1.AddToGroupVersion(scheme, schema.GroupVersion{Version: "v1"})
	codecs := serializer.NewCodecFactory(scheme)

	// 2. The configuration, with defaults for nearly everything.
	config := genericapiserver.NewConfig(codecs)
	config.EffectiveVersion = compatibility.DefaultBuildEffectiveVersion()
	names := openapi.NewDefinitionNamer(scheme)
	config.OpenAPIConfig = genericapiserver.DefaultOpenAPIConfig(generatedopenapi.GetOpenAPIDefinitions, names)
	config.OpenAPIV3Config = genericapiserver.DefaultOpenAPIV3Config(generatedopenapi.GetOpenAPIDefinitions, names)

	// 3. HTTPS with a self-signed certificate, and no access control at all.
	serving := options.NewSecureServingOptions().WithLoopback()
	serving.Listener = listener
	serving.ServerCert.CertDirectory = "" // keep the generated pair in memory
	if err := serving.MaybeDefaultWithSelfSignedCerts("localhost", nil, []net.IP{net.IPv4(127, 0, 0, 1)}); err != nil {
		return nil, err
	}
	if err := serving.ApplyToConfig(config); err != nil {
		return nil, err
	}
	config.Authorization.Authorizer = authorizerfactory.NewAlwaysAllowAuthorizer()

	// 4. The server, and the group with its storage map.
	server, err := config.Complete(nil).New("smallest", genericapiserver.NewEmptyDelegate())
	if err != nil {
		return nil, err
	}
	group := genericapiserver.NewDefaultAPIGroupInfo(reports.GroupName, scheme, metav1.ParameterCodec, codecs)
	group.VersionedResourcesStorageMap["v1alpha1"] = map[string]rest.Storage{"namespacereports": hello{}}
	return server, server.InstallAPIGroup(&group)
}
```

A request for `/apis/reports.example.com/v1alpha1/namespacereports/shop` gives:

```json
{"kind":"NamespaceReport","apiVersion":"reports.example.com/v1alpha1","metadata":{"name":"shop"},"timestamp":"2026-12-29T16:10:21Z","pods":0,"cpu":"0","memory":"0"}
```

The storage returned a Go value without `kind` and `apiVersion`. The library converted it to `v1alpha1` and filled in both. The path `/` shows what else exists without any work: `/apis` with discovery, `/openapi/v2`, `/openapi/v3`, `/healthz`, `/livez`, `/readyz`, `/metrics`, `/statusz` and `/version`.

**What each part is for.** I removed one part at a time and ran the test again:

| Removed | Result |
|---|---|
| `metav1.AddToGroupVersion(..., "v1")` | `InstallAPIGroup` fails. The handlers decode `ListOptions` and its relatives in the version `v1` of the empty group |
| `EffectiveVersion` | Nil pointer panic in `Complete` |
| `OpenAPIV3Config` | `unable to get openapi models: OpenAPIV3 config must not be nil`. The models are also the type information for server-side apply |
| `OpenAPIConfig` | Starts. Only `/openapi/v2` is missing |
| `NamespaceScoped` on the storage | `"namespacereports" must implement scoper` |
| `GetSingularName` on the storage | `resource namespacereports must implement SingularNameProvider` |
| HTTPS (`ApplyToConfig`) | Exits: `cannot derive external address port without listening on a secure port.` |
| `Authorizer` | **Starts and allows everything.** The only sign is the log line `Authorization is disabled` |

> [!warning] Forgotten access control is not an error
> A nil authenticator or authorizer switches the check off. The log says `Authentication is disabled` and `Authorization is disabled`, and every request succeeds. The recommended options of stage 2 set both. Keep a test that sends an anonymous request and expects 403.

`WithLoopback` creates a second certificate and a random token for a client inside the process, the *loopback client*. The library needs it even here: `New` refuses a configuration without one.

## The types

A server needs its types twice: the **versioned** types that clients see (`v1alpha1`, with JSON tags) and the **internal** types that your own code works with. For one version this looks like duplication. The reason is the second version: storage, validation and admission are written once, against the internal type, and each version only brings a conversion ([[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]). A CRD project has no internal version.

```go
// Budget is an agreed amount of compute for one team in one namespace.
type Budget struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// Spec is the agreement.
	Spec BudgetSpec `json:"spec"`
	// Status is written by a controller through the status subresource.
	// +optional
	Status BudgetStatus `json:"status,omitempty"`
}

// BudgetSpec is the desired state.
type BudgetSpec struct {
	// Owner is the team that pays. It cannot be changed.
	Owner string `json:"owner"`
	// CPU is the agreed sum of CPU requests.
	CPU resource.Quantity `json:"cpu"`
	// Memory is the agreed sum of memory requests.
	Memory resource.Quantity `json:"memory"`
	// Action is Warn or Block. The default is Warn.
	// +optional
	Action BudgetAction `json:"action,omitempty"`
}
```

The tags in `doc.go` decide what is generated:

```go
// +k8s:openapi-gen=true
// +k8s:openapi-model-package=com.example.reports.v1alpha1
// +k8s:deepcopy-gen=package
// +k8s:conversion-gen=example.com/reports/pkg/apis/reports
// +k8s:defaulter-gen=TypeMeta
// +groupName=reports.example.com

// Package v1alpha1 is the version that clients see.
package v1alpha1
```

[[03 - Code Generation and Typed Clients]] explains each generator. What differs here from a CRD project:

- **conversion-gen** names the internal package as its peer. Its file registers itself in `localSchemeBuilder`.
- **defaulter-gen** is needed, because there is no CRD schema that sets defaults. You must register `RegisterDefaults` yourself.
- **openapi-gen** is needed, because there is no CRD from which the API server could build a schema.

```go
func init() {
	// The generated conversion file registers itself. The defaults do not.
	localSchemeBuilder.Register(addKnownTypes, RegisterDefaults, addFieldLabels)
}
```

`addFieldLabels` is easy to forget. The handler checks the names in a field selector *before* it calls your storage. My first version selected by `spec.owner` in the storage and nowhere else, and every such request failed:

```text
"spec.owner" is not a known field selector: only "metadata.name", "metadata.namespace"
```

```go
// addFieldLabels allows the field selector spec.owner. Without it, the request is refused before it reaches the storage.
func addFieldLabels(scheme *runtime.Scheme) error {
	return scheme.AddFieldLabelConversionFunc(SchemeGroupVersion.WithKind("Budget"), func(label, value string) (string, string, error) {
		switch label {
		case "metadata.name", "metadata.namespace", "spec.owner":
			return label, value, nil
		}
		return "", "", fmt.Errorf("field label not supported: %s", label)
	})
}
```

## The recommended options

Stage 1 set every part by hand. For a real server, `RecommendedOptions` is a set of option groups, each with flags, validation and an `ApplyTo` that fills the configuration.

| Group | Gives you | Talks to the main API server |
|---|---|---|
| `Etcd` | Storage for `genericregistry.Store`, the watch cache, encryption at rest, the health checks `etcd` and `etcd-readiness` | No |
| `SecureServing` | Port, certificate, TLS versions, the loopback client | No |
| `Authentication` | Front-proxy headers, client certificates, tokens by `TokenReview` | Yes |
| `Authorization` | `SubjectAccessReview`, with a cache of 10 seconds | Yes |
| `Audit` | Audit log file and webhook. Does nothing without a policy file | No |
| `Features` | Profiling, API priority and fairness | Yes: flow schemas |
| `CoreAPI` | A client and a shared informer factory for the main API server | Yes |
| `Admission` | Six plugins, see "Admission" | Yes: namespaces, webhook configurations, policies |
| `EgressSelector`, `Traces` | Outgoing proxies, tracing. Do nothing without a file | No |

Each group can be `nil`, and is then left out. A server without stored data sets `Etcd = nil`. `Admission` and `Features` need `CoreAPI`. Never set `Authorization` to `nil`: the library then allows every request (`authorization.go`, `ApplyTo`).

One group is **not** part of it: `ServerRunOptions`, with the request limits, timeouts, shutdown behaviour and compatibility versions. The sample API server leaves it out, and so has no flag for a clean shutdown. This server adds it:

```go
// Options is what flags can change.
type Options struct {
	Recommended *options.RecommendedOptions
	// Run holds limits, timeouts and the shutdown behaviour. RecommendedOptions does not include it.
	Run *options.ServerRunOptions
	// DemoBroker adds the resource queues with an in-memory broker.
	DemoBroker bool
	// Broker replaces the demonstration broker in tests.
	Broker queue.Broker
}
```

```go
// NewOptions returns the defaults of this server.
func NewOptions() *Options {
	o := &Options{
		Recommended: options.NewRecommendedOptions("/reports-api", Codecs.LegacyCodec(v1alpha1.SchemeGroupVersion)),
		Run:         options.NewServerRunOptions(),
	}
	admission.Register(o.Recommended.Admission.Plugins)
	o.Recommended.Admission.RecommendedPluginOrder = append(o.Recommended.Admission.RecommendedPluginOrder, admission.PluginName)
	return o
}
```

The first argument of `NewRecommendedOptions` is the etcd prefix, the second the codec that writes to etcd. It fixes the storage version.

```go
// Config turns the options into a configuration. It contacts the main API server.
func (o *Options) Config() (*Config, error) {
	errs := o.Recommended.Validate()
	errs = append(errs, o.Run.Validate()...)
	if err := utilerrors.NewAggregate(errs); err != nil {
		return nil, err
	}
	if err := o.Recommended.SecureServing.MaybeDefaultWithSelfSignedCerts("localhost", nil, []net.IP{net.IPv4(127, 0, 0, 1)}); err != nil {
		return nil, fmt.Errorf("creating self-signed certificates: %w", err)
	}
	c := genericapiserver.NewRecommendedConfig(Codecs)
	names := openapi.NewDefinitionNamer(Scheme)
	c.OpenAPIConfig = genericapiserver.DefaultOpenAPIConfig(generatedopenapi.GetOpenAPIDefinitions, names)
	c.OpenAPIConfig.Info.Title = "reports"
	c.OpenAPIV3Config = genericapiserver.DefaultOpenAPIV3Config(generatedopenapi.GetOpenAPIDefinitions, names)
	c.OpenAPIV3Config.Info.Title = "reports"
	if err := o.Run.ApplyTo(&c.Config); err != nil {
		return nil, err
	}
	if err := o.Recommended.ApplyTo(c); err != nil {
		return nil, err
	}
	config := &Config{Generic: c, Broker: o.Broker, QueueWindow: 1000}
	if o.DemoBroker {
		config.Broker = queue.NewMemoryBroker()
	}
	return config, nil
}
```

The order inside `Recommended.ApplyTo` matters to you in one way: `ExtraAdmissionInitializers` runs after the clients exist, so a plugin of your own can get a client or an informer there.

The function that builds the server is a map with one entry per path:

```go
// New builds the server. Each entry in the storage map is one resource or subresource.
func (c *Config) New() (*genericapiserver.GenericAPIServer, error) {
	pods := c.Generic.SharedInformerFactory.Core().V1().Pods()
	namespaces := c.Generic.SharedInformerFactory.Core().V1().Namespaces()
	// Informer() registers the informer now, so that the library starts it and waits for it in /readyz.
	podsSynced, namespacesSynced := pods.Informer().HasSynced, namespaces.Informer().HasSynced

	s, err := c.Generic.Complete().New("reports-api", genericapiserver.NewEmptyDelegate())
	if err != nil {
		return nil, err
	}

	report := &namespacereport.REST{
		Namespaces: namespaces.Lister(),
		Pods:       pods.Lister(),
		Synced:     func() bool { return podsSynced() && namespacesSynced() },
	}
	// Holds /readyz back until every storage is filled. The library collects the checks but does not run them.
	s.AddPostStartHookOrDie("storage-readiness", s.StorageReadinessHook.Hook)

	resources := map[string]rest.Storage{
		"namespacereports":     report,
		"namespacereports/csv": &namespacereport.CSV{Reports: report},
	}
	if c.Generic.RESTOptionsGetter != nil {
		budgets, status, err := budget.NewREST(Scheme, c.Generic.RESTOptionsGetter)
		if err != nil {
			return nil, err
		}
		resources["budgets"], resources["budgets/status"] = budgets, status
	}
	if c.Broker != nil {
		queues := queue.NewREST(c.Broker, c.QueueWindow)
		resources["queues"] = queues
		s.AddPostStartHookOrDie("follow-broker", func(hook genericapiserver.PostStartHookContext) error {
			go queues.Run(hook)
			return nil
		})
	}

	group := genericapiserver.NewDefaultAPIGroupInfo(reports.GroupName, Scheme, metav1.ParameterCodec, Codecs)
	group.VersionedResourcesStorageMap["v1alpha1"] = resources
	return s, s.InstallAPIGroup(&group)
}
```

The stages are visible in it. Without etcd and without a broker, it is the server of stage 2, and a test runs it in that form. The two `if` blocks add stages 3 and 4.

## Stage 2: a resource that is stored nowhere

`namespacereports` has one object per namespace, with the same name. It sums up the CPU and memory requests of the Pods that have not finished. The data comes from an informer cache that the server keeps anyway. To stay short, the example adds up only `spec.containers`. Init containers, sidecars, requests for the whole Pod and the overhead of a RuntimeClass are left out, so the scheduler may count more.

```go
// REST serves namespacereports from the informer caches for Namespaces and Pods.
type REST struct {
	Namespaces corelisters.NamespaceLister
	Pods       corelisters.PodLister
	// Synced is false until both caches are filled.
	Synced func() bool
}

var (
	_ rest.Storage              = &REST{}
	_ rest.Scoper               = &REST{}
	_ rest.SingularNameProvider = &REST{}
	_ rest.ShortNamesProvider   = &REST{}
	_ rest.Getter               = &REST{}
	_ rest.Lister               = &REST{}
)
```

The block of `var _` lines looks like decoration. It is the most useful part. The library finds interfaces with type assertions at run time, so a method with a slightly wrong signature is not an error: the verb just disappears. With these lines it is a compiler error.

```go
func (r *REST) List(ctx context.Context, options *metainternalversion.ListOptions) (runtime.Object, error) {
	if err := r.ready(); err != nil {
		return nil, err
	}
	label, field := labels.Everything(), fields.Everything()
	if options != nil && options.LabelSelector != nil {
		label = options.LabelSelector
	}
	if options != nil && options.FieldSelector != nil {
		field = options.FieldSelector
	}
	namespaces, err := r.Namespaces.List(label)
	if err != nil {
		return nil, err
	}
	slices.SortFunc(namespaces, func(a, b *corev1.Namespace) int { return strings.Compare(a.Name, b.Name) })
	list := &reports.NamespaceReportList{Items: []reports.NamespaceReport{}}
	for _, ns := range namespaces {
		if !field.Matches(fields.Set{"metadata.name": ns.Name}) {
			continue
		}
		report, err := r.compute(ns)
		if err != nil {
			return nil, err
		}
		list.Items = append(list.Items, *report)
	}
	return list, nil
}
```

```go
// ready turns "I do not know yet" into an error. Without it, the answer would be zero Pods.
func (r *REST) ready() error {
	if !r.Synced() {
		return apierrors.NewServiceUnavailable("the Pod cache is not filled yet")
	}
	return nil
}
```

Four decisions in this code are worth a reason:

- **`ready` refuses while the cache is empty.** A sum over an empty cache is 0, and 0 is a believable answer. An error is better than a wrong number.
- **The report for an unknown name is a 404**, taken from the Namespace, and not an empty report.
- **The labels of the namespace are copied.** So `-l team=shop` works on reports.
- **The list has no `resourceVersion`.** There is nothing honest to put there. This is the reason why the resource cannot offer a watch.

`GET .../namespacereports?labelSelector=team=shop`, asked for as a table and printed by the test:

```text
NAME        PODS        CPU         MEMORY      
report-shop 2           500m        512Mi       
```

### Tables

`kubectl get` does not know your type. It asks the server for a table with the header `Accept: application/json;as=Table;v=v1;g=meta.k8s.io,application/json` and prints what it gets. Every storage with a list must implement `TableConvertor`; `rest.NewDefaultTableConvertor` prints the name and the creation time. All three resources here share one helper:

```go
func (c Convertor) ConvertToTable(ctx context.Context, object, options runtime.Object) (*metav1.Table, error) {
	t := &metav1.Table{}
	if o, ok := options.(*metav1.TableOptions); !ok || !o.NoHeaders {
		t.ColumnDefinitions = c.Columns
	}
	row := func(obj runtime.Object) error {
		t.Rows = append(t.Rows, metav1.TableRow{Cells: c.Cells(obj), Object: runtime.RawExtension{Object: obj}})
		return nil
	}
	if !meta.IsListType(object) {
		m, err := meta.Accessor(object)
		if err != nil {
			return nil, err
		}
		t.ResourceVersion = m.GetResourceVersion()
		return t, row(object)
	}
	m, err := meta.ListAccessor(object)
	if err != nil {
		return nil, err
	}
	// Without these three, kubectl get --watch and paging lose their place.
	t.ResourceVersion, t.Continue, t.RemainingItemCount = m.GetResourceVersion(), m.GetContinue(), m.GetRemainingItemCount()
	return t, meta.EachListItem(object, row)
}
```

The comment marks the usual mistake. `kubectl get --watch` lists first and then watches from the version *in the table*. If your conversion drops it, the watch starts at the wrong place.

### A subresource with its own format

`Connecter` hands you the raw HTTP exchange after authentication, authorization and routing. Built-in subresources such as `pods/exec` use it.

```go
// CSV serves the subresource namespacereports/csv as plain text.
type CSV struct{ Reports *REST }

var _ rest.Connecter = &CSV{}

func (c *CSV) New() runtime.Object                               { return &reports.NamespaceReport{} }
func (c *CSV) Destroy()                                          {}
func (c *CSV) ConnectMethods() []string                          { return []string{http.MethodGet} }
func (c *CSV) NewConnectOptions() (runtime.Object, bool, string) { return nil, false, "" }
```

```go
func (c *CSV) Connect(ctx context.Context, name string, _ runtime.Object, _ rest.Responder) (http.Handler, error) {
	obj, err := c.Reports.Get(ctx, name, &metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	report := obj.(*reports.NamespaceReport)
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/csv")
		out := csv.NewWriter(w)
		out.Write([]string{"namespace", "time", "pods", "cpu", "memory"})
		out.Write([]string{report.Name, report.Timestamp.UTC().Format(time.RFC3339),
			strconv.Itoa(int(report.Pods)), report.CPU.String(), report.Memory.String()})
		out.Flush()
	}), nil
}
```

```text
200 text/csv
namespace,time,pods,cpu,memory
report-shop,2026-12-29T16:17:56Z,2,500m,512Mi
```

The answer went through the aggregator unchanged. For access control this is the resource `namespacereports/csv` with the verb `get`. A role for `namespacereports` alone does not include it.

## The storage interfaces one by one

The installer in `pkg/endpoints/installer.go` asks each storage about each interface and creates the matching routes. To see what a client loses, a test installs the same storage eight times, each time without one interface, and sends real requests:

| Missing interface | Request | Answer | What else is lost |
|---|---|---|---|
| `Getter` | GET one object | 405, `the server does not allow this method on the requested resource` | `patch` and `apply`, which read first |
| `Lister` | GET the collection | 405, the same text | `watch` as well: `?watch=1` is a GET on the collection |
| `Watcher` | GET with `?watch=1` | 405, `watch is not supported on resources of kind "nowatches.reports.example.com"` | Informers do not work |
| `Creater` | POST | 405 | But see below: apply can still create |
| `Updater` | PUT, PATCH | 405 for both | `edit`, `label`, `apply` |
| `GracefulDeleter` | DELETE one object | 405 | Objects survive the deletion of their namespace (derived, see below) |
| `CollectionDeleter` | DELETE the collection | 405 | Little: the namespace controller then deletes one by one (derived) |
| `TableConvertor` (storage with `get` only) | GET, only a table accepted | 406, `only the following media types are accepted: application/json, ...` | With JSON as second choice, as `kubectl` sends it: 200 and plain JSON |

**404 or 405?** If *no* verb exists on a path, the path itself does not exist, and the answer is 404 with `the server could not find the requested resource`. In stage 1, `GET /namespacereports` gives 404, because `hello` has neither list nor create. `DELETE /namespacereports/shop` gives 405, because `get` exists there.

Three results surprised me:

- **`Creater` is not the only way to create.** A server-side apply to a name that did not exist returned 201 on the storage *without* `Creater`. An apply calls `Update` with `forceAllowCreate` set, and the etcd store obeys. If a resource must not be created by users, refuse it in `Update` as well. The status storage below does so.
- **A `CollectionDeleter` without a `GracefulDeleter` panics at start**, with a nil pointer inside the installer.
- **Discovery shows the truth.** The `verbs` of the resource are computed from the same interfaces, so `kubectl api-resources -o wide` tells you what the installer found.

The verbs in discovery also decide which controllers look at your type (derived from the callers of `SupportsAllVerbs` in `pkg/controller`):

| Controller | Handles resources with | So without them |
|---|---|---|
| Namespace deletion | `delete` | Your namespaced objects are skipped and stay |
| Garbage collector | `delete`, `list`, `watch` | `ownerReferences` on your objects have no effect |
| Object count quota | `create`, `list`, `watch`, `delete` | `count/<resource>` is not even counted. With the verbs it is counted, but still not enforced, because the server has no ResourceQuota admission (see "Admission") |

The remaining interfaces:

| Interface | Purpose |
|---|---|
| `Storage` | `New` returns an empty object for decoding, `Destroy` closes connections at shutdown |
| `Scoper`, `SingularNameProvider` | Required for every resource, as stage 1 showed |
| `ShortNamesProvider`, `CategoriesProvider` | `kubectl get nsr`, `kubectl get all` |
| `GetterWithOptions` | A `get` with query parameters of its own, or with a path behind the name |
| `NamedCreater` | A `create` on a subresource, where the name is in the path |
| `Connecter` | Raw HTTP |
| `StorageWithReadiness` | A check that `/readyz` can wait for |
| `ResetFieldsStrategy` | Tells server-side apply which fields an endpoint ignores |

## Stage 3: a resource in etcd

For stored objects you do not write the verbs. `genericregistry.Store` has them all, and asks a **strategy** for every decision that depends on the type. [[01 - The API Server Request Path]] follows a request through the Store. Here is the other side, what you fill in:

```go
// NewREST connects the Store to etcd and returns both endpoints.
func NewREST(scheme *runtime.Scheme, getter generic.RESTOptionsGetter) (*REST, *StatusREST, error) {
	s := strategy{scheme, names.SimpleNameGenerator}
	store := &genericregistry.Store{
		NewFunc:                   func() runtime.Object { return &reports.Budget{} },
		NewListFunc:               func() runtime.Object { return &reports.BudgetList{} },
		DefaultQualifiedResource:  reports.Resource("budgets"),
		SingularQualifiedResource: reports.Resource("budget"),
		PredicateFunc:             match,

		CreateStrategy:      s,
		UpdateStrategy:      s,
		DeleteStrategy:      s,
		ResetFieldsStrategy: s,

		TableConvertor: toTable,
	}
	if err := store.CompleteWithOptions(&generic.StoreOptions{RESTOptions: getter, AttrFunc: getAttrs}); err != nil {
		return nil, nil, err
	}
	status := *store
	status.UpdateStrategy = statusStrategy{s}
	status.ResetFieldsStrategy = statusStrategy{s}
	return &REST{store}, &StatusREST{&status}, nil
}
```

### The strategy

```go
// PrepareForCreate drops what the user may not set and starts the generation.
func (strategy) PrepareForCreate(ctx context.Context, obj runtime.Object) {
	b := obj.(*reports.Budget)
	b.Status = reports.BudgetStatus{}
	b.Generation = 1
}

// PrepareForUpdate keeps the old status and counts changes of the spec.
func (strategy) PrepareForUpdate(ctx context.Context, obj, old runtime.Object) {
	b, o := obj.(*reports.Budget), old.(*reports.Budget)
	b.Status = o.Status
	if !apiequality.Semantic.DeepEqual(b.Spec, o.Spec) {
		b.Generation = o.Generation + 1
	}
}
```

The order of the calls is fixed: `PrepareForCreate`, `Validate`, `WarningsOnCreate`, `Canonicalize`. *Prepare* drops what the user may not decide, without an error. *Validate* reports what the user did wrong. A user who sends a `status` on create should not get an error, because people apply objects that they have exported before. The test sends `"status":{"observedGeneration":9}`, and the stored object has `"status":{}`.

`generation` is your job too. The API server only keeps the number. Count it up when the spec changes and never else, because controllers compare it with `observedGeneration`.

Validation runs on the internal type, after defaults, and collects every error:

```go
// ValidateBudget checks a new Budget.
func ValidateBudget(b *reports.Budget) field.ErrorList {
	errs := apivalidation.ValidateObjectMeta(&b.ObjectMeta, true, apivalidation.NameIsDNSSubdomain, field.NewPath("metadata"))
	spec := field.NewPath("spec")
	if b.Spec.Owner == "" {
		errs = append(errs, field.Required(spec.Child("owner"), "the team that pays"))
	}
	positive := func(q resource.Quantity, path *field.Path) {
		if q.Sign() <= 0 {
			errs = append(errs, field.Invalid(path, q.String(), "must be greater than zero"))
		}
	}
	positive(b.Spec.CPU, spec.Child("cpu"))
	positive(b.Spec.Memory, spec.Child("memory"))
	if a := b.Spec.Action; a != reports.BudgetWarn && a != reports.BudgetBlock {
		errs = append(errs, field.NotSupported(spec.Child("action"), a, []reports.BudgetAction{reports.BudgetWarn, reports.BudgetBlock}))
	}
	return errs
}
```

```text
422 Budget.reports.example.com "bad" is invalid: [spec.owner: Required value: the team that pays, spec.cpu: Invalid value: "-1": must be greater than zero, spec.action: Unsupported value: "Shout": supported values: "Warn", "Block"]
```

> [!warning] Validate the name yourself
> The library only checks that a name can be a path segment (derived from `ValidateCreate` in `rest/create.go`). Without `ValidateObjectMeta`, the name `Team_A` would be stored. The free choice of names is one of the listed advantages of an aggregated API, but tools and labels expect DNS names. Decide it on purpose, because you cannot tighten it later without breaking stored objects.

Four smaller methods decide behaviour that clients notice:

| Method | Value here | Effect in the test |
|---|---|---|
| `AllowCreateOnUpdate` | `false` | A PUT to an unknown name: 404 |
| `AllowUnconditionalUpdate` | `false` | A PUT without `resourceVersion`: 422, `metadata.resourceVersion: Invalid value: 0: must be specified for an update` |
| `WarningsOnCreate` | One text | A `Warning` header: `299 - "spec.action: Block stops new Pods as soon as the budget is used up"` |
| `GetResetFields` | `status` | See below |

### The status subresource

The same objects under a second path, with a second strategy: a copy of the Store whose `UpdateStrategy` is another one.

```go
// statusStrategy holds the rules for writes to budgets/status.
type statusStrategy struct{ strategy }

func (statusStrategy) PrepareForUpdate(ctx context.Context, obj, old runtime.Object) {
	b, o := obj.(*reports.Budget), old.(*reports.Budget)
	b.Spec = o.Spec
	metav1.ResetObjectMetaForStatus(&b.ObjectMeta, &o.ObjectMeta)
}

func (statusStrategy) ValidateUpdate(ctx context.Context, obj, old runtime.Object) field.ErrorList {
	return validation.ValidateBudgetStatusUpdate(obj.(*reports.Budget), old.(*reports.Budget))
}

func (statusStrategy) GetResetFields() map[fieldpath.APIVersion]*fieldpath.Set {
	return map[fieldpath.APIVersion]*fieldpath.Set{
		"reports.example.com/v1alpha1": fieldpath.NewSet(fieldpath.MakePathOrDie("spec"), fieldpath.MakePathOrDie("metadata")),
	}
}
```

A patch to `/status` that also changes `spec.cpu` and a label changed only the status. The generation stayed the same. A `status` in a patch to the main path was ignored in the same way.

`GetResetFields` exists for server-side apply ([[06 - Declarative Management and Server-Side Apply]]). The strategy silently resets fields. Without this method, the field manager would record that the client owns `spec` although its value was thrown away, and the next real owner would get a conflict.

```go
// Update passes forceAllowCreate=false on: a status without an object makes no sense.
func (r *StatusREST) Update(ctx context.Context, name string, info rest.UpdatedObjectInfo, create rest.ValidateObjectFunc, update rest.ValidateObjectUpdateFunc, _ bool, options *metav1.UpdateOptions) (runtime.Object, bool, error) {
	return r.store.Update(ctx, name, info, create, update, false, options)
}
```

An apply to `/budgets/none/status` returns 404. If the method passed the parameter on, the apply would create a Budget out of a status, as it did on the storage without `Creater`.

### What the Store gives you for nothing

All of this worked in the test without a line of code: defaulting (`action: Warn` appeared), strict field validation (`strict decoding error: unknown field "spec.acton"`), dry run, all four patch types including strategic merge, conflicts between field managers (`Apply failed with 1 conflict: conflict with "gitops": .spec.cpu`), finalizers with a two-step deletion, `deletecollection`, selectors and watches from the cache.

What it does not give you is **protobuf**. A client that accepts only protobuf gets 406, `object *v1alpha1.BudgetList does not implement the protobuf marshalling interface and cannot be encoded to a protobuf message`. The types would need generated protobuf code. A typed client for your group must therefore ask for JSON.

The key and the value in etcd (without `managedFields`):

```text
/reports-api/reports.example.com/budgets/stored/team
{"kind":"Budget","apiVersion":"reports.example.com/v1alpha1","metadata":{"name":"team","namespace":"stored","uid":"addbee97-8a2f-44ab-859c-f0960f064dbe","generation":1,"creationTimestamp":"2026-12-29T16:19:21Z"},"spec":{"owner":"shop","cpu":"1","memory":"1Gi","action":"Warn"},"status":{}}
```

The first part is the prefix from the options. The Store adds group and resource. The version in the value is the one of the codec that you gave to the options. In the tests, this server used the same etcd as the main API server, which is fine for a test. In production, sharing it means that a mistake here can fill the database of the whole cluster ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]).

## Stage 4: list and watch without etcd

The queues live in a message broker. A controller that copies each depth into a CRD would write to etcd at every message. Here the server keeps a copy in memory and serves it. `get` and `list` are simple again. The watch is the hard part, and most of the work in such a server.

### What `resourceVersion` must mean

A client-go informer, and so nearly every controller, relies on this contract ([[03 - Storage, Resource Versions and the Watch Cache]] has the rules of kube-apiserver):

1. **One order for all objects of the resource.** Each change gets a number, and a later change gets a higher one. **Documented:** for extension API servers a client must first check that the version is a decimal number, and may compare two of them only then. Use decimal numbers without leading zeros, and never `0`.
2. **The version of a list is a point in that order.** All items are true at that point.
3. **A watch from N delivers every change after N, once and in order.** If the server cannot do that any more, it answers 410, and the client reads the state again.
4. **A deletion is a change.** Its event carries the version of the deletion, not the last version of the object.
5. **Numbers must not start again**, neither after a restart nor on another replica.

Rule 5 decides the design. The order must come from the *source*, not from your process. A database sequence, the offset of a log or the revision of the other system works. A counter in memory does not. If the source has nothing of the kind, a start value from the clock, such as microseconds since 1970, keeps the numbers growing over a restart. But then only one replica may serve, because two replicas would number the same change differently.

### The log

The package `feed` keeps the current objects and a window of recent changes.

```go
// change is one step of the history. For a creation prev is nil, for a deletion obj is nil.
type change struct {
	rev       uint64
	prev, obj Object
}

// Log holds one resource.
type Log struct {
	newObject func() Object
	window    int
	// BookmarkEvery is the pause between two bookmarks on a quiet watch.
	BookmarkEvery time.Duration
	// Wait is how long a request waits for a revision that has not arrived yet.
	Wait time.Duration

	mu    sync.Mutex
	ready bool
	// rev is the revision of the last change. floor is the oldest revision a watch can continue from.
	rev, floor uint64
	// epoch grows when the source begins again with lower numbers.
	epoch   int
	items   map[string]Object
	history []change
	changed chan struct{} // closed and replaced at every change
}
```

```go
func (l *Log) apply(rev uint64, k string, obj Object) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if rev <= l.rev {
		return fmt.Errorf("revision %d is not after %d", rev, l.rev)
	}
	l.rev = rev
	if prev := l.items[k]; prev != nil || obj != nil {
		if obj != nil {
			obj.SetResourceVersion(format(rev))
			l.items[k] = obj
		} else {
			delete(l.items, k)
		}
		l.history = append(l.history, change{rev, prev, obj})
		if drop := len(l.history) - l.window; drop > 0 {
			l.floor = l.history[drop-1].rev
			l.history = slices.Clone(l.history[drop:])
		}
	}
	l.signalLocked()
	return nil
}
```

`floor` is the heart of rule 3. When a change leaves the window, `floor` moves to its revision. A client that has seen that revision can still continue. An older one cannot.

```go
// after returns the changes after a revision and a channel that is closed at the next one.
func (l *Log) after(epoch int, rev uint64) ([]change, <-chan struct{}, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if epoch != l.epoch || rev < l.floor {
		return nil, nil, apierrors.NewResourceExpired(fmt.Sprintf("too old resource version: %d (%d)", rev, l.floor))
	}
	i, _ := slices.BinarySearchFunc(l.history, rev+1, func(c change, r uint64) int {
		if c.rev < r {
			return -1
		}
		return 1
	})
	return l.history[i:], l.changed, nil
}
```

`Watch` handles the two ways in which a watch can start:

```go
// Watch follows the documented rules for resourceVersion and sendInitialEvents.
func (l *Log) Watch(ctx context.Context, namespace string, sel storage.SelectionPredicate, o *metainternalversion.ListOptions) (watch.Interface, error) {
	from, err := parse(o.ResourceVersion)
	if err != nil {
		return nil, err
	}
	w := &watcher{log: l, namespace: namespace, sel: sel, bookmarks: o.AllowWatchBookmarks, cursor: from, result: make(chan watch.Event)}
	l.mu.Lock()
	w.epoch = l.epoch
	l.mu.Unlock()
	if err := l.waitFor(ctx, from); err != nil {
		return nil, err
	}
	// The library sets SendInitialEvents for a watch without a version, so this one test is enough.
	if o.SendInitialEvents != nil && *o.SendInitialEvents {
		l.mu.Lock()
		w.initial, err = l.selectLocked(namespace, sel)
		w.cursor, w.epoch, w.sendInitial = l.rev, l.epoch, true
		l.mu.Unlock()
		if err != nil {
			return nil, err
		}
	} else if _, _, err := l.after(w.epoch, from); err != nil {
		return nil, err
	}
	ctx, w.stop = context.WithCancel(ctx)
	go w.run(ctx)
	return w, nil
}
```

- **With `sendInitialEvents`**: first the current objects as `ADDED`, then a marked bookmark, then the changes. This is the *streaming list* that every client-go informer tries first. The library also sets the field when a client sends a plain watch without a version or with `0`, so you must support it to support `kubectl get --watch` on one object.
- **With a version**: only the changes after it, or 410.

Each watcher then reads the log at its own speed:

```go
func (w *watcher) run(ctx context.Context) {
	defer close(w.result)
	defer w.stop()
	for _, obj := range w.initial {
		if !w.send(ctx, watch.Added, obj) {
			return
		}
	}
	w.initial = nil
	if w.sendInitial && !w.bookmark(ctx, true) {
		return
	}
	tick := time.NewTicker(w.log.BookmarkEvery)
	defer tick.Stop()
	for {
		changes, changed, err := w.log.after(w.epoch, w.cursor)
		if err != nil {
			status := err.(apierrors.APIStatus).Status()
			w.send(ctx, watch.Error, &status)
			return
		}
		for _, c := range changes {
			if event, obj := w.translate(c); event != "" && !w.send(ctx, event, obj) {
				return
			}
			w.cursor = c.rev
		}
		if len(changes) > 0 {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-changed:
		case <-tick.C:
			if !w.bookmark(ctx, false) {
				return
			}
		}
	}
}
```

There is no buffer per watcher that could fill up. A slow client falls behind, and if its position leaves the window, it gets the 410 as an `ERROR` event and starts again. It never delays another client.

### Selectors change events

A watcher with a selector must not see the raw changes:

```go
// translate turns a change into what this watcher must see. An object that starts to match is ADDED,
// one that stops to match is DELETED, whatever happened to it in the source.
func (w *watcher) translate(c change) (watch.EventType, runtime.Object) {
	was, _ := matches(c.prev, w.namespace, w.sel)
	is, _ := matches(c.obj, w.namespace, w.sel)
	switch {
	case is && was:
		return watch.Modified, c.obj.DeepCopyObject()
	case is:
		return watch.Added, c.obj.DeepCopyObject()
	case was:
		gone := c.prev.DeepCopyObject().(Object)
		gone.SetResourceVersion(format(c.rev))
		return watch.Deleted, gone
	}
	return "", nil
}
```

If a queue loses the label `team=a`, a client that watches `team=a` must see `DELETED`, or its cache keeps the object for ever. That is why a change stores the previous object too.

### Bookmarks

A bookmark is an event that carries only a version: "you have seen everything up to here". There are two uses, and one of them is not optional.

- **The end of the initial events.** The bookmark with the annotation `k8s.io/initial-events-end: "true"` tells the informer that its state is complete.
- **Progress on a quiet watch.** A client that selects a rare object would otherwise return with a very old version and get a 410 for nothing. The log sends one per minute.

### Most recent means asking the source

A `list` without a version asks for the most recent state. The copy in memory is a moment behind, and only the broker knows how far. So the storage asks for the newest revision, waits until its copy has reached it, and then answers:

```go
// atLeast returns the revision that an answer must have reached. A request without a version means "most
// recent", and only the broker knows what that is.
func (r *REST) atLeast(ctx context.Context, resourceVersion string) (string, error) {
	if resourceVersion != "" {
		return resourceVersion, nil
	}
	head, err := r.broker.Head(ctx)
	if err != nil {
		return "", apierrors.NewServiceUnavailable("the broker does not answer")
	}
	return strconv.FormatUint(head, 10), nil
}
```

```go
// waitFor lets a server that lags behind another one catch up for a moment.
func (l *Log) waitFor(ctx context.Context, want uint64) error {
	timeout := time.NewTimer(l.Wait)
	defer timeout.Stop()
	for {
		l.mu.Lock()
		ready, rev, changed := l.ready, l.rev, l.changed
		l.mu.Unlock()
		if !ready {
			return apierrors.NewTooManyRequests("the first state has not arrived yet", 1)
		}
		if want <= rev {
			return nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return ctx.Err()
		case <-timeout.C:
			// The 0 leaves out Retry-After. With it, client-go would repeat the same request up to ten times.
			return storage.NewTooLargeResourceVersionError(want, rev, 0)
		}
	}
}
```

The 0 at the end of the error is a lesson from a test. My first version copied the 1 that kube-apiserver uses, which becomes the header `Retry-After: 1`. client-go obeys this header by itself, below the informer: it repeated the *same* impossible request again and again, and had not recovered when the test gave up after 15 seconds. Without the header, the error reaches the informer at once, which then drops its old version. It recovered in 7 seconds, of which 6 were two waits of 3 seconds.

### Joining the parts

```go
// Run copies the broker's changes into the Log until ctx ends.
func (r *REST) Run(ctx context.Context) {
	wait.UntilWithContext(ctx, func(ctx context.Context) {
		err := r.broker.Follow(ctx, func(rev uint64, queues []*reports.Queue) {
			objs := make([]feed.Object, len(queues))
			for i, q := range queues {
				objs[i] = q
			}
			r.Log.Reset(rev, objs...)
		}, func(e Event) error {
			if e.Deleted {
				return r.Log.Delete(e.Revision, e.Queue.Namespace, e.Queue.Name)
			}
			return r.Log.Set(e.Revision, e.Queue)
		})
		if ctx.Err() == nil {
			klog.ErrorS(err, "Lost the broker, starting again with its full state")
		}
	}, time.Second)
}
```

`Reset` runs at start and whenever the connection to the broker was lost. The history is unknown then, so `floor` becomes the new revision, and clients that are behind get a 410. If the new revision is *lower* than the last one, the broker has begun again. Then `epoch` grows, and every open watch ends with a 410, wherever it was. The post-start hook in `New` starts `Run`.

## What an informer does when you break the rules

These tests use a real client-go informer against a real server. Each case starts with the queues `a=1` and `b=1`. The connection is cut. While it is down, `a` changes to 2 and `b` is deleted. Then the informer comes back.

| Server | Cache after the gap | Requests of the informer | Verdict |
|---|---|---|---|
| Correct | `a=2` | streaming list, `watch rv=3`: 200 | Continues where it was. No second list |
| Correct, but the gap is longer than the window | `a=2` | streaming list, `watch rv=3`: **410**, streaming list | The 410 repairs it |
| Refuses `sendInitialEvents` with 400 | `a=2` | streaming list: 400, `list rv=0`, `watch rv=3`, `watch rv=3` | Works, with one failed request at the start |
| Ignores the version and starts "now" | **`a=1 b=1`** | streaming list, `watch rv=3`: 200 | **Silent loss** |
| Sends no versions at all | **`a=2 b=1`** | streaming list, `watch rv=""` | **A deleted object stays** |
| Sends the objects, but no marked bookmark | empty | streaming list: 200 | **Never synced.** The controller never starts |

The three bad rows have one thing in common: **every request returned 200**. Nothing in the informer is wrong, and no log line of the server says so. After one more change (`c=1`), the caches were `a=1 b=1 c=1` and `a=2 b=1 c=1`: the watch looks alive, and the old error remains until that object changes again or the informer lists again.

- *Starts "now"* is what you get from a simple broadcaster that sends each event to everyone who is connected.
- *No versions*: with an empty version the library turns the watch into a new streaming list. Updates arrive again, but nobody tells the client what has disappeared in between.
- *No marked bookmark*: `HasSynced` was still false after 12 seconds. The only hint is one line in the log of the *client* after 10 seconds: `Warning: event bookmark expired`.

If you cannot implement the streaming list, refusing it is correct. An informer then falls back to a list and a watch.

### When the numbers start again

The second experiment replaces the server by one whose broker counts from 1 again. The informer holds version 24. The real state is now `a=7`, without `b`.

| New numbers | Informer | Requests |
|---|---|---|
| Still below 24 | `a=7` after 7 seconds | `watch rv=24`: 504, streaming list `rv=24`: 504, streaming list without a version: 200 |
| Already above 24 | **`a=1 b=1`, for ever** | `watch rv=24`: 200 |

In the first case the server can see that the client comes from a future it does not know. In the second case it *cannot*. The number 24 is valid in both histories, and it means something else in each. A server that was running all the time can notice the step back, as `epoch` does. A new process has nothing to compare with. That is why rule 5 is about the source.

### An informer on a resource without watch

What happens if somebody points an informer at `namespacereports`? It synced. Then it logged `Failed to watch` with the text `watch is not supported on resources of kind "namespacereports.reports.example.com"`, and started over. In 20 seconds it made 15 requests, five of them full lists, with growing pauses. So it works like bad polling. If you do not offer a watch, say so in the documentation of the API, and tell clients to list.

### A restart of the server

The next test restarts the real binary behind the aggregator. A client watches `budgets` as `kubectl get --watch` does: it lists once and watches once, from the version of the list.

| Moment | Client with one watch | Informer |
|---|---|---|
| SIGTERM | The watch ends at once, without an error | The same |
| Server is down | Requests get 503 | Three or four attempts with growing pauses |
| Server is back | **Nothing.** The command has ended | `watch rv=331`: 200, then a new streaming list. Complete again 11 to 32 s after the start |

`kubectl get --watch` does not reconnect (derived from `watch` in `kubectl/pkg/cmd/get/get.go`, which uses `UntilWithoutRetry`). It ends without an error message, and a script that waits for its output waits in vain. Programs should use an informer, or `RetryWatcher` from client-go.

The informer needed a new full state even though `budgets` is stored in etcd. The watch cache of the new process begins at the moment of the start and has no history, so the old version was answered with a 410 inside the open watch. **After a restart, informers on an etcd-backed resource read everything again**, unless nothing was written since their last event.

> [!danger] By default, a stopping server keeps watches open and silent
> With the default `--shutdown-watch-termination-grace-period=0`, the binary with two open watches needed **60 seconds** from SIGTERM to exit. The listener was closed at once, but the HTTP server waits for open connections up to the request timeout. In a pod, the kubelet kills the process after 30 seconds by default. During that time the watches of clients stay connected. In the test with `queues`, whose hook had already ended, a change one second after the stop had not reached the informer 10 seconds later. The informer had no reason to suspect anything.
>
> With `--shutdown-watch-termination-grace-period=10s` the server ended its watches at once and exited in less than 0.1 seconds. Always set it. The flag exists only if you add `ServerRunOptions`.

### Two replicas

Two servers follow the same broker. An informer is connected to the first one, which is stopped while the queue changes 199 times. The informer continued at the second one with `watch rv=2`: 200, saw the last change, and never read the full state. This is what the broker's own numbers buy. With one counter per process, the same move would be the second row of the table above.

## Behind a real aggregator

The tests so far would not find a wrong certificate or a missing permission. So the suite puts the server behind a real kube-apiserver.

### What envtest needs

envtest starts etcd and kube-apiserver, but it does not configure the aggregation layer. Three things are missing.

**1. A front-proxy certificate.** Without it, the aggregator has nothing to identify itself with. The suite makes a CA and a client certificate and passes the flags that kubeadm sets in a real cluster:

```go
	env = &envtest.Environment{UseExistingCluster: ptr.To(false)}
	env.ControlPlane.GetAPIServer().Configure().
		Set("proxy-client-cert-file", write("front-proxy-client.crt", cert)).
		Set("proxy-client-key-file", write("front-proxy-client.key", key)).
		Set("requestheader-client-ca-file", write("front-proxy-ca.crt", frontProxy.PEM)).
		Set("requestheader-allowed-names", "front-proxy-client").
		Set("requestheader-username-headers", "X-Remote-User").
		Set("requestheader-group-headers", "X-Remote-Group").
		Set("requestheader-extra-headers-prefix", "X-Remote-Extra-").
```

**2. A way to reach the Service.** There is no cluster network, so the cluster IP leads nowhere. An EndpointSlice cannot help either, because the API refuses loopback addresses in it. But the aggregator accepts one more type: for a Service of type `ExternalName` it connects to that name and the port *from the APIService*. So the Service points to `localhost`:

```go
func createService() {
	_, err := kube.CoreV1().Services(system).Create(context.Background(), &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: "reports-api"},
		Spec:       corev1.ServiceSpec{Type: corev1.ServiceTypeExternalName, ExternalName: "localhost"},
	}, metav1.CreateOptions{})
	must(err)
}
```

This works only while `--enable-aggregator-routing` is off. With it, the aggregator looks for endpoints and refuses the type. The certificate is still checked against `reports-api.reports-system.svc`, exactly as in a cluster.

**3. A real identity for the server.** It would be easy to give it the administrator's kubeconfig, and every missing permission would stay hidden. The suite applies the published `deploy/rbac.yaml`, asks for a token of the ServiceAccount and starts the server with that:

```go
// serviceAccountKubeconfig gives the server exactly the rights that deploy/rbac.yaml grants.
func serviceAccountKubeconfig() string {
	token, err := kube.CoreV1().ServiceAccounts(system).CreateToken(context.Background(), "reports-api", &authenticationv1.TokenRequest{}, metav1.CreateOptions{})
	must(err)
	c := clientcmdapi.NewConfig()
	c.Clusters["main"] = &clientcmdapi.Cluster{Server: admin.Host, CertificateAuthorityData: admin.CAData}
	c.AuthInfos["reports-api"] = &clientcmdapi.AuthInfo{Token: token.Status.Token}
	c.Contexts["main"] = &clientcmdapi.Context{Cluster: "main", AuthInfo: "reports-api"}
	c.CurrentContext = "main"
	path := filepath.Join(dir, "reports-api.kubeconfig")
	must(clientcmd.WriteToFile(*c, path))
	return path
}
```

At the end, a test reads the audit log of the main API server and fails if one request of `system:serviceaccount:reports-system:reports-api` was refused. It also prints what was used: `watch` on ten resources, `get` and `watch` on the one ConfigMap, and `create` on `tokenreviews` and `subjectaccessreviews`.

**What this cannot test:** cluster IPs, network policies, DNS, the kubelet's probes, and the Pods themselves.

### Who may call

The user `jane` in the group `shop-dev` asks for budgets. The same request is sent before and after she gets a role:

| Step | Main API server | Extension server |
|---|---|---|
| No role | 403, `User "jane" cannot list resource "budgets" in API group "reports.example.com" in the namespace "access-shop"` | Never sees the request |
| Role bound | 200, audit ID `c9b267c6-...`, `allow` | 200, audit ID `c9b267c6-...`, `allow`, user `jane`, groups `shop-dev` and `system:authenticated` |

The audit ID is the same on both sides, and so are the groups and the ID of her certificate in `extra`. Nothing in the code of this server mentions a user.

Then the test goes around the aggregator and connects directly:

| Request to the server's own port | Answer |
|---|---|
| No credential | 403 for `system:anonymous` |
| `X-Remote-User: jane`, no certificate | 403 for `system:anonymous`. The header is ignored |
| The same, with a certificate from another CA | 401 |
| The same, with a certificate from the right CA but another common name | 401. The log says `subject with cn=someone-else is not in the allowed list` |
| The same, with the front-proxy certificate | 200 as `jane` |
| `X-Remote-User: nobody`, front-proxy certificate | 403 for `nobody` |
| A wrong token | 401 |
| The token of a ServiceAccount with rights | 200 |

The second row is why delegated authentication exists, and the sixth is why delegated *authorization* does. A server that trusted the front to have checked everything would answer it with 200.

Without a credential, `/livez`, `/readyz` and `/version` were readable, and `/metrics`, `/openapi/v3`, `/debug/pprof/` and `/readyz/etcd` gave 403.

**A withdrawn permission lives longer behind the front.** After the RoleBinding was deleted, the main API server refused in 2 milliseconds. The extension server, asked directly, still allowed the request for 10 seconds, the lifetime of its cache. The flags are `--authorization-webhook-cache-authorized-ttl` and `...-unauthorized-ttl`.

### Discovery and OpenAPI

Right after the registration, the merged documents of the main API server contained the group:

- `/apis` in the aggregated format lists the resources with verbs, short names and the subresources `status` and `csv`.
- `/openapi/v3` has the entry `apis/reports.example.com/v1alpha1` with a hash. `kubectl explain` reads it.
- `/openapi/v2` contains `com.example.reports.v1alpha1.Budget`.

The descriptions are the Go comments of the `v1alpha1` types. A sentence that you write there is documentation for users.

## Admission

The admission plugins of kube-apiserver never see these objects. With `RecommendedOptions` your server runs its own chain: `NamespaceLifecycle`, `MutatingAdmissionPolicy`, `MutatingAdmissionWebhook`, `ValidatingAdmissionPolicy`, `AuthorizationConditionsEnforcer` and `ValidatingAdmissionWebhook`. They read their configuration from the *main* API server.

| Tested | Result |
|---|---|
| Create in a namespace that does not exist | 404, `namespaces "no-such-namespace" not found` |
| A cluster-wide ValidatingAdmissionPolicy on `budgets` | 422, `ValidatingAdmissionPolicy 'budget-limit' with binding 'budget-limit' denied request: ask the platform team for 100 CPUs or more` |
| The plugin of this server | 403, `budgets in namespace frozen are frozen` |

Webhooks use the same mechanism but were not tested here. **ResourceQuota, LimitRanger and every other built-in plugin are not in the library's list.** A server with `Admission = nil` has no admission at all, and cluster policies pass it by without a message.

A plugin of your own makes sense for a rule that needs *other objects*. Rules about the object alone belong in the strategy. This one refuses changes in namespaces with a label:

```go
// SetExternalKubeInformerFactory is called by the library, because the plugin has this method.
func (f *frozen) SetExternalKubeInformerFactory(factory informers.SharedInformerFactory) {
	ns := factory.Core().V1().Namespaces()
	f.namespaces = ns.Lister()
	f.SetReadyFunc(ns.Informer().HasSynced)
}
```

```go
func (f *frozen) Validate(ctx context.Context, a admission.Attributes, _ admission.ObjectInterfaces) error {
	if a.GetResource().GroupResource() != reports.Resource("budgets") {
		return nil
	}
	if !f.WaitForReady() {
		return admission.NewForbidden(a, fmt.Errorf("not yet ready to handle request"))
	}
	ns, err := f.namespaces.Get(a.GetNamespace())
	if apierrors.IsNotFound(err) {
		return nil // NamespaceLifecycle decides about missing namespaces.
	}
	if err != nil {
		return apierrors.NewInternalError(err)
	}
	if ns.DeletionTimestamp != nil {
		return nil // The namespace controller must be able to empty the namespace.
	}
	if ns.Labels[FrozenLabel] == "true" {
		return admission.NewForbidden(a, fmt.Errorf("budgets in namespace %s are frozen", ns.Name))
	}
	return nil
}
```

The library looks for methods again. A plugin with `SetExternalKubeInformerFactory` gets the shared informers of the main API server. `ValidateInitialization` runs once at start, so forgotten wiring stops the server and not the first request. `WaitForReady` waits until the cache is filled: the plugin must not say "not frozen" because it knows nothing yet.

The check of `DeletionTimestamp` is easy to forget. A plugin that refuses deletions also refuses the namespace controller, and a frozen namespace would stay `Terminating` for ever.

## Fairness, audit, metrics and health

| Function | From the library | What you must do |
|---|---|---|
| **Priority and fairness** | On with `Features`. Uses the FlowSchemas of the main API server, but counts its own seats: `--max-requests-inflight` (400) plus `--max-mutating-requests-inflight` (200) | Permission for `list` and `watch` on the two flow control types. Lower the limits if your backend can take less |
| **Audit** | Complete, but silent without a policy | `--audit-policy-file` and `--audit-log-path`, and a place for the log |
| **Metrics** | More than 250 metric families at `/metrics`, for example `apiserver_request_total`, `apiserver_flowcontrol_*` and `apiserver_delegated_authz_request_duration_seconds` | Permission for Prometheus on `/metrics`. Your own metrics, registered in `legacyregistry`. The calls below for versions and feature gates |
| **Health** | `/livez`, `/readyz` with etcd, informers and post-start hooks | The hook for storage readiness, and checks for your own backend |
| **Tracing** | Off | `--tracing-config-file` |

**One request costs seats in both servers**, one after the other. The answers in the test carried the headers `X-Kubernetes-PF-FlowSchema-UID` and `Audit-ID` twice, once from each server, which is a quick way to see that both layers are active. How to choose limits is in [[04 - API Priority and Fairness]].

**Two audit logs.** The main API server records the request too, with the same `auditID`. But it only forwards the request, so the *body* and the reason for a refusal by your admission are in your log. Join both by the ID.

**The readiness gap.** kube-apiserver reports ready only when its storages are filled. The library has the code, and registers a check for each storage, but it does not start it. In my first version, `storage-readiness` was missing in the output of `/readyz?verbose`. One line in `New` adds it:

```go
	// Holds /readyz back until every storage is filled. The library collects the checks but does not run them.
	s.AddPostStartHookOrDie("storage-readiness", s.StorageReadinessHook.Hook)
```

It asks every storage that has a `ReadinessCheck`. The etcd Store has one, and `queues` implements it, so that a new replica gets no traffic before the broker has answered. The hook gives up after `--storage-initialization-timeout` (one minute) and lets the server become ready. So the storage must still refuse for itself, which the log does with 429.

```text
[+]etcd ok
[+]etcd-readiness ok
[+]poststarthook/start-apiserver-admission-initializer ok
[+]poststarthook/generic-apiserver-start-informers ok
[+]informer-sync ok
[+]poststarthook/priority-and-fairness-config-consumer ok
[+]poststarthook/storage-readiness ok
[+]poststarthook/follow-broker ok
[+]shutdown ok
readyz check passed
```

(Shortened.) **Do not add the broker to `/livez`.** A restart does not repair a broker. It only cuts all watches.

## Certificates

Three certificates meet at this server. The table names who must act when one changes.

| Certificate | Checked by | When it changes |
|---|---|---|
| Serving certificate, for `reports-api.reports-system.svc` | The aggregator, with `spec.caBundle` | Replace the files. The server reloads them |
| Front-proxy client certificate | This server, with the CA from the ConfigMap `extension-apiserver-authentication` | Nothing to do. The server watches the ConfigMap (from the source, not tested) |
| CA of the main API server | The clients in this server | Comes with the ServiceAccount volume |

**A new leaf from the same CA** was served by the running server within the first check of the test. If the library sees the certificate and the key of different pairs for a moment, it logs `tls: private key does not match public key`, keeps the old pair and tries again. An update of a mounted Secret swaps both files together.

**A new CA is the dangerous case, because it fails late.** The test replaced CA and certificate and left the old `caBundle`:

1. 35 seconds later, longer than the interval of the availability check, the APIService was still `True`. The aggregator kept using its open connection, and a certificate is checked only when a connection begins.
2. The server was restarted. After 2 to 18 seconds in several runs: `FailedDiscoveryCheck`, `tls: failed to verify certificate: x509: certificate signed by unknown authority`.
3. A `caBundle` with both CAs repaired it at once.

So a wrong bundle can wait for days, until some unrelated restart. The order must be: add the new CA to the bundle, change the certificate, **restart the server on purpose and look at the condition**, and only then remove the old CA. cert-manager's CA injector can keep `caBundle` up to date ([[04 - Cluster Add-ons - cert-manager, external-dns and Friends]]). [[02 - Writing Admission Webhooks]] shows the same effect for webhooks.

Without `--tls-cert-file` the library makes its own self-signed certificate, a new one in each process. No `caBundle` can match it, which is one reason why so many manifests on the internet set `insecureSkipTLSVerify`. Do not do that.

## Deployment and availability

### Permissions

The server needs four grants. The first two are the documented bindings from the aggregation chapter. The third one follows from what this server watches:

```yaml
rules:
  # The data for namespacereports. The admission plugins need namespaces too.
  - apiGroups: [""]
    resources: [namespaces, pods]
    verbs: [get, list, watch]
  # The webhook and policy plugins.
  - apiGroups: [admissionregistration.k8s.io]
    resources:
      - mutatingadmissionpolicies
      - mutatingadmissionpolicybindings
      - mutatingwebhookconfigurations
      - validatingadmissionpolicies
      - validatingadmissionpolicybindings
      - validatingwebhookconfigurations
    verbs: [get, list, watch]
  # API priority and fairness.
  - apiGroups: [flowcontrol.apiserver.k8s.io]
    resources: [flowschemas, prioritylevelconfigurations]
    verbs: [get, list, watch]
```

If you add an informer or a plugin, this list grows. The symptom of a missing rule is a server that never becomes ready, with `[-]informer-sync failed` in `/readyz`. The fourth grant is for your *users*, because no default role for users except `cluster-admin` covers your group:

```yaml
# Access for users: joins the default roles view, edit and admin.
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: reports-view
  labels:
    rbac.authorization.k8s.io/aggregate-to-view: "true"
rules:
  - apiGroups: [reports.example.com]
    resources: [budgets, queues]
    verbs: [get, list, watch]
```

`namespacereports` is not in it, on purpose. It is cluster-scoped and shows the size of every namespace, so give it to the people who may know that.

If the binding to `extension-apiserver-authentication-reader` is missing, the server does not start:

```text
unable to load configmap based request-header-client-ca-file: configmaps "extension-apiserver-authentication" is forbidden: User "system:serviceaccount:reports-system:reports-api" cannot get resource "configmaps" in API group "" in the namespace "kube-system"
```

### The Deployment

The parts that belong to an API server (the complete manifest also has a restricted `securityContext`, volumes and resources):

```yaml
      priorityClassName: system-cluster-critical
      terminationGracePeriodSeconds: 60
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              app: reports-api
          matchLabelKeys: [pod-template-hash]
      containers:
        - name: server
          image: registry.example.com/reports-api:0.1.0
          args:
            - --secure-port=6443
            - --tls-cert-file=/tls/tls.crt
            - --tls-private-key-file=/tls/tls.key
            - --etcd-servers=https://reports-etcd.reports-system.svc:2379
            - --etcd-cafile=/etcd-tls/ca.crt
            - --etcd-certfile=/etcd-tls/tls.crt
            - --etcd-keyfile=/etcd-tls/tls.key
            - --shutdown-delay-duration=10s
            - --shutdown-watch-termination-grace-period=20s
            - --audit-policy-file=/audit/policy.yaml
            - --audit-log-path=-
```

- **`--shutdown-delay-duration=10s`**: after SIGTERM the server fails `/readyz` but keeps working. This is the time in which its address leaves the Service.
- **`--shutdown-watch-termination-grace-period=20s`**: the limit for ending the watches, spread out so that not all clients return at the same moment.
- **`terminationGracePeriodSeconds: 60`** must be larger than the two together plus the longest request.
- **`--audit-log-path=-`** writes the audit log to standard output.
- **Two replicas on two nodes**, a PodDisruptionBudget and `maxUnavailable: 0`. Several replicas are safe for `budgets`, because etcd orders the writes, and for `queues`, because the broker does.

### What else stops when it is down

In the test, requests failed with 503 at once, first with `error trying to reach service: dial tcp ...: connect: connection refused`. The condition became `False` after 4 to 13 seconds in several runs (the regular check runs every 30 seconds), and then the text was `service unavailable`. After a deleted Service the condition changed within milliseconds, with `ServiceNotFound`.

The effect on the rest of the cluster is the subject of "What a dead APIService breaks" in [[01 - API Aggregation and Other Extension Points]]. In short: **no namespace in the cluster can be deleted**, clients print discovery errors, and objects with an owner in your group are not collected. Three things follow for the design:

- **Your backend must not be able to stop discovery.** `/apis/reports.example.com/v1alpha1` is answered from memory. If the broker is down, requests for the most recent `queues` fail, and the APIService stays available (derived from the code, not run). If you made `/readyz` depend on the broker for the whole life of the process, a broker outage would take all pods out of the Service, and with them `budgets` and every namespace deletion.
- **Do not depend on yourself.** An admission policy with a parameter of your own type, or a webhook that needs your API, can stop your own start.
- **Clean up in the right order.** Delete the APIService first, then the server.

## Upgrading the library

The README of `k8s.io/apiserver` says: "There are *NO compatibility guarantees* for this repository, yet." Take it seriously. To see what one minor version means, I built this server with v0.37.0 and then raised only the version numbers to v0.38.0. Three places did not compile:

| Change in v0.38 | Compiler message | Repair |
|---|---|---|
| Field sets come from `structured-merge-diff/v7`, not `v6` | `*StatusREST does not implement ... ResetFieldsStrategy (wrong type for method GetResetFields)` | New import path |
| `SetupSignalContext` moved to `pkg/server/signals` | `undefined: genericapiserver.SetupSignalContext` | New import |
| `AddMetrics` of the feature gate takes a function | Wrong number of arguments | One more argument |

Look at the first one again. The message came from the line `_ rest.ResetFieldsStrategy = &StatusREST{}`. Without that assertion, `StatusREST` would have lost the interface **without any error**, and server-side apply on `/status` would have recorded wrong owners from then on.

Other changes that the changelogs announce for users of the library: the CEL library moved to `cel.dev/cel-go` (1.38), the CRD types moved to `k8s.io/apiextensions-api` (1.38), and the unused field `DefaultWatchCacheSize` was removed from the etcd options (1.37). A fix can matter as much as a break: since Go 1.27, a server without a certain patch refuses users with about 500 or more groups with HTTP 431, and "other servers built on k8s.io/apiserver" need the fixed library too.

**Rule of thumb:** upgrade all `k8s.io/*` modules together, one minor version at a time, and run the generators again. Test it with the suite behind the aggregator, not only with the compiler.

### Skew against the main API server

The documented version skew policy has no rule for extension servers. The limit follows from what the library asks the main API server for. I started the main API server with `--emulated-version` and a server built with v0.38.0:

| Main API server behaves like | Result |
|---|---|
| 1.36 | The tests for discovery and admission pass |
| 1.35 | **Never ready.** `[-]informer-sync failed`, and the log repeats `failed to list *v1.MutatingAdmissionPolicy: the server could not find the requested resource` |
| 1.35, with `--disable-admission-plugins=MutatingAdmissionPolicy` | The same tests pass, and those for `budgets` |

The plugin wants `v1` of a type that became stable in 1.36. The same can happen with any plugin that starts to use a new version. If your server is installed in many clusters, test it against the oldest one that you support.

### Compatibility versions

Since v1.32 the components can behave like an older release (KEP-4330): `--emulated-version` chooses the behaviour, `--min-compatibility-version` the oldest release that must still be able to read the data. The library brings both, for its own features. With `--emulated-version=kube=1.37`, six gates of this server switched off, among them `ConsistentGetFromCache` and `WatchCacheStallResume`. This separates two steps of an upgrade: first the new binary with the old behaviour, then the new behaviour.

Your own version is a second axis, and there is a trap. Many projects write their version into the binary with `-ldflags`. If you use the variable of `component-base`, the library takes your number for the Kubernetes version. Built with `-X k8s.io/component-base/version.gitVersion=v0.1.0`, the server did not start:

```text
"command failed" err="[emulation version 0.1 is not between [1.31, 0.1.0], minCompatibilityVersion version 0.0 is not between [1.31, 0.1]]"
```

Use a variable of your own. If `/version` should show something useful, append your version as build metadata: `v1.38.0+reports.0.1.0` worked. If your server has feature gates of its own, register a second component with its own version, as the sample API server does in `pkg/cmd/server/start.go`, with a function that maps your versions to Kubernetes versions.

```go
		PersistentPreRunE: func(*cobra.Command, []string) error {
			// Applies --feature-gates, --emulated-version and --min-compatibility-version.
			if err := o.Run.ComponentGlobalsRegistry.Set(); err != nil {
				return err
			}
			// Neither metric exists without these calls: kubernetes_feature_enabled and version_info.
			utilfeature.DefaultMutableFeatureGate.AddMetrics(featuremetrics.RecordFeatureInfo)
			o.Run.ComponentGlobalsRegistry.AddMetrics()
			return nil
		},
```

`Set` applies these flags. Without the two other calls, the metrics `kubernetes_feature_enabled` and `version_info` do not exist.

## Reading real servers

Both servers below use the same interfaces for computed data. Read them with the table of interfaces beside you.

**metrics-server v0.9.2** (`kubernetes-sigs/metrics-server`, built on `k8s.io/apiserver` v0.36.8):

| File | What to look for |
|---|---|
| `pkg/api/pod.go` | The assertions at the top: `Getter`, `Lister`, `TableConvertor`, and no `Watcher`. `List` takes the names from a Pod informer and the numbers from its own memory |
| `pkg/api/install.go` | The scheme, and a storage map with two entries, `nodes` and `pods` |
| `cmd/metrics-server/app/options/options.go` | Not `RecommendedOptions`, but the single groups. There is no `Etcd`, no `Admission` and no `CoreAPI` |
| `pkg/server/config.go` | Informers for Pod *metadata* only, and a `/metrics` handler of its own |
| `pkg/server/server.go` | `RunUntil` waits for the caches before it serves. `RegisterProbes` adds readiness checks for the data and a liveness check for a hanging scrape loop |
| `Makefile` | The version goes into a package of its own, so it avoids the trap above |

**The visibility server of Kueue v0.21.2** (`kubernetes-sigs/kueue`, built on `k8s.io/apiserver` v0.37.2) runs inside a controller. It shows the pending workloads of a queue in their order:

| File | What to look for |
|---|---|
| `pkg/visibility/storage/pending_workloads_cq.go` | `GetterWithOptions` with `limit` and `offset`. The answer comes from the scheduler's queue in memory |
| `pkg/visibility/storage/cluster_queue.go` | A storage without any verb. It exists because a subresource needs a parent in the map |
| `pkg/visibility/server.go` | `RecommendedOptions` with `Etcd = nil` and five admission plugins disabled. Only external types are registered, without an internal version |
| `config/components/visibility-apf/` | A FlowSchema and a priority level for this API |

Kueue shows that a server for one computed subresource is small: about 600 lines, with no storage and no own Deployment.

## Worked examples

> [!info] How these examples were built
> Example 1 uses the audit records and times of the tests. Examples 2 and 3 are arithmetic with invented loads, and are illustrative.

### Example 1: one list, two servers

An administrator lists `budgets`. The two audit logs contain:

| | Main API server | Extension server |
|---|---|---|
| Audit ID | `3b5f93cc-...` | `3b5f93cc-...` |
| Received | 16:19:21.776646 | 16:19:21.777002 |
| Answered | 16:19:21.778254 | 16:19:21.778050 |

1. The main API server authenticates and authorizes, and finds the proxy handler. That takes 0.36 ms.
2. The extension server works for 1.05 ms: it checks the front-proxy certificate and headers, asks its authorizer, and reads the list from the watch cache of `budgets`.
3. The way back takes 0.20 ms.

The user is in `system:masters`, so step 2 needed no SubjectAccessReview. For another user, the first request adds a call back to the main API server, and the next ones within 10 seconds do not. So the main API server handles up to two requests for one.

### Example 2: how large must the window be?

The broker changes 50 queues, each twice per second: 100 changes per second. The window has 1,000 entries.

- The history covers 1,000 / 100 = **10 seconds**.
- A restart of a client takes 20 seconds. It returns with a version that is 20 seconds old, gets a 410 and reads everything.
- If it should be able to continue, the window needs at least 20 × 100 = 2,000 entries. With a reserve of 3, take 6,000.
- One entry holds the previous and the new object. If each has 1 KiB, that is at most 6,000 × 2 KiB = 12 MiB. In fact it is about half, because the new object of one change is the previous object of the next.

Or reduce the rate. A depth that changes twice per second is not worth an event each time. Reporting each queue at most every 5 seconds makes 10 changes per second, and the 1,000 entries last 100 seconds.

### Example 3: the load of a restart

200 informers watch `budgets` on one server. There are 5,000 objects of 2 KiB.

- Each restart makes all of them read the full state: 200 × 5,000 × 2 KiB = 2,000,000 KiB, about **1.9 GiB**, through your server *and* through the main API server.
- With two replicas, half of the clients are on each. A rolling update restarts both, one after the other. In the worst case a client moves to the replica that is restarted next and reads twice.
- `--shutdown-watch-termination-grace-period=20s` spreads the end of the watches. The library ends at least 200 per second (derived from `genericapiserver.go`), so 200 watches are gone after about one second. For this number of clients the flag does not flatten the load, only priority and fairness does.

## Good practice

- **Documented: keep discovery under 5 seconds.** Answer it from memory, whatever the backend does.
- **Documented: issue the serving certificate for `<service>.<namespace>.svc`** and put its CA into `caBundle`.
- **Write a `var _ rest.X` line for every interface that you mean to implement.** Rule of thumb, because the library reports nothing. Test: change one signature and compile.
- **Offer `watch` only with the full contract.** Rule of thumb: no watch is better than a wrong one. Test: cut the connection, change and delete objects, and compare the informer's cache with a list.
- **Take the order from the source.** Rule of thumb. Test: restart the server and the source between two events.
- **Set `--shutdown-watch-termination-grace-period` and a shutdown delay.** Rule of thumb. Test: send SIGTERM with an open watch and measure.
- **Add the storage readiness hook.** Rule of thumb. Test: look for it in `/readyz?verbose`.
- **Run the test suite with the ServiceAccount of the manifest.** Rule of thumb: an administrator's kubeconfig hides missing rules. Test: remove one rule and see the suite fail.
- **Test through the aggregator and around it.** Rule of thumb: the first finds wrong certificates, the second finds missing checks.
- **Keep admission on, even if you have no plugin.** Rule of thumb: cluster administrators expect their policies to work. Test: create a policy that must refuse something.
- **Use your own etcd for stored resources, or a CRD.** Rule of thumb. The page "Custom Resources" warns that an aggregated API may share the storage of the main API server, and then shares its limits.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| 404 for a verb that you wrote | The method has the wrong signature, and no other verb exists on this path | Add the `var _` assertion |
| 405 for a verb that you wrote | The same, but another verb exists | The same |
| Nil pointer panic in `registerResourceHandlers` | `CollectionDeleter` without `GracefulDeleter` | Implement both |
| `is not a known field selector` | No field label conversion for the version | `AddFieldLabelConversionFunc` |
| 406 with `does not implement the protobuf marshalling interface` | The client asks for protobuf only | Set the content type of the client to JSON |
| Informer never becomes synced | No bookmark with `k8s.io/initial-events-end` | Send it, or refuse `sendInitialEvents` |
| A controller's cache keeps deleted objects | Events or lists without versions, or a watch that starts "now" | Implement rule 3 |
| Cache wrong after a restart of the source | The numbers started again | Take persistent numbers, or start from the clock |
| Informer hangs on 504 for a long time | `Retry-After` on "too large resource version" | Leave the header out |
| Pod needs 30 s to stop, and is killed | Open watches and no grace period for them | Set the flag |
| `kubectl get --watch` ends without a message | The server restarted | Expected. Use an informer in programs |
| Never ready, `[-]informer-sync failed` | A missing RBAC rule, or the main API server lacks an API version that a plugin wants | Read the log line `failed to list`. Add the rule, or disable the plugin |
| Does not start: `emulation version ... is not between` | Your version was written into `component-base/version` | Use your own variable |
| `x509: certificate signed by unknown authority` after a harmless restart | The CA was changed earlier without the bundle | Put both CAs into `caBundle` |
| A cluster policy has no effect on your type | `Admission` is nil, or the plugin is disabled | Use the recommended options |
| `/openapi/v3` lacks the types | openapi-gen did not run for the package | Check the tag in `doc.go` |

## Debugging

**Which server answered?** Compare the audit logs by the `Audit-ID` header. An ID that exists only in the main log never reached you. The answer `service unavailable` comes from the aggregator, and a `Status` object with your group in `details` normally from you.

**What did the library find?** The first three commands go through the aggregator. The last two go to one pod, with a token that may read the path:

```bash
kubectl get --raw /apis/reports.example.com/v1alpha1
kubectl get --raw /openapi/v3/apis/reports.example.com/v1alpha1
kubectl get apiservice v1alpha1.reports.example.com -o yaml
kubectl -n reports-system port-forward deploy/reports-api 6443
curl -k -H "Authorization: Bearer $TOKEN" 'https://127.0.0.1:6443/readyz?verbose'
```

**Is a watch correct?** Do by hand what an informer does. List, note the version, change something, and then watch from the noted version. You must see exactly your change:

```bash
kubectl get --raw '/apis/reports.example.com/v1alpha1/queues?watch=1&resourceVersion=<N>&timeoutSeconds=5'
```

Then try a version from last week. The correct answer is 410, as a status or as an `ERROR` event.

**Is it slow?** `apiserver_request_duration_seconds` on your server has the time without the aggregator. `apiserver_delegated_authz_request_duration_seconds` has the time that your server waited for the main API server.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Readiness | "On startup, the API server delays reporting ready (`/readyz`) until every registered watch cache completes its initial synchronization" (Kubernetes API Concepts) | Only `pkg/controlplane/apiserver/server.go` adds this hook. A server built on the library does not have it (`apiserver/pkg/server/storage_readiness_hook.go`) | Add the hook |
| Shutdown | A comment in `server_run_options.go` says that with the default of 0 the server "will not wait for them to drain" | The drain step does not wait, but the HTTP server then waits up to the request timeout for the open connections (`secure_serving.go`). Measured: 60 s | Set the grace period for watches |
| Common features | Watch and admission webhooks are listed as features that you get "either via a CRD or an AA" (Custom Resources) | Watch exists only if the storage implements `Watcher`, webhooks only if the server enables the plugins | Check each aggregated API for itself |
| Tooling | `apiserver-builder` "should generate a skeleton and automate all of the following steps for you" (Set up an Extension API Server) | Its last commit is from April 2022 | Start from the sample API server |

## Checklist

- [ ] I can name the feature that a CRD lacks and that I need.
- [ ] An anonymous request to the server's own port gets 403, and a test proves it.
- [ ] A forged `X-Remote-User` header has no effect.
- [ ] Every interface has its `var _` line.
- [ ] Names, immutable fields and quantities are validated.
- [ ] `status` cannot be written through the main path, nor `spec` through `/status`, and both strategies report their reset fields.
- [ ] If there is a watch: gap, long gap, restart and second replica were tested with a real informer.
- [ ] The version numbers come from the source and survive its restart.
- [ ] `/readyz?verbose` shows `storage-readiness`, and `/livez` does not depend on the backend.
- [ ] The watch grace period and the shutdown delay are set, and the pod's grace period is longer than both.
- [ ] The server runs with exactly the permissions of its manifest.
- [ ] A test policy refuses an object of my type.
- [ ] I have rehearsed a change of the serving CA, with a restart in the middle.
- [ ] The oldest supported Kubernetes version is part of the tests.
- [ ] Somebody owns the library upgrade every four months.

## Try it yourself

You need a throwaway cluster that you can afford to break, or envtest as in this chapter.

1. **Add a second version.** Serve `budgets` also as `v1beta1`, where `cpu` and `memory` move into one field `limits`. Goal: an object written in one version and read in the other, with nothing lost. Observe which version is in etcd.
2. **Break a watch on purpose.** Take away the previous object from the changes in `feed`, and find a sequence of label changes that makes an informer with a selector wrong. Goal: explain which event is missing.
3. **Give `namespacereports` a watch.** Decide first where its version could come from. Goal: a written argument for or against it, before any code.
4. **Stop the server for ten minutes** while you create and delete namespaces. Observe the namespaces, the APIService and the clients.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Custom Resources, `/docs/concepts/extend-kubernetes/api-extension/custom-resources/`
- Kubernetes API Aggregation Layer, `/docs/concepts/extend-kubernetes/api-extension/apiserver-aggregation/`
- Set up an Extension API Server, `/docs/tasks/extend-kubernetes/setup-extension-api-server/`
- Kubernetes API Concepts, sections on watches, bookmarks, streaming lists and resource versions, `/docs/reference/using-api/api-concepts/`
- Compatibility Version For Kubernetes Control Plane Components, `/docs/concepts/cluster-administration/compatibility-version/`
- Version Skew Policy, `/releases/version-skew-policy/`

KEPs (the GitHub repository `kubernetes/enhancements`): 3157 watch-list; 4330 Compatibility Versions; 5504 Comparable Resource Version.

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/apiserver/pkg/registry/rest/rest.go`, `create.go`, `update.go`, `table.go`; `pkg/registry/generic/registry/store.go`
- `staging/src/k8s.io/apiserver/pkg/endpoints/installer.go`, `endpoints/handlers/get.go`
- `staging/src/k8s.io/apiserver/pkg/server/config.go`, `genericapiserver.go`, `secure_serving.go`, `storage_readiness_hook.go`, `plugins.go`
- `staging/src/k8s.io/apiserver/pkg/server/options/`: `recommended.go`, `server_run_options.go`, `authentication.go`, `authorization.go`, `admission.go`, `coreapi.go`, `feature.go`, `etcd.go`
- `staging/src/k8s.io/apiserver/pkg/util/proxy/proxy.go`, `pkg/util/compatibility/`, and `README.md`
- `staging/src/k8s.io/client-go/tools/cache/reflector.go`; `staging/src/k8s.io/kubectl/pkg/cmd/get/get.go`
- `staging/src/k8s.io/sample-apiserver/`; `test/integration/examples/apiserver_test.go`
- `pkg/controlplane/apiserver/server.go`; `pkg/controller/garbagecollector/garbagecollector.go`, `resourcequota/resource_quota_controller.go`, `namespace/deletion/namespaced_resources_deleter.go`
- `CHANGELOG/CHANGELOG-1.37.md` and `CHANGELOG-1.38.md`

Other projects: the GitHub repositories `kubernetes-sigs/metrics-server` at tag v0.9.2, `kubernetes-sigs/kueue` at tag v0.21.2, and `kubernetes-sigs/controller-runtime` at tag v0.25.3 (`pkg/envtest`, `pkg/internal/testing/controlplane/apiserver.go`).

## Self-check questions

1. A colleague adds a `Delete` method to a storage, and `kubectl delete` still says that the method is not allowed. What is the likely cause, and how do you make the compiler find it?
2. Why can `namespacereports` offer `list` but not honestly offer `watch`?
3. An informer reconnects with version 500. The server's history starts at 700. What must the server answer, and what happens if it just starts sending new events?
4. Your source restarts and counts from 1 again. Why does the server notice this sometimes, and sometimes not?
5. The server checks permissions with a SubjectAccessReview although the main API server has just done so. Which request would be answered wrongly without it?
6. You changed the CA of the serving certificate last week and forgot the `caBundle`. Everything works. Why, and until when?
7. After an update of the server, all controllers that use its API read their full state again. Is this an error? How do you keep the cost low?
8. Your server has a broker as its backend. Should `/livez` check the broker? And `/readyz`?

> [!success]- Answers
> 1. The signature does not match `rest.GracefulDeleter`, so the type assertion in the installer fails silently. The line `var _ rest.GracefulDeleter = &REST{}` turns it into a compiler error.
> 2. A list is a computation at one moment. A watch needs an order of all changes and a way to continue from a given point. The report has no version of its own, and it changes whenever any Pod changes.
> 3. 410, as the status or as an `ERROR` event. The client then reads the whole state. If the server just sends new events, the client never learns about the changes 501 to 700. It has no error and a wrong cache.
> 4. If the new numbers are still lower than the client's version, the server sees a version from the future and can refuse. When they have passed it, the version is valid, but it belongs to another history. Nothing in the request shows that.
> 5. A request that does not come through the front, or that comes with the front-proxy certificate for a user without rights. The port is reachable without the front, and the source of the library warns against the assumption that every request has been authorized.
> 6. The aggregator reuses an open connection, and a certificate is checked only when a connection begins. It fails at the next new connection: a restart of your server, of the main API server, or a network interruption.
> 7. No. The watch cache of a new process has no history, so an old version gets a 410. Keep it cheap: few restarts, one replica at a time, small objects, and priority and fairness switched on.
> 8. `/livez` no: a restart does not repair a broker and cuts all watches. `/readyz` only until the first state has arrived. If it follows the broker for ever, a broker outage removes all pods from the Service. Then the whole group version is unavailable, and no namespace can be deleted.

**Next:** [[Kubernetes/10 Extending Kubernetes/03 Scheduler and Nodes/_landing]]
