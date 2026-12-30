#kubernetes #internals #extending

# API Machinery - Schemes, Codecs, Conversion and Validation

> [!abstract] What you will learn
> - What a `Scheme` holds, and how the server gets from the text `apiVersion: apps/v1, kind: Deployment` to a Go type and back.
> - Why most built-in types exist several times in the source: one internal type, and one versioned type for each API version.
> - How codecs stack: a serializer turns bytes into a versioned object, and a wrapper adds defaulting and conversion.
> - What the JSON, YAML, protobuf and CBOR serializers do differently, including strict decoding and the bytes of the protobuf envelope.
> - The complete round trip of one object, from request bytes to etcd and back, with the function name at each hop.
> - What each code generator emits, and how handwritten and declarative validation run side by side.
> - How custom resources reuse the same machinery with a schema in place of Go types.
> - What you must change, and which rules you must keep, to add a field or an API version.

## Summary

Every Kubernetes API type passes through one library layer, called **API machinery**. It lives in the repository `k8s.io/apimachinery`, with the server-side parts in `k8s.io/apiserver`. The library knows nothing about Deployments. It knows how to look up a type by name, turn bytes into that type, fill in defaults, convert between versions, and turn the result back into bytes.

Five ideas carry the whole file:

1. **The `Scheme` is the registry.** It maps group, version and kind to a Go type, and holds the defaulting, conversion, field-label and generated validation functions for that type.
2. **Built-in types meet at a hub.** Each versioned type converts to and from one *internal* type. No versioned type converts directly to another one.
3. **A codec is a serializer plus versioning.** The serializer knows a format. The wrapper around it runs defaulting and conversion. The same wrapper serves HTTP requests and etcd.
4. **Most of the per-type code is generated** from the type definitions and from comment tags. People write the exceptions.
5. **Custom resources replace Go types with a schema.** They travel through the same handlers and the same codec wrapper as `Unstructured` maps, and the schema does the work that the Go type does for a built-in kind.

[[01 - The API Server Request Path]] covers the handlers that call this library. [[03 - Storage, Resource Versions and the Watch Cache]] covers what happens to the bytes in etcd. For the API seen from outside, read [[04 - The Kubernetes API - Objects, Groups and Versions]] first.

This file describes Kubernetes v1.38.0. Paths are relative to the root of `kubernetes/kubernetes`. Three prefixes are shortened:

| Short form | Full path |
|---|---|
| `apimachinery/` | `staging/src/k8s.io/apimachinery/` |
| `apiserver/` | `staging/src/k8s.io/apiserver/` |
| `apiextensions/` | `staging/src/k8s.io/apiextensions-apiserver/` |

## Objects and their metadata

### runtime.Object

The library handles every API type through one small interface (`apimachinery/pkg/runtime/interfaces.go`):

```go
type Object interface {
	GetObjectKind() schema.ObjectKind
	DeepCopyObject() Object
}
```

The first method lets generic code read and set the group, version and kind. The second lets generic code copy an object without knowing its type. That matters because objects from a cache are shared: whoever wants to change one must copy it first.

An API type gets the first method by embedding `metav1.TypeMeta`. It gets the second from a code generator.

### The shared metadata types

These types live in `apimachinery/pkg/apis/meta/v1/types.go`, and every group reuses them.

| Type | Contents | Used by |
|---|---|---|
| `TypeMeta` | `kind`, `apiVersion` | Every top-level type |
| `ObjectMeta` | Name, namespace, UID, labels, owner references and so on | Every stored object |
| `ListMeta` | `resourceVersion`, `continue`, `remainingItemCount` | Every list type |
| `ListOptions`, `GetOptions`, `CreateOptions`, `UpdateOptions`, `PatchOptions`, `DeleteOptions` | Request parameters | Query strings, and the body of a delete |

The option types are API types too, so they go through the same machinery. A tag on each of them, `+k8s:conversion-gen:explicit-from=net/url.Values`, makes the generator emit a conversion from a parsed query string, for example `Convert_url_Values_To_v1_ListOptions`. A `ParameterCodec` (`apimachinery/pkg/runtime/codec.go`) runs it. For lists, a second step converts `v1.ListOptions` to `internalversion.ListOptions`, in which the label and field selectors are parsed objects and no longer strings.

One detail surprises people. `Convert_Slice_string_To_bool` treats a query parameter as false only if it is absent, `0` or `false` in any letter case. Every other value is true, including the empty string. So `?watch=` starts a watch.

### Group, version and kind in Go

The package `apimachinery/pkg/runtime/schema` defines `GroupVersionKind` (GVK), `GroupVersionResource` (GVR) and their parts as plain structs. `schema.ParseGroupVersion` splits `apps/v1` into group `apps` and version `v1`, and gives a text without a slash, such as `v1`, the empty group. That is why the core group has no name in a manifest.

## The Scheme

### What it holds

`runtime.Scheme` (`apimachinery/pkg/runtime/scheme.go`) is a struct of maps. These are the important ones:

| Field | Maps from | To |
|---|---|---|
| `gvkToType` | GVK | Go type |
| `typeToGVK` | Go type | List of GVKs |
| `defaulterFuncs` | Go type | Defaulting function |
| `converter` | Pair of Go types | Conversion function |
| `fieldLabelConversionFuncs` | GVK | Function that checks and translates field selectors |
| `validationFuncs` | Go type | Generated declarative validation function |
| `versionPriority` | Group | Ordered list of versions |

A scheme is filled while the process starts and is only read afterwards. The source comment says so directly: schemes are "only threadsafe after registration is complete". There are no locks. This is why registration happens in `init` functions.

`typeToGVK` holds a *list*, because one Go type can be registered under several names. `metav1.ListOptions`, for example, is registered into every group version by `metav1.AddToGroupVersion`. `Scheme.ObjectKinds` returns that list, or an error for an unregistered type.

### How a type gets registered

A package collects registration functions in a `SchemeBuilder` and exposes them as `AddToScheme`. The apps group shows the pattern:

1. `staging/src/k8s.io/api/apps/v1/register.go` calls `scheme.AddKnownTypes` with `&Deployment{}`, `&DeploymentList{}` and the others. The kind is the name of the Go struct.
2. `pkg/apis/apps/register.go` does the same for the internal types, under the version `__internal` (the constant `runtime.APIVersionInternal`).
3. `pkg/apis/apps/v1` adds functions for the external types: `RegisterConversions`, `RegisterDefaults` and `RegisterValidations`.
4. `pkg/apis/apps/install/install.go` combines all versions in `Install`, and calls `SetVersionPriority`. Its `init` function runs `Install` on the global `legacyscheme.Scheme`.
5. `pkg/controlplane/import_known_versions.go` imports every `install` package, so all of these `init` functions run when kube-apiserver starts.

Registration fails loudly. Two different Go types for one GVK cause a panic with the text `Double registration of different types for ...`. A type with an empty version causes a panic too. A programming error of this kind stops the process at start-up instead of corrupting data later.

There is more than one scheme. client-go builds its own from the external types only (`staging/src/k8s.io/client-go/kubernetes/scheme`), so a client never sees internal types, and it has no defaulting or conversion between versions for them. The API extensions server and the aggregator have their own as well.

### Finding the type for a GVK

`Scheme.New(gvk)` looks the GVK up and returns an empty object of the right Go type. If the GVK is unknown, the caller gets one of these errors (`apimachinery/pkg/runtime/error.go`):

```text
no kind "Foo" is registered for version "apps/v1" in scheme "..."
no version "apps/v3" has been registered in scheme "..."
no kind is registered for the type v1.Foo in scheme "..."
```

