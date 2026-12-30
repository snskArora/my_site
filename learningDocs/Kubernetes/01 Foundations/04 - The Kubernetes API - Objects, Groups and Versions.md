#kubernetes #fundamentals

# The Kubernetes API - Objects, Groups and Versions

> [!abstract] What you will learn
> - Why every part of a cluster talks through one HTTP API, and what that design buys.
> - The difference between a kind, a resource and an object, and how a manifest becomes a URL.
> - What alpha, beta and stable promise, for API versions and for feature gates, and why those are two separate switches.
> - What each part of an object is for: type, metadata, `spec`, `status` and subresources.
> - What `resourceVersion` and `generation` count, and how optimistic concurrency stops two writers from losing each other's changes.
> - The API verbs, the four patch formats, selectors, pagination and watch, at the level of the HTTP request.
> - How to ask a cluster what it serves (discovery and OpenAPI) and what would happen (dry-run).
> - How features graduate, how APIs are deprecated, and how to read conditions correctly.

## Summary

The Kubernetes API is an HTTP API served by the API server (`kube-apiserver`). Users, controllers, the scheduler and the kubelets all read and write the same objects through it. Apart from aggregated API servers, which may have their own storage, no other component reads or writes the cluster's stored state directly. Three ideas explain most of its shape.

1. **The API stores intent, and controllers act on it.** Creating an object is a record of what you want. A successful create means "stored", not "running". Controllers watch the stored objects and do the work afterwards.
2. **Every type follows the same pattern.** Pods, Deployments and your own custom types share the same URL layout, metadata, verbs, watch mechanism and concurrency rules. A tool that understands the pattern works with types it has never seen.
3. **The version belongs to the representation, not to the object.** The same stored object can be read as `autoscaling/v1` or `autoscaling/v2`. The API server converts. This is how the API can evolve without breaking existing clients.

This file is about the contract that a client sees. How the API server implements it is in [[01 - The API Server Request Path]]. The client side is in [[05 - kubectl and kubeconfig]], and server-side apply is in [[06 - Declarative Management and Server-Side Apply]]. Everything here refers to Kubernetes v1.38.0.

## Why one API in the middle

A cluster could have been built from components that call each other: a deployment service calls a scheduler, which calls a node. Kubernetes instead makes components communicate through stored objects. The scheduler does not call the kubelet. It writes a node assignment to a pod through the API, and the kubelet on that node sees it because it watches the API.

This has several consequences (the list is my summary):

- **One place to enforce rules.** Authentication, authorization, admission and validation happen once, at the API server, for people and components alike.
- **Components can be absent.** If the scheduler is down, pods wait in the store and are scheduled when it returns. No caller has to retry a lost message.
- **Extension is ordinary.** A new controller needs only API access. A new type gets the same verbs and tools as a built-in one. See [[01 - Custom Resources and CRDs]].
- **Everything is delayed a little.** Because work happens after the write, a client must observe the result and not assume it.

## Kinds, resources and objects

These words are used loosely in conversation, but the API needs them to be distinct.

| Term | Meaning | Example |
|---|---|---|
| Kind | The name of a schema. Written in `CamelCase`, singular. | `Deployment` |
| Resource (resource type) | The name used in the URL. Lowercase, usually plural. | `deployments` |
| Object | One stored instance, a "record of intent". | The Deployment named `web` in namespace `shop` |
| Collection | The list of instances of a resource type. Its kind ends in `List`. | `DeploymentList` |
| Subresource | An extra endpoint under one object. | `deployments/web/scale` |

A manifest names a **kind**. A URL and an access rule name a **resource**. This is why a Role says `deployments` while the manifest says `Deployment`.

The mapping is not always one to one:

- A subresource may use a different kind. `deployments/scale` reads and writes the kind `Scale` from `autoscaling/v1`, so an autoscaler can resize any type that offers it without knowing the type's schema.
- Some resource types are *virtual*. They represent an operation, and nothing is stored. Posting a `SubjectAccessReview` asks "may this user do this?" and the answer comes back in the response. Posting to a pod's `eviction` subresource asks for the pod to be evicted.
- `kind: List`, which `kubectl get -o yaml` can print, is not an API kind at all. The documentation calls it a client-side implementation detail and advises against depending on it.

> [!info] The other meaning of "resource"
> CPU and memory are also called resources, as in `resources.requests`. In this file, "resource" always means an API resource type.

## Groups and versions

### API groups

An **API group** is a named set of related kinds that are versioned together. Groups let one area evolve without a new version of everything else, and let extensions add types without name clashes.

The oldest types are in the **core** group, also called the legacy group. It has an empty name, so its `apiVersion` is just `v1`, and its URLs start with `/api` and not `/apis`. All other groups are named, with an `apiVersion` of the form `group/version`.

These are the groups built into v1.38.0. The versions come from the OpenAPI document and the default configuration in the source.

| Group | On by default | Served only if enabled | Examples of kinds |
|---|---|---|---|
| core (empty name) | `v1` | | Pod, Service, ConfigMap, Secret, Node, Namespace |
| `apps` | `v1` | | Deployment, ReplicaSet, StatefulSet, DaemonSet |
| `batch` | `v1` | | Job, CronJob |
| `autoscaling` | `v1`, `v2` | | HorizontalPodAutoscaler |
| `policy` | `v1` | | PodDisruptionBudget |
| `networking.k8s.io` | `v1` | | Ingress, NetworkPolicy, ServiceCIDR |
| `discovery.k8s.io` | `v1` | | EndpointSlice |
| `rbac.authorization.k8s.io` | `v1` | | Role, ClusterRole and their bindings |
| `authentication.k8s.io`, `authorization.k8s.io` | `v1` | | TokenReview, SubjectAccessReview |
| `admissionregistration.k8s.io` | `v1` | `v1beta1`, `v1alpha1` | ValidatingAdmissionPolicy, webhook configurations |
| `certificates.k8s.io` | `v1` | `v1beta1` | CertificateSigningRequest, ClusterTrustBundle |
| `coordination.k8s.io` | `v1` | `v1beta1`, `v1alpha2` | Lease |
| `events.k8s.io` | `v1` | | Event |
| `flowcontrol.apiserver.k8s.io` | `v1` | | FlowSchema, PriorityLevelConfiguration |
| `node.k8s.io` | `v1` | | RuntimeClass |
| `resource.k8s.io` | `v1` | `v1beta2`, `v1alpha3` | ResourceClaim, DeviceClass, ResourceSlice |
| `scheduling.k8s.io` | `v1` | `v1beta1`, `v1alpha3` | PriorityClass, PodGroup |
| `storage.k8s.io` | `v1` | | StorageClass, CSIDriver, VolumeAttachment |
| `storagemigration.k8s.io` | `v1` | `v1beta1` | StorageVersionMigration |
| `apiextensions.k8s.io`, `apiregistration.k8s.io` | `v1` | | CustomResourceDefinition, APIService |
| `lifecycle.k8s.io` | none | `v1alpha1` | EvictionRequest |
| `internal.apiserver.k8s.io` | none | `v1alpha1` | StorageVersion |

