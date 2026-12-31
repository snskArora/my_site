#kubernetes #extending

# Custom Resources and CRDs

> [!abstract] What you will learn
> - When a new API type is the right tool, and when a ConfigMap or your own API server fits better.
> - Every field of a CustomResourceDefinition, and what the API server does with it.
> - What a structural schema is, why it is required, and in which order pruning, defaulting and validation run.
> - How to write validation rules in CEL, how the server prices them, and which old errors an update may keep.
> - How versions, conversion webhooks and storage migration work, and how to remove an old version without losing data.
> - What the `status` and `scale` subresources change for generation, permissions and autoscaling.
> - What happens to the instances when a CustomResourceDefinition is deleted.
> - How to design a type that behaves like a built-in one.

## Summary

A **custom resource** is an API type that is not compiled into Kubernetes. You add one by creating a **CustomResourceDefinition** (CRD), an ordinary API object that describes the new type: its group, its names, its versions and a schema for each version. No code is needed. A moment later the API server answers at `/apis/<group>/<version>/<plural>`, and the new type has storage in etcd, watches, `kubectl` support, authentication, authorization, admission and audit, like a Deployment.

Five facts carry the rest of this file:

1. **A CRD stores data and does nothing else.** Something happens only when a controller watches the objects and acts on them ([[04 - Writing Controllers with controller-runtime]], [[08 - Operators - Patterns, Pitfalls and Lifecycle]]).
2. **The schema does the work of a Go type.** It decides which fields exist (pruning), what they contain when you leave them out (defaulting) and which values are legal (validation). That is only possible if the schema is *structural*.
3. **A tighter rule does not check stored objects.** Nothing is validated when an object is read. The next update meets the new rule, and *ratcheting* forgives the parts that this update did not change.
4. **Each object is stored in one version and can be served in several.** The server converts on the way. The default conversion changes only the `apiVersion` string, so it is safe only between identical schemas.
5. **Deleting a CRD deletes all its objects**, in all namespaces.

This file describes Kubernetes v1.38.0. The CRD API is `apiextensions.k8s.io/v1`. The library code behind it, such as codecs and `Unstructured`, is explained in [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]].

## When to define your own type

The documentation compares three places for structured data in the cluster. This table is my summary of the page "Custom Resources".

| | ConfigMap | CRD | Aggregated API |
|---|---|---|---|
| What it is | A built-in kind that holds strings | A new kind, served by kube-apiserver | A new group, served by an API server that you write and run |
| Good for | A configuration file that a program in a Pod reads | Desired state that a controller acts on | Special storage, special subresources or protocols |
| Schema and validation | None | Yes, declared in the CRD | Whatever you program |
| `spec` and `status` | No | Yes | Yes |
| Storage | etcd | etcd, always | Your choice |
| Extra subresources such as `logs` | No | No, only `status` and `scale` | Yes |
| Strategic merge patch, protobuf | Yes | No | Possible |
| What can fail in addition | Nothing | A conversion webhook, if you use one | Your server, its storage and its certificates |

**Take a ConfigMap** if there is an established file format, if the consumer reads a file or an environment variable, or if you want a rolling update when the content changes. **Take a CRD** if you want `kubectl get mythings`, watches, and automation that reacts to the object. **Take an aggregated API** only if a CRD cannot do the job. The mechanism is in [[01 - API Aggregation and Other Extension Points]].

There is a fourth answer: do not put it in the cluster at all. The documentation lists signs that an API is not declarative: the client says "do this" and waits for the result, the objects are larger than a few kilobytes or number in the thousands, clients need tens of requests per second all the time, or the data belongs to end users. Such data shares etcd with your Pods and Secrets, so a busy application could slow down the whole control plane.

## Anatomy of a CRD

The running example is a kind `Cache`: a small in-memory cache that a controller, not shown here, turns into Pods. The definition is complete and is used in the rest of the file.

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: caches.data.example.com
spec:
  group: data.example.com
  scope: Namespaced
  names:
    plural: caches
    singular: cache
    kind: Cache
    listKind: CacheList
    shortNames:
      - cch
    categories:
      - data
  versions:
    - name: v1
      served: true
      storage: true
      subresources:
        status: {}
        scale:
          specReplicasPath: .spec.replicas
          statusReplicasPath: .status.replicas
          labelSelectorPath: .status.selector
      selectableFields:
        - jsonPath: .spec.mode
      additionalPrinterColumns:
        - name: Mode
          type: string
          jsonPath: .spec.mode
        - name: Replicas
          type: integer
          jsonPath: .spec.replicas
        - name: Ready
          type: string
          jsonPath: .status.conditions[?(@.type=="Ready")].status
        - name: Memory
          type: string
          jsonPath: .spec.memory
          priority: 1
        - name: Age
          type: date
          jsonPath: .metadata.creationTimestamp
      schema:
        openAPIV3Schema:
          description: Cache is a small in-memory cache.
          type: object
          required:
            - spec
          properties:
            spec:
              description: The desired state of the cache.
              type: object
              required:
                - memory
              properties:
                memory:
                  description: Memory for each replica, for example 512Mi.
                  type: string
                  maxLength: 16
                  x-kubernetes-validations:
                    - rule: isQuantity(self) && quantity(self).sign() > 0
                      message: must be a positive quantity, for example 512Mi
                mode:
                  type: string
                  enum:
                    - Standalone
                    - Replicated
                  default: Standalone
                replicas:
                  type: integer
                  format: int32
                  minimum: 0
                  maximum: 9
                  default: 1
                storageClassName:
                  type: string
                  maxLength: 253
                  x-kubernetes-validations:
                    - rule: self == oldSelf
                      message: storageClassName is immutable
                users:
                  type: array
                  maxItems: 50
                  x-kubernetes-list-type: map
                  x-kubernetes-list-map-keys:
                    - name
                  items:
                    type: object
                    required:
                      - name
                    properties:
                      name:
                        type: string
                        minLength: 1
                        maxLength: 63
                      access:
                        type: string
                        enum:
                          - ReadOnly
                          - ReadWrite
                        default: ReadOnly
              x-kubernetes-validations:
                - rule: self.mode == 'Replicated' || self.replicas <= 1
                  message: more than one replica needs mode Replicated
                  fieldPath: .replicas
                - rule: has(self.storageClassName) == has(oldSelf.storageClassName)
                  message: storageClassName cannot be added or removed after creation
            status:
              type: object
              properties:
                observedGeneration:
                  type: integer
                  format: int64
                replicas:
                  type: integer
                  format: int32
                selector:
                  type: string
                conditions:
                  type: array
                  x-kubernetes-list-type: map
                  x-kubernetes-list-map-keys:
                    - type
                  items:
                    type: object
                    required:
                      - type
                      - status
                      - lastTransitionTime
                      - reason
                      - message
                    properties:
                      type:
                        type: string
                        maxLength: 316
                      status:
                        type: string
                        enum:
                          - "True"
                          - "False"
                          - Unknown
                      observedGeneration:
                        type: integer
                        format: int64
                      lastTransitionTime:
                        type: string
                        format: date-time
                      reason:
                        type: string
                        maxLength: 1024
                      message:
                        type: string
                        maxLength: 32768
```

And one instance:

```yaml
apiVersion: data.example.com/v1
kind: Cache
metadata:
  name: sessions
  namespace: shop
spec:
  memory: 512Mi
  mode: Replicated
  replicas: 3
  users:
    - name: web
      access: ReadWrite
```

### The fields of `spec`

The rules in the last column come from `pkg/apis/apiextensions/validation/validation.go` in the apiextensions server.

| Field | Meaning | Rules |
|---|---|---|
| `metadata.name` | The name of the CRD | Must be exactly `<plural>.<group>` |
| `group` | The API group in the URL | A DNS subdomain with at least one dot. Never changeable |
| `scope` | `Namespaced` or `Cluster` | Not changeable once the CRD is established |
| `names.plural` | The resource name in URLs and RBAC (role-based access control) rules | Lower case. Never changeable |
| `names.singular` | A name for the command line | Default: `kind` in lower case |
| `names.kind`, `names.listKind` | The value of `kind` in objects and lists | `listKind` defaults to `<kind>List`. The two must differ. `kind` is not changeable once established |
| `names.shortNames`, `names.categories` | Shortcuts for clients | Lower-case DNS labels |
| `versions[]` | One entry for each version | Unique names. Exactly one has `storage: true` |
| `conversion` | How objects move between versions | Default: `strategy: None` |
| `preserveUnknownFields` | An old switch that turned pruning off | Deprecated. `true` is refused for new CRDs |

Each entry in `versions` has these fields:

| Field | Meaning |
|---|---|
| `name` | The version in the URL, such as `v1` or `v1beta1` |
| `served` | Whether the API answers for this version |
| `storage` | Whether new writes are stored in this version |
| `deprecated`, `deprecationWarning` | Every request to the version gets a warning header. The text is optional and has at most 256 characters |
| `schema.openAPIV3Schema` | The schema. Required for every version, served or not |
| `subresources` | `status` and `scale` |
| `additionalPrinterColumns` | Columns for `kubectl get` |
| `selectableFields` | Fields that a field selector may use, at most 8 |

Groups that end in `k8s.io` or `kubernetes.io` are reserved for the Kubernetes project. A CRD in such a group needs the annotation `api-approved.kubernetes.io` with a link to the approval, or a value that starts with `unapproved`. The condition `KubernetesAPIApprovalPolicyConformant` shows the result. Use a domain that you own for your own types.

### How the definition becomes an API

Several small controllers inside kube-apiserver process a CRD (`pkg/controller` and `pkg/apiserver` in the apiextensions server). They run in the API server itself, not in kube-controller-manager.

```mermaid
sequenceDiagram
  participant U as Client
  participant A as API server
  participant N as Naming controller
  participant E as Establishing controller
  participant D as Discovery and OpenAPI controllers
  U->>A: "POST CustomResourceDefinition"
  A->>A: "Validate, compile the CEL rules, store"
  A-->>U: "201 Created"
  N->>A: "status: acceptedNames, NamesAccepted=True"
  E->>A: "status: Established=True"
  D->>D: "Publish discovery and OpenAPI"
  U->>A: "POST Cache"
  A->>A: "Build storage and handlers for each version"
  A-->>U: "201 Created"