The first means that the process has never heard of the kind. In client code, the usual cause is a missing `AddToScheme` call. The third is the reverse case: you passed a Go type that nobody registered.

### Unversioned types

A few types, such as `metav1.Status` and `metav1.APIGroupList`, are registered with `AddUnversionedTypes`. The library never converts them. The price is stated in the comment: they must "remain backwards compatible forever".

## Internal and versioned types

### Two families of structs

For a built-in kind such as Deployment, the source contains:

| | Versioned (external) type | Internal type |
|---|---|---|
| Location | `staging/src/k8s.io/api/apps/v1/types.go` | `pkg/apis/apps/types.go` |
| Published for others | Yes, as `k8s.io/api` | No |
| Field tags | JSON and protobuf tags | None needed: it is not a wire format |
| How many | One for each API version | One |
| Who uses it | Clients, controllers, the wire, etcd | Registry, strategies and handwritten validation in the API server |

The API change guide states the rule: internal structures "are always converted to a versioned form before being written to storage (disk or etcd) or being sent over a wire".

The internal type must be able to express everything that any version can express. It is free to use a different shape. In `apps/v1`, `spec.replicas` is `*int32`, so that "not set" and "zero" differ on the wire. In the internal type it is a plain `int32`, because defaulting has already run and "not set" no longer exists.

### Why a hub

```mermaid
flowchart LR
  A["v1beta1"] <--> H["internal"]
  B["v1beta2"] <--> H
  C["v1beta3"] <--> H
  D["v1"] <--> H
```

**Fewer conversions.** With *N* versions and a hub you need 2*N* conversion functions. Converting every version directly to every other needs *N* x (*N* - 1). A FlowSchema (group `flowcontrol.apiserver.k8s.io`) has four versions in the v1.38.0 source, so that is 8 instead of 12, and adding a fifth version costs 2 more instead of 8. This arithmetic is mine.

**One place for logic.** The strategy and the handwritten validation are written once, against the internal type, and apply to every version.

**Freedom to change shape.** A new version can restructure a field. The internal type follows the best shape, and the conversion functions of the old versions absorb the difference.

The cost is work on every request. Even when a client sends `apps/v1` and etcd stores `apps/v1`, the object is converted to the internal type and back. The generated code keeps that cheap, as described below.

### The storage version

The version written to etcd is chosen for each resource by `DefaultResourceEncodingConfig` in `apiserver/pkg/server/storage/resource_encoding_config.go`. It decides in this order:

1. An explicit override wins. The list is in `NewStorageFactoryConfigEffectiveVersion` (`pkg/kubeapiserver/default_storage_factory_builder.go`). In v1.38.0 it holds, for example, `storageversionmigrations` at `v1beta1`.
2. Otherwise `emulatedStorageVersion` walks the versions of the kind in priority order. It takes the first one that is not alpha and was introduced no later than the *minimum compatibility version*, which is by default one minor release before the emulated version.
3. If there is none, it takes the first version introduced no later than the emulated version. This covers kinds that exist only as alpha, and brand-new beta kinds.

Step 2 protects the rollback. If v1.38 wrote a version that v1.37 does not know, then going back to v1.37 would leave objects in etcd that it cannot decode. The kinds declare when they were introduced through a generated method, `APILifecycleIntroduced`.

Upgrading the API server does not rewrite stored objects. Old objects keep their old version until something writes them. See [[06 - Upgrades, Version Skew and API Deprecations]].

## Conversion

### How a conversion is found

`conversion.Converter` (`apimachinery/pkg/conversion/converter.go`) holds two maps from a pair of Go types to a function: one for handwritten and one for generated functions. `Convert` does the following:

1. If the pair is registered as ignored, it does nothing.
2. If there is a function in the handwritten map, it calls that.
3. If there is one in the generated map, it calls that.
4. Otherwise it returns `converting (X) to (Y): unknown conversion`.

There is no reflection-based fallback. `Scheme.ConvertToVersion` sits on top. It asks a `GroupVersioner` which GVK the caller wants, creates the target object, runs the conversion and sets the target's `apiVersion` and `kind`. For an internal target it sets both to empty. That is why `TypeMeta` is blank on most objects you inspect inside the API server.

If the object already has the wanted type, no conversion runs.

### What the generated functions look like

For each pair of types, `conversion-gen` emits an `autoConvert_...` function that handles every field it can, and normally a public `Convert_...` function that calls it. From `pkg/apis/apps/v1/zz_generated.conversion.go`, shortened:

```go
func autoConvert_v1_DeploymentSpec_To_apps_DeploymentSpec(in *appsv1.DeploymentSpec, out *apps.DeploymentSpec, s conversion.Scope) error {
	if err := metav1.Convert_Pointer_int32_To_int32(&in.Replicas, &out.Replicas, s); err != nil {
		return err
	}
	out.Selector = (*metav1.LabelSelector)(unsafe.Pointer(in.Selector))
	// ...
	out.MinReadySeconds = in.MinReadySeconds
```

The use of `unsafe.Pointer` is deliberate. If two types have the same memory layout, the generator reinterprets the memory and copies nothing. This makes conversion fast, but it means that **the input and the output can share memory**. The interface `ObjectConvertor` says so: "the out object cannot be mutated without mutating the in object as well". `Scheme.ConvertToVersion` copies the input first. `UnsafeConvertToVersion` does not, and is meant for output that will be serialized and thrown away.

### When a person must write one

If a source field has no counterpart, or its type cannot be converted, the generator writes a comment into `autoConvert_...`, and does not generate the public function:

```go
	// WARNING: in.RollbackTo requires manual conversion: does not exist in peer-type
```

The generated code that needs the public function then does not compile until someone writes it in `conversion.go`. The person decides what happens to the field. This is a safety feature: data cannot be dropped silently because nobody noticed.

The internal Deployment still has `RollbackTo`, which `apps/v1` does not have. The handwritten `Convert_apps_Deployment_To_v1_Deployment` stores the value in the annotation `deprecated.deployment.rollback.to`, and the function for the other direction reads it back. An annotation is the usual hiding place for information that a version cannot express.

### Field and label selectors

Labels have the same meaning in every version, so a label selector needs no conversion. A field selector such as `spec.nodeName=node-1` names a field, and a field can have different names in different versions. Therefore each kind can register a function with `AddFieldLabelConversionFunc`. The list handler calls it for each term (`apiserver/pkg/endpoints/handlers/get.go`).

In practice, this function is also the list of field selectors that the kind accepts. For Services in v1.38.0 it allows `metadata.name`, `metadata.namespace`, `spec.clusterIP` and `spec.type`, and rejects anything else with `field label not supported: ...`. A kind without a function gets `DefaultMetaV1FieldSelectorConversion`, which allows only the name and the namespace. Accepting a label is only half of the work: the kind's strategy must also return that field's value when objects are filtered.

## Defaulting

### Where the functions come from

`defaulter-gen` writes one `SetObjectDefaults_<Type>` function for each top-level type and registers it with `AddTypeDefaultingFunc`. The function walks the object and applies two kinds of default:

- **Handwritten functions** named `SetDefaults_<Type>` in `defaults.go`. `SetDefaults_Deployment` in `pkg/apis/apps/v1/defaults.go` sets `replicas` to 1, both rolling update limits to `25%`, `revisionHistoryLimit` to 10 and `progressDeadlineSeconds` to 600.
- **Declared defaults**, from a tag such as `+default=1` on the field. The generator turns the tag into code. `spec.replicas` of a ReplicationController works this way in v1.38.0.

Defaults belong to the *versioned* type, so two versions of a kind can have different defaults. Defaulting functions cannot return an error and must look only at the object itself.