Being in a group does not mean that every kind exists in every version. In `scheduling.k8s.io`, PriorityClass is `v1`, while PodGroup is only in the beta and alpha versions. The version applies to the group, so always check the kind and version together.

### GVK and GVR

Two triples identify a type exactly:

- **GVK** (group, version, kind) identifies a schema. It is what `apiVersion` and `kind` in a manifest spell out: `apps`, `v1`, `Deployment`.
- **GVR** (group, version, resource) identifies an endpoint: `apps`, `v1`, `deployments`.

A client that holds a manifest has a GVK and needs a GVR to build a URL. It does not guess the plural. It asks the server, using discovery (below). Client libraries call this step REST mapping. When the server has no match, the client reports `no matches for kind "..." in version "..."`. This is a lookup failure before any object is sent.

### What alpha, beta and stable promise

The version name states the stability of the API.

| | Alpha (`v1alpha1`) | Beta (`v1beta1`) | Stable (`v1`) |
|---|---|---|---|
| Served by default | No | No, for beta APIs introduced since the policy changed | Yes |
| Can change incompatibly | Yes, in any release without notice | Yes, in a later beta or stable version, with migration instructions | No |
| Lifetime | May be dropped at any time | Deprecated at most 9 months or 3 minor releases after introduction (whichever is longer), then served for the same period again | Not removed within a major version |
| Documented advice | Short-lived test clusters only | Not recommended for production use | Any use |