```

1. **Create.** The server validates the CRD and compiles every CEL rule. An invalid rule fails here and not later. It sets `status.storedVersions` to the storage version.
2. **Names.** The naming controller compares the names with those of the other CRDs *in the same group*. If they are free, it copies them to `status.acceptedNames` and sets `NamesAccepted` to `True`.
3. **Establish.** The establishing controller sets `Established` to `True`. If kube-apiserver runs with `--apiserver-count` above 1 (the default is 1), it waits 5 seconds first, so that the other API servers have seen the CRD as well.
4. **Publish.** The discovery controller adds the type to discovery, and the OpenAPI controllers add the schema to the published specification. Both wait for `Established`.
5. **Serve.** `crdHandler` builds the storage, the validators and the compiled rules when the first request arrives, once for each version that is served or stored. Each of them has its own watch cache ([[03 - Storage, Resource Versions and the Watch Cache]]).

> [!warning] A CRD is not ready when `kubectl apply` returns
> An object created directly after its CRD can fail with `no matches for kind`. Wait first: `kubectl wait --for=condition=Established crd/caches.data.example.com`. According to the documentation, the reliable sign is that the resource shows up in discovery.

**Creates are slow for a moment.** If the CRD was established less than 2 seconds ago, the handler sleeps 2 seconds before it creates an object. A comment in the code explains why: with several API servers, one of them could accept the create while another does not know the type yet, and the next `get` would answer 404.

**A change to the CRD rebuilds everything.** If `spec` or the accepted names change, the handler discards the storage of all versions and builds it again on demand. Requests that are already running may finish. All watches on the type end, and clients start them again. A change of `status` or `metadata` alone does not cause this.

### Name conflicts and conditions

Two CRDs in one group cannot share a plural, singular or short name, or a kind or list kind. The first one to get the name keeps it.

| Condition | Meaning | Reasons |
|---|---|---|
| `NamesAccepted` | The names in `spec` are free | `NoConflicts`, or `PluralConflict`, `SingularConflict`, `ShortNamesConflict`, `KindConflict`, `ListKindConflict` |
| `Established` | The type is served | `NotAccepted`, `Installing`, `InitialNamesAccepted`, `InvalidCABundle` |
| `NonStructuralSchema` | Present only if a schema breaks the structural rules | `Violations`, `StructuralError` |
| `Terminating` | The CRD is being deleted | See "Finalizers and deletion" below |
| `StorageMigrating` | A storage migration is running or has ended | `MigrationRunning`, `MigrationSucceeded`, `MigrationFailed` |

Once established, a CRD stays established until it is deleted. If you later add a short name that is taken, `NamesAccepted` turns `False`, but the type continues to work with the names in `status.acceptedNames`. When the other CRD is deleted, its names are free, and the controller checks the rest of the group again.

Names in *different* groups are not compared. Two groups may both have a `backups` resource with the short name `bk`. Then `kubectl get bk` has to pick one. Use the full form `caches.data.example.com` in scripts. `status.observedGeneration` and the same field in the conditions are part of the API with the feature gate `CRDObservedGenerationTracking` (beta, on since 1.36). In v1.38.0 I found only the storage migration controller filling it, so do not wait for it.

## Structural schemas

The schema is written in a subset of OpenAPI v3.0. OpenAPI is a standard for describing HTTP APIs, and its schema part describes the shape of JSON data. In `apiextensions.k8s.io/v1`, every schema must also be **structural**.

### Why the server insists

General OpenAPI can say "either a number called `port` or a string called `socket`" with `oneOf`, and declare the fields only inside the branches. That is enough to validate a document. It is not enough to *change* one. To prune, the server must know whether a field exists. To set a default, it must know where. To merge two writers with server-side apply, it must know which lists are sets. If the answer depended on the branch that happens to match, none of this would be well defined. So the rule is: one plain skeleton tells which fields exist and what type they have, and everything conditional may only add restrictions to it (KEP-2335).

### What is required

| Rule | Example of a violation | Message in the source |
|---|---|---|
| Every field, item and the root has a non-empty `type` | `foo: {pattern: abc}` | `must not be empty for specified object fields` |
| The root has `type: object` and no `additionalProperties` | A root of type `array` | `must be object at the root` |
| `type: array` has `items` with one schema | An array without `items` | `must be specified` |
| A field used in `allOf`, `anyOf`, `oneOf` or `not` is also declared outside | `bar` appears only under `anyOf` | `because it is defined in ...` |
| Inside those four, none of `type`, `default`, `title`, `description`, `nullable`, `additionalProperties` or an `x-kubernetes-*` extension | `anyOf: [{properties: {bar: {type: integer}}}]` | `must be empty to be structural` |
| `metadata` at the root restricts only `name` and `generateName` | A pattern for `metadata.labels` | `must not specify anything other than name and generateName, but metadata is implicitly specified` |

The type may be missing in two cases: `x-kubernetes-int-or-string: true` and `x-kubernetes-preserve-unknown-fields: true`.

This is a structural way to write "exactly one of `port` and `socket`":

```yaml
type: object
properties:
  port:
    type: integer
  socket:
    type: string
oneOf:
  - required: ["port"]
  - required: ["socket"]
```

A v1 CRD with a non-structural schema is refused at creation. The condition `NonStructuralSchema` therefore appears only on old CRDs that were created through the removed `v1beta1` API.

### The Kubernetes extensions

| Extension | Effect | Limits |
|---|---|---|
| `x-kubernetes-preserve-unknown-fields: true` | Fields below this node that the schema does not declare are kept. Pruning starts again inside every declared property | Only `true` or absent |
| `x-kubernetes-embedded-resource: true` | The value is a complete Kubernetes object. `apiVersion`, `kind` and `metadata` are implied and validated | Needs `type: object`, and either `properties` or `x-kubernetes-preserve-unknown-fields` |
| `x-kubernetes-int-or-string: true` | An integer or a string, such as `80` or `"25%"` | Not together with the two above |
| `x-kubernetes-list-type` | `atomic` (default), `set` or `map` | Only on arrays |
| `x-kubernetes-list-map-keys` | The fields that identify an item of a `map` list | Scalar fields, each required or with a default, not nullable |
| `x-kubernetes-map-type` | `granular` (default) or `atomic` | Only on objects |
| `x-kubernetes-validations` | CEL rules | Not inside `allOf`, `anyOf`, `oneOf`, `not` |

```yaml
type: object
properties:
  extraConfig:
    type: object
    x-kubernetes-preserve-unknown-fields: true
  template:
    type: object
    x-kubernetes-embedded-resource: true
    x-kubernetes-preserve-unknown-fields: true
  maxUnavailable:
    x-kubernetes-int-or-string: true
```

**Preserve unknown fields with care.** Such a subtree is stored without any check. Spelling mistakes survive, `kubectl explain` cannot describe it, and CEL rules cannot see it. It is right for data whose shape you do not own, and wrong as a way to postpone the design.

### List types decide who owns what

Server-side apply tracks which writer owns which field ([[06 - Declarative Management and Server-Side Apply]]). For a custom resource, the only source of merge information is your schema. Without markers, every list is `atomic`: one owner, replaced as a whole.

| You have | Choose | Effect |
|---|---|---|
| A list of objects with a name | `map` with the key `name` | Two writers can each manage their own item. Keys must be unique |
| A list of distinct strings | `set` | Two writers can each add values. Values must be unique |
| A list where the order or the whole matters, such as arguments | `atomic` | The last writer replaces everything |

A `set` of objects needs items with `x-kubernetes-map-type: atomic`. Even then the server warns that server-side apply and CEL do not support it, so use scalars. The type has other effects as well: only in a `map` list can a rule compare an item with its old value, and only there does ratcheting work per item.

Choose before the first release. The documentation recommends against a later change from `atomic` to a finer type, because the server cannot work out who owns the parts.

## Pruning and defaulting

### Pruning

**Pruning** removes each field that the schema of the version does not declare. `apiVersion`, `kind` and `metadata` are always kept. The reason is safety over time. If unknown data were stored, an old typing mistake such as `replica: 5` could come to life years later, when a new version introduces a field with that name.

Whether the client hears about it depends on `fieldValidation`: `Strict` gives an error, `Warn` a warning, `Ignore` silence. `kubectl` asks for `Strict` by default. A client that sends nothing gets `Warn`.

### Defaulting

A `default` fills in a field that is absent. The rules:

- A default is applied only if the **parent object exists**. If `spec` is missing, a default for `spec.replicas` does nothing. To reach it, give `spec` itself a default, such as `default: {}`.
- A default must be valid for its own schema, including the CEL rules, and must not contain unknown fields. The server checks this when you write the CRD.
- Defaults are not allowed for `metadata` at the root.
- `null` for a field that is not `nullable` counts as absent: it is dropped, or replaced by the default. With `nullable: true`, a `null` stays.

### The order on a write

This is the path of a `POST`, derived from `customresource_handler.go`, `create.go` and `strategy.go`. Every step uses the schema of the version **in the URL**, except step 8.

| # | Step | Details |
|---|---|---|
| 1 | Decode | JSON or YAML. Strict mode notes duplicate fields |
| 2 | Prune | Unknown fields go, then `null` values that are not allowed and have no default |
| 3 | Default | From the schema of the request version |
| 4 | Mutating admission | If a webhook changed something, defaults are applied again |
| 5 | Prepare | `status` is removed if the subresource is on. `metadata.generation` becomes 1 |
| 6 | Validate | `metadata`, then the OpenAPI schema, the values of the scale paths, embedded objects, uniqueness in `set` and `map` lists, and last the CEL rules |
| 7 | Validating admission | Webhooks and policies ([[05 - Admission Control, Webhooks and CEL Policies]]) |
| 8 | Convert | If the storage version is a different one: convert, then prune with the **storage** schema |
| 9 | Store | As JSON in etcd |

Two results are easy to miss:

- **An object is never validated against the schema of its storage version**, unless the request used that version. If `v1` is stored and has a stricter rule than `v1beta1`, a client can use `v1beta1` to store an object that `v1` would refuse. Give all versions equivalent rules.
- **Defaults come before admission.** A mutating webhook cannot tell whether the user wrote the value or left it out.

### The order on a read

| # | Step | Schema used |
|---|---|---|
| 1 | Decode the stored JSON and prune | The version in which *this object* is stored |
| 2 | Default | The same |
| 3 | Convert to the requested version, then prune | The requested version |

Three more results:

- **A new default appears in old objects at once**, on every read, without being written back. A new default is thus a change for all existing objects. Only the next update stores it.
- **After the conversion no defaults are applied.** If `v1` has a new field with a default, and an old object is still stored as `v1beta1`, a `v1` reader can see the object without that field. The documentation says this indirectly: on reads, the defaults of the storage version apply. A conversion webhook should fill in such fields.
- **Nothing is validated on a read.** Old invalid objects stay readable. Pruning, however, does apply: if you remove a field from the schema, its data disappears from every answer immediately, and from etcd at the next write.

> [!warning] Removing a field from a schema deletes data
> The value is still in etcd until the object is written again, so putting the field back quickly restores it for untouched objects. After an update it is gone. Do not remove fields from a version. Add a new version instead.

## Validation with OpenAPI keywords

| Data | Keywords |
|---|---|
| Any | `type`, `enum`, `nullable` |
| Strings | `minLength`, `maxLength` (in characters), `pattern`, `format` |
| Numbers | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf` |
| Arrays | `items`, `minItems`, `maxItems` |
| Objects | `properties`, `required`, `additionalProperties`, `minProperties`, `maxProperties` |
| Logic | `allOf`, `anyOf`, `oneOf`, `not` |
| Text only | `title`, `description`, `example`, `externalDocs` |