### When defaulting runs

Defaulting is part of decoding. It runs whenever the server decodes a versioned object, and that includes **reading from etcd**. The API conventions document describes the effect: if a field was added after an object was stored, a later GET shows the field with its default, "according to the API version that is stored".

Three consequences follow:

- A default that you see in a GET may not be in etcd. The next write stores it.
- Changing a default changes the meaning of objects that already exist, unless the old value was stored. This is why the compatibility rules treat default values as part of the API.
- Every version must default a new field. The guide requires a non-nil default in all versions once one version has a default. Otherwise a value could be missing or present depending on which version was read.

Values that depend on the state of the cluster cannot be set here. The default StorageClass, for example, is filled in by an admission plugin ([[05 - Admission Control, Webhooks and CEL Policies]]).

## Serializers and codecs

### Two layers

The words are easy to confuse, so here is how this file uses them:

| Layer | Interface | Knows | Example |
|---|---|---|---|
| Serializer | `runtime.Serializer` | One format. Bytes to a Go object of the version named in the bytes, and back | `json.Serializer`, `protobuf.Serializer` |
| Codec | `runtime.Codec` | A serializer, plus defaulting and conversion to a target version | `versioning.codec` |

`serializer.CodecFactory` (`apimachinery/pkg/runtime/serializer/codec_factory.go`) builds both. `SupportedMediaTypes` lists the serializers. `DecoderToVersion` and `EncoderForVersion` wrap one of them into a codec for a version. `UniversalDeserializer` tries all of the formats, and does neither defaulting nor conversion.

The wrapper is the `codec` type in `apimachinery/pkg/runtime/serializer/versioning/versioning.go`. Its two directions are the core of the whole layer:

- **Decode:** the serializer produces a versioned object, then `defaulter.Default(obj)` runs, then the convertor produces the target version.
- **Encode:** the convertor produces the target version, then the serializer writes it. No defaulting runs.

### How the Go type is chosen

A JSON serializer does not know in advance what it will read. `json.Serializer.Decode` works in two passes. The first reads only `apiVersion` and `kind`. Missing parts are filled from a default GVK that the caller passes; the create and update handlers pass the kind of the URL. Then `Scheme.New` creates the object, and the second pass fills it.

So a body without `apiVersion` and `kind` is accepted on a built-in create endpoint. If the body names a different version from the URL, the handler rejects it with `the API version in the data (...) does not match the expected API version (...)`.

### JSON and YAML

One serializer covers both. For YAML it converts the text to JSON first, so only the part of YAML that maps to JSON works.

Decoding differs from Go's standard JSON package in two ways (`sigs.k8s.io/json`):

- **Field names are case-sensitive.** `Replicas` is an unknown field, not another spelling of `replicas`.
- **Integers stay integers.** In untyped data, a number without a decimal point that fits in 64 bits becomes an `int64`. Anything else becomes a floating-point number, so larger integers can lose precision.

### Strict decoding

A normal decoder drops an unknown field silently. For JSON and YAML there is a second, strict instance of the serializer. It decodes in the same way, and also collects unknown and duplicate fields. It then returns the object *and* a `strictDecodingError`. The error is not fatal: the codec carries on with defaulting and conversion, and lets the caller decide.

The handler decides by the `fieldValidation` query parameter (`apiserver/pkg/endpoints/handlers/create.go`):

| Value | Serializer used | Result for an unknown or duplicate field |
|---|---|---|
| `Ignore` | Normal | Dropped, no message |
| `Warn` (server default) | Strict | Dropped, one `Warning` header for each problem |
| `Strict` | Strict | 400 Bad Request |

`kubectl` asks for `Strict` by default. With `Strict`, the message reads, for example:

```text
Deployment in version "v1" cannot be handled as a Deployment: strict decoding error: unknown field "spec.replica"
```

> [!warning] Strict decoding does not exist for protobuf
> The codec factory reuses the normal protobuf serializer as the "strict" one, with the comment "strict decoding is unsupported for protobuf". A client that was built with a newer API library and sends protobuf to an older server loses the new fields without a warning, even with `fieldValidation=Strict` (derived from `codec_factory.go` and the generated unmarshal code, which skips unknown field numbers).

### Protobuf

Protobuf is a compact binary format whose code is generated from a schema. The messages carry field numbers and no names, so a reader must know the type in advance. Kubernetes solves this with an envelope (`apimachinery/pkg/runtime/serializer/protobuf/protobuf.go`):

1. Four fixed bytes: `6b 38 73 00`, which is `k8s` followed by a zero byte. The fourth byte is reserved for the encoding style.
2. A message of type `runtime.Unknown`, which holds `typeMeta` (`apiVersion` and `kind`), `raw` (the encoded object), `contentEncoding` and `contentType`.

The decoder checks the prefix, reads the envelope, finds the Go type through the scheme, and then decodes `raw` into it. In a watch stream, the outer watch event is written without this envelope, by a separate `RawSerializer`, and each event is preceded by its length.

kube-apiserver sets protobuf as its default storage format (`pkg/controlplane/apiserver/options/options.go`; the flag is `--storage-media-type`). A type needs generated protobuf code, so protobuf is not available for custom resources.

### CBOR

CBOR (Concise Binary Object Representation, RFC 8949) is a binary format with the same data model as JSON. It carries field names, so it needs no generated code. KEP-4222 proposes it mainly for custom resources, which cannot use protobuf.

In v1.38.0 it is **alpha and off by default**, behind `CBORServingAndStorage`. The KEP lists beta for v1.37, but the gate is still alpha in the code. On the client side there are two more alpha gates, both off: `ClientsAllowCBOR` and `ClientsPreferCBOR`.

With the gate on, the API server accepts and returns `application/cbor`, streams watches as `application/cbor-seq`, accepts `application/apply-patch+cbor`, and stores custom resources as CBOR. Encoded data always starts with the bytes `d9 d9 f7`. Turning the gate off again is safe for stored data: the decoder for custom resources recognizes CBOR whether the gate is on or off (`NewCRDRESTOptionsGetter` in `apiextensions/pkg/cmd/server/options/options.go`).

For background on these formats, see [[38 - Serialization and Wire Formats]].

### Content negotiation

HTTP headers pick the serializers (`apiserver/pkg/endpoints/handlers/negotiation/negotiate.go`):

- **`Content-Type`** picks the decoder for the body. If it is missing, the first supported type is used, which is JSON. An unknown type gives 415 Unsupported Media Type.
- **`Accept`** picks the encoder for the response. The clauses are tried in order of preference. If none fits, the answer is 406 Not Acceptable.

The parameters `as`, `g` and `v` in `Accept` ask for a different *kind* in the response: `Table`, which `kubectl get` uses for its columns, or `PartialObjectMetadata`, which carries only the metadata. `AllowsMediaTypeTransform` in `rest.go` decides which combinations exist. `Table` is available as JSON or YAML only.

A client that works with both built-in and custom types should send `application/vnd.kubernetes.protobuf, application/json`, as the documentation recommends. It then gets protobuf where possible and JSON elsewhere.

### Recognizing stored data

Data in etcd has no `Content-Type`. The storage codec therefore uses a recognizer (`apimachinery/pkg/runtime/serializer/recognizer`), which asks each decoder whether it knows the first bytes. JSON, protobuf and CBOR can be told apart in this way. YAML answers "unknown" and is tried last.

So one resource can hold objects in different formats *and* different versions at the same time, and all of them can be read. Changing `--storage-media-type` affects only later writes.

## The round trip of one object