Beta APIs used to be on by default. KEP-3136 (a KEP is a Kubernetes Enhancement Proposal, the project's design document) changed that for new beta APIs in v1.24. Its reasoning was that defaults had put unfinished APIs into almost every production cluster, and every removal then caused painful migrations. Older beta APIs kept their old default, but they have since been removed: in v1.38.0 the source lists no alpha or beta group version as enabled by default.

An administrator enables one with the API server flag `--runtime-config`, for a whole version (`scheduling.k8s.io/v1beta1`) or a single resource (`storage.k8s.io/v1beta1/csistoragecapacities` is the documented form). The documentation says to restart the API server and the controller manager afterwards.

### One object, several versions

An object's identity is its group, resource, namespace and name. The version is **not** part of it. If a group serves `v1beta1` and `v1` of a type, an object created through one can be read, changed and deleted through the other. Creating "the same name in the other version" fails, because the name is taken.

The API server writes each object to storage in a single version, the **storage version**, and converts on every read and write. Two rules make this safe:

- **Round trip.** Converting between versions of the same release must not lose information. For example, `autoscaling/v1` has no field for memory metrics. If you read a `v2` HorizontalPodAutoscaler as `v1`, the extra metrics appear in the annotation `autoscaling.alpha.kubernetes.io/metrics`, so that writing it back does not lose them.
- **Rollback.** The storage version may move to a new version only after a release that supports both. In v1.38.0, for example, StorageVersionMigration is served as `v1` but the source still stores it as `v1beta1`.

Objects are not rewritten when the storage version changes. Old ones stay in the old encoding until something writes them again. The StorageVersionMigration API (stable and on by default since v1.37) rewrites them on request. This matters for upgrades and key rotation: see [[06 - Upgrades, Version Skew and API Deprecations]] and [[08 - Secrets Management and Encryption at Rest]].

## The URL layout

Every resource type follows the same pattern.

| Scope | Collection | One object |
|---|---|---|
| Namespaced, core | `/api/v1/namespaces/NS/pods` | `/api/v1/namespaces/NS/pods/NAME` |
| Namespaced, named group | `/apis/apps/v1/namespaces/NS/deployments` | `/apis/apps/v1/namespaces/NS/deployments/NAME` |
| Cluster-scoped, core | `/api/v1/nodes` | `/api/v1/nodes/NAME` |
| Cluster-scoped, named group | `/apis/storage.k8s.io/v1/storageclasses` | `/apis/storage.k8s.io/v1/storageclasses/NAME` |

Add a segment for a subresource: `/api/v1/namespaces/NS/pods/NAME/log`. Leave out `namespaces/NS` to list a namespaced type across all namespaces: `/apis/apps/v1/deployments`.

Because the parts have fixed positions, the API server can work out the group, version, namespace, resource, name, subresource and verb from the request line, before it reads the body. Authorization uses exactly those attributes. That is why access rules can speak of verbs and resources, but not of field values.

### Namespaced and cluster-scoped

Each resource type has one fixed scope. **Namespaced** types (Pod, Deployment, ConfigMap, Role) live in a namespace, and their names must be unique only within it. **Cluster-scoped** types (Node, PersistentVolume, StorageClass, ClusterRole, Namespace itself) have cluster-wide names. The scope decides the URL, the reach of access rules, and what is deleted with a namespace. The rule of design is simple: something that serves the whole cluster cannot belong to one tenant. More in [[07 - Namespaces, Labels, Annotations and Selectors]].

## Anatomy of an object

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
  labels:
    app.kubernetes.io/name: web
spec:
  replicas: 3
  selector:
    matchLabels:
      app.kubernetes.io/name: web
  template:
    metadata:
      labels:
        app.kubernetes.io/name: web
    spec:
      containers:
      - name: web
        image: registry.example.com/web:1.4
```

### Type and metadata

`apiVersion` and `kind` (called TypeMeta in the source) tell the server how to decode the rest. `metadata` (ObjectMeta) is identical for every persisted type, which is what makes generic tools possible.

| Field | Set by | Purpose |
|---|---|---|
| `name` | Client, or server from `generateName` | Identity within the namespace. Cannot be changed. |
| `generateName` | Client | A prefix. The server adds a random suffix. |
| `namespace` | Client or URL | Scope. Cannot be changed. |
| `uid` | Server | Unique across the cluster and over time. |
| `resourceVersion` | Server | Changes on every write. Used for concurrency and watch. |
| `generation` | Server | Counts changes to the desired state, for types that maintain it. |
| `creationTimestamp` | Server | When it was created. |
| `deletionTimestamp`, `deletionGracePeriodSeconds` | Server | Present once graceful deletion or deletion with finalizers has started. |
| `labels` | Client | Short key and value pairs, for selecting objects. |
| `annotations` | Client | Free-form data for tools. Not selectable. |
| `ownerReferences`, `finalizers` | Mostly controllers | Clean-up and deletion order. See [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]. |
| `managedFields` | Server | Who last set which field. See [[06 - Declarative Management and Server-Side Apply]]. |

`selfLink` still exists in the schema but is deprecated and no longer filled in.

### Names and UIDs

A name can be reused. A UID (unique identifier) cannot. Delete a pod named `db-0` and create another: the name is the same, the UID is different, and they are different objects. A controller that remembers only a name can act on the wrong one. This is why owner references carry a UID, and why a delete request can carry a UID precondition.

Four name formats are in use, depending on the type:

| Format | Maximum | Characters |
|---|---|---|
| DNS subdomain (most types) | 253 | Lowercase letters, digits, `-` and `.`. Starts and ends with a letter or digit. |
| RFC 1123 label | 63 | Lowercase letters, digits and `-`. Ends with a letter or digit. For the first character, see the differences table under Debugging. |
| RFC 1035 label | 63 | As above, and starts with a letter. |
| Path segment | Set by type | Not `.` or `..`, and no `/` or `%`. |

These follow DNS (the Domain Name System) because many names end up in host names. Service names may start with a digit when the `RelaxedServiceNameValidation` gate is on, and it is stable and locked on since v1.37.

With `generateName: web-`, the server appends five random characters. If the prefix is longer than 58 characters it is cut, so that the result fits in 63. If a name is taken, the server makes up to 8 attempts and then returns 409. Such a create is not idempotent: sending it twice makes two objects. A create with a fixed `name` is safe to repeat, because the second one fails with `AlreadyExists`.

### Spec and status

- **`spec`** is the desired state. Users, and controllers acting for them, write it.
- **`status`** is the observed state. The responsible controller writes it.

Not every type has both. ConfigMap and Secret have neither: they hold `data`. A type whose real state cannot differ from what you asked for needs no `status`.

For built-in types with a `status`, the two halves are written through different endpoints. An update to `deployments/web` ignores any `status` in the body, and an update to `deployments/web/status` ignores any change to `spec`. This gives two protections. A user who reads an object, edits it and writes it back cannot overwrite fresh status with an old copy. And access can be split, so that a controller may report status without being able to change what the user asked for.

The system is **level-based**: it works towards the latest `spec`, whatever happened in between. If you change `replicas` from 2 to 5 and then to 3, a controller that was slow may never see 5. A `spec` field should therefore describe a state ("three replicas") and not an action ("add one").

### Subresources

A subresource gives one operation its own URL, and so its own access rule.

| Subresource | Purpose |
|---|---|
| `status` | Write observed state only. |
| `scale` | Read or set the replica count through a common schema. |
| `pods/log`, `pods/exec`, `pods/attach`, `pods/portforward` | Streams to and from a running pod. |
| `pods/binding` | Assign a pod to a node. Used by the scheduler. |
| `pods/eviction` | Ask for a deletion that respects disruption budgets. |
| `pods/ephemeralcontainers`, `pods/resize` | Change parts of a pod's spec that are otherwise fixed. |
| `serviceaccounts/token` | Issue a token. |
| `namespaces/finalize`, `certificatesigningrequests/approval` | Privileged steps in a type's life cycle. |

Permission on `pods` does not give permission on `pods/exec`. See [[03 - Authorization and RBAC]].

## Verbs

Kubernetes has its own verbs. They are what access rules, audit logs and metrics name.

| Kubernetes verb | HTTP request | Notes |
|---|---|---|
| **get** | `GET` on one object | |
| **list** | `GET` on a collection | Returns the collection's own `resourceVersion`. |
| **watch** | `GET` on a collection with `?watch=1` | A long-lived stream of changes. |
| **create** | `POST` on a collection | 409 if the name exists. |
| **update** | `PUT` on one object | Replaces the whole object. |
| **patch** | `PATCH` on one object | Changes part of it. Format set by `Content-Type`. |
| **delete** | `DELETE` on one object | May only *start* deletion. |
| **deletecollection** | `DELETE` on a collection | Deletes everything that matches the selectors. |

Some points that surprise people:

- **`get` and `list` are separate, but `list` returns full objects.** Someone who may list Secrets can read their contents.
- **There are no transactions.** Create, update, patch and delete each act on one object. When `kubectl apply` processes a directory, it sends a series of requests, and some may succeed while others fail.
- **`PUT` is a full replacement.** A field that you leave out is treated as cleared, or set to its default. If your client library is older than the server and drops fields it does not know, an update can erase them. Patch avoids this.
- **`PUT` rarely creates.** The API conventions say most built-in types do not allow it. Use create, or server-side apply when you want "create or change".
- **Delete is often two steps.** If an object has finalizers or a grace period, the server sets `deletionTimestamp` and keeps the object until the work is done.

### Status codes and the Status kind

Errors come back as a `Status` object with a `reason` for programs and a `message` for people. Program against `reason` and the HTTP code, not the message.

| Code | `reason` | Meaning | What a client should do |
|---|---|---|---|
| 400 | `BadRequest` | Malformed, or unknown fields in strict mode | Fix the request |
| 401 | `Unauthorized` | Not authenticated | Renew credentials |
| 403 | `Forbidden` | Not allowed, by authorization or admission | Fix access or the object |
| 404 | `NotFound` | No such object or endpoint | Check name, namespace and version |
| 409 | `AlreadyExists` | Create with a name in use | Read the existing object and decide |
| 409 | `Conflict` | Stale `resourceVersion`, failed precondition, or an apply conflict | Re-read and retry, or resolve ownership |
| 410 | `Expired` or `Gone` | The requested history is no longer kept | List again |
| 415 | `UnsupportedMediaType` | For example, a patch format the type does not support | Use another format |
| 422 | `Invalid` | Well formed, but failed validation | Fix the fields listed in `details.causes` |
| 429 | `TooManyRequests` | Overload protection | Wait for `Retry-After`, then retry |
| 500, 503, 504 | various | Server-side trouble or timeout | Retry with backoff. A write may have happened, so check. |

## resourceVersion and optimistic concurrency

### What it is

`resourceVersion` is a string that changes every time an object is written. For built-in types it currently comes from the revision of etcd, the key-value store behind the API server. That revision is one counter for the whole store, so versions of a single object jump: 10596, then 11020. The gap says nothing about how often *this* object changed.

What a client may do with it has changed. For years the rule was "treat it as opaque, compare only for equality". The current documentation says that for all types served by `kube-apiserver`, including custom resources, versions **of the same group and resource** can be compared as decimal integers of any size. From v1.35 this ordering is a conformance requirement (KEP-5504). These limits remain:

- Do not compare versions of different resource types.
- For types from an aggregated API server, first check that both strings are decimal numbers. Otherwise compare for equality only.
- Do not store it in a fixed-size integer. Use the helper `CompareResourceVersion` in `k8s.io/apimachinery/pkg/util/resourceversion`, or compare length first and then text.
- Always send it back unmodified.

### How a conflict is detected

Two clients read an object, each changes a different field, and both write the whole object back. Without a check, the second write silently undoes the first. This is a **lost update**.

Locking would prevent it, but a crashed client would leave a lock behind. Kubernetes uses **optimistic concurrency** instead: nobody locks, and the server checks at write time. The client sends the `resourceVersion` it read. If the stored object has moved on, the server answers 409 and changes nothing. The client reads again, reapplies its change to the fresh copy, and retries.

> [!warning] Leaving out resourceVersion turns the check off for many types
> The documentation makes it the client's responsibility to send `resourceVersion` with a `PUT`. In v1.38.0, many built-in types (Deployment, Service, ConfigMap, Secret, Node and others) accept an update without one and simply overwrite whatever is stored. Others, including Lease, PodDisruptionBudget and all custom resources, reject it. Never strip `resourceVersion` to "fix" a 409.

A patch behaves differently. The server applies your patch to the current object and, if another write gets in first, applies it again to the newer one. You therefore normally see no conflict. That is right when your change does not depend on what is there ("set the image to X"). It is wrong when it does ("add one to this number"). In that case, include `metadata.resourceVersion` in the patch, or use a JSON Patch `test` operation, to make it conditional.

### generation and observedGeneration

`resourceVersion` changes on *every* write, including status updates and label edits. It cannot answer "has the controller seen my change?". `metadata.generation` can: it starts at 1 and rises only when the desired state changes. A controller copies the value it acted on to `status.observedGeneration`.

- `status.observedGeneration` lower than `metadata.generation`: the status describes an **older** spec. Do not trust it yet.
- Equal: the controller has seen your latest spec. It has not necessarily finished.

Details vary by type, so check before relying on it:

- For a Deployment, a change to annotations also raises `generation`, because annotations are copied to its ReplicaSets. A change to labels does not.
- Pods maintain `generation` too (stable since v1.35, KEP-5067).
- ConfigMap, Secret and Service do not maintain it in v1.38.0.

## Reading at scale: list, pages and watch

### How fresh is a read?

`resourceVersion` as a query parameter says how fresh the answer must be. For **get**, and for **list** without `limit`:

| Parameter | Answer | Use |
|---|---|---|
| not set | Most recent. Consistent. | The safe default |
| `0` | Any version, possibly old | Cheap reads where stale data is acceptable |
| another value | Not older than that | "At least as new as what I have already seen" |

With **list**, set `resourceVersionMatch` (`NotOlderThan` or `Exact`) whenever you set `resourceVersion`. Without it, adding a `limit` changes the meaning from "not older than" to "exact".

"Most recent" does not always mean a read from etcd. The API server can answer from its in-memory watch cache once it has confirmed that the cache is current. This is stable for list (since v1.34) and beta, on by default, for get (`ConsistentGetFromCache`, new in v1.38). The guarantee to the client does not change.

### Pages

`limit` asks for a page. The response's `metadata.continue` holds a token for the next request, and an empty token means the end. All pages come from the same snapshot, so the collection's `resourceVersion` stays the same. A page can hold fewer items than `limit`, even none, so only the token tells you whether you are finished.

The token expires, by default after about 5 minutes according to the documentation, because the history behind it is compacted away. In v1.38.0 the real window is 5 to 10 minutes, as derived in [[03 - Storage, Resource Versions and the Watch Cache]]. The server then returns 410. That error can include a new token. Using it continues from the same position but with *current* data, so the complete result is no longer one consistent snapshot. If you need consistency, start again.

### Watch

Polling a large collection is expensive and slow to notice changes. A client instead lists once, notes the collection's `resourceVersion`, and opens a **watch** from that version. No change is missed in between.

```http
GET /api/v1/namespaces/shop/pods?watch=1&resourceVersion=10245&allowWatchBookmarks=true
```

The response is a stream of JSON events:

| `type` | `object` holds |
|---|---|
| `ADDED`, `MODIFIED`, `DELETED` | The object. For `DELETED`, its last state. |
| `BOOKMARK` | Only a `resourceVersion`: "you have seen everything up to here". |
| `ERROR` | A `Status`, for example with code 410. |

A broken watch is normal. Reconnect from the last version you saw. If that version is too old (410, `too old resource version`), clear your cache and list again. Bookmarks reduce how often that happens, by moving your position forward even when nothing you watch has changed.

Two refinements in v1.38: with `sendInitialEvents=true` a watch can deliver the initial state itself, so no separate list is needed (stable, `WatchList`). With `shardSelector`, a replica of a scaled-out controller can ask for only its share of the objects (beta, on by default, `ShardedListAndWatch`). Client libraries wrap all of this in *informers*: see [[01 - Controllers, Informers and the Reconciliation Loop]].

### Other representations

The `Accept` header chooses the form of the answer.

| Ask for | Header value | Why |
|---|---|---|
| JSON (default) | `application/json` | Works for every built-in type |
| YAML | `application/yaml` | For people |
| Protobuf | `application/vnd.kubernetes.protobuf` | A compact binary form. Not available for custom resources. |
| Table | `application/json;as=Table;g=meta.k8s.io;v=v1` | Server-made columns. This is what `kubectl get` shows. |
| Metadata only | `application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1` | Much smaller when you need only names or labels |

CBOR, another binary form, also covers custom resources, but it is alpha and off by default (`CBORServingAndStorage`). For background on formats, see [[38 - Serialization and Wire Formats]].

## Selectors

Selectors filter a list, watch or deletecollection on the server.

**Label selectors** work on any type, with any label:

| Form | Matches |
|---|---|
| `tier=web` or `tier==web` | Label present with this value |
| `tier!=web` | A different value, **or no such label** |
| `tier in (web,api)` | One of the values |
| `tier notin (web,api)` | None of the values, **or no such label** |
| `tier` | Label present, any value |
| `!tier` | Label absent |

A comma means AND. There is no OR between requirements. `in` gives an OR over the values of one key.

**Field selectors** work on a few fields, chosen per type. They accept `=`, `==` and `!=` only. All types support `metadata.name`, and namespaced types also `metadata.namespace`. The documentation lists the others, for example:

| Kind | Some extra fields |
|---|---|
| Pod | `spec.nodeName`, `status.phase`, `status.podIP`, `spec.serviceAccountName` |
| Event | `involvedObject.name`, `involvedObject.uid`, `reason`, `type` |
| Secret | `type` |
| Service | `spec.type`, `spec.clusterIP` |
| Node | `spec.unschedulable` |

A custom resource can declare its own with `selectableFields` in its definition. An unsupported field gives a 400 error, not an empty list. Why so few? Every selectable field must be extracted for each object and each watch event, so each one is a deliberate choice by the type's authors (my explanation).

In a URL, selectors are query parameters and must be encoded:

```http
GET /api/v1/namespaces/shop/pods?labelSelector=tier%20in%20%28web%2Capi%29&fieldSelector=status.phase%3DRunning
```

An empty or missing selector in a list request matches everything. That is harmless for a list and disastrous for deletecollection.

## Changing objects: the four patch formats

The `Content-Type` of a `PATCH` request selects the format.

| Format | `Content-Type` | Lists | Works on custom resources |
|---|---|---|---|
| JSON Patch (RFC 6902) | `application/json-patch+json` | Addressed by position | Yes |
| JSON Merge Patch (RFC 7386) | `application/merge-patch+json` | Replaced whole | Yes |
| Strategic Merge Patch | `application/strategic-merge-patch+json` | Merged by key where the type says so | No |
| Server-side apply | `application/apply-patch+yaml` | Merged by key, with ownership | Yes |

- **JSON Patch** is a list of operations, applied in order. Its `test` operation makes the whole patch conditional. It is precise, but positions such as `/containers/0` break if the order changes.
- **JSON Merge Patch** is a partial object. `null` removes a field. Its weakness is lists: a patch with one container removes all the others.
- **Strategic Merge Patch** is Kubernetes' own answer to the list problem. The type's schema marks some lists with a merge key (`name` for containers). It is the default of `kubectl patch`. The documentation says server-side apply has superseded it.
- **Server-side apply** sends the fields you care about, and the server records that you own them. It can also create the object.

This JSON Patch changes an image only if it still has the value you expect:

```json
[
  {"op": "test", "path": "/spec/template/spec/containers/0/name", "value": "web"},
  {"op": "test", "path": "/spec/template/spec/containers/0/image", "value": "registry.example.com/web:1.4"},
  {"op": "replace", "path": "/spec/template/spec/containers/0/image", "value": "registry.example.com/web:1.5"}
]
```

Merge semantics and field ownership are covered in depth in [[06 - Declarative Management and Server-Side Apply]].

## Discovery and OpenAPI: asking the cluster what it serves

Clusters differ in version, enabled APIs and installed extensions. A client asks instead of assuming.

**Discovery** lists groups, versions and resources, with each resource's kind, scope, verbs, short names and categories. It has two forms:

- *Aggregated*: `/api` and `/apis` return everything in two responses, when the client sends `Accept: application/json;v=v2;g=apidiscovery.k8s.io;as=APIGroupDiscoveryList`. Stable since v1.30.
- *Unaggregated*: `/apis` lists the groups, and each `/apis/GROUP/VERSION` lists its resources. This is the default without that header.

**OpenAPI** publishes the schemas: every field with its type and description. `/openapi/v3` is an index with one document for each group version, and is the preferred form. `/openapi/v2` is a single large document that loses some information, such as defaults and `oneOf`.

Discovery answers "which types exist?" and OpenAPI answers "which fields does this type have?".

> [!warning] A schema check is not a full validation
> The documentation warns that the rules published in OpenAPI are usually incomplete. More checks run inside the API server. Tools that validate manifests offline catch typing errors, but only a server-side dry-run runs all validation and admission.

These are examples of raw reads through `kubectl`:

```shell
kubectl get --raw /apis
kubectl get --raw /apis/apps/v1
kubectl get --raw /openapi/v3
```

## Validation, defaulting and dry-run

### Unknown fields

A typing error such as `replica: 3` is dangerous if it is silently dropped. The `fieldValidation` query parameter controls what happens to unknown and duplicate fields (stable since v1.27):

| Level | Effect |
|---|---|
| `Ignore` | Dropped silently |
| `Warn` | Dropped, with a `Warning` response header. The API server's default. |
| `Strict` | The request fails with 400. The default of `kubectl`. |

So the same mistake fails with `kubectl` but is only a warning, or goes unseen, through a client library that ignores warnings.

### Where values you did not write come from

Read an object back and it has more fields than you sent. By convention the API makes defaults explicit in the stored object, so that it shows the full desired state and a later release cannot silently change what an unset field means. They come from three places:

| Source | When | Example |
|---|---|---|
| Static defaults, per API version | While decoding the request | `restartPolicy: Always` |
| Admission | During the request, using cluster state | The default StorageClass on a claim |
| Controllers | Later, asynchronously | `spec.nodeName`, set by the scheduler |

Two results follow. A static default can differ between versions of the same API. And a comparison between your file and the live object always shows extra fields, which is why tools need a cleverer diff. Admission is covered in [[05 - Admission Control, Webhooks and CEL Policies]].

### Dry-run

With `?dryRun=All`, a write goes through authentication, authorization, admission, defaulting, merging and validation, but is not stored. The response is the object that would have been stored. `kubectl` sends it with `--dry-run=server`. By contrast, `--dry-run=client` never submits the object.

- A dry-run needs the **same permissions** as the real request.
- Generated values (`uid`, `creationTimestamp`, generated names, a Service's cluster IP) will differ in the real run.
- If the request would call an admission webhook that has not declared itself free of side effects, it fails.
- It cannot tell you whether the workload will *run*. No controller, scheduler or kubelet takes part.

## Feature gates and graduation

A new API version is one way to introduce something. Many features are instead a new field or a new behaviour in a stable API. Those are controlled by **feature gates**: named boolean settings, passed to each component with `--feature-gates=Name=true`.

| Stage | Gate default | Can it be changed? |
|---|---|---|
| Alpha | Off | Yes |
| Beta | Usually on | Yes |
| GA (general availability, the same as stable) | On | The documentation says you cannot disable it, and the gate is no longer needed |
| After the deprecation window | The gate is removed | Setting it is an error |

"Usually on" matters. By my count of the versioned feature list in the v1.38.0 source, 117 gates are in beta, and 15 of those are off by default with default settings. All 57 alpha gates are off. Always check the specific gate.

### Two switches, not one

| | API versions | Feature gates |
|---|---|---|
| Controls | Whether an endpoint is served | Whether code is active |
| Flag | `--runtime-config` (API server) | `--feature-gates` (each component) |
| Beta default | Off | Usually on |

A feature that brings a new beta API may need **both**: the gate, and the API version. And a gate can matter in several components. If a new pod field needs the API server and the kubelet, enabling it on only one side gives you a field that is accepted but has no effect, or one that is dropped.

### How a feature graduates

1. A **KEP** describes the design, tests, graduation criteria, and rollback plan.
2. **Alpha.** Off by default. An alpha field in a stable API is dropped by the server while its gate is off.
3. **Beta.** Well tested. Details can still change.
4. **GA.** Under the full compatibility promise. A new API needs conformance tests.
5. **Gate removal.** The gate keeps working for at least 6 months or 2 releases (whichever is longer) after GA, and then disappears.

Features can also stall, change default within a stage, or be withdrawn. `WatchList` shows how uneven the path can be: alpha in v1.27, beta and on in v1.32, off again in v1.33, on again in v1.34, and stable in v1.38.

> [!warning] A leftover gate can stop a component from starting
> When a gate is removed, a component that still has it in its flags refuses the configuration with `unrecognized feature gate: NAME`. Setting a locked gate to the other value fails as well. Check your flags against the release notes before every upgrade.

## The deprecation policy

Deprecation means "still works, will go away". The policy's main rules for APIs, in short:

- **Removal needs a new version.** A field or type cannot be removed from an API version, or change its behaviour significantly. It can only be missing from the next version.
- **Versions must round-trip**, as described above.
- **No downgrade in stability.** A stable version cannot be deprecated in favour of a beta one.
- **Lifetimes are fixed.** Stable: not removed within a major version. Beta: at least 9 months or 3 releases after deprecation. Alpha: no promise.
- **The storage version moves late**, so that a rollback is possible.

Other surfaces have their own periods. Deprecated stable flags of user-facing tools such as `kubectl` work for at least 12 months or 2 releases. Those of administrator-facing components such as the kubelet get 6 months or 1 release. Deprecated behaviour lasts at least 1 year. In all of these, the longer period applies.

When a client calls a deprecated API, the server does three things:

1. It adds a `Warning` header, which `kubectl` prints. For example, reading Endpoints gives, by the format in the source, `v1 Endpoints is deprecated in v1.33+; use discovery.k8s.io/v1 EndpointSlice`.
2. It marks the audit event with `k8s.io/deprecated: "true"`.
3. It sets the metric `apiserver_requested_deprecated_apis` to 1, with a `removed_release` label.

Removal of an API version does not delete data. The deprecation guide notes for each removal that existing objects are accessible through the new version. What breaks is every *client* and *manifest* that still uses the old one. The latest removal listed in the guide is `flowcontrol.apiserver.k8s.io/v1beta3`, in v1.32. The guide is behind the code: `resource.k8s.io/v1beta1`, for example, is no longer served in v1.38 ([[06 - Upgrades, Version Skew and API Deprecations]] has a current table).

## Conventions worth knowing

The project's API conventions document tells API authors how to design types. Knowing it helps you read any type, including custom ones.

### Conditions

A **condition** is one entry in `status.conditions`: a named observation with a value.

```yaml
status:
  observedGeneration: 4
  conditions:
  - type: Available
    status: "True"
    reason: MinimumReplicasAvailable
    message: Deployment has minimum availability.
    lastTransitionTime: "2026-12-20T09:14:03Z"
```

How to read them:

- The list is a map with `type` as its key. The order means nothing.
- `status` is the **string** `"True"`, `"False"` or `"Unknown"`.
- A missing condition means the same as `Unknown`. It often means the controller has not got to it yet.
- **Polarity varies.** `Ready=True` is good. `MemoryPressure=True` is bad. You cannot judge a condition without knowing its type.
- `lastTransitionTime` is when `status` last changed, not when it was last checked.
- `reason` is for programs, and `message` is for people.
- If a condition has its own `observedGeneration`, compare it with `metadata.generation`. The standard schema includes the field, but older types such as DeploymentCondition do not have it. Use `status.observedGeneration` there.

Conditions are observations and not steps of a state machine. Older types also have a `phase`, such as a pod's `Pending` or `Running`. The conventions call that pattern deprecated for new types, because a fixed list of phases cannot be extended without breaking clients that thought they knew them all.

### Compatible changes

Adding an optional field to a stable version is allowed. So clients must **tolerate fields they do not know**, and must not assume that a list of values is closed. Adding a required field, changing a default, or tightening validation is not compatible, and needs a new version or special handling.

## Worked examples

> [!info] How these examples were built
> All of these are illustrative. They were derived from the v1.38 documentation and the v1.38.0 source, not captured from a cluster. Resource versions, names and times are invented.

### 1. From a manifest to a request

You create the `web` Deployment shown earlier.

1. The client reads `apiVersion: apps/v1` and `kind: Deployment`. GVK: `apps`, `v1`, `Deployment`.
2. It looks in discovery for that kind in `apps/v1`. The entry says: name `deployments`, namespaced, verbs include `create`. GVR: `apps`, `v1`, `deployments`.
3. It is namespaced, so the client uses `metadata.namespace`, which is `shop`.
4. It sends `POST /apis/apps/v1/namespaces/shop/deployments?fieldValidation=Strict` with the object as the body.
5. The API server derives: verb `create`, group `apps`, resource `deployments`, namespace `shop`. Authorization decides on these.
6. If the body named another namespace than the URL, the request would fail with 400: `the namespace of the provided object does not match the namespace sent on the request`.
7. Static defaults are applied, then admission and validation run, and the object is stored.

The response contains fields that you never wrote. These are the static defaults, from the `apps/v1` and `v1` defaulting functions:

```yaml
spec:
  replicas: 3
  revisionHistoryLimit: 10
  progressDeadlineSeconds: 600
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 25%
      maxUnavailable: 25%
  template:
    spec:
      restartPolicy: Always
      dnsPolicy: ClusterFirst
      schedulerName: default-scheduler
      terminationGracePeriodSeconds: 30
      securityContext: {}
      containers:
      - name: web
        image: registry.example.com/web:1.4
        imagePullPolicy: IfNotPresent
        terminationMessagePath: /dev/termination-log
        terminationMessagePolicy: File
```

`imagePullPolicy` is `IfNotPresent` because the tag is not `latest`. The metadata now has a `uid`, a `creationTimestamp`, a `resourceVersion`, and `generation: 1`. No pod exists yet. Controllers take over from here, as traced in [[01 - How Kubernetes Works - From kubectl apply to a Running Container]].

### 2. Two writers, one conflict

An autoscaling script and a release script both update `web` with `PUT`.

```mermaid
sequenceDiagram
    participant A as "Release script"
    participant S as "API server"
    participant B as "Scaling script"
    A->>S: "GET web"
    S-->>A: "resourceVersion 5000, replicas 3, image 1.4"
    B->>S: "GET web"
    S-->>B: "resourceVersion 5000, replicas 3, image 1.4"
    B->>S: "PUT web, version 5000, replicas 6"
    S-->>B: "200, resourceVersion 5012"
    A->>S: "PUT web, version 5000, image 1.5"
    S-->>A: "409 Conflict"
    A->>S: "GET web"
    S-->>A: "resourceVersion 5012, replicas 6, image 1.4"
    A->>S: "PUT web, version 5012, image 1.5"
    S-->>A: "200, resourceVersion 5020"
```

The final object has 6 replicas and image 1.5, so both changes survive. The message of the 409, from the source, is `Operation cannot be fulfilled on deployments.apps "web": the object has been modified; please apply your changes to the latest version and try again`.

Now suppose that the release script had removed `resourceVersion` from its body. A Deployment allows that, so the first `PUT` would have succeeded with `replicas: 3`, and the scale-up would have been undone without any error.

A patch containing only the image would have been the better tool. The two scripts change different fields, so neither needs to know about the other.

### 3. Has the controller seen my change?

The Deployment is at `generation: 4`, with `status.observedGeneration: 4` and `Available=True`.

| Step | Write | `generation` | `observedGeneration` | `resourceVersion` |
|---|---|---|---|---|
| Start | | 4 | 4 | 7000 |
| You patch the image | `spec` | 5 | 4 | 7031 |
| The controller reports status | `status` | 5 | 5 | 7040 |
| A tool adds a label | `metadata.labels` | 5 | 5 | 7055 |
| A tool adds an annotation | `metadata.annotations` | 6 | 5 | 7061 |
| The controller reports status | `status` | 6 | 6 | 7066 |

Between the second and third rows, `Available=True` is still there, but it describes the **old** image. A script that checks only the condition would declare success before anything happened. The correct order is: wait until `observedGeneration` is at least `generation`, then look at the conditions and counts. `kubectl rollout status` does this. While it waits it prints `Waiting for deployment spec update to be observed...`.

### 4. Listing 1,253 pods in pages

With `limit=500` (the numbers are the documentation's own example):

| Request | Returned | `remainingItemCount` | `continue` |
|---|---|---|---|
| 1 | 500 | 1253 - 500 = 753 | token 1 |
| 2 | 500 | 753 - 500 = 253 | token 2 |
| 3 | 253 | absent | empty: finished |

That is 1,253 / 500 rounded up, so 3 requests. All three carry `resourceVersion: "10245"`. A pod created after the first request does not appear. A watch started from 10245 then delivers it, so list and watch together miss nothing. With a label or field selector, `remainingItemCount` is absent because the server does not know it.

### 5. When does a beta API disappear?

Suppose a beta version is introduced in v1.36. This follows the policy with the project's approximate pace of three releases a year, about 4 months each.

- **Deprecated** no later than 9 months or 3 releases after introduction, whichever is longer. Three releases are about 12 months, which is longer than 9. So: v1.39 at the latest.
- **No longer served** 9 months or 3 releases after deprecation. Again 3 releases. If it was deprecated in v1.39, it is gone in v1.42.

If you adopt it on day one, you have at most about two years. If you adopt it in the release that deprecates it, about one. Any manifest that uses a beta API therefore has an expiry date.

## Good practice

- **Use stable API versions in manifests.** Documented: beta is not recommended for production. If you need a beta API, write down the release in which it may disappear.
- **Validate on the server.** Documented: only a server-side dry-run runs all checks. Use it in your delivery pipeline, against a cluster of the same version and with the same policies.
- **Keep strict field validation.** Rule of thumb: in your own clients, request `fieldValidation=Strict`, or at least log `Warning` headers. Test it by sending an object with a misspelled field.
- **Prefer patch or apply over update for partial changes.** Rule of thumb: an update carries fields you did not mean to touch. If you do update, send the `resourceVersion`, and on 409 re-read and *recompute*. Do not resend the same body. Test it with two writers in a loop.
- **Compare generations before you trust status.** This follows from the API conventions.
- **Set `resourceVersionMatch` when you set `resourceVersion` on a list.** Documented.
- **Follow the `continue` token, not the item count.** Documented.
- **Watch, do not poll.** Rule of thumb: use a client library's informer and not your own watch loop, because handling 410, reconnection and bookmarks correctly is hard. Test your client by leaving it disconnected for longer than the history window.
- **Honour `Retry-After` and back off on 429.** Documented.
- **Never run deletecollection with a computed selector that can be empty.** Rule of thumb: fail if the variable is empty. Test by running the same selector as a list first.
- **Do not enable all alpha or beta features with one switch in production.** `AllAlpha`, `AllBeta` and `api/all=true` turn on things that you have not evaluated. The documentation recommends alpha only for short-lived test clusters.
- **Watch for deprecated use continuously.** Alert on `apiserver_requested_deprecated_apis`, so that an upgrade does not bring a surprise.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `no matches for kind "X" in version "Y"` | The version was removed, is not enabled, or its CustomResourceDefinition is not installed | Check what the cluster serves with discovery. Update `apiVersion`, or install the definition first. |
| 409, `the object has been modified; please apply your changes to the latest version and try again` | Your `resourceVersion` is stale | Re-read, reapply the change, retry. If it happens constantly, patch only your own fields. |
| Another writer's change disappears without an error | An update without `resourceVersion`, or a merge patch that replaced a whole list | Send `resourceVersion`. Use strategic merge or server-side apply for lists. |
| 422, `metadata.resourceVersion` ... `must be specified for an update` | An update without a version on a type that requires it, such as a custom resource | Read first and send the version, or patch. |
| 409 `AlreadyExists` on create | The name is in use, perhaps by an object that is still being deleted | Check `metadata.deletionTimestamp` on the existing object. |
| A field you set is missing when you read it back | Unknown field dropped (`Ignore` or `Warn`), or its feature gate is off | Use strict validation. Check the field's stage and gate. |
| Watch or continue fails with 410 | The history was compacted | List again, then watch from the new version. |
| 415 on a patch | Strategic merge patch sent to a custom resource | Use merge patch or server-side apply. |
| 400 for a field selector | The field is not selectable for that type | Use a supported field or a label, or filter in the client. |
| 400 `BadRequest` that mentions `strict decoding error: unknown field` | Misspelled or misplaced field, or a field from a newer version | Check it against the schema of *this* cluster. |
| A script reports success, but the old version still runs | It read conditions from an earlier generation | Compare `observedGeneration` with `generation`. |
| 413, `Request entity too large` | The request body is over the API server's limit (3 MiB in the v1.38.0 source) | Split the data, or store it outside the API. |
| A component does not start after an upgrade, `unrecognized feature gate` | A flag still names a removed gate | Remove it from the configuration. |

## Debugging

Work from the outside in:

1. **Does the type exist here?** List the served resources and versions (`kubectl api-resources`, `kubectl api-versions`, or the raw discovery paths).
2. **Which fields does it have here?** `kubectl explain deployment.spec.strategy` reads the cluster's own schema.
3. **What was really sent?** `kubectl -v=8` prints the requests and responses. Read the verb, path, query string and code. Take care with the output: bodies can contain secret data.
4. **What did the server object to?** Read `reason`, `message` and `details.causes` in the `Status`.
5. **What is really stored?** Read the object as YAML, with `--show-managed-fields` to see which client set a field.
6. **Is the status current?** Compare `metadata.generation` with `status.observedGeneration`.
7. **Is it being deleted?** Look for `deletionTimestamp`, and then `finalizers`.

A 404 needs care, because it has two meanings. `deployments.apps "web" not found` means that the endpoint exists and the object does not. `the server could not find the requested resource` usually means that the *endpoint* does not exist: a wrong group, version or path.

For access problems, see [[03 - Authorization and RBAC]]. For the client's own options, see [[05 - kubectl and kubeconfig]].

### Where the docs and the code differ

The main text follows the documentation. These differences were found while checking it against the v1.38.0 source.

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| `PUT` without `resourceVersion` | It is the client's responsibility to specify it, and Kubernetes always detects the conflict (API Concepts) | Types whose strategy returns true from `AllowUnconditionalUpdate` overwrite the current object: Deployment, Service, ConfigMap, Secret, Node and many more (`pkg/registry/*/*/strategy.go`, `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`) | You can lose updates without an error. Always send it. |
| `?dryRun` without a value | Accepted, and means "allow side effects" (API Concepts) | Only `All` is an allowed value. An empty value fails validation (`staging/src/k8s.io/apimachinery/pkg/apis/meta/v1/validation/validation.go`) | Write `dryRun=All`, or leave the parameter out. |
| First character of an RFC 1123 label | Must be a letter, and the page says the implementation requires it (Object Names and IDs) | The pattern allows a digit first: `[a-z0-9]([-a-z0-9]*[a-z0-9])?` (`staging/src/k8s.io/apimachinery/pkg/util/validation/validation.go`) | Starting with a letter is always safe. Do not rely on a leading digit being rejected. |
| Code for a successful create | The examples show `200 OK` (API Concepts) | `POST` returns `201 Created` (`staging/src/k8s.io/apiserver/pkg/endpoints/handlers/create.go`). The API conventions agree. | Accept any 2xx code. |
| Sharded list and watch | "To use this feature, enable the gate" (API Concepts) | The gate is beta and on by default (`versioned_feature_list.yaml`). The feature gates page agrees. | Nothing to enable. Clients still have to ask for a shard. |
| Fields for field selectors | A table of supported fields (Field Selectors) | ResourceSlice, ClusterTrustBundle and PodCertificateRequest also have some, such as `spec.nodeName` and `spec.driver` for ResourceSlice (`pkg/apis/resource/v1/conversion.go`, `pkg/apis/certificates/v1/conversion.go`) | The table is not complete. |
| Gates of older stable features | Many are listed with no end release, for example `ConsistentListFromCache` and `SidecarContainers` (Feature Gates) | These gates no longer exist in the source | Setting them stops the component with `unrecognized feature gate`. Remove them before upgrading. |
| Turning off a stable feature | A stable feature is always enabled and cannot be disabled (Feature Gates) | Most stable gates are locked, but 9 are not, for example `StorageVersionMigrator` (`versioned_feature_list.yaml`) | Do not rely on switching a stable feature off. The gate will be removed. |

The official pages also differ from each other on when beta APIs stopped being on by default. The API Overview speaks of APIs introduced before v1.22, while the feature gates page and KEP-3136 say v1.24. In v1.38 it makes no difference, because no beta version is on by default.

## Checklist

- [ ] Manifests use stable API versions, and each exception has an owner and an expected end date.
- [ ] The pipeline runs a server-side dry-run with strict field validation.
- [ ] Our clients send `resourceVersion` on update, and recompute the change after a 409.
- [ ] Partial changes use patch or server-side apply.
- [ ] Custom resources are not patched with strategic merge patch.
- [ ] Scripts that wait for a rollout check `observedGeneration` before conditions.
- [ ] Watch clients handle 410 by listing again.
- [ ] Large lists use `limit` and follow `continue`.
- [ ] Access rules treat `list` on Secrets as read access, and grant subresources separately.
- [ ] Deprecated API use is monitored.
- [ ] Every non-default feature gate and `--runtime-config` entry is written down, with a reason, and checked before each upgrade.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Follow one object through the URL space.** Goal: read a Deployment, its collection, its `scale` subresource and its group's discovery document using raw paths only. Observe the `kind` and `apiVersion` in each response, and which one is not in the `apps` group.
2. **Cause a conflict, then lose an update.** Goal: save a Deployment to two files, change a different field in each, and replace the live object with one after the other. Observe the error. Then repeat with `resourceVersion` removed from both files, and observe which change survives.
3. **Watch the counters.** Goal: change a Deployment's image, a label and an annotation, one at a time, while watching `generation`, `observedGeneration` and `resourceVersion`. Observe which of your changes raises which counter.
4. **Compare one mistake at three validation levels.** Goal: submit an object with a misspelled field using each validation level. Observe what you are told each time, and what is stored.

## Sources

**Kubernetes documentation** (kubernetes.io, source at main, 2026-12-27)
- Kubernetes API Concepts, `/docs/reference/using-api/api-concepts/`
- API Overview, `/docs/reference/using-api/`
- The Kubernetes API, `/docs/concepts/overview/kubernetes-api/`
- Objects In Kubernetes, `/docs/concepts/overview/working-with-objects/`
- Object Names and IDs, `/docs/concepts/overview/working-with-objects/names/`
- Labels and Selectors, `/docs/concepts/overview/working-with-objects/labels/`
- Field Selectors, `/docs/concepts/overview/working-with-objects/field-selectors/`
- Storage Versions, `/docs/concepts/overview/working-with-objects/storage-version/`
- Pods (pod generation), `/docs/concepts/workloads/pods/`
- Kubernetes Deprecation Policy, `/docs/reference/deprecation-policy/`
- Deprecated API Migration Guide, `/docs/reference/using-api/deprecation-guide/`
- Feature Gates, `/docs/reference/command-line-tools-reference/feature-gates/`
- Update API Objects in Place Using kubectl patch, `/docs/tasks/manage-kubernetes-objects/update-api-object-kubectl-patch/`
- Blog: Kubernetes v1.37: Storage Version Migration Enabled by Default, 2026-08-31

**Project conventions**
- The GitHub repository `kubernetes/community` at commit fe52063599dd, `contributors/devel/sig-architecture/api-conventions.md` and `api_changes.md`, read 2026-12-28

**Kubernetes Enhancement Proposals**
- KEP-3136, Beta APIs Are Off by Default
- KEP-5504, Comparable Resource Version
- KEP-5067, Pod Generation
- KEP-3157, Allow informers for getting a stream of data instead of chunking
- KEP-5866, Server-side Sharded List and Watch
- KEP-4222, CBOR Serializer
- KEP-2885, Server Side Unknown Field Validation
- KEP-3352, Aggregated Discovery

**Source code**: the GitHub repository `kubernetes/kubernetes` at tag v1.38.0
- `staging/src/k8s.io/apimachinery/pkg/apis/meta/v1/types.go` (ObjectMeta, ListOptions, Condition, Status)
- `staging/src/k8s.io/apimachinery/pkg/api/errors/errors.go`, `pkg/util/validation/validation.go`, `pkg/util/resourceversion/resourceversion.go` and `pkg/labels/selector.go` in the same module
- `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`, `pkg/storage/names/generate.go`, `pkg/endpoints/request/requestinfo.go`, `pkg/endpoints/handlers/` and `pkg/endpoints/deprecation/deprecation.go` in the same module
- `staging/src/k8s.io/component-base/featuregate/feature_gate.go` and `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`
- `pkg/controlplane/instance.go`, `pkg/kubeapiserver/default_storage_factory_builder.go`, `pkg/registry/*/*/strategy.go`
- `pkg/apis/apps/v1/defaults.go`, `pkg/apis/core/v1/defaults.go`, `pkg/apis/core/v1/conversion.go`, `pkg/apis/autoscaling/annotations.go`
- `api/openapi-spec/swagger.json`

## Self-check questions

1. A manifest says `kind: Deployment` and a Role says `deployments`. Why are they different, and how does a client get from one to the other?
2. An object was created as `v1beta1`. Can you read it as `v1`? What happens if you create an object with the same name as `v1`?
3. You enable the feature gate for a beta feature, but `kubectl` reports `no matches for kind`. What did you miss?
4. Two scripts update the same ConfigMap with `PUT` and never see an error, but changes vanish. What is the likely reason?
5. A Deployment shows `Available=True`, `generation: 8` and `observedGeneration: 7`. Is the new version available?
6. Why does `tier!=web` return pods that have no `tier` label, and how do you exclude them?
7. A server-side dry-run succeeds, but the real pods never start. How is that possible?
8. A watch returns 410. What does it mean, and what must the client do?

> [!success]- Answers
> 1. A manifest names the schema (kind), and a rule names the endpoint (resource). The client looks up the group, version and kind in discovery, which gives the resource name and scope.
> 2. Yes, as long as both versions are served: they are two representations of the same stored object. The create fails with 409 `AlreadyExists`, because the version is not part of the identity.
> 3. The API version. Beta APIs are off by default, so it must also be enabled with `--runtime-config` on the API server.
> 4. They leave out `resourceVersion`. ConfigMap accepts such an update in v1.38.0 and overwrites the stored object, so no conflict is reported.
> 5. You cannot tell. The status describes generation 7. Wait until `observedGeneration` is 8, then look again.
> 6. "Not equal" is also true when the label is missing. Add a requirement that the label exists: `tier,tier!=web`.
> 7. A dry-run covers the API request only: admission, defaulting and validation. Scheduling, image pulls and starting containers happen later, in other components.
> 8. The requested version is older than the history the server keeps. The client must discard its cache, list again, and watch from the `resourceVersion` of that list.

**Next:** [[05 - kubectl and kubeconfig]]