Not supported, and refused when you create the CRD:

- `$ref`, `definitions`, `dependencies`, `patternProperties`, `additionalItems`, `id`. A schema cannot refer to another one, so generators write everything out. This is why CRD files are long.
- `uniqueItems: true`, because comparing every pair is quadratic work. Use `x-kubernetes-list-type: set`.
- `additionalProperties` together with `properties`. An object is either a struct with known fields or a map with free keys.
- `additionalProperties: false`. Pruning already does that job.
- The type `null`. Use `nullable: true`.

Three details:

- **`pattern` is not anchored.** `pattern: "[a-z]+"` accepts `123abc!`, because a match anywhere is enough. Write `^[a-z]+$`.
- **An unknown `format` is ignored**, with the warning `unrecognized format "..."` on the CRD. Known formats include `date-time`, `duration`, `ipv4`, `ipv6`, `cidr`, `uri`, `uuid`, `byte`, and for numbers `int32`, `int64`, `float` and `double`.
- **With the `status` subresource, the root allows fewer keywords.** `allOf`, `oneOf` or `minProperties` at the root are refused then. The reason is in a code comment: the status schema is cut out and used alone for status writes, and rules at the root would be lost.

The message for a bad value names the path and the limit. If the schema check finds a missing field, a wrong type, an unknown enum value, or a value that is too long or a list that is too large, the CEL rules are skipped. The answer then also contains `some validation rules were not checked because the object was invalid; correct the existing errors to complete validation`. This protects the cost calculation below, which relies on those limits.

## Validation with CEL rules

CEL (Common Expression Language) is a small expression language without loops that could run forever. A rule under `x-kubernetes-validations` is one CEL expression that must return `true`. Validation rules are stable since v1.29 and need no feature gate.

KEP-2876 gives the reason for them: before CEL, any rule that involves two fields needed an admission webhook, and a webhook is a service that somebody has to run, secure and keep available on the write path of the API server.

### Where a rule stands and what it sees

A rule belongs to one node of the schema. `self` is the value of that node.

| The rule is on | `self` is | Access |
|---|---|---|
| An object with `properties` | An object | `self.field`, `has(self.field)` |
| An object with `additionalProperties` | A map | `self['key']`, `'key' in self`, `self.all(k, ...)` runs over the keys |
| An array | A list | `self[0]`, `self.all(x, ...)`, `self.exists(x, ...)`, `size(self)` |
| A scalar | The value | `self > 0`, `self.startsWith('a')` |
| `x-kubernetes-int-or-string` | Either type | `type(self) == int ? self > 0 : self.endsWith('%')` |

What a rule cannot see:

- **Other objects.** A rule cannot ask whether a Secret exists. Use an admission policy with parameters or a webhook, or let the controller report it in `status`.
- **Most of `metadata`.** At the root only `metadata.name` and `metadata.generateName` are visible, next to `apiVersion` and `kind`.
- **The current time, the user and the request.**
- **Data below `x-kubernetes-preserve-unknown-fields`** that the schema does not declare.

**Absent fields are the most common mistake.** `self.storageClassName == 'fast'` does not return `false` if the field is missing. It fails with `no such key`, and the object is refused. Write `!has(self.storageClassName) || self.storageClassName == 'fast'`. The field `mode` in the example needs no guard, because its default was applied before the rules run. `null` counts as absent.

Field names that are not valid CEL names are escaped: `self.x__dash__prop` for `x-prop`, `self.__namespace__` for `namespace`. Lists of type `set` or `map` are compared without regard to order.

Besides the standard functions, the Kubernetes libraries offer `quantity()`, `ip()`, `cidr()`, `url()`, `semver()`, regular expression search and named formats. The page "Common Expression Language in Kubernetes" lists them with the version that introduced each one. After a control plane upgrade a rule may use a new function only once the minimum compatibility version allows it, so that a rollback stays possible.

### The fields of a rule

| Field | Meaning |
|---|---|
| `rule` | The expression. Must return a boolean |
| `message` | A fixed text. Required if the rule contains line breaks. Default: `failed rule: <rule>` |
| `messageExpression` | A CEL expression that returns the text, for example `"at most " + string(self.max)`. It wins over `message`. If it fails, `message` is used. At most 5 KiB |
| `reason` | `FieldValueInvalid` (default), `FieldValueForbidden`, `FieldValueRequired` or `FieldValueDuplicate` |
| `fieldPath` | A path relative to this node, such as `.replicas`, that the error points to |
| `optionalOldSelf` | Changes how `oldSelf` works, see below |

### Transition rules

A rule that mentions `oldSelf` is a **transition rule**. `oldSelf` is the value of the same node before the update. By default such a rule runs only if both values exist. It does not run on create, and not when an optional field appears or disappears.

This has a consequence for immutable fields. The rule `self == oldSelf` on `storageClassName` prevents a change from `fast` to `slow`. It does *not* prevent removing the field and, in a second request, adding it with another value. The example therefore has a second rule on the parent:

```yaml
x-kubernetes-validations:
  - rule: has(self.storageClassName) == has(oldSelf.storageClassName)
    message: storageClassName cannot be added or removed after creation
```

`spec` is required and always present, so this rule runs on every update.

| Goal | Rule | Place |
|---|---|---|
| Never changes | `self == oldSelf` | The field, if it is required |
| May be set once, then never changes | `!has(oldSelf.x) \|\| (has(self.x) && self.x == oldSelf.x)` | The parent |
| Only grows | `self >= oldSelf` | The field |
| Entries cannot be removed | `oldSelf.all(x, x in self)` | A `set` list |

The path to the rule must be **correlatable**: the server has to know which old value belongs to which new one. Object fields match by name, and items of a `map` list by key. Items of `atomic` and `set` lists cannot be matched, so `oldSelf` below them is refused with `oldSelf cannot be used on the uncorrelatable portion of the schema within ...`.

With `optionalOldSelf: true`, the rule always runs, also on create, and `oldSelf` becomes an optional value: test it with `oldSelf.hasValue()` and read it with `oldSelf.value()`. Its main use is a stricter rule for new values only:

```yaml
type: string
x-kubernetes-validations:
  - rule: self.startsWith('v2/') || (oldSelf.hasValue() && oldSelf.value() == self)
    message: new values must start with v2/
    optionalOldSelf: true
```

### What a rule may cost

The API server runs your rules inside its own process, so a slow rule would slow down everybody. CEL counts abstract **cost units**, which do not depend on the hardware. There are four limits. The first two are checked when you write the CRD, with an estimate of the worst case. The last two are checked when somebody writes an object, with the real cost.

| Limit | Value | Checked | If exceeded |
|---|---|---|---|
| One rule, estimated | 10,000,000 | CRD write | The CRD is refused |
| All rules of one version's schema, estimated | 100,000,000 | CRD write | The CRD is refused |
| One rule, one evaluation | 1,000,000 (about 0.1 s) | Object write | The object is refused, no further rules run |
| All rules for one object | 10,000,000 (about 1 s) | Object write | The same |

The values and the times are constants and comments in `validation.go` and `staging/src/k8s.io/apiserver/pkg/apis/cel/config.go`.

**How the estimate works.** For each rule, the server multiplies two numbers:

- **The worst-case cost of one evaluation.** The server needs the maximum size of each string, list and map. It takes `maxLength`, `maxItems` and `maxProperties`. Without them it assumes the largest value that fits into a request of 3 MiB. A string without a limit has 3,145,726 bytes, and a list of strings without a limit has 1,048,575 items.
- **How often the rule runs.** A rule inside a list runs once for each item, so the cost is multiplied by the `maxItems` or `maxProperties` of every enclosing list and map. If one of them has no limit, the server divides 3 MiB by the smallest possible size of the element.

These are the prices you need for most rules. They come from the cost code of cel-go v0.33.4 and from `library/cost.go`, and I checked them against the expected values in `compilation_test.go`:

| Operation | Units |
|---|---|
| Reading `self` or a variable, and each `.field` or `[index]` | 1 |
| A constant, `has()` | 0 |
| `<`, `&&` and other simple operators | about 1 |
| Comparing two strings | 0.1 for each byte of the shorter one, rounded up |
| `s.contains(t)` | 0.1 for each byte of `s`, times 0.1 for each byte of `t`, each rounded up |
| `s.matches(r)` | 0.1 for each byte of `s` plus one, times 0.25 for each character of `r`, each rounded up |
| `x in list` | The length of the list |
| `list.all(x, P)` | The cost of `list`, plus 1, plus 3 + cost(P) for each item |

`maxLength` counts characters, and one character can take 4 bytes, so the estimate uses 4 times `maxLength`. The worked examples below calculate a complete rule.

**In practice:** put `maxLength`, `maxItems` and `maxProperties` on everything that a rule touches. This is **documented** advice. Add the limits in the first version, because adding them later is a tightening.

> [!warning] A CRD can be accepted although some of its objects cannot
> The estimate for one rule may be up to 10 million, but one evaluation may use only 1 million. So a rule with an estimate between the two is accepted, and a large but legal object is then refused with `no further validation rules will be run due to call cost exceeds limit for rule`. Keep the estimate of each rule below 1 million. This is my derivation from the two constants.

### Ratcheting: old errors that an update may keep

Suppose you add `maxLength: 10` to a field, and stored objects have longer values. Without help, no such object could be updated again, not even to remove a finalizer. **Validation ratcheting** solves this: an update may keep an error in a part of the object that it does not change. It is stable since v1.33, and its feature gate no longer exists, so it is always on. A new error, or an old one in a value that you change, is still refused.

| The error comes from | Tolerated if unchanged? |
|---|---|
| `type`, `enum`, `format`, `pattern`, lengths, numeric limits, `minItems`, `maxProperties` and so on | Yes, if the value at that node is unchanged |
| The same inside an item of a `map` list | Yes, if the item with the same key has the unchanged value |
| The same inside an item of an `atomic` or `set` list | Only if the whole list is unchanged, because items cannot be matched |
| A CEL rule without `oldSelf` | Yes, if `self` is unchanged. The message comes back as a **warning** |
| A CEL rule with `oldSelf` | Never. Use `optionalOldSelf` for your own logic |
| `required`, `allOf`, `anyOf`, `oneOf`, `not`, changed `properties` | Not according to the documentation |
| Duplicates after adding list type `set` or `map` | Not according to the documentation |
| Built-in checks of `metadata`, such as label syntax | Never |

"Unchanged" refers to **the node that carries the rule**, together with everything below it. That gives an important design rule: a CEL rule on `spec` is forgiven only if nothing in `spec` changed. A rule at the root is forgiven practically never, because the root includes `metadata`, and even a new label changes that.

> [!warning] A new rule at the root can block deletion
> Removing a finalizer is an update. If you add a root-level rule that old objects break, the controller can no longer remove its finalizer from them, and they stay in deletion. A rule on `spec` does not have this problem, because `spec` is unchanged in that update. Put each rule as deep as possible. This follows from how the code compares nodes (`cel/validation.go`, `shouldRatchetError`).

## Versions

A CRD can serve the same objects in several versions. Clients may use any served version. etcd holds each object once, in the version that was the storage version **when the object was last written**.

| `served` | `storage` | Meaning |
|---|---|---|
| true | true | The normal single version |
| true | false | Converted on every read and write |
| false | true | Stored, but not reachable in this version |
| false | false | A leftover that keeps old stored objects readable |

`kubectl get caches` uses the version with the highest priority, not the first in the list. Stable versions come before beta, beta before alpha, and higher numbers first: `v10`, `v2`, `v1`, `v11beta2`, `v3beta1`, `v12alpha1`. Names of another form come last, in alphabetical order.

**Deprecation.** With `deprecated: true`, every request to the version gets a warning header, which `kubectl` prints. The default text is `data.example.com/v1beta1 Cache is deprecated; use data.example.com/v1 Cache`. The second half appears only if a better served version exists.

### Conversion `None`

With `strategy: None`, the server replaces the `apiVersion` string and prunes the result with the schema of the target version. It does not rename, move or compute anything. A field that the storage version does not declare is dropped at the write, and the client gets no warning.

> [!warning] `None` is safe only between identical schemas
> If `v1` has a new field and `v1beta1` is still the storage version, the field passes validation in `v1` and is then lost. The documentation says that this strategy is unlikely to give good results if the schemas differ. Before you add a field to one version, add it to all of them. The full example is in [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]].

Do not conclude that you need a webhook for every new version. If `v1` is only a promise of stability with the same fields as `v1beta1`, `None` is right.

### Conversion webhooks

With `strategy: Webhook` (stable since v1.16), the server sends the objects to an HTTPS service. It does so when an object is stored in one version and requested, watched or written in another.

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: caches.data.example.com
spec:
  group: data.example.com
  scope: Namespaced
  names:
    plural: caches
    kind: Cache
  conversion:
    strategy: Webhook
    webhook:
      conversionReviewVersions:
        - v1
      clientConfig:
        service:
          namespace: cache-system
          name: cache-webhook
          path: /convert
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
                memoryMi:
                  type: integer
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
                memory:
                  type: string
```

This CRD is shortened. A real one also has `caBundle`, the certificate authority that signed the webhook's certificate, encoded in base64. Without it the server uses the system's trusted authorities. The port defaults to 443. If `caBundle` is present and invalid, a new CRD is accepted but does not become established (reason `InvalidCABundle`).

The contract, with a complete exchange in the worked examples:

- The server sends a `ConversionReview` with a `uid`, the `desiredAPIVersion` and a list of `objects`. The list can hold objects of several versions. Objects that already have the desired version are not sent.
- The webhook answers with HTTP 200, the same `uid`, `result.status: Success` and `convertedObjects`: the same number, in the same order.
- `kind`, `metadata.name`, `metadata.namespace` and `metadata.uid` must not change. Labels and annotations may change. All other changes in `metadata` are discarded.
- Any status other than `Success` is a failure, and `result.message` becomes part of the client's error: `conversion webhook for ... failed: ...`.

**What the webhook must guarantee:**

| Property | Why |
|---|---|
| Every valid object converts, in both directions | One failure breaks the request, and for a list the whole list. Never use the webhook to validate |
| Round trips lose nothing | `v1` to `v1beta1` and back must give the same object, because a client that uses the old version to change one label sends the whole object back. Keep what does not fit in an annotation |
| No access to other objects, no state | The API server may call it at any time, also while it loads its caches |
| It answers fast | It is on the path of reads. KEP-95 names targets for the 99th percentile: 50 ms for one object, 1 s for 1,500 objects |
| It is available before and during everything else | See the next paragraph |

**What fails when the webhook is down.** Every request that needs a conversion fails: `get`, `list`, `watch`, `update`, and also `delete`, because the server has to read the object first. Reads do not always fail at once: as long as the watch cache is up to date, v1.38.0 answers a `get` or `list` from objects that are already converted, and the errors start with the next write. [[03 - Conversion Webhooks and Moving a Type Through Versions]] tests this phase by phase. That includes the garbage collector and namespace deletion, if they use a version other than the stored one. Run several replicas, and do not let the webhook's own start depend on the converted type. The call has a fixed limit of 30 seconds, which you cannot configure (derived from `setGlobalDefaults` in `apiserver/pkg/util/webhook/authentication.go`, and seen in a test in the same chapter). A webhook that hangs holds the request for that long.

### Changing the storage version

Set `storage: true` on another version, and new writes use it at once. Nothing else is rewritten. The server records every version that was ever the storage version in `status.storedVersions`:

| Moment | Storage version | `status.storedVersions` | What etcd may hold |
|---|---|---|---|
| Start | `v1beta1` | `["v1beta1"]` | `v1beta1` |
| `v1` becomes the storage version | `v1` | `["v1beta1","v1"]` | Both |
| All objects are rewritten | `v1` | Still `["v1beta1","v1"]` | `v1` |
| The migration is recorded | `v1` | `["v1"]` | `v1` |

To rewrite the objects, create a StorageVersionMigration. The feature is stable and on by default since v1.37:

```yaml
apiVersion: storagemigration.k8s.io/v1
kind: StorageVersionMigration
metadata:
  name: caches-to-v1
spec:
  resource:
    group: data.example.com
    resource: caches