This section follows a Deployment that is created through `apps/v1` with JSON and stored as `apps/v1` in protobuf.

```mermaid
flowchart TB
  W["JSON bytes in the request"] -->|"json.Serializer.Decode"| V["*appsv1.Deployment"]
  V -->|"Scheme.Default"| VD["*appsv1.Deployment with defaults"]
  VD -->|"Scheme.Convert"| I["*apps.Deployment (internal)"]
  I -->|"admission, strategy, validation"| I2["*apps.Deployment, accepted"]
  I2 -->|"Scheme.UnsafeConvertToVersion"| S["storage version: *appsv1.Deployment"]
  S -->|"protobuf.Serializer.Encode"| B["k8s-prefixed bytes"]
  B -->|"TransformToStorage, OptimisticPut"| E[("etcd")]
  E -->|"TransformFromStorage, codec.Decode"| I3["*apps.Deployment (internal)"]
  I3 -->|"EncoderForVersion, Encode"| R["JSON bytes in the response"]
```

### Request to internal type

| Step | Function | Result |
|---|---|---|
| 1 | `negotiation.NegotiateInputSerializer` | The JSON serializer, from `Content-Type` |
| 2 | `scope.Serializer.DecoderToVersion(..., scope.HubGroupVersion)` | A codec whose target is the internal version |
| 3 | `json.Serializer.Decode`, with `Scheme.New` | `*appsv1.Deployment`, filled from the body |
| 4 | `Scheme.Default`, then `SetObjectDefaults_Deployment` | The same object with defaults |
| 5 | `Scheme.Convert`, then `Convert_v1_Deployment_To_apps_Deployment` | `*apps.Deployment`, with an empty `TypeMeta` |

`HubGroupVersion` is set to the internal version for every built-in resource in `apiserver/pkg/endpoints/installer.go`.

### Work on the internal type

| Step | Function | Result |
|---|---|---|
| 6 | Mutating admission. For a webhook, `admission.NewVersionedAttributes` converts to the version that the webhook wants | The object, possibly changed |
| 7 | `rest.BeforeCreate`, which calls the strategy's `PrepareForCreate` | `status` cleared, `generation` set to 1, fields of disabled features dropped |
| 8 | `rest.ValidateCreate`: the strategy's `Validate` on the internal object, then `ValidateDeclaratively`, which converts to the version of the *request* | A list of errors, empty if all is well |
| 9 | Validating admission | Accepted or refused |

### Internal type to etcd

| Step | Function | Result |
|---|---|---|
| 10 | `etcd3.store.Create` calls `PrepareObjectForStorage` | `resourceVersion` cleared |
| 11 | `runtime.Encode(s.codec, obj)`: conversion with `Convert_apps_Deployment_To_v1_Deployment`, then `protobuf.Serializer.Encode` | Bytes with the `k8s` prefix |
| 12 | `transformer.TransformToStorage` | The same bytes, or encrypted ones ([[08 - Secrets Management and Encryption at Rest]]) |
| 13 | `client.Kubernetes.OptimisticPut` | Stored, if the key did not exist |

The codec in step 11 was built once, at start-up, by `NewStorageCodec` (`apiserver/pkg/server/storage/storage_codec.go`). It encodes to the storage version and decodes to the internal version.

### Back to the client

| Step | Function | Result |
|---|---|---|
| 14 | `s.decoder.Decode(data, out, revision)`: recognizer, `protobuf.Serializer.Decode`, `Scheme.Default`, `Scheme.Convert` | A new internal object with `resourceVersion` set from the etcd revision |
| 15 | `transformResponseObject`, then `WriteObjectNegotiated` | An encoder for the request's version and the `Accept` type |
| 16 | `Convert_apps_Deployment_To_v1_Deployment`, then `json.Serializer.Encode` | JSON bytes |

Step 14 also happens on a create. The server decodes the bytes that it has just written, and does not return the object it had in memory. The response therefore shows what a later read will show.

A GET starts at step 14. When it is served from the watch cache, the object was decoded earlier, when it entered the cache. The object is then shared, which is why encoders must not change it. To avoid serializing the same watch event for every watcher, a cached object can remember its encoded forms (`runtime.CacheableObject`), keyed by the `Identifier` of the encoder.

## Code generators

`hack/update-codegen.sh` runs the generators. You can name one, for example `hack/update-codegen.sh conversions`, and `-?` lists them. Tags in a package's `doc.go` switch a generator on for that package.

| Generator | Reads | Emits | Purpose |
|---|---|---|---|
| `deepcopy-gen` | Any API type | `zz_generated.deepcopy.go`: `DeepCopyInto`, `DeepCopy`, `DeepCopyObject` | Copies without reflection, and the `runtime.Object` interface |
| `conversion-gen` | Internal and external types | `zz_generated.conversion.go`: `autoConvert_*`, `Convert_*`, `RegisterConversions` | Conversion to and from the hub |
| `defaulter-gen` | External types, `SetDefaults_*` functions, `+default` tags | `zz_generated.defaults.go`: `SetObjectDefaults_*`, `RegisterDefaults` | Defaulting |
| `validation-gen` | `+k8s:` validation tags on external types | `zz_generated.validations.go`: `Validate_*`, `RegisterValidations` | Declarative validation |
| `openapi-gen` | Comments and tags on external types | `pkg/generated/openapi/zz_generated.openapi.go`, and `zz_generated.model_name.go` beside the types | Published schemas |
| `go-to-protobuf` | External types | `generated.proto`, `generated.pb.go` | Protobuf encoding |
| `prerelease-lifecycle-gen` | `introduced`, `deprecated` and `removed` tags | `zz_generated.prerelease-lifecycle.go` | When a version appears and stops being served |

`openapi-gen` comes from the repository `kubernetes/kube-openapi`. The others live in `staging/src/k8s.io/code-generator/cmd`. Generators for clients, listers, informers and apply configurations are there too: see [[02 - Programming Against the API - client-go and Friends]].

**Why generate code at all?** The API change guide gives the reason for conversion: the older reflection-based functions were "highly inefficient", and conversion speed strongly affects the speed of the API server. Generated files are also committed to the repository, so a reviewer sees the effect of a type change in the diff.

## Validation

Validation answers one question: may this object be stored? In v1.38.0 two systems answer it together.

### Handwritten validation

The functions are in `pkg/apis/<group>/validation/validation.go`. They take the internal type and return a `field.ErrorList`. Each error has a type (such as `Invalid` or `Required`), a field path, the bad value and a message. The client receives all of them at once, with status 422.

This code can check anything, including rules across several fields. The weakness is that the rules are hidden in Go functions. The v1.36 release blog counts about 18,000 lines of it, and names inconsistency between resources and rules that tools cannot see as the reasons for a new approach.

### Declarative validation

Here, the rule is a comment tag on the *versioned* type, and `validation-gen` turns it into code (KEP-5073). From `staging/src/k8s.io/api/core/v1/types.go`:

```go
	// +optional
	// +k8s:optional
	// +default=1
	// +k8s:minimum=0
	Replicas *int32 `json:"replicas,omitempty" protobuf:"varint,1,opt,name=replicas"`
```

The generated `Validate_ReplicationControllerSpec` calls `validate.Minimum(ctx, op, fldPath, obj, oldObj, 0)`. The handwritten check for this field no longer exists. A comment in `ValidateReplicationControllerSpec` says "replicas and minReadySeconds are covered by declarative validation".

The basic functions are in `apimachinery/pkg/api/validate`. The documentation has the full catalogue of tags: required and optional fields, limits, formats, enumerations, unions, list semantics, immutability and update rules, and `+k8s:customValidation` as the way to call a handwritten function.