```

It writes each object back without changes and, after success, reduces `status.storedVersions` to the storage version. The mechanism is in [[03 - Storage, Resource Versions and the Watch Cache]]. Three things matter here:

- **Do not edit the CRD's `spec` while it runs.** The controller compares the `generation` of the CRD from the start with that at the end. If they differ, the objects are migrated, but `storedVersions` stays as it is, with the message `the stored versions have not been updated due to a generation mismatch`. Create a second migration then.
- **Each write goes through admission and validation.** An object that breaks a rule with `oldSelf`, or that a webhook rejects, ends the migration with the condition `Failed`.
- **A finished migration object does nothing more.** The next time you need a new one.

The manual way is to read and write every object yourself and then to patch `storedVersions` through the `status` subresource of the CRD.

> [!warning] `storedVersions` is a promise that the server does not check
> The server refuses to remove a version from `spec.versions` while it is in `storedVersions`. But a patch of `status` is accepted without looking at etcd (`ValidateUpdateCustomResourceDefinitionStatus` checks only names and metadata). If you shorten the list too early and then remove the version, the remaining old objects can no longer be converted. Reading them fails with `request to convert CR from an invalid group/version`, and since one bad item makes a list fail, so can every list of the type. The repair is to put the version back.

### Removing an old version, step by step

This is the documented procedure, with the reasons and the checks added.

1. **Add the new version**, served but not stored. Deploy the conversion webhook first if you need one. *You can still go back: everything is stored in the old version.*
2. **Move the clients.** Your controller, manifests, Helm charts and GitOps repositories. Mark the old version `deprecated: true`. The metric `apiserver_requested_deprecated_apis` and the audit log show who still uses it.
3. **Switch the storage version.** Wait until you no longer want to roll the operator back to a release that knows only the old version.
4. **Migrate** and wait for the condition `Succeeded`. Check that `status.storedVersions` contains only the new version.
5. **Set `served: false`** for the old version. First remove the old version from `managedFields` and from the `ownerReferences` of children, because no migration rewrites them: otherwise server-side apply can fail, and the garbage collector can delete children whose owner still exists ([[03 - Conversion Webhooks and Moving a Type Through Versions]]). Clients that you missed now get a 404. If that hurts, set it back to `true`. This is the last step that is easy to undo.
6. **Remove the version** from `spec.versions`, and then its code from the webhook.

Keep steps 1, 3 and 6 in different releases of your operator. If users skip releases, a CRD that jumps from "old only" to "new only" is refused with `missing from spec.versions; v1beta1 was previously a storage version, ...`. That error protects the data. Do not work around it by patching the status.

## Subresources

### `status`

`subresources.status: {}` splits the object into two endpoints with separate permissions.

| | Without it | With it |
|---|---|---|
| Create with a `status` | Stored | `status` is dropped |
| Write to `/caches/sessions` | Changes everything | Changes to `status` are ignored |
| Write to `/caches/sessions/status` | 404 | Only `status` changes. Labels, annotations, finalizers and `spec` in the request are ignored |
| `metadata.generation` | Rises with every change outside `metadata`, **including `status`** | Rises only when something outside `metadata` and `status` changes |
| RBAC | One resource, `caches` | Also `caches/status` |

The generation is the main reason to turn it on. A controller compares `metadata.generation` with `status.observedGeneration` to know whether it has seen the latest `spec`. Without the subresource, its own status write raises the generation, and the comparison never settles.

Turning it on later changes behaviour: a controller that writes `status` through the main endpoint keeps getting success, and its status is silently ignored. Turn it on in the first version.

A status write does not check only the status. The OpenAPI check covers `status` alone, as the documentation says. The CEL rules of the *whole* object run as well, with ratcheting. So a rule with `optionalOldSelf`, or one at the root, can make a status update fail because of something in `spec` (derived from `status_strategy.go`).

### `scale`

`subresources.scale` offers the object as an `autoscaling/v1` `Scale`, so that tools can change the replica count without knowing your type. `kubectl scale`, the HorizontalPodAutoscaler and PodDisruptionBudgets use it.

| Field | Points to | If the value is missing |
|---|---|---|
| `specReplicasPath` | An integer below `.spec` | A `GET` fails: `the spec replicas field ".spec.replicas" does not exist`. Give the field a default |
| `statusReplicasPath` | An integer below `.status` | 0 |
| `labelSelectorPath` | A **string** below `.spec` or `.status` with a label selector, such as `app=sessions` | Empty. The HorizontalPodAutoscaler and the VerticalPodAutoscaler need it |

Paths use only dots, without array indexes. The controller has to write the selector as text, because `Scale` has no room for a structured one. The values must fit into 0 to 2,147,483,647.

A write to `/scale` changes `spec`, so it raises the generation. Your OpenAPI limits still apply: with `maximum: 9`, an autoscaler that asks for 12 gets an error. It needs only `update` on `caches/scale`, not on `caches`. The built-in autoscaler and the disruption controller already have rights on `*/scale` in all groups. If an autoscaler manages the count, leave `replicas` out of your manifests ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]).

## Making the type pleasant to use

**Printer columns.** The server builds the table for `kubectl get`. The column `NAME` is always there. If you define no columns, you also get `AGE`. If you define any, `AGE` is no longer added, so list it yourself. A `priority` above 0 means "only with `-o wide`". If the value does not match the declared `type`, the cell stays empty. Good columns answer "is it working": the `Ready` condition, the desired count, the age.

**Short names and categories.** A short name shortens typing and can collide with other groups, so keep it unusual. A category groups types: `kubectl get data -n shop` lists all types in the category `data`. Adding your type to `all` makes it appear in `kubectl get all`, which many people run every day. Do so only if it is a workload.

**Selectable fields.** `selectableFields` allows `kubectl get caches --field-selector spec.mode=Replicated`, and the same for `list` and `watch` in code. Stable since v1.32.

- At most 8, each a string, boolean or integer. No arrays, and nothing in `metadata`.
- `metadata.name` always works, and `metadata.namespace` does for namespaced types.
- A missing field has the value `""`. An undeclared field gives a 400 with `field label not supported`.
- The filter runs in the API server over all objects of the type or namespace. It saves network traffic and client memory, not the server's reading. There is no index (derived from `strategy.go`).
- The list belongs to one version. Declare it in every version.

**`kubectl explain caches.spec`** prints your `description` texts. The published OpenAPI document also gives `kubectl` and editors the schema for checks before sending.

## Permissions for a new type

A new type is invisible to nearly everybody. Only roles with wildcards, such as `cluster-admin`, include it. The default roles `view`, `edit` and `admin` do not, unless you add rules through **aggregation**: the control plane merges every ClusterRole with a certain label into the default role ([[03 - Authorization and RBAC]]).

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: caches-edit
  labels:
    rbac.authorization.k8s.io/aggregate-to-edit: "true"
    rbac.authorization.k8s.io/aggregate-to-admin: "true"
rules:
  - apiGroups: ["data.example.com"]
    resources: ["caches"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: caches-view
  labels:
    rbac.authorization.k8s.io/aggregate-to-view: "true"
rules:
  - apiGroups: ["data.example.com"]
    resources: ["caches"]
    verbs: ["get", "list", "watch"]
```

- **Users do not get `caches/status`.** The status is what the controller reports. The controller gets `get`, `list` and `watch` on `caches`, `update` and `patch` on `caches/status`, and `update` on `caches` only if it sets finalizers.
- **Ask what the type can do before you add it to `edit`.** The controller acts with its own, often large, rights on behalf of whoever may create the object. A type that accepts a pod template or a Secret name lends those rights to its users.
- **Creating CRDs is a cluster-level right.** A CRD is cluster-scoped, affects all namespaces, and its deletion removes everybody's objects. Give `create`, `update` and `delete` on `customresourcedefinitions` to administrators and the delivery pipeline only.
- **Secrets do not belong in a custom resource.** Encryption at rest covers only the resources that its configuration names, and readers of the type see everything in it. Refer to a Secret by name ([[08 - Secrets Management and Encryption at Rest]]).

## Finalizers and deletion

Custom objects support finalizers like all objects ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]). For your own type, use a name with your domain and a path, such as `data.example.com/cleanup`. Other names are accepted with a warning.

Deleting the **CRD** starts a longer process, because the server deletes all instances first:

```mermaid
flowchart TD
  A["DELETE the CRD"] --> B["deletionTimestamp and finalizer customresourcecleanup.apiextensions.k8s.io are set"]
  B --> C["New instances are refused"]
  C --> D["All instances are deleted, namespace by namespace"]
  D --> E{"All gone within 1 minute?"}
  E -- "yes" --> F["Finalizer removed, the CRD disappears"]
  E -- "no" --> G["Condition InstanceDeletionCheck, retry with backoff"]
  G --> D
```

| `Terminating` | Reason | Meaning |
|---|---|---|
| True | `InstanceDeletionPending` | The delete request was accepted |
| True | `InstanceDeletionInProgress` | The finalizer controller is working |
| True | `InstanceDeletionFailed` | Listing or deleting failed, for example because the conversion webhook is gone |
| True | `InstanceDeletionCheck` | After 1 minute (checked every 5 seconds) some instances still exist, usually because of their finalizers |
| False | `InstanceDeletionCompleted` | All instances are gone |
| False | `NeverEstablished` | The type was never served, so there is nothing to delete |

A create during this time gets 403 with `create not allowed while custom resource definition is terminating`. Updates still work, because controllers must be able to remove their finalizers.

There is no undo. If you create the same CRD again, it starts empty. The usual causes of such an accident are an uninstall that includes the CRDs, and a GitOps tool that prunes a CRD which moved to another repository.

> [!question] Verify before you rely on it
> Do not assume that a policy or webhook for your custom resource also covers the deletion of its CRD. Put the protection on the `customresourcedefinitions` resource itself, with RBAC and with an admission policy, and test it.

**The safe order for an uninstall:** delete the instances, wait until they are gone, then remove the controller and its webhook, and the CRD last.

## Limits and performance

| Limit | Value | Source |
|---|---|---|
| One object | 3 MiB for the request body, and about 1.5 MiB in etcd by default, which is reached first | [[03 - Storage, Resource Versions and the Watch Cache]] |
| Annotations | 256 KiB in total | A large CRD hits this with client-side apply. Use `kubectl apply --server-side` |
| Selectable fields | 8 | `validation.go` |
| CEL | See the table above | |
| Number of CRDs | 500, a suggested maximum | KEP-95 |
| Objects of one type | 10,000 up to 10 KB each, 4,000 up to 25 KB, 2,000 up to 50 KB | KEP-95, suggested. For one namespace 1,500, 600 and 300 |

The KEP-95 numbers are old scale targets, not hard limits. The number of CRDs is limited by the work of publishing OpenAPI documents, not by requests.

What a type costs the API server:

- **One watch cache for each served or stored version**, filled with all objects, in every API server. Three versions of 5,000 objects are 15,000 decoded objects. Stop serving versions that nobody uses.
- **JSON everywhere.** Custom resources have no protobuf form. The binary format CBOR is alpha and off (`CBORServingAndStorage`). Decoding JSON costs more CPU time and memory than decoding protobuf.
- **Every write is a full write**, and every watcher receives the whole object. A status that changes every few seconds is expensive. Put measurements into a metrics system.
- **Conversion** by webhook adds network calls: to every write in a version that is not stored, and to reads whenever the API server has to convert objects again. Reads from an up-to-date watch cache need no call. KEP-95 reports that types scaled about twice as far without a conversion webhook.
- **Large schemas** cost memory in the API server and in every client that downloads the OpenAPI document. Do not copy the complete Pod schema into your type if you need three of its fields.

Sizing the whole cluster is covered in [[08 - Scale Limits and Performance]].

## Designing your own type

Users expect your type to behave like a Deployment. The rules below come from the Kubernetes API conventions (the document of the project's API reviewers) unless marked otherwise.

### Shape

- **`spec` is what the user wants, `status` is what the controller sees.** Put nothing else at the top level next to `metadata`. `status` holds the most recent observations.
- **Describe a state, not an action.** `replicas: 3`, not `scaleUp: true`. A field such as `restartNow` has no meaning after the restart has happened.
- **Lists of named objects instead of maps.** `users: [{name: web}]`, not `users: {web: {}}`. With list type `map` you get the merging of a map, and all keys in the YAML remain field names.
- **String enums instead of booleans.** `mode: Replicated` can get a third value later, `replicated: true` cannot. Values are written in CamelCase.
- **No floating-point numbers in `spec`.** Use integers, or quantities as strings.
- **Units in the name**, if the value does not show them: `timeoutSeconds`.
- **References by name:** `secretName: x`, or a `...Ref` object. Refer to objects in the same namespace. Namespaces are a security boundary, so a reference across them needs a permission check or the consent of the other side. ReferenceGrant in [[09 - The Gateway API]] is one design for that.

### Required, optional and defaults

- **Required** means that the author must have an opinion. **Optional** means that the field may be absent, and readers must handle that.
- A new required field breaks every existing manifest. After the first release, add only optional fields.
- Write defaults into the schema, so that the stored object shows the complete desired state. The user can then see it, and a later version may choose another default.
- Changing a default changes the meaning of old manifests, and of old objects that never stored the value. Treat it as an incompatible change, for a new version.
- If a sensible value depends on the cluster, leave the field absent and let the controller report its choice in `status`. Do not let it write into `spec`, or it will fight with the user's GitOps tool (the second half is a **rule of thumb**).
- Avoid `nullable`. JSON merge patch uses `null` to delete a field, so the two meanings collide.

### Conditions and `observedGeneration`

Copy the condition structure from the example. It has the fields and limits of the shared Go type `metav1.Condition`.

- Have one summary condition, usually `Ready` for something that runs and `Succeeded` for something that ends. Name conditions after states (`Ready`), not after activities (`Deploying`).
- Set all conditions at the first visit, with `Unknown` if nothing is known. A missing condition means `Unknown`.
- `reason` is one CamelCase word for programs, `message` is a sentence for people. `lastTransitionTime` changes only when `status` changes.
- Set `observedGeneration` in the status and in each condition. Without it, a reader cannot tell "ready" from "was ready before your last change".
- Do not add a `phase` field. The conventions call that pattern deprecated, because each new phase breaks clients that know the old list.

### Compatible changes

| Change in an existing version | Safe? |
|---|---|
| Add an optional field, in all versions | Yes |
| Relax a limit, or add an enum value | Usually. Old clients may not expect the new value |
| Add or tighten a rule | With ratcheting for stored objects, but manifests in Git can start to fail |
| Add a required field, rename, remove or change the type of a field | No. Use a new version |
| Change `scope`, `kind`, `plural` or `group` | Impossible. That is a new CRD |

The right side is my summary of the API change guide and of the behaviour described above.

## Worked examples

> [!info] These examples are illustrative
> They are calculated by hand from the documentation and the v1.38.0 source. Nothing was run on a cluster, and the results of the CEL rules are derived, not evaluated by a tool.

### 1. What happens to an incomplete object

Somebody sends this object with `fieldValidation=Warn`:

```yaml
apiVersion: data.example.com/v1
kind: Cache
metadata:
  name: reports
  namespace: shop
spec:
  memory: 256Mi
  colour: red
  replicas: null
  users:
    - name: web
status:
  replicas: 7
```

| Step | Effect |
|---|---|
| Prune | `spec.colour` is not in the schema and is removed. The client gets the warning `unknown field "spec.colour"` |
| Nulls | `spec.replicas` is `null`, not nullable, and has a default. It stays for the next step |
| Default | `mode: Standalone`, `replicas: 1`, `users[0].access: ReadOnly` |
| Prepare | `status` is removed, because the subresource is on. `generation: 1` |
| Validate | `memory` is a positive quantity. `replicas <= 1`, so the mode rule holds. The two rules with `oldSelf` do not run on a create |
| Store | The object is written as `data.example.com/v1` |

What is stored in `spec`:

```yaml
memory: 256Mi
mode: Standalone
replicas: 1
users:
  - name: web
    access: ReadOnly
```

With `kubectl` and its default `Strict`, the request ends at the first step with `strict decoding error: unknown field "spec.colour"`.

### 2. Which requests the rules accept

The stored object is `sessions` from the beginning, with `mode: Replicated`, `replicas: 3` and no `storageClassName`.

| Request | Evaluation | Result |
|---|---|---|
| Create with `replicas: 3` and no `mode` | `mode` becomes `Standalone`. `false \|\| 3 <= 1` is `false` | Refused: `spec.replicas: Invalid value: more than one replica needs mode Replicated` |
| Create with `memory: "0"` | `isQuantity` is true, `sign()` is 0, and `0 > 0` is false | Refused: must be a positive quantity |
| Create with `memory: lots` | `isQuantity` is false, so `quantity()` is not called | Refused with the same message, not with an evaluation error |
| Update: `replicas: 1`, `mode: Standalone` | The mode rule holds. `has(...)` is false on both sides, and `false == false` is true | Accepted |
| Update: add `storageClassName: fast` | On the field there is no old value, so its rule is skipped. On `spec`: `true == false` is false | Refused: cannot be added or removed after creation |
| Update: two `users` named `web` | Not a CEL rule. The list type `map` demands unique keys | Refused: `spec.users[1]: Duplicate value` |

The refusals are HTTP 422. The third row shows why the order inside a rule matters: `&&` stops at the first `false`.

### 3. The cost of a rule

A type has two lists of commands, and no command may be in both. The rule stands on `spec`:

```yaml
type: object
properties:
  allowed:
    type: array
    maxItems: 50
    x-kubernetes-list-type: set
    items:
      type: string
      maxLength: 63
  denied:
    type: array
    maxItems: 50
    x-kubernetes-list-type: set
    items:
      type: string
      maxLength: 63
x-kubernetes-validations:
  - rule: self.allowed.all(a, self.denied.all(b, a != b))
    message: a command cannot be both allowed and denied
```

The calculation goes from the inside out, with n items in `allowed` and m items in `denied`:

1. `a != b`: reading `a` is 1, reading `b` is 1. A string has at most 63 x 4 = 252 bytes, and 252 x 0.1 = 25.2, rounded up to 26. Together **28**.
2. The inner `all`: `self.denied` is 2 (one for `self`, one for `.denied`), plus 1, plus m x (3 + 28). That is **31m + 3**.
3. The outer `all`: 2, plus 1, plus n x (3 + 31m + 3). That is **n x (31m + 6) + 3**.
4. `spec` exists once, so the result is multiplied by 1.

| `maxItems` of both lists | Estimate | Limit 10,000,000 |
|---|---|---|
| 50 | 50 x 1,556 + 3 = 77,803 | Accepted |
| 500 | 500 x 15,506 + 3 = 7,753,003 | Accepted, just |
| 1,000 | 1,000 x 31,006 + 3 = 31,006,003 | Refused: `estimated rule cost exceeds budget by factor of 3.1x` |
| No limits at all | About 3.5 x 10^17 | Refused: `more than 100x` |

**The trap at 500.** Take a real object with 500 and 500 commands of 10 bytes each. Now `a != b` costs 1 + 1 + 1 = 3, the inner loop 500 x 6 + 3 = 3,003, and the whole rule 500 x 3,006 + 3 = 1,503,003. That is above the limit of 1,000,000 for one evaluation. The CRD was accepted, and the object is refused.

**A cheaper rule.** `self.allowed.all(a, !(a in self.denied))` says the same. One item costs 3 + 1 (`!`) + 1 (`a`) + 2 (`self.denied`) + m (`in`). With 500 items: 500 x 507 + 3 = 253,503. That fits all limits.

**The effect of the place.** The documentation's example `self.all(x, x.contains('a string'))`, on a list with `maxItems: 25` and `maxLength: 10`, costs 25 x (3 + 1 + 4) + 2 = 202. As a rule on the *items*, `self.contains('a string')` costs 5 for each run and is multiplied by 25, which gives 125. The multiplication is the same, only the loop overhead is missing. Without any limits, both are far above 100 times the limit.

### 4. Tightening a limit under stored objects

`sessions` now has `replicas: 7`. You want to allow only 5. The same limit can be written in three ways:

- **A:** `maximum: 5` on `replicas`
- **B:** the CEL rule `self <= 5` on `replicas`
- **C:** the CEL rule `self.replicas <= 5` on `spec`

| Update | A | B | C |
|---|---|---|---|
| Add a label | Accepted | Accepted, with a warning | Accepted, with a warning |
| Change `memory` | Accepted | Accepted, with a warning | **Refused**: `spec` changed |
| `replicas` from 7 to 6 | Refused | Refused | Refused |
| `replicas` from 7 to 5 | Accepted | Accepted | Accepted |
| Controller writes `status` | Accepted | Accepted, with a warning | Accepted, with a warning |

C blocks all work on the object until somebody reduces the replicas. A is the simplest and says nothing. B tells the user what is wrong and blocks nothing. The table is derived from `ratcheting.go`, `equality.go` and `cel/validation.go`.

### 5. A conversion in both directions

`v1beta1` has `spec.memoryMi: 512` (an integer, in mebibytes). `v1` has `spec.memory: 512Mi`. The storage version is still `v1beta1`. A client lists `v1`, and etcd holds two objects. The contract allows the server to send both in one review, as shown here, so the webhook must handle a list. In tests with v1.38.0 the server sent one object per call. The review:

```json
{
  "apiVersion": "apiextensions.k8s.io/v1",
  "kind": "ConversionReview",
  "request": {
    "uid": "0f6c2d0e-1111-4222-8333-444455556666",
    "desiredAPIVersion": "data.example.com/v1",
    "objects": [
      {
        "apiVersion": "data.example.com/v1beta1",
        "kind": "Cache",
        "metadata": {"name": "sessions", "namespace": "shop", "uid": "a1"},
        "spec": {"memoryMi": 512}
      },
      {
        "apiVersion": "data.example.com/v1beta1",
        "kind": "Cache",
        "metadata": {
          "name": "reports", "namespace": "shop", "uid": "b2",
          "annotations": {"data.example.com/v1-memory": "1G"}
        },
        "spec": {"memoryMi": 954}
      }
    ]
  }
}
```

The webhook answers with status 200:

```json
{
  "apiVersion": "apiextensions.k8s.io/v1",
  "kind": "ConversionReview",
  "response": {
    "uid": "0f6c2d0e-1111-4222-8333-444455556666",
    "result": {"status": "Success"},
    "convertedObjects": [
      {
        "apiVersion": "data.example.com/v1",
        "kind": "Cache",
        "metadata": {"name": "sessions", "namespace": "shop", "uid": "a1"},
        "spec": {"memory": "512Mi"}
      },
      {
        "apiVersion": "data.example.com/v1",
        "kind": "Cache",
        "metadata": {"name": "reports", "namespace": "shop", "uid": "b2"},
        "spec": {"memory": "1G"}
      }
    ]
  }
}
```

The metadata is shortened, a real request contains all of it. After the answer, the server checks the count, version, kind, name, namespace and `uid`, restores all metadata except labels and annotations from its own copy, and prunes with the `v1` schema.

**Why the annotation?** Somebody created `reports` in `v1` with `memory: 1G`. That is 1,000,000,000 bytes, or 953.67 MiB. `v1beta1` can hold only whole mebibytes, so the webhook rounds up to 954. Without more, a read in `v1` would then show `954Mi`, and a GitOps tool would report a difference for ever. So the webhook stores the exact value in an annotation. On the way back it uses the annotation, but only if rounding it still gives `memoryMi`. If a `v1beta1` client has changed the number in the meantime, the number wins and the annotation is ignored.

This is the general pattern for a conversion that would lose information. It also shows its price, so avoid such differences between versions if you can.

## Good practice

- **Documented:** use the `status` subresource, conditions and `observedGeneration`, and start with them in the first version.
- **Documented:** set `maxLength`, `maxItems` and `maxProperties` on everything that a rule reads.
- **Documented:** never enforce validation in a conversion webhook, and avoid conversion failures at all.
- **Documented:** do not use custom resources as a store for application, end-user or monitoring data.
- **Rule of thumb:** put every rule on the deepest node that has all the data. That makes it cheaper, gives better error paths, and lets ratcheting work. To test it, tighten a rule in a test cluster with an object that breaks it, and then change another field.
- **Rule of thumb:** choose `x-kubernetes-list-type` for every list before the first release, even if it is `atomic`. To test it, let two field managers apply different items and look at `managedFields`.
- **Rule of thumb:** generate the CRD from Go types, but review the generated YAML as the real contract. It is what users meet.
- **Rule of thumb:** keep a file of valid and invalid objects next to the CRD, and send them with a server-side dry run in your tests. A dry run executes pruning, defaults and all rules.
- **Rule of thumb:** roll out CRD changes before the controller that needs them. A controller that writes unknown fields loses them to pruning.
- **Rule of thumb:** keep CRDs out of any automatic pruning or uninstall. To test it, render what your tool would delete.
- **Rule of thumb:** avoid a conversion webhook as long as identical schemas and `None` are enough. For as long as two versions are served, writes and reads can depend on the webhook.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `no matches for kind "Cache" in version "data.example.com/v1"` | The CRD is missing, not established yet, or the version is not served | Wait for `Established`. Check `served` |
| The CRD is created but never established | A name conflict in the group, or an invalid `caBundle` | Read the conditions `NamesAccepted` and `Established` |
| A field vanishes without an error | The schema does not declare it, and the client did not use strict validation | Add it to the schema. Use `fieldValidation=Strict` |
| A field vanishes only in one version | Strategy `None` and a storage version without the field | Declare it in all versions |
| A default is not applied | The parent object is missing, or the object was converted from an old stored version | Give the parent a default. Let the webhook fill it in, or migrate |
| `must not have unknown fields` on a default | The default contains a field that the schema lacks | Correct the default |
| `estimated rule cost exceeds budget by factor of ...` | A loop over data without limits, or nested loops | Add limits, or use `in` instead of an inner loop |
| `no such key: x evaluating rule: ...` | The rule reads an optional field that is absent | Guard it with `has()` |
| `call cost exceeds limit for rule` on a large object | The real cost is above 1,000,000 | Lower `maxItems`, or write a cheaper rule |
| Updates fail after a CRD change, although the user changed something else | A rule on `spec` or at the root, `required`, or a rule with `oldSelf` is not ratcheted | Move the rule deeper, or use `optionalOldSelf` |
| Objects hang in deletion after a CRD change | A root-level rule blocks the removal of the finalizer | Remove or move the rule |
| Status writes succeed but nothing changes | The subresource is on, and the controller writes to the main endpoint | Write to `/status` |
| The controller runs in a circle | There is no `status` subresource, so its own status write raises `generation` | Turn the subresource on |
| `metadata.resourceVersion: ... must be specified for an update` | Custom resources refuse a `PUT` without it | Read first, or use server-side apply |
| 415 on `kubectl patch` | Strategic merge patch is not supported | `--type merge`, `--type json`, or server-side apply |
| `conversion webhook for ... failed` | The webhook is down, its certificate is wrong, or it returned an error | Repair the webhook. Requests in the stored version still work, except when `managedFields` names a manager that wrote in another version: then server-side apply fails too |
| `missing from spec.versions; v1beta1 was previously a storage version, ...` | A version was removed before the migration | Keep it, migrate, then remove it |
| `request to convert CR from an invalid group/version` | A version was removed while objects were still stored in it | Put the version back into the CRD |
| The CRD stays in `Terminating` | An instance has a finalizer that nobody handles | Bring the controller back, or handle the instance as described in [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]] |
| `metadata.annotations: Too long: may not be more than 262144 bytes` for a CRD | Client-side apply stores a copy of the CRD in an annotation | `kubectl apply --server-side` |
| An autoscaler reports that it cannot get the scale or the selector | A missing `specReplicasPath` value, or no `labelSelectorPath` | Set a default and publish the selector in `status` |