Three points help when you read the code:

- **It runs on the version of the request.** `validateDeclaratively` (`apiserver/pkg/registry/rest/validate.go`) converts the internal object to that version first. Each version carries its own tags, so tests must check that all versions of a kind reject the same objects.
- **Feature gates reach it as options.** A tag such as `+k8s:ifEnabled(HPAScaleToZero)=+k8s:minimum=0` needs the option `HPAScaleToZero`, which the strategy supplies in `DeclarativeValidationConfig`. If the option is missing, the request fails with an internal error, `undefined validation option "..."`.
- **It is not published.** The OpenAPI document of v1.38.0 shows no minimum for this field. The blog names publication as a future step.

### How the two run together

A built-in strategy usually embeds `rest.DeclarativeValidation`. For each create and update, the server runs the handwritten functions and then the generated ones. What happens to a declarative error depends on the prefix of its tag:

| Tag form | Declarative error | Handwritten counterpart |
|---|---|---|
| `+k8s:minimum=0` | Always returned | Deleted from the source, or never existed |
| `+k8s:beta(since: "1.37")=+k8s:minimum=0` | Returned while `DeclarativeValidationBeta` is on (the default) | Still runs. A matching error is removed from the answer, so the client sees one error and not two |
| `+k8s:alpha(since: "1.38")=+k8s:minimum=0` | Never returned, only compared | Decides |

The prefixes exist for *migration*. Replacing a check that has run for years is risky: if the new code is stricter, valid requests fail, and if it is looser, invalid objects get into etcd. So a migrated rule starts as alpha and runs in the shadow of the old one. A rule for a new field needs no prefix.

**Matching.** A handwritten error that has a declarative twin is marked in the code with `MarkCoveredByDeclarative()`, and usually names the rule with `WithOrigin("minimum")`. Two errors match if they have the same type, the same field path and the same origin. The message text does not count.

**Mismatches.** For alpha and beta rules, `gatherDeclarativeValidationMismatches` looks for errors that only one side found. Each one is logged and counted in `apiserver_validation_declarative_validation_mismatch_total`. The log line begins with:

```text
Unexpected difference between hand written validation and declarative validation error results
```

A mismatch does not change the answer. The prefix and the gate alone decide that.

**Panics.** If generated code panics, the server recovers, counts it in `apiserver_validation_declarative_validation_panic_total`, and adds an internal error. Internal errors are always returned, whatever the prefix, so the request fails.

| Gate | State in v1.38 | Effect |
|---|---|---|
| `DeclarativeValidation` | Stable since v1.36, locked on | Reports mismatches. The generated code runs in any case |
| `DeclarativeValidationBeta` | Beta since v1.36, on | Safety switch: off means that all beta rules go back into the shadow |
| `DeclarativeValidationTakeover` | Deprecated, locked off since v1.37 | None |

### Ratcheting

Suppose a new release adds a stricter rule, and an object in etcd breaks it. If every update checked the whole object, nobody could change a label on that object any more, and a controller could not remove its finalizer. **Ratcheting** is the solution: an update may keep a bad value that was already there, but may not introduce one.

| Object | Result |
|---|---|
| New and valid | Accepted |
| New and invalid | Refused |
| Existing, invalid part unchanged | Accepted |
| Existing, invalid part changed to another invalid value | Refused |

Handwritten validation needs special code for each case, normally an options struct that is filled from the old object. Generated validation has it built in. Before the checks for a field, the code compares old and new, and returns at once if they are equal:

```go
	// don't revalidate unchanged data
	if oldValueCorrelated && op.Type == operation.Update {
		if validate.SemanticDeepEqual(obj, oldObj) {
			return nil
		}
	}
```

List items need a way to find their old partner. For `listType=map` it is the key, and for `listType=set` it is the value. For an atomic list there is none. If you change one item of an atomic list, all items are checked again (derived from `validators/each.go` in `validation-gen`).

Ratcheting does not make a stricter rule compatible. Creates that used to work still fail.

## OpenAPI

OpenAPI is a standard format for describing HTTP APIs. The schemas start as Go comments and tags. `openapi-gen` turns them into `GetOpenAPIDefinitions`, and the server combines those definitions with its registered routes.

| | `/openapi/v3` | `/openapi/v2` |
|---|---|---|
| Shape | An index, and one document for each group version | One document for everything |
| Loses information | No | Yes: `default`, `nullable`, `oneOf` and others |
| Built for built-in types | At start-up, by `InstallV3` | On the first request, by `InstallV2` |
| Custom resources | A controller in `apiextensions/pkg/controller/openapiv3` | A controller in `apiextensions/pkg/controller/openapi` |

Both functions are in `apiserver/pkg/server/routes/openapi.go`. Building v2 on demand is new: the gate `OpenAPIV2LazyBuild` is beta and on in v1.38. It saves memory in clusters where nobody asks for v2. If the document cannot be built, the endpoint answers 503. Before, the server did not start.

The aggregator merges the documents of all three servers in the chain and of the aggregated API servers.

The schemas are not only documentation. The API server uses the v3 definitions itself, to learn list types and keys for server-side apply ([[06 - Declarative Management and Server-Side Apply]]).

> [!warning] A published schema is not the full validation
> The documentation warns that the validation rules in OpenAPI are usually incomplete. A manifest that passes an offline schema check can still be refused. A server-side dry-run runs all checks.

## Unstructured and custom resources

### Unstructured

`unstructured.Unstructured` (`apimachinery/pkg/apis/meta/v1/unstructured`) is a `runtime.Object` that wraps a `map[string]interface{}`. It has helper methods for the metadata, and it needs no registration: `Scheme.ObjectKinds` simply believes the `apiVersion` and `kind` in the map.

It keeps fields that it does not understand. That is the main difference from a typed object, which loses a field as soon as it is decoded into a struct without that field. A generic tool that reads, changes and writes objects should therefore use `Unstructured` ([[02 - Programming Against the API - client-go and Friends]]).

`runtime.DefaultUnstructuredConverter` converts between the map and a typed struct through reflection, without going through JSON text.

### One codec, different parts

The API extensions server inside kube-apiserver serves custom resources. It calls the same handlers, the same `Store` and the same `versioning.NewCodec` as the built-in types. It changes the parts that it plugs in (`apiextensions/pkg/apiserver/customresource_handler.go`):

| Job | Built-in type | Custom resource |
|---|---|---|
| Create an empty object | `Scheme.New` | `unstructuredCreator`: an empty map with the GVK set |
| Drop unknown fields | JSON decoding into the struct | `schemaCoercingDecoder`: prunes with the structural schema |
| Defaults | `SetObjectDefaults_*` | `structuraldefaulting.Default`, from `default` in the schema |
| Conversion | Generated functions through the internal hub | `crConverter`: strategy `None`, or a webhook |
| Hub version | Internal | The version in the request URL. There is no internal version |
| Validation | Go functions and generated code | OpenAPI schema, list types, then CEL rules |
| Field selectors | Registered function | `selectableFields` in the definition |
| Storage format | Protobuf | JSON (CBOR with the alpha gate) |

The server builds this set for each CustomResourceDefinition (CRD) when the first request arrives (`getOrCreateServingInfoFor`), and discards it when the definition changes.

### Structural schemas and pruning

A Go struct has a fixed set of fields with fixed types. A general OpenAPI schema does not: a field could exist only inside one branch of a `oneOf`. Kubernetes therefore demands a **structural schema**. Every field must have a type and must be declared outside `allOf`, `anyOf`, `oneOf` and `not`. With that guarantee, the server can walk the object and the schema side by side, and knows for each field whether it exists and what its default is. The type is `Structural` in `apiextensions/pkg/apiserver/schema`.