## Debugging

### A method

1. **Is the CRD healthy?** Read its conditions first: `NamesAccepted`, `Established`, `Terminating`, `NonStructuralSchema`.
2. **Is the version served?** Look at `spec.versions` and at discovery.
3. **What does the server make of the object?** A server-side dry run returns the object after pruning, defaulting, admission and validation. Compare it with your file.
4. **Which version is stored?** Compare the storage version with `status.storedVersions`. Two entries mean that both conversions and old schemas are still in play.
5. **Is a conversion involved?** Request the object in the stored version. If that works and the other version fails, the webhook is the problem.
6. **Which rule fails?** The path in the error is the node of the rule, or its `fieldPath`. For an update, ask which part of that node changed.

```bash
kubectl get crd caches.data.example.com -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}: {.message}{"\n"}{end}'
kubectl get crd caches.data.example.com -o jsonpath='{.status.storedVersions}{"\n"}'
kubectl api-resources --api-group=data.example.com
kubectl explain caches.spec --api-version=data.example.com/v1
kubectl apply --server-side --dry-run=server -f cache.yaml -o yaml
kubectl get caches.v1beta1.data.example.com sessions -n shop -o yaml
kubectl get --raw /apis/data.example.com/v1/namespaces/shop/caches/sessions/scale
kubectl get caches -A -o jsonpath='{range .items[?(@.metadata.deletionTimestamp)]}{.metadata.namespace}/{.metadata.name} {.metadata.finalizers}{"\n"}{end}'
```

The last command lists the instances that block the deletion of a CRD.

### Metrics

All of them come from kube-apiserver.

| Metric | Use | Stability |
|---|---|---|
| `apiserver_crd_conversion_webhook_duration_seconds` | Conversion time, by CRD, versions and success | Alpha |
| `apiserver_conversion_webhook_request_total` | Conversion calls by result and failure type | Alpha |
| `apiserver_cel_evaluation_duration_seconds`, `apiserver_cel_compilation_duration_seconds` | Time spent in CEL | Beta |
| `apiextensions_openapi_v2_regeneration_count`, `apiextensions_openapi_v3_regeneration_count` | A CRD that is rewritten all the time | Alpha |
| `apiextensions_apiserver_validation_ratcheting_seconds` | Time spent comparing old and new objects | Alpha |

A trace span named `Call conversion webhook` is recorded for each call if tracing is on. In the audit log, the user `system:apiserver` writes the status of CRDs, because the controllers run in the API server ([[03 - Events, Audit Logs and Tracing]]).

### Where the docs and the code differ