**Pruning** removes every field that the schema does not declare, except under `x-kubernetes-preserve-unknown-fields: true`. In strict mode, the pruned paths are reported as unknown fields, so `fieldValidation` works for custom resources as well.

On a request, the order is: decode, prune, default, admission, validate. Defaults apply in three places, according to the documentation: in the request with the defaults of the request version, when reading from etcd with the defaults of the *storage* version, and after mutating admission plugins that changed something. Defaults applied on read are not written back.

### Conversion of custom resources

With the strategy `None`, `nopConverter` changes only the `apiVersion` string. With `Webhook`, the server sends the objects to your service.

After every conversion, `schemaCoercingConverter` prunes the result with the schema of the *target* version. This leads to a trap.

> [!warning] Strategy `None` can lose data
> If a served version has a field that the storage version does not declare, the field passes the request checks and is then pruned while the object is converted for storage. The client gets no warning, because unknown fields are reported only for the request body. The documentation mentions the pruning briefly. The missing warning is derived from `customresource_handler.go`. Use `None` only if all versions have the same schema.

### Validation of custom resources

`customResourceStrategy` (`apiextensions/pkg/registry/customresource/strategy.go`) checks the OpenAPI schema, embedded metadata and list types, and then runs the CEL rules. If a basic check fails, for example a missing required field or a wrong type, the CEL rules are skipped, and the answer says `some validation rules were not checked because the object was invalid; correct the existing errors to complete validation`.

Updates are ratcheted here as well. It has been always on since its feature gate was removed. The documentation lists the exceptions, for example anything under `allOf` or `not`, and CEL rules that use `oldSelf`.

[[01 - Custom Resources and CRDs]] covers all of this from the author's side.

## Changing the API

The rules come from two documents of the Kubernetes community repository, `api_changes.md` and `api-conventions.md`, read at commit `fe52063599dd` of 2026-12-23.

### What counts as compatible

In short form, the six rules of the guide are:

1. A call that worked before must work after the change.
2. A call that does not use the change must behave as before.
3. A call that uses the change must not cause trouble on a server that does not have it.
4. Conversion to other versions and back must lose nothing.
5. Existing clients need not know about the change, even when others use it.
6. The server can be rolled back, and objects that do not use the change are not affected.

Some results are not obvious. A new required field breaks rule 1. A new default that changes behaviour breaks rule 2. A new value in an enumeration is not compatible unless clients were told to expect new values. Validation of `spec` fields can be neither tightened nor relaxed freely: tightening breaks writers, and relaxing breaks readers that relied on the old limit.

Rule 4 has a strong effect: **a new field must be added to every version of the kind.** If `v1` got the field and `v1beta1` did not, a client that reads and writes through `v1beta1` would erase it.

### Adding a field to a stable kind

| Step | Where | Why |
|---|---|---|
| 1. Add a feature gate, alpha and off | `pkg/features/kube_features.go` | The field is not proven yet |
| 2. Add the field to every version. Optional, a pointer, `omitempty`, a new protobuf number | `staging/src/k8s.io/api/<group>/<version>/types.go` | An unset field stays invisible to old clients |
| 3. Add it to the internal type | `pkg/apis/<group>/types.go` | The hub must express everything |
| 4. Add a default, if needed, in every version | `defaults.go`, or a `+default` tag | Reading any version gives the same meaning |
| 5. Add validation, as tags where possible | `types.go`, or `validation.go` | New fields use tags without a prefix |
| 6. Clear the field while the gate is off, *unless the old object already has it* | `PrepareForCreate`, `PrepareForUpdate` in the strategy | See below |
| 7. Generate, extend the fuzzer, test with the gate on and off | `hack/update-codegen.sh`, `pkg/apis/<group>/fuzzer` | Proves the round trip |

Step 6 looks strange until you think about an upgrade with several API servers. Suppose release *n* has the gate on, and a client sets the field. A server of release *n-1*, with the gate off, then handles an unrelated update. If it always cleared the field, it would destroy the data. So it blocks *new* use and keeps *existing* data.

The same reasoning applies to a new value of an existing enumeration, and it takes two releases. The first accepts the value only on updates of objects that already have it. The second accepts it everywhere.

If a feature is dropped, the field name and the protobuf number must never be used again. A comment in the type keeps them reserved.

### Adding an API version

1. Copy the directories of an existing version in `staging/src/k8s.io/api/<group>` and `pkg/apis/<group>`, rename, then make the changes. The guide recommends separate commits, so that reviewers can see the difference.
2. Register the version in `pkg/apis/<group>/install/install.go`.
3. Add it to `pkg/controlplane/instance.go`: stable versions are served by default, alpha and beta versions are not.
4. Set up its storage in `pkg/registry/<group>/rest`.
5. Write conversions for everything that differs from the internal type.

The new version must not become the preferred version in the release that introduces it, and it must not become the storage version. This protects the rollback. In the code, the order in `SetVersionPriority`, the override list and `emulatedStorageVersion` implement it.

### How round trips are tested

The tests fill an object with random values, convert and encode it through every version, and compare the result with the start (`apimachinery/pkg/api/apitesting/roundtrip`). A field that somebody forgot shows up as a difference. In addition, `staging/src/k8s.io/api/testdata` keeps encoded samples of every type from earlier releases (v1.34.0 to v1.37.0 in this tag), which the current code must still decode.

## Worked examples

> [!info] How these examples were built
> The values are illustrative. The steps, texts and byte sequences are derived from the v1.38.0 source. Nothing was run on a cluster.

### 1. One Deployment, step by step

A client sends this body to `POST /apis/apps/v1/namespaces/shop/deployments`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
```

1. **Decode.** The result is an `*appsv1.Deployment` with `Spec.Replicas == nil`.
2. **Default.** `SetDefaults_Deployment` sets `replicas: 1`, strategy `RollingUpdate` with `25%` and `25%`, `revisionHistoryLimit: 10` and `progressDeadlineSeconds: 600`. Pod-level defaults follow, such as `restartPolicy: Always`.
3. **Convert.** `Convert_Pointer_int32_To_int32` turns the pointer to 1 into the plain integer 1. The selector is not copied: both objects point to the same memory.
4. **Store.** `Convert_int32_To_Pointer_int32` makes a pointer again, and the protobuf serializer writes the object. The stored object now says `replicas: 1` explicitly.

If a later release changed the default to 2, this Deployment would keep 1, because the value was stored.

### 2. The bytes of the protobuf envelope

The type part of the envelope for this object contains `apps/v1` (7 bytes) and `Deployment` (10 bytes). In protobuf, each string costs one byte for the field and one for the length:

- Type message: (1 + 1 + 7) + (1 + 1 + 10) = 21 bytes, which is `0x15`.
- The stored value therefore starts with `6b 38 73 00 0a 15 0a 07`, followed by the text `apps/v1`.

For an encoded object of 500 bytes the total is:

| Part | Bytes |
|---|---|
| Prefix | 4 |
| `typeMeta` field: tag, length, message | 1 + 1 + 21 = 23 |
| `raw` field: tag, two-byte length, object | 1 + 2 + 500 = 503 |
| Empty `contentEncoding` and `contentType` | 2 + 2 = 4 |
| **Total** | **534** |

The envelope costs 34 bytes. This is also a useful check: a value in etcd that starts with `k8s` and a zero byte is an unencrypted protobuf object, and its kind can be read in plain text.

### 3. An autoscaler written as v2 and read as v1

`autoscaling` sets its version priority to `v2`, then `v1`, and `v2` has existed since v1.23. HorizontalPodAutoscalers are therefore stored as `v2`.

1. A user creates a `v2` object with a memory target. It is stored as `v2`.
2. An old client reads `/apis/autoscaling/v1/...`. The server decodes `v2` and converts it to the internal type.
3. `Convert_autoscaling_HorizontalPodAutoscaler_To_v1_HorizontalPodAutoscaler` finds that `v1` has only a field for the CPU target. It puts the memory metric as JSON into the annotation `autoscaling.alpha.kubernetes.io/metrics`.
4. The client changes `maxReplicas` and sends the object back.
5. The reverse function reads the annotation and restores the metric in the internal type. When the object is converted to `v2` for storage, nothing has been lost.

If the client removes annotations that it does not know, the memory metric is gone. The round trip works only with clients that keep what they do not understand.

### 4. A stricter rule and an old object

Assume that a field has the value 500, and that a new release adds the rule `+k8s:maximum=100`, without a prefix.

| Request | Old value | New value | Result |
|---|---|---|---|
| Update that changes only a label | 500 | 500 | Accepted: the field is unchanged, so its check is skipped |
| Update of the field | 500 | 400 | Refused: changed and still above 100 |
| Update of the field | 500 | 80 | Accepted, and from now on limited to 100 |
| Create | none | 500 | Refused |

The last line is why such a rule is still an incompatible change.

### 5. A field that disappears between two versions

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: backends.example.com
spec:
  group: example.com
  scope: Namespaced
  names:
    plural: backends
    singular: backend
    kind: Backend
  versions:
    - name: v1beta1
      served: true
      storage: true
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                host:
                  type: string
    - name: v1
      served: true
      storage: false
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                host:
                  type: string
                port:
                  type: integer
  conversion:
    strategy: None
```

1. A client creates a `v1` Backend with `host` and `port`. The strict decoder checks it against the `v1` schema: no unknown fields.
2. Validation with the `v1` schema succeeds.
3. For storage, `nopConverter` changes `apiVersion` to `example.com/v1beta1`.
4. `schemaCoercingConverter` prunes with the `v1beta1` schema, which has no `port`. The field is removed.
5. The server decodes the stored bytes for its answer. The create succeeds, and the response has no `port`.

The fix is to add `port` to the schema of `v1beta1` as well. This is rule 4 of the compatibility rules, applied to your own API.

## Good practice

- **Keep every version of a type able to express the same information.** Documented, in the API change guide. For your own CRDs with strategy `None`, use the same schema in all versions.
- **Send `fieldValidation=Strict` from your own tools.** Rule of thumb: a typing error becomes a 400 instead of a missing setting. Test it with a misspelled field. Remember that it needs JSON or YAML.
- **Ask for protobuf with a fallback to JSON** in clients that handle many built-in objects. Documented.
- **Use `Unstructured` or a patch in generic tools.** Rule of thumb: a typed read-modify-write with an old library removes fields that the library does not know. Test it by setting a new field, running the tool, and reading the object again.
- **Copy before you change.** Objects from a cache or an unsafe conversion can share memory with others. Call `DeepCopy` first.
- **Never store or log internal types.** Rule of thumb: their shape can change in any release, and nothing converts old data.
- **Watch the mismatch and panic metrics after an upgrade.** Documented. A rising count is a reason to look at the log, and possibly to turn off `DeclarativeValidationBeta`.
- **Write new rules for built-in types as tags.** Documented: the guide prefers declarative validation for every rule that it supports.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `no kind "X" is registered for version "..." in scheme "..."` in a client or controller | The type was never added to that scheme | Call the package's `AddToScheme`, or use a dynamic client |
| `no matches for kind` in `kubectl` | Different problem: the *server* does not serve that kind | Check discovery with `kubectl api-resources` |
| `strict decoding error: unknown field "..."` | Misspelled field, wrong letter case, or a field that this server version does not know | Correct the manifest, or check the server version |
| A field disappears without a message | Protobuf from a newer client, a gate that is off, or pruning during CRD conversion | See the debugging list below |
| 415 Unsupported Media Type | The server does not know the `Content-Type` of the body, for example CBOR while its gate is off | Send JSON |
| 406 Not Acceptable | `Accept` names only formats that this resource lacks, for example protobuf for a custom resource | Add `application/json` to `Accept` |
| `field label not supported: ...` | The kind does not allow this field selector | Use a label, filter in the client, or add `selectableFields` to your CRD |
| Lists of one resource fail with a decode error after a downgrade | Objects were stored in a version that the old server does not know | Go back to the newer version, migrate the stored objects, then downgrade |
| Reads and writes of a custom resource fail after its conversion webhook stops | Objects in another version than the requested one need the webhook | Restore the webhook. See [[01 - Custom Resources and CRDs]] |
| `undefined validation option "..."` | A tag names an option that the strategy does not supply | A bug in the API's code: add the option to `DeclarativeValidationConfig` |

## Debugging

**A field is missing after a write.** Go through the round trip in order:

1. Send the object again with `--dry-run=server -o yaml` and strict validation. Is the field in the answer?
2. An unknown field error means that decoding dropped it. Check the spelling and the server version.
3. If there is no error and the field is missing, read the field's description with `kubectl explain`. It often names a feature gate. The strategy clears fields of disabled features without an error.
4. For a custom resource, compare the schema of the requested version with that of the storage version.
5. If the field is there after the dry-run and vanishes later, another client overwrites it. Look at `managedFields`.

**Which version is stored?** kube-apiserver logs a line such as `storing deployments.apps in apps/v1, reading as apps/__internal` at log level 3 when it starts. For a custom resource, look at `spec.versions[].storage` and `status.storedVersions` in the CRD.

**See the same object in different forms.** These read-only commands show negotiation and conversion:

```bash
kubectl get --raw /apis/autoscaling/v1/namespaces/shop/horizontalpodautoscalers/web
kubectl get --raw /apis/autoscaling/v2/namespaces/shop/horizontalpodautoscalers/web
kubectl get --raw /openapi/v3/apis/apps/v1
```

**Metrics.**

| Metric | Meaning | Stability |
|---|---|---|
| `apiserver_validation_declarative_validation_mismatch_total` | Handwritten and declarative results differed | Beta |
| `apiserver_validation_declarative_validation_parity_discrepancies_total` | The same, with a label for kind and operation | Alpha |
| `apiserver_validation_declarative_validation_panic_total` | Generated validation panicked | Beta |
| `apiserver_storage_decode_errors_total` | Stored objects that could not be decoded, by resource | Alpha |
| `apiserver_conversion_webhook_duration_seconds` | Time spent in CRD conversion webhooks | Alpha |