"CRD page" is "Extend the Kubernetes API with CustomResourceDefinitions". The paths are in `staging/src/k8s.io/apiextensions-apiserver/pkg` unless another one is given.

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Name of a condition | The CRD page calls it `NonStructural` | The type is `NonStructuralSchema` (`controller/nonstructuralschema`). The name in the docs does not exist | Search for the second name |
| Embedded resources | The example on the CRD page has `x-kubernetes-embedded-resource` without `type` | Refused: `must be object if x-kubernetes-embedded-resource is true` (`apiserver/schema/validation.go`) | Add `type: object` |
| Keywords at the root with the `status` subresource | The CRD page lists 20 keywords | `x-kubernetes-validations` and `x-kubernetes-preserve-unknown-fields` are allowed as well (`allowedFieldsAtRootSchema` in `apis/apiextensions/validation/validation.go`) | Rules at the root are possible, but see the warnings about them |
| Validation of `/status` writes | The CRD page: only the status stanza is validated | The OpenAPI check covers only `status`. The CEL rules of the whole object run (`registry/customresource/status_strategy.go`) | A rule on `spec` and `status` together can refuse a status write |
| HTTP status of a failed rule | The CRD page: it matches the `reason` of the first failed rule | Validation errors are always 422. The reason appears in `details.causes` (`NewInvalid` in `staging/src/k8s.io/apimachinery/pkg/api/errors/errors.go`) | Read the causes, not the status code |
| Ratcheting under `allOf`, `anyOf`, `oneOf`, `not` and for `required` | The CRD page: such errors are never ratcheted | If the object or value that carries the keyword is completely unchanged, its errors are dropped (`apiserver/validation/ratcheting.go`, my reading) | Plan as documented |
| Ratcheting of list types | The CRD page: `set` on a list with duplicates "will always result in an error" | The check is skipped on an update if the *old* object already fails it (`registry/customresource/strategy.go`) | Plan for an error. Do not rely on uniqueness in objects older than the marker |
| CEL budget | The CRD page: each CustomResourceDefinition has a total limit | The total is counted for each version's schema (`RootCELContext` in `apis/apiextensions/validation/cel_validation.go`) | Two versions with the same rules do not share a budget |
| Cost of a list literal | "Common Expression Language in Kubernetes": 40 units | 10 units. 40 is the price of a struct (`vendor/cel.dev/cel-go/common/cost/cost.go`) | Matters only for a manual estimate |
| Status of a failed conversion | The versioning page: `"Failed"`. The API reference: `Failure` | Everything except `Success` is a failure (`apiserver/conversion/webhook_converter.go`) | Use `Failure`, the normal value of the `Status` type |
| Feature gates | The CRD page describes `CRDValidationRatcheting` and `CustomResourceFieldSelectors` as gates | Both are gone from the code. The features are always on | Do not set them. An unknown gate stops the API server |
| Field for the webhook's address | The text of the versioning page: `spec.conversion.webhookClientConfig` (its v1 examples are right) | That was the `v1beta1` field. In `v1` it is `spec.conversion.webhook.clientConfig` (`v1/types.go` in the module `apiextensions-api`) | Copy the v1 examples, not the name in the text |
| Versions of `ConversionReview` | An example on the storage migration page lists `v1` and `v2` | Only `v1` and `v1beta1` exist. Unknown names are allowed next to a known one | Write `["v1"]` |

## Checklist

- [ ] The data is desired state for a controller, not application data.
- [ ] The group is a domain that we own, and names and short names do not collide.
- [ ] Every field has a type and a description, and no part preserves unknown fields without a reason.
- [ ] Every list has a deliberate `x-kubernetes-list-type`.
- [ ] Strings, lists and maps that rules read have upper limits, and no rule is estimated above 1,000,000.
- [ ] Every rule stands on the deepest possible node. None stands at the root without need.
- [ ] Optional fields are guarded with `has()`, and immutable fields also have the rule on the parent.
- [ ] The `status` subresource is on, with conditions and `observedGeneration`.
- [ ] If `scale` is on, `replicas` has a default and the selector is published as a string.
- [ ] Roles for viewing and editing exist, and users cannot write `status`.
- [ ] All versions can express the same information. If not, a webhook converts without loss, and it is highly available.
- [ ] `status.storedVersions` is clean before a version is removed.
- [ ] No tool can delete the CRD by accident, and there is a backup of the instances ([[07 - Backup, Restore and Disaster Recovery]]).

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Watch the pipeline.** Goal: see pruning and defaulting. Create the `Cache` type and send objects with unknown fields, missing fields and `null` values, with each level of field validation. Observe what is stored, and what the client is told.
2. **Tighten a rule.** Goal: feel ratcheting. Store an object, then add a limit that it breaks, once on the field, once on `spec` and once at the root. Observe which updates still work, and whether a finalizer can still be removed.
3. **Break the budget.** Goal: understand costs. Write the rule of worked example 3 with different limits. Observe the factor in the error, and compare it with your own calculation. Then find an object that an accepted CRD refuses.
4. **Retire a version.** Goal: go through the life of a version once. Add a second version, switch the storage, migrate and remove the old one. Observe `status.storedVersions` and the CRD's conditions at each step, and what the server says if you remove the version too early.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Custom Resources: `/docs/concepts/extend-kubernetes/api-extension/custom-resources/`
- Extend the Kubernetes API with CustomResourceDefinitions: `/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/`
- Versions in CustomResourceDefinitions: `/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/`
- Common Expression Language in Kubernetes: `/docs/reference/using-api/cel/`
- Migrate Kubernetes Objects Using Storage Version Migration: `/docs/tasks/manage-kubernetes-objects/storage-version-migration/`
- Server-Side Apply: `/docs/reference/using-api/server-side-apply/`
- Kubernetes API Concepts (field validation): `/docs/reference/using-api/api-concepts/`
- Using RBAC Authorization (aggregated ClusterRoles): `/docs/reference/access-authn-authz/rbac/`
- Specifying a Disruption Budget for your Application: `/docs/tasks/run-application/configure-pdb/`

API conventions and the API change guide: the GitHub repository `kubernetes/community` at commit fe52063599dd, `contributors/devel/sig-architecture/api-conventions.md` and `api_changes.md`.

Enhancement proposals (the GitHub repository `kubernetes/enhancements`, `keps/sig-api-machinery/`):

- KEP-95: Graduate CustomResourceDefinitions to GA (scale targets)
- KEP-575: Defaulting for Custom Resources
- KEP-598: CustomResourceDefinition Conversion Webhook
- KEP-2332: Pruning for Custom Resources
- KEP-2335: Vanilla CRD OpenAPI Subset: Structural Schemas
- KEP-2876: CRD Validation Expression Language
- KEP-4008: CRD Validation Ratcheting
- KEP-4192: Move Storage Version Migrator in-tree
- KEP-4358: Custom Resource Field Selectors

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/apiextensions-api/pkg/apis/apiextensions/v1/`: `types.go`, `types_jsonschema.go`, `defaults.go` (the API types, in a module of their own)
- In `staging/src/k8s.io/apiextensions-apiserver/pkg/`:
  - `apis/apiextensions/validation/validation.go` and `cel_validation.go`
  - `apiserver/customresource_handler.go`, `apiserver/apiserver.go`, `apiserver/customresource_discovery_controller.go`
  - `apiserver/schema/`: `validation.go`, `complete.go`, `pruning/`, `defaulting/`, `listtype/`, `objectmeta/`
  - `apiserver/schema/cel/`: `compilation.go`, `validation.go`, `compilation_test.go`
  - `apiserver/validation/`: `ratcheting.go`, `formats.go`
  - `apiserver/conversion/`: `converter.go`, `nop_converter.go`, `webhook_converter.go`
  - `controller/`: `status/naming_controller.go`, `establish/`, `finalizer/`, `nonstructuralschema/`, `apiapproval/`, `openapi/`, `openapiv3/`
  - `registry/customresource/`: `strategy.go`, `status_strategy.go`, `etcd.go`, `validator.go`, `tableconvertor/`
  - `registry/customresourcedefinition/`: `strategy.go`, `etcd.go`
  - `features/kube_features.go`
- `staging/src/k8s.io/apiserver/pkg/`: `apis/cel/config.go`, `cel/library/cost.go`, `cel/common/schemas.go`, `cel/common/equality.go`
- `staging/src/k8s.io/apimachinery/pkg/runtime/serializer/versioning/versioning.go`
- `vendor/cel.dev/cel-go/common/cost/` (cel-go v0.33.4)
- `pkg/controller/storageversionmigrator/`: `storageversionmigrator.go`, `migrationrunner.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. Why must a field that appears inside `oneOf` also be declared outside of it?
2. A stored object is old, and you add a new field with a default to the schema. When does a reader see the default, and when is it in etcd?
3. `storageClassName` has the rule `self == oldSelf`. How can a user still change the value, and how do you prevent it?
4. A rule is estimated at 6,000,000 units, and the CRD is accepted. Why can that still be a problem?
5. You add a rule to `spec` that stored objects break. Which updates of these objects still work?
6. All objects were read and written back after a change of the storage version. Why does the server still refuse to remove the old version?
7. Your controller writes `status`, gets no error, and the status does not change. What are you doing wrong?
8. A CRD has been in `Terminating` for an hour. What is the usual reason, and what do you look at?

> [!success]- Answers
> 1. The server prunes, defaults and merges by walking the schema. It must know for each field whether it exists and what type it has, without first finding out which branch matches. The branches may only add restrictions.
> 2. At once, on every read, because defaults are applied when the object is decoded from etcd. If the object is stored in another version, the defaults of that version count. It gets into etcd only with the next write.
> 3. The rule runs only if both values exist. The user removes the field in one update and adds it with a new value in the next. A rule on the parent, `has(self.storageClassName) == has(oldSelf.storageClassName)`, forbids both steps.
> 4. One evaluation may cost only 1,000,000. An object that comes near the declared limits exceeds that and is refused, although it obeys the schema.
> 5. Updates that leave the whole `spec` unchanged: labels, annotations, finalizers and status. They come back with a warning. Every change inside `spec` must first repair the error.
> 6. `status.storedVersions` still contains it. The server cannot know what etcd holds, so somebody has to confirm it. A successful StorageVersionMigration does so, or an administrator patches the status after checking.
> 7. The `status` subresource is on, and the controller writes to the main endpoint, which ignores changes of `status`. It has to use `/caches/<name>/status`, with permission for `caches/status`.
> 8. An instance still exists because of a finalizer whose controller is gone. The condition shows `InstanceDeletionCheck`. Look for instances with a `deletionTimestamp` and read their `finalizers`.

**Next:** [[02 - Programming Against the API - client-go and Friends]]