**Finding the code for a behaviour.** For a kind in group `<group>`: defaults are in `pkg/apis/<group>/<version>/defaults.go` and in `+default` tags. Conversions are in `conversion.go` in the same place. Rules are in `pkg/apis/<group>/validation` and in the tags of `types.go`. Dropped fields are in `pkg/registry/<group>/<resource>/strategy.go`. [[05 - Reading the Source - The Deployment Controller Line by Line]] teaches the method in general.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Ratcheting of list types in custom resources | CRD task page: adding `x-kubernetes-list-type: set` to a list with duplicates "will always result in an error" | `ValidateUpdate` in `apiextensions/pkg/registry/customresource/strategy.go` checks set and map lists only if the *old* object passes that check | Plan for an error, as documented. An object that already has duplicates can probably still be updated, and new duplicates in it are not caught either |
| Names of the validation metrics | Declarative API Validation page: `declarative_validation_mismatch_total` and others | The full names start with `apiserver_validation_`, as in the metrics reference | Use the full names in queries and alerts |
| Table responses | API Concepts, protobuf section: tables can be requested in "this encoding" | `AllowsMediaTypeTransform` in `apiserver/pkg/endpoints/handlers/rest.go` allows `Table` only as JSON or YAML | Ask for `application/json;as=Table`. Protobuf alone gives 406 |
| `WithDeclarativeEnforcement()` | The feature gate page of `DeclarativeValidationBeta` says that enforcement applies to resources using it | No such function exists. The tag prefix and the gate decide for every strategy that embeds `rest.DeclarativeValidation` | Ignore the name |
| `contentType` in the protobuf envelope | API Concepts: unspecified means protobuf | The comment in `apimachinery/pkg/runtime/types.go` says that unspecified means JSON. The protobuf decoder ignores the field and always reads `raw` as protobuf | The documented meaning is right for this format |
| Turning `DeclarativeValidation` off | KEP-5073 (not a docs page), feature gate section: when the gate is disabled, only handwritten validation runs | `validateDeclaratively` in `apiserver/pkg/registry/rest/validate.go` always runs the generated code. The gate only switches the mismatch report | No effect in v1.38, where the gate is locked on. Do not expect the gate to have been an off switch for unprefixed rules |
| `OpenAPIV2LazyBuild` | No feature gate page | Beta and on in v1.38 (`apiserver/pkg/features/kube_features.go`) | A broken v2 document shows up as a 503 on the endpoint, not as a failed start |
| Commands for contributors | API change guide: `make generated_files`, `hack/update-generated-protobuf.sh` | Neither exists in this tag | Use `hack/update-codegen.sh` |

## Checklist

- [ ] I can say what the scheme maps, and when it stops changing.
- [ ] I can name the three steps of decoding: serializer, defaulter, convertor.
- [ ] I know that defaulting also runs when an object is read from etcd.
- [ ] I know why a storage version may lag behind the newest version.
- [ ] My clients use strict field validation, and accept JSON as a fallback.
- [ ] My generic tools do not drop fields that they do not know.
- [ ] All versions of my CRDs can express the same information.
- [ ] I alert on, or at least look at, declarative validation mismatches after an upgrade.
- [ ] Before I add a field, I have a plan for old clients, old servers and rollback.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break.

1. **See a conversion annotation.** Create a `v2` HorizontalPodAutoscaler with a memory target, then read it through `autoscaling/v1`. Find the metric. Predict what happens if you remove the annotation and write the object back through `v1`, then test it.
2. **Compare the three validation levels.** Send one Deployment with a misspelled field using `Ignore`, `Warn` and `Strict`. Observe the status code, the headers and the stored object.
3. **Lose a field.** Create the CRD of worked example 5 and a `v1` object with `port`. Observe where the field disappears, and whether anything warns you. Then correct the schema.
4. **Trace a rule.** Choose one field of a built-in kind that rejects some values. Find the rule in the source. Decide whether it is handwritten, a tag, or both, and which one produces the message that you see.

## Sources

**Documentation** (kubernetes.io)

- Declarative API Validation, `/docs/reference/using-api/declarative-validation/`
- Kubernetes API Concepts, `/docs/reference/using-api/api-concepts/`
- The Kubernetes API, `/docs/concepts/overview/kubernetes-api/`
- Storage Versions, `/docs/concepts/overview/working-with-objects/storage-version/`
- Extend the Kubernetes API with CustomResourceDefinitions, `/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/`
- Versions in CustomResourceDefinitions, `/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/`
- Feature Gates, `/docs/reference/command-line-tools-reference/feature-gates/`
- Kubernetes Metrics Reference, `/docs/reference/instrumentation/metrics/`
- Blog: Kubernetes v1.36: Declarative Validation Graduates to GA, 2026-05-05

**API rules**

- The GitHub repository `kubernetes/community` at commit fe52063599dd, `contributors/devel/sig-architecture/api_changes.md` and `api-conventions.md`, read 2026-12-28

**KEPs**

- KEP-5073, Declarative Validation
- KEP-4222, CBOR Serializer

**Source code**: the GitHub repository `kubernetes/kubernetes` at tag v1.38.0

- `staging/src/k8s.io/apimachinery/pkg/runtime`: `interfaces.go`, `scheme.go`, `codec.go`, `converter.go`, `types.go`, `error.go`
- `staging/src/k8s.io/apimachinery/pkg/runtime/serializer`: `codec_factory.go`, `versioning/versioning.go`, `json/json.go`, `protobuf/protobuf.go`, `cbor/cbor.go`, `recognizer/recognizer.go`
- `staging/src/k8s.io/apimachinery/pkg/conversion/converter.go`
- `staging/src/k8s.io/apimachinery/pkg/apis/meta/v1`, `staging/src/k8s.io/apimachinery/pkg/api/validate`
- `staging/src/k8s.io/apiserver/pkg/endpoints/handlers`: `create.go`, `update.go`, `get.go`, `rest.go`, `response.go`, `negotiation/negotiate.go`
- `staging/src/k8s.io/apiserver/pkg/registry/rest`: `create.go`, `update.go`, `validate.go`
- `staging/src/k8s.io/apiserver/pkg/server/storage`, `staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go`, `staging/src/k8s.io/apiserver/pkg/server/routes/openapi.go`
- `staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver`, `staging/src/k8s.io/apiextensions-apiserver/pkg/registry/customresource/strategy.go`
- `staging/src/k8s.io/code-generator/cmd`, `hack/update-codegen.sh`
- `pkg/apis/apps`, `pkg/apis/autoscaling`, `pkg/apis/core`, `pkg/registry/apps/deployment/strategy.go`, `pkg/kubeapiserver/default_storage_factory_builder.go`

## Self-check questions

1. A client sends JSON for `apps/v1`, and etcd stores `apps/v1`. Why does the object still become a different Go type in between?
2. You read an old object and see a field that did not exist when the object was created. Where does the value come from, and is it in etcd?
3. How does the server know the type of a protobuf value that it reads from etcd?
4. A rule carries `+k8s:alpha(since: "1.38")`. The declarative check finds an error and the handwritten one does not. What does the client see, and what does the operator see?
5. Why must a strategy keep a field whose feature gate is off if the old object already has it?
6. Which three things does the structural schema do for a custom resource that a Go type does for a built-in one?
7. Why may a new API version not become the storage version in the release that introduces it?
8. `fieldValidation=Strict` is set, and an unknown field is still lost without an error. Name two ways this can happen.

> [!success]- Answers
> 1. Built-in types are converted to the internal version, on which the registry, the strategy and the handwritten validation work. It is converted back for storage and for the response.
> 2. From defaulting, which runs whenever a versioned object is decoded, also from etcd. The value is not in etcd until the object is written again.
> 3. The value starts with the bytes `k8s` and zero, followed by an envelope that contains `apiVersion` and `kind`. The scheme maps these to a Go type.
> 4. The client sees success, because alpha rules never reject. The operator sees a log line and an increase of the mismatch counter.
> 5. Another API server with the gate on may have accepted the value, for example during an upgrade. Clearing it on an unrelated update would destroy data.
> 6. It decides which fields exist (pruning), supplies default values, and gives the types that validation checks.
> 7. After a rollback, the older server could not decode objects that were stored in the new version.
> 8. The body was protobuf, for which strict decoding does not exist. Or the resource is a custom resource whose storage version does not declare the field, so that it is pruned during conversion. A disabled feature gate also removes a field without an error, although the field itself is known.

**Next:** [[03 - Storage, Resource Versions and the Watch Cache]]
