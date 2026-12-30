#kubernetes #fundamentals

# Namespaces, Labels, Annotations and Selectors

> [!abstract] What you will learn
> - What a namespace separates (names, permissions, quotas) and what it does not (nodes, the network, cluster-scoped objects)
> - Which namespaces every cluster has, and what happens step by step when you delete one
> - The rules for names, and why most of them come from DNS
> - How labels and selectors connect objects that know nothing about each other, and how a careless label breaks that connection
> - The two selector styles, their exact meaning when a label is missing, and what an empty selector does in each API
> - When to use an annotation, and what its size limit means in practice
> - What owner references add that labels cannot
> - Why most references stop at the namespace boundary, and which ones may cross it

## Summary

A cluster can hold thousands of objects. This file is about the metadata that keeps them organised. There are five tools, and each answers a different question.

| Tool | Question it answers | Example |
|---|---|---|
| Name | Which object exactly? | `web` |
| Namespace | In which section of the cluster? | `shop` |
| Label | Which group does it belong to? | `app: web` |
| Annotation | What else should people or tools know about it? | `example.com/runbook: https://...` |
| Owner reference | Which object is responsible for it? | This Pod belongs to that ReplicaSet |

Two ideas matter more than the rest.

**A namespace is a scope, not a wall.** It gives names a place to be unique, and gives permissions, quotas and policies something to attach to. By itself it does not block network traffic, reserve a node or hide anything. Each of those needs another object.

**Labels are the wiring of Kubernetes.** A Service does not contain a list of Pods. It contains a query, and whatever matches the query receives traffic. This makes the system flexible, because parts can be replaced without telling the other parts. It also means that a label is not just a comment: changing one can take a Pod out of service, or put the wrong Pod into it.

This file describes Kubernetes v1.38.0. It uses the running example from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]: a Deployment and a Service named `web` in the namespace `shop`.

## Namespaces

### What a namespace scopes

A Kubernetes namespace is a named section of one cluster. It is unrelated to a Linux namespace, the kernel feature that isolates processes ([[02 - Containers from First Principles]]).

The documentation gives two purposes: a scope for names, and a way to attach authorization and policy to a part of the cluster. In practice, these things work per namespace:

| Scoped by namespace | How | Details |
|---|---|---|
| Names | `web` can exist once per namespace for each resource type | This file |
| Permissions | A RoleBinding grants rights in its own namespace only | [[03 - Authorization and RBAC]] |
| Total consumption | ResourceQuota | [[08 - Resource Requests, Limits and Quality of Service]] |
| Size and defaults of single objects | LimitRange | [[08 - Resource Requests, Limits and Quality of Service]] |
| Pod hardening rules | Pod Security Admission, set by labels on the namespace | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| Traffic rules | A NetworkPolicy selects Pods in its own namespace | [[10 - Network Policies]] |
| Short DNS names | `web` resolves to the Service `web` in the caller's namespace | [[07 - Cluster DNS and Service Discovery]] |
| Lifetime | Deleting the namespace deletes everything in it | Below |

Namespaces cannot be nested, and an object is in one namespace at most. The `metadata.namespace` field cannot be changed, so you cannot move an object. You create a copy in the other namespace and delete the original.

### What a namespace does not scope

| Not separated | Consequence |
|---|---|
| Network traffic | Without a NetworkPolicy, a Pod in `dev` can connect to a Pod in `shop`. |
| Nodes | Pods from all namespaces share nodes, their kernel and their disks, unless you place them apart ([[03 - Placement - Affinity, Taints and Topology Spread]]). |
| CPU and memory | Without a ResourceQuota, one namespace can request everything that is free. |
| Cluster-scoped objects | Nodes, PersistentVolumes, StorageClasses, ClusterRoles, PriorityClasses, CustomResourceDefinitions, webhook configurations and the Namespace objects themselves belong to no namespace. |
| The control plane | All namespaces share the same API server and etcd. |

> [!warning] A namespace alone is not a security boundary
> Separation needs permissions, network policies, Pod Security and quotas on top. [[11 - Multi-Tenancy]] shows how far that takes you. Inside a namespace the separation is weaker still: the RBAC good practices page says that the right to create workloads in a namespace implicitly gives access to its Secrets and ConfigMaps, because a Pod can mount them.

To see which types are which, ask the cluster:

```bash
kubectl api-resources --namespaced=true
kubectl api-resources --namespaced=false
```

A useful pair to remember: a PersistentVolumeClaim is namespaced, because an application asks for storage. The PersistentVolume behind it is cluster-scoped, because storage belongs to the cluster.

### The namespaces every cluster has

| Namespace | Purpose |
|---|---|
| `default` | Used when you name no other. It exists so that a new cluster is usable at once. |
| `kube-system` | Objects created by the Kubernetes system, such as cluster DNS. |
| `kube-public` | Meant for information that everyone may read, even without logging in. The documentation calls the public aspect a convention. |
| `kube-node-lease` | One Lease object per node, which the kubelet renews as a heartbeat ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). |

The API server creates these four, and checks once a minute whether one is missing (read from the source). The admission plugin `NamespaceLifecycle` refuses to delete `default`, `kube-system` and `kube-public`. Names that begin with `kube-` are reserved for Kubernetes, so do not create your own.

**Documented:** for a production cluster, consider not using `default`. My reasons to agree: it is where objects land when someone forgets the `-n` flag, so an empty `default` makes such mistakes visible. And you cannot clean it up by deleting it.

### Creating one

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: shop
  labels:
    example.com/team: storefront
    pod-security.kubernetes.io/enforce: baseline
  annotations:
    example.com/contact: storefront@example.com
```

Three things happen around this create:

1. The API server sets the label `kubernetes.io/metadata.name: shop`. It is on every namespace, always equals the name, and has been stable since v1.22. Selectors can only match labels, so this label is what lets a policy select a namespace by name.
2. The API server adds `kubernetes` to `spec.finalizers`. This is the marker that later holds the deletion open until the content is gone.
3. Controllers fill the namespace. It gets a ServiceAccount named `default`, and a ConfigMap named `kube-root-ca.crt` with the certificate authority that Pods use to verify the API server.

An object cannot be created in a namespace that does not exist: the API server answers `namespaces "shop" not found`. In a set of manifests, the Namespace must come first.

> [!warning] Labels on a namespace can be security settings
> Pod Security levels are chosen by labels, and network policies and webhooks can select namespaces by label. The RBAC good practices page warns that anyone who may patch a Namespace object can loosen its Pod Security level, or gain network access that was not intended. Treat the right to edit namespaces as an administrator's right. When a policy must identify a namespace, match `kubernetes.io/metadata.name`, which cannot be changed to another value.

### Names in DNS

A Service gets a DNS name of the form `<service>.<namespace>.svc.<cluster domain>`. A Pod in `shop` can use `web`. A Pod elsewhere needs `web.shop`, or the full `web.shop.svc.cluster.local` when the domain is the common `cluster.local`. The same manifest can therefore run in `staging` and `production`, and each copy finds its own neighbours.

> [!warning] Do not name a namespace after a public top-level domain
> Suppose that someone creates a namespace `com` with a Service `example`. A Pod that looks up `example.com` without a trailing dot can then get the Service, not the public site. The documentation advises limiting who can create namespaces, and optionally blocking such names at admission.

## Deleting a namespace

### The steps

`kubectl delete namespace shop` deletes everything in the namespace. The command waits for the end by default, but the work is done by the namespace controller in `kube-controller-manager`.

```mermaid
sequenceDiagram
  participant U as kubectl
  participant A as API server
  participant N as Namespace controller
  U->>A: "DELETE namespace shop"
  A->>A: "set deletionTimestamp, phase Terminating"
  Note over A: "creates in shop are now refused"
  N->>A: "list all namespaced resource types (discovery)"
  N->>A: "delete all Pods"
  N->>A: "are any Pods left?"
  Note over N: "if yes: wait and try again"
  N->>A: "delete every other type"
  N->>A: "is anything left?"
  Note over N: "if yes: wait and try again"
  N->>A: "remove 'kubernetes' from spec.finalizers"
  A->>A: "Namespace object is gone"
```

1. The API server sets `metadata.deletionTimestamp` and `status.phase: Terminating`. The Namespace object stays, because `spec.finalizers` is not empty.
2. From now on, the admission plugin `NamespaceLifecycle` rejects new objects. This stops controllers from refilling the namespace while it is being emptied. Updates and deletes still work.
3. The controller waits 5 seconds. This gives every API server in a highly available control plane time to notice the deletion.
4. The controller asks the API server for all namespaced types, including custom resources and aggregated APIs.
5. It deletes all Pods and waits until none is left.
6. It deletes all other types, in no defined order.
7. When nothing is left, it removes the `kubernetes` finalizer, and the Namespace object disappears.

**Why Pods go first.** Before this rule, the order was partly random. A NetworkPolicy could be deleted while the Pods that it protected were still running (KEP-5080). The ordering is stable and always on since v1.34.

There is no undo. Once `deletionTimestamp` is set, it cannot be removed.

### Two kinds of finalizer

A **finalizer** is a key on an object that means "do not remove this yet, someone still has work to do". Two of them matter here, in different places:

- **`spec.finalizers` on the Namespace** holds `kubernetes`. Only namespaces have this field. A normal update cannot change it. It is written through a separate subresource, `finalize`.
- **`metadata.finalizers` on the objects inside.** If a custom resource has the finalizer `example.com/cleanup`, a controller must do its clean-up and remove the key. If that controller is gone, the object stays for ever, and so does the namespace.

The second case is the usual reason for a namespace that hangs. A common way to cause it is to uninstall an operator and its namespace together: the operator dies first, and nobody is left to finish the clean-up of its objects.

> [!danger] Do not empty the namespace's own finalizer list to "fix" a stuck namespace
> Writing an empty list to the `finalize` subresource makes the Namespace object disappear. It does not delete what was left inside. The remaining objects stay in etcd (derived from `pkg/registry/core/namespace/storage/storage.go`, which removes the Namespace as soon as its finalizer list is empty and does not look at its content), and external things they stand for, such as disks or load balancers, may never be cleaned up. Find the object that blocks, and fix that one. The documentation advises against removing finalizers by hand unless you know their purpose and have done the work in another way.

[[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]] covers finalizers in full, and the Debugging section below shows how to find the blocking object.

## Names

### Uniqueness

An object is identified by four things: API group, resource type, namespace (if it has one) and name. So a Deployment `web` and a Service `web` can live side by side in `shop`. The API version is not part of the identity. A name can be used again after the object is deleted, but the UID (unique identifier) is always new. [[04 - The Kubernetes API - Objects, Groups and Versions]] explains why controllers care about that difference.

Names cannot be changed. To rename means to create a new object and delete the old one.

### Which characters are allowed

Many names end up in host names, so most rules come from DNS (the Domain Name System).

| Format | Maximum length | Characters | Used for, among others |
|---|---|---|---|
| DNS subdomain | 253 | Lowercase letters, digits, `-`, `.` | Pods, Deployments, ConfigMaps, Secrets, Nodes, most types |
| RFC 1123 label | 63 | Lowercase letters, digits, `-` | Namespaces, Services, StatefulSets |
| Path segment | Not set by the format | Not `.` or `..`, and no `/` or `%` | Roles, RoleBindings and their cluster versions, which is why `system:node` is legal |

All of the DNS forms must start and end with a letter or digit. The documentation says that labels must start with a letter. The code is less strict, see the differences table. Starting with a letter is always safe. For Services this was once a real rule: leading digits are allowed since `RelaxedServiceNameValidation`, which is stable and on since v1.37.

**Prefer label-style names everywhere.** Documented for workloads: a name with dots or more than 63 characters may be accepted, but can give surprising Pod host names. Leave room for suffixes too, because controllers build longer names from yours:

- A CronJob name may have at most 52 characters, since the controller adds 11 to form the Job name, and a Job name may have at most 63.
- A StatefulSet Pod is named `<name>-<number>`.
- A Deployment's Pods are named `<deployment>-<hash>-<random>`.

### Generated names

With `metadata.generateName: report-` and no `name`, the API server appends five random characters. If the prefix is longer than 58 characters, it is cut first. Since v1.31 the server tries up to 8 times to find a free name before it answers with a conflict (HTTP 409).

This only makes sense with a create. `kubectl apply` needs a fixed name to find the object again.

## Labels

### Purpose

A label is a key and a value attached to an object. The documentation describes labels as identifying attributes that matter to users but mean nothing to the core system by themselves. Labels do not have to be unique. Many objects are expected to share one, and that is the point.

Why not a fixed hierarchy, such as application, then tier, then instance? Because real systems are cut in several directions at once. An on-call engineer wants everything in production. A team wants everything it owns. A release tool wants all canaries. Labels allow every one of these views over the same objects, without deciding which is the main one.

### Syntax

| Part | Rule |
|---|---|
| Key, prefix (optional) | A DNS subdomain of at most 253 characters, followed by `/` |
| Key, name | 1 to 63 characters: letters (either case), digits, `-`, `_`, `.`. Starts and ends with a letter or digit. |
| Value | 0 to 63 characters from the same set. Starts and ends with a letter or digit, unless empty. |

Three consequences surprise people:

- **Values are strings.** In YAML, `version: 1.10` is a number and `enabled: true` is a boolean, and the API server rejects both. Write `"1.10"` and `"true"`.
- **A value cannot hold a URL, an email address, a list or a sentence.** Characters such as `/`, `:`, `@`, `,` and spaces are not allowed. Such data belongs in an annotation.
- **A full image digest does not fit.** `sha256:` plus 64 hexadecimal characters is too long and contains a colon.

A key without a prefix is private to the user. Tools that add labels to your objects must use a prefix, for example `example.com/team`. The prefixes `kubernetes.io/` and `k8s.io/` are reserved for Kubernetes.

### The recommended labels

Kubernetes has no object called "application". The recommended labels fill this gap with a shared convention, so that different tools can group objects in the same way. They are optional, and no core component needs them.

| Key | Meaning | Example |
|---|---|---|
| `app.kubernetes.io/name` | The application | `web` |
| `app.kubernetes.io/instance` | This installation of it | `web-eu` |
| `app.kubernetes.io/version` | The version of the application | `"1.4.2"` |
| `app.kubernetes.io/component` | Its role in the architecture | `frontend` |
| `app.kubernetes.io/part-of` | The larger application it belongs to | `shop` |
| `app.kubernetes.io/managed-by` | The tool that manages it | `Helm` |

`name` and `instance` are separate for a reason. Two installations of the same database in one namespace share a name but not an instance. A selector that uses only the name would mix their Pods.

> [!tip] Label the Pods, not only the Deployment
> A Deployment has labels in two places. `metadata.labels` describes the Deployment object. `spec.template.metadata.labels` is copied to the Pods. Services, policies and disruption budgets select Pods, so only the second set matters to them.

### Changing labels

Labels can be changed at any time, unlike names:

```bash
kubectl label pod web-7d9c-abcde example.com/debug=true
kubectl label pod web-7d9c-abcde app=web-debug --overwrite
kubectl label pod web-7d9c-abcde example.com/debug-
```

The first adds a label, the second replaces a value, and the third (with the trailing `-`) removes one. Without `--overwrite`, kubectl refuses to change an existing value.

Two warnings. A label set by hand on a Pod is lost when the Pod is replaced, since new Pods are copied from the template. And changing the labels in a template changes the template, which starts a rollout ([[04 - ReplicaSets and Deployments]]).

## Selectors

A **selector** is a query over labels. It appears in two situations: a person or program filters a list, or an object stores a query that a controller evaluates again and again.

### The operators

| In a command or URL | In `matchExpressions` | Matches an object when |
|---|---|---|
| `tier=frontend` or `tier==frontend` | `In` with one value | the label exists and has this value |
| `tier!=frontend` | `NotIn` with one value | the value is different, **or the label is missing** |
| `tier in (frontend,backend)` | `In` | the label exists and has one of the values |
| `tier notin (frontend,backend)` | `NotIn` | the value is none of these, **or the label is missing** |
| `tier` | `Exists` | the label exists, with any value |
| `!tier` | `DoesNotExist` | the label is missing |

The first two rows are called *equality-based*, the rest *set-based*. A comma means AND: `app=web,tier!=frontend`. There is no OR between requirements. `in` gives you an OR over the values of one key, and nothing more. If you need more, add a label that expresses the group.

The negative forms match objects that lack the label. To say "has a tier, and it is not frontend", write `tier,tier!=frontend`.

In a shell, quote selectors that contain `!`, parentheses or spaces:

```bash
kubectl get pods -l 'app=web,tier in (frontend,backend)'
kubectl get pods -A -l '!app.kubernetes.io/name'
kubectl get pods -L app,tier
```

The second command finds Pods without the recommended name label. The third does not filter. `-L` adds columns that show the values.

### Two shapes in manifests

Older types take a plain map, which means "all of these must be equal":

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  selector:
    app.kubernetes.io/name: web
    app.kubernetes.io/instance: web-eu
  ports:
    - port: 80
      targetPort: http
```

Newer types take a structure with `matchLabels`, `matchExpressions` or both. All entries of both are combined with AND:

```yaml
selector:
  matchLabels:
    app.kubernetes.io/name: web
  matchExpressions:
    - key: tier
      operator: In
      values: [frontend, backend]
    - key: example.com/quarantine
      operator: DoesNotExist
```

| Plain map only | `matchLabels` and `matchExpressions` |
|---|---|
| Service, ReplicationController, a Pod's `nodeSelector` | Deployment, ReplicaSet, StatefulSet, DaemonSet, Job, PodDisruptionBudget, NetworkPolicy, pod affinity, topology spread constraints, webhook configurations |

Node affinity has its own structure with two more operators, `Gt` and `Lt`. See [[03 - Placement - Affinity, Taints and Topology Spread]].

### Empty is not the same as missing

The documentation says that the meaning of an empty or missing selector depends on the API. The usual convention is that a **missing** selector matches nothing and an **empty** one (`{}`) matches everything. A few important cases:

| Where | Missing | Empty |
|---|---|---|
| List request, `kubectl get` | Everything | Everything |
| Service `spec.selector` | No endpoints are managed for you. You supply EndpointSlices yourself. | The same |
| Deployment, StatefulSet `spec.selector` | Rejected | Rejected |
| PodDisruptionBudget `spec.selector` | No Pods | All Pods in the namespace |
| NetworkPolicy `spec.podSelector` | All Pods in the namespace | All Pods in the namespace |
| NetworkPolicy peer `namespaceSelector` | Only the policy's own namespace, if `podSelector` is set | **All namespaces** |
| Pod affinity term `labelSelector` | No Pods | All Pods in the namespaces concerned |
| Pod affinity term `namespaceSelector` | The Pod's own namespace, if `namespaces` is empty too | **All namespaces** |

> [!warning] One pair of braces can open a policy
> In a NetworkPolicy, `namespaceSelector: {}` means every namespace in the cluster, including ones that do not exist yet. Read every `{}` in a policy as the word "all".

### Selectors that cannot be changed

`spec.selector` of a Deployment, ReplicaSet, StatefulSet, DaemonSet and Job is immutable. The API server answers `field is immutable`. If it could be changed, the controller would lose sight of the Pods it had created, and leave them running without an owner.

The selector must also match the labels in the template, or the object is rejected. Otherwise the controller would create Pods for ever without finding any.

So choose workload selectors with care: a small number of labels that will never change. The documentation says the same, "plan your selectors up front". Never include the version. A Service selector, in contrast, can be changed at any time. That makes simple blue-green switching possible.

### Overlapping selectors

Kubernetes does not check whether two selectors overlap. What happens next depends on the type:

- **Controllers that create Pods** use the owner reference as well as the selector. A ReplicaSet takes a matching Pod only if no other controller owns it. A bare Pod with matching labels has no owner, so it is adopted, and may be deleted as surplus.
- **Services, disruption budgets and policies** look only at labels. They count every matching Pod, whoever owns it. The second worked example shows how that goes wrong.

A Deployment protects its own ReplicaSets from each other by adding the label `pod-template-hash` to their selectors. A Job gets a generated selector based on its UID, for the same reason.

### Selecting by field

A **field selector** filters by a field of the object, not by a label:

```bash
kubectl get pods -A --field-selector spec.nodeName=node-3
kubectl get pods -A --field-selector status.phase!=Running,spec.restartPolicy=Always
kubectl get events -n shop --field-selector involvedObject.name=web,type=Warning
```

Field selectors know only `=`, `==` and `!=`, and only a few fields work. `metadata.name` works for every type. Others depend on the type:

| Kind | Fields (selection) |
|---|---|
| Pod | `spec.nodeName`, `spec.serviceAccountName`, `spec.schedulerName`, `spec.restartPolicy`, `spec.hostNetwork`, `status.phase`, `status.podIP`, `status.nominatedNodeName` |
| Event | `involvedObject.kind`, `involvedObject.name`, `involvedObject.uid`, `reason`, `type` |
| Service | `spec.clusterIP`, `spec.type` |
| Secret | `type` |
| Namespace | `status.phase` |
| Node | `spec.unschedulable` |
| Job | `status.successful` |

The full table is on the Field Selectors page. Any other field gives an error and not an empty list, for example `field label not supported: spec.priority` for a Pod. Custom resources can offer more through `selectableFields` in their definition ([[01 - Custom Resources and CRDs]]).

`status.phase=Running` does not mean "healthy", and `status.phase!=Running` includes Pods that completed successfully. For anything finer, get the objects as JSON and filter on your side ([[05 - kubectl and kubeconfig]]).

## Annotations

An annotation is also a key and a value, but Kubernetes cannot select by it. Keys follow the same rules as label keys. Values may contain any text: spaces, URLs, JSON, several lines. Binary data should be base64-encoded.

| | Label | Annotation |
|---|---|---|
| Purpose | Identify and group | Describe, or configure a tool |
| Can be used in a selector | Yes | No |
| Value | 63 characters, restricted | Any string |
| Size limit | Per key and value | 256 KiB for all annotations of an object together, keys included |

**The test:** will anything ever need to find objects by this value? If yes, use a label. If not, use an annotation.

Why two mechanisms? Selection has to be fast and is done all the time, so labels are small and simple. Descriptions can be long and have no fixed form. Mixing them would make one slow or the other useless (my explanation; the documentation states only that labels allow efficient queries).

Annotations have two typical uses.

**Information for people and tools:** a contact, a link to a runbook, the Git commit, a build number.

**Instructions to a controller:** many ingress controllers and cloud integrations read settings from annotations. This is handy, but such settings are not part of an API schema. A misspelled key is accepted without any error and simply does nothing. Check the controller's documentation for exact keys.

> [!warning] Annotations are not secret and not small
> Everyone who can read the object can read its annotations. They also travel with every read and every watch event. Plain `kubectl apply` stores a full copy of your manifest in `kubectl.kubernetes.io/last-applied-configuration`, which counts towards the 256 KiB. A big ConfigMap or CustomResourceDefinition can therefore fail with `metadata.annotations: Too long: may not be more than 262144 bytes`. Server-side apply does not need that annotation ([[06 - Declarative Management and Server-Side Apply]]).

As with labels, an annotation in the Pod template is part of the template. Changing it starts a rollout. `kubectl rollout restart` uses exactly this effect.

## Owner references in outline

Labels say what an object *is like*. An owner reference says who is *responsible* for it. It is an entry in `metadata.ownerReferences` with the owner's `apiVersion`, `kind`, `name` and `uid`.

| | Label and selector | Owner reference |
|---|---|---|
| Question | Which objects match? | Whose object is this? |
| Relation | Many to many, can change at any time | Points to particular objects by UID |
| Used for | Finding, routing, counting | Clean-up when the owner is deleted, and preventing two controllers from managing one object |

A Service and its EndpointSlices show both at work. A label tells which slices belong to the Service. An owner reference makes sure that they are deleted together with it.

At most one owner can be marked `controller: true`. An owner must be in the same namespace as its dependent, or be cluster-scoped. The reference has no namespace field, so it cannot even express anything else.

> [!warning] A wrong owner reference can delete your object
> If you set an owner that does not exist in the dependent's namespace, the garbage collector treats the owner as absent. The documentation says that the dependent is then subject to deletion. The sign is a warning event with the reason `OwnerRefInvalidNamespace`.

Details are in [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]].

## Quotas and limits per namespace, in outline

Two objects turn a namespace into a budget. Both work only at admission, when an object is created or changed. Objects that already exist are not affected.

| | ResourceQuota | LimitRange |
|---|---|---|
| Limits | The **sum** over the namespace | Each **single** Pod, container or claim |
| Can limit | CPU and memory requests and limits, storage, number of objects | Minimum, maximum, ratio of limit to request |
| Can set defaults | No | Yes, for containers |
| On violation | HTTP 403, `exceeded quota: ...` | HTTP 403 with the reason |

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: budget
  namespace: shop
spec:
  hard:
    requests.cpu: "2"
    requests.memory: 4Gi
    pods: "20"
    count/secrets: "50"
---
apiVersion: v1
kind: LimitRange
metadata:
  name: defaults
  namespace: shop
spec:
  limits:
    - type: Container
      defaultRequest:
        cpu: 100m
        memory: 128Mi
```

They belong together. Once a quota covers `requests.cpu`, a Pod without a CPU request is rejected. The LimitRange fills in a default first, so such Pods pass.

A Deployment is still accepted when its Pods exceed the quota. The Pods are rejected later, and the message is on the ReplicaSet. A quota also has to leave room for rollouts: 3 replicas with a surge of 1 need space for 4 Pods. [[08 - Resource Requests, Limits and Quality of Service]] has the full story.

## References across namespaces

### The rule and its reason

Most fields that point to another object take only a name. The object is looked up in the namespace of the object that holds the reference:

| Reference | Can it cross? |
|---|---|
| Pod to ConfigMap, Secret, PersistentVolumeClaim, ServiceAccount | No |
| Ingress to a backend Service or to a TLS Secret | No |
| HorizontalPodAutoscaler to its target | No |
| RoleBinding to a Role | No |
| Owner reference | No, except to a cluster-scoped owner |

This is a security decision. Suppose a Pod in `dev` could name a Secret in `shop`. The user who creates the Pod may have no rights in `shop`, but the kubelet, which fetches the Secret, acts with its own rights. The user would borrow the power of a component. Security engineers call this a *confused deputy*. If references stay in one namespace, then "may create Pods in `dev`" can never mean "may read Secrets in `shop`". (This explanation is mine. It fits the statement in KEP-3766 that cross-namespace references may weaken namespace boundaries.)

### What may cross

References cross where the other side has a say, or where only an administrator can write them:

| Reference | Why it is acceptable |
|---|---|
| RoleBinding `subjects`: a ServiceAccount from another namespace | The binding lives in the namespace that gives access. Its owner decides. |
| NetworkPolicy peers with a `namespaceSelector` | The policy protects its own namespace and says who may come in. |
| Pod affinity with `namespaces` or `namespaceSelector` | It only compares labels for placement. |
| Webhook configurations naming a Service and its namespace | These are cluster-scoped and written by administrators. |
| PersistentVolume `claimRef` | Cluster-scoped as well. |
| Gateway API routes and backends | Both sides must agree, see below. |
| Plain network traffic to `web.shop` | It is not an API reference at all. |

The first case in YAML. A pipeline in `build` may deploy to `shop`:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: pipeline-edit
  namespace: shop
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: edit
subjects:
  - kind: ServiceAccount
    name: pipeline
    namespace: build
```

`metadata.namespace` is where the rights apply. `subjects[].namespace` is where the identity lives.

### ReferenceGrant: a handshake

The Gateway API introduced a general answer, the **ReferenceGrant**. It is created in the *target* namespace and says which kinds from which namespaces may refer to which objects here. The reference is one half of the handshake, and the grant is the other. KEP-3766 proposed moving it into Kubernetes itself. The KEP is still marked provisional, so the type comes from the Gateway API project ([[09 - The Gateway API]]).

One core field uses it: `dataSourceRef.namespace` in a PersistentVolumeClaim, which can fill a new volume from a snapshot in another namespace. It needs the feature gate `CrossNamespaceVolumeDataSource`, which has been alpha since v1.26 and is off by default in v1.38.

### If you need the same data in two namespaces

Create a copy in each, and let a tool own the copies: your GitOps repository, or an operator that syncs secrets ([[08 - Secrets Management and Encryption at Rest]]). If two workloads share many Secrets and ConfigMaps, they may simply belong in the same namespace.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and the v1.38.0 source code. Nothing was run on a cluster. Names, times and labels are invented.

### Example 1: what does each selector match?

Five Pods in one namespace:

| Pod | `app` | `tier` | `env` |
|---|---|---|---|
| web-1 | web | frontend | prod |
| web-2 | web | frontend | staging |
| cart-1 | cart | backend | prod |
| db-0 | db | (none) | prod |
| debug | (none) | (none) | (none) |

| Selector | Matches | Remark |
|---|---|---|
| `app=web` | web-1, web-2 | |
| `env=prod,tier=frontend` | web-1 | AND |
| `env=prod,env=staging` | nothing | One label cannot have two values. This is not an OR. |
| `env in (prod,staging)` | web-1, web-2, cart-1, db-0 | This is the OR |
| `tier!=frontend` | cart-1, db-0, **debug** | Missing counts as different |
| `tier,tier!=frontend` | cart-1 | The label must exist |
| `tier notin (frontend,backend)` | db-0, debug | |
| `!tier` | db-0, debug | |
| empty | all five | |

Now imagine a clean-up script that runs `kubectl delete pods -l 'env!=prod'` to clear test Pods. It deletes web-2 and also `debug`, which nobody labelled. Use a positive selector for anything destructive: `env in (staging,dev)`.

### Example 2: a Service that finds too much

`web` runs with 3 replicas and the label `app: web`. The Service selects `app: web`. A colleague adds a Deployment `web-admin` with 1 replica. It uses the same image and port, and Pod labels that were copied and extended: `app: web`, `role: admin`.

1. The Deployments do not disturb each other. Every Pod already has an owner, so no ReplicaSet adopts a foreign Pod.
2. The EndpointSlice controller evaluates `app=web` and finds 3 + 1 = 4 Pods. All four are ready, so all four become endpoints.
3. If connections are spread evenly, about 1 in 4 reaches the admin application. Users see errors in roughly 25% of requests, and every Pod looks healthy.
4. A PodDisruptionBudget with `app: web` and `minAvailable: 3` also counts four Pods. With all four ready, it allows one eviction. If that hits a `web` Pod, only 2 real replicas are left, although the budget is met.

The fix is a selector that names exactly one thing. Give the Pods of both Deployments different values for `app.kubernetes.io/instance` or `app.kubernetes.io/component`, and use that label in the Service and the budget. The Deployment selector of `web` cannot be edited, but it does not have to be.

### Example 3: taking a Pod out of traffic to study it

One of the three `web` Pods misbehaves. You want to examine it without serving users from it, and without losing capacity. You run `kubectl label pod web-7d9c-abcde app=web-debug --overwrite`.

| Who | What it sees | What it does |
|---|---|---|
| EndpointSlice controller | The Pod no longer matches the Service | Removes its address |
| ReplicaSet controller | Its own Pod no longer matches the selector | Removes its owner reference from the Pod |
| ReplicaSet controller | 2 matching Pods, 3 wanted | Creates a new Pod |
| kubelet | A changed label | Leaves the containers running |

You now have 3 serving Pods and 1 isolated one. The documentation describes this technique for debugging and data recovery. Two cautions. The isolated Pod has no owner, so nobody will clean it up, and you must delete it yourself. Any NetworkPolicy that selected it by `app: web` no longer applies either, which can cut its connections or open it up.

### Example 4: the timeline of a namespace deletion

`shop` holds 3 Pods with the default grace period of 30 seconds, one PersistentVolumeClaim, and some ConfigMaps and Services. The Pods need the full 30 seconds to stop. The controller's waiting time after an incomplete round is *estimate / 2 + 1* seconds. The estimate is the longest grace period while that time has not yet passed since the deletion, and 15 seconds if only objects with finalizers remain.

| Time | Event |
|---|---|
| 0 s | `deletionTimestamp` set, phase `Terminating`. Creates are refused. |
| about 5 s | Round 1. The Pods are told to stop. 3 are left, the estimate is 30, so the next try is due after 30 / 2 + 1 = 16 s. The controller writes conditions to the namespace. This change wakes it up earlier, 5 s later. |
| about 10 s | Round 2. 3 Pods are left. Nothing else is deleted yet. Next try after 16 s. |
| about 26 s | Round 3. Still 3 Pods. Next try after 16 s. |
| about 35 s | The kubelets confirm that the last containers have stopped. The Pods are removed (5 + 30). |
| about 42 s | Round 4. No Pods. All other types are deleted. The claim may stay for a moment because of its protection finalizer. If so, one more round follows, at most 15 / 2 + 1 = 8 s later (whole-number division). |
| about 42 to 50 s | Nothing is left. The finalizer is removed, and the namespace is gone. |

Times for deleting and listing are ignored. The lesson: with healthy Pods, a minute is normal. After several minutes, look at the conditions.

### Example 5: counting characters

**A generated name.** `generateName: quarterly-report-export-for-the-emea-region-and-subsidiaries-` has 61 characters. The server keeps the first 58, `quarterly-report-export-for-the-emea-region-and-subsidiari`, and adds 5 random ones: 58 + 5 = 63. The separator at the end is lost, so the suffix sticks to the word. Keep prefixes short.

**An annotation budget.** The limit is 256 x 1024 = 262,144 bytes. A ConfigMap with 300 KiB of data is legal, because a ConfigMap may hold up to 1 MiB. Plain `kubectl apply` tries to store a copy of the manifest, at least 300 x 1024 = 307,200 bytes, in an annotation. 307,200 is more than 262,144, so the API server rejects the request, although the ConfigMap itself is fine.

## Good practice

**Namespaces**

- **Documented:** do not create namespaces for small differences, such as versions of the same software. Use labels.
- **Documented:** in a multi-tenant cluster it is common to give every workload its own namespace, even within one team, so that each can have its own identity and policy.
- **Rule of thumb:** draw the line where permissions, budget or lifetime differ. If two things have the same owners, the same policies and are deleted together, one namespace is enough. To test it, ask whether you would ever write a different RoleBinding, quota or network policy for the two.
- **Rule of thumb:** create a namespace together with its RoleBindings, quota, LimitRange, default-deny network policy and Pod Security label. A namespace without them is only a folder. To test it, list the namespaces that have no ResourceQuota or no NetworkPolicy.
- **Rule of thumb:** state the namespace in every manifest or in every command, but do not rely on the default of your context. To test it, check that `default` stays empty.

**Labels and selectors**

- **Documented:** use the recommended `app.kubernetes.io/` labels. Tools understand them.
- **Rule of thumb:** use two or three stable labels in a workload's selector, such as name, instance and component. Never put a version, an environment that may be renamed or a team name there, because the selector is immutable. To test it, ask what would force you to change each label.
- **Rule of thumb:** agree on a short list of labels and allowed values, and check them at admission ([[05 - Admission Control, Webhooks and CEL Policies]]). `prod`, `production` and `Prod` are three different groups. To test it, print the distinct values of each label key.
- **Rule of thumb:** before you run a destructive command with a selector, run `kubectl get` with the same selector.
- **Rule of thumb:** put your own keys under a domain you control, for example `example.com/`. It avoids collisions with other tools.

**Deletion**

- **Rule of thumb:** remove custom resources first, wait until they are gone, and only then remove the operator and its namespace. To test it, uninstall in a throwaway cluster and check that no namespace hangs.
- **Rule of thumb:** restrict who may delete namespaces. A single request removes everything, including the claims for storage. What happens to the data depends on the reclaim policy ([[02 - Persistent Volumes, Claims and Storage Classes]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `namespaces "shop" not found` on create | The namespace does not exist | Create it first, or correct the name |
| `No resources found in default namespace.` | You looked in the wrong namespace | Add `-n shop` or `-A` |
| `the namespace from the provided object "shop" does not match the namespace "dev"...` | The manifest and the `-n` flag disagree | Remove one of them |
| `unable to create new content in namespace shop because it is being terminated` | Someone deleted the namespace | Wait until it is gone, then create it again |
| Namespace stays `Terminating` | An object with a finalizer, a Pod that cannot be confirmed dead, or an API that does not answer | Read the conditions, see Debugging |
| `this namespace may not be deleted` | It is `default`, `kube-system` or `kube-public` | Delete the objects inside |
| Service has no endpoints | The selector matches no Pod labels: a typo, or labels on the Deployment and not on the template | Run `kubectl get pods -l` with the Service's selector |
| Some requests reach the wrong application | The Service selector matches Pods of a second workload | Use a more specific selector |
| `field is immutable` for `spec.selector` | Workload selectors cannot be changed | Create a new workload, move traffic, delete the old one |
| `` `selector` does not match template `labels` `` | The two places differ | Make them equal |
| A bare Pod disappears right after you create it | Its labels match a ReplicaSet, which adopted it and removed a surplus Pod | Use different labels |
| A label is rejected with `a valid label must be an empty string or consist of...` | A character or a length that is not allowed | Use an annotation, or shorten the value |
| A number or boolean as a label or annotation value is rejected | YAML did not read it as a string | Add quotes |
| `metadata.annotations: Too long: may not be more than 262144 bytes` | More than 256 KiB of annotations, often from client-side apply | Use server-side apply or `kubectl create` |
| `field label not supported: ...` | The type has no such field selector | Filter by label, or on the client |
| An annotation has no effect | Misspelled key, or no controller that reads it | Compare with the controller's documentation |
| A Pod cannot find a Secret that exists | The Secret is in another namespace | Put a copy in the Pod's namespace |
| Pods are rejected with `failed quota: ... must specify ...` | A quota covers the resource, and the Pod sets no value | Set requests, or add a LimitRange |

## Debugging

### A selector that finds the wrong things

Compare the query with the labels. Do not trust your eyes on a long manifest:

```bash
kubectl -n shop get service web -o jsonpath='{.spec.selector}'
kubectl -n shop get pods --show-labels
kubectl -n shop get pods -l app=web -o wide
kubectl -n shop get endpointslice -l kubernetes.io/service-name=web
```

If the third command shows the Pods that you expect, the selector is right, and the problem is readiness or ports. If it shows too many, look at their owners.

To see who owns a Pod:

```bash
kubectl -n shop get pods -o custom-columns='NAME:.metadata.name,KIND:.metadata.ownerReferences[*].kind,OWNER:.metadata.ownerReferences[*].name'
```

### A namespace that does not go away

Read the conditions first. The namespace controller writes them there for this purpose:

```bash
kubectl get namespace shop -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.message}{"\n"}{end}'
```

| Condition that is `True` | Meaning | Next step |
|---|---|---|
| `NamespaceDeletionDiscoveryFailure` | The list of types is incomplete, usually because an aggregated API does not answer. The controller deletes what it can, but does not finish. | Find the broken APIService with `kubectl get apiservice`. Repair it, or remove it if it is no longer used. |
| `NamespaceDeletionGroupVersionParsingFailure` | A type has a version that could not be read. Rare. | Read the message |
| `NamespaceDeletionContentFailure` | A delete was refused or failed, for example by an admission webhook. Also set when objects remain that have no finalizer. | Read the message, it names the type |
| `NamespaceContentRemaining` | Objects are left. The message counts them by type. | List these types |
| `NamespaceFinalizersRemaining` | Objects are waiting for finalizers. The message names each finalizer. | Find the controller that should remove it |

The name of the finalizer usually tells you which software to look at. Bring that controller back if you can, and let it finish.

> [!warning] While Pods remain, the conditions can look harmless
> Read from the source: the controller handles Pods first. If any are left, it ends the round before it fills in the two "remaining" conditions. A Pod held by a finalizer can therefore leave a namespace `Terminating` while `NamespaceContentRemaining` is `False` with the message `All content successfully removed`. If all conditions are `False` and the namespace still exists, look at the Pods.

A Pod on a node that has died is a similar case. Nobody can confirm that it stopped, so it stays. After the grace period, `NamespaceDeletionContentFailure` reports `unexpected items still remain in namespace: shop`. The cure is to repair or remove the node ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

To list everything that is left, ask for each type. `kubectl get all` is not enough. It covers only a few types, mostly workloads and Services, and leaves out Secrets, ConfigMaps, claims and many others:

```bash
kubectl api-resources --verbs=list --namespaced -o name \
  | xargs -n 1 kubectl get --show-kind --ignore-not-found -n shop
```

### Where the docs and the code differ

The main text follows the documentation unless it says otherwise.

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| First character of an RFC 1123 label | A letter, and the page says that the implementation requires it (Object Names and IDs) | A digit is accepted too: `[a-z0-9]([-a-z0-9]*[a-z0-9])?` (`staging/src/k8s.io/apimachinery/pkg/api/validate/content/dns.go`) | A namespace called `123-abc` passes. Start with a letter anyway. |
| `metadata.namespace` as a field selector | Supported by all resource types (Field Selectors) | Node, Namespace and CertificateSigningRequest reject it with `field label not supported` (`pkg/apis/core/v1/conversion.go`, `pkg/apis/certificates/v1/conversion.go`) | Do not use it for these cluster-scoped types. |
| `status.replicas` as a field selector for ReplicaSets | Listed as supported (Field Selectors) | No conversion is registered for ReplicaSet in `apps/v1`, so only the name and the namespace are accepted (`pkg/apis/apps/v1`, `staging/src/k8s.io/apimachinery/pkg/runtime/scheme.go`) | Expect an error. Filter on the client. |
| Operators in label selectors | `=`, `==`, `!=`, `in`, `notin`, exists (Labels and Selectors) | The parser for command-line and URL selectors also accepts `>` and `<` with whole numbers (`staging/src/k8s.io/apimachinery/pkg/labels/selector.go`). `matchExpressions` does not. | Undocumented on that page, so do not build on it. Quote such characters, because the shell reads them as redirection. |
| Who can read `kube-public` | Readable by all clients, even without authentication (Namespaces) | The built-in RBAC policy grants no such general right (`plugin/pkg/auth/authorizer/rbac/bootstrappolicy`). kubeadm allows anonymous users to read one ConfigMap there, `cluster-info` (`cmd/kubeadm/app/phases/bootstraptoken/clusterinfo/clusterinfo.go`). | Do not expect a ConfigMap placed there to be public. Still, never put anything confidential in it. |
| The label `kubernetes.io/metadata.name` | Immutable (Namespaces) | A changed or removed value is not refused. The server sets it back without an error (`pkg/apis/core/v1/defaults.go`, `pkg/registry/core/namespace/strategy.go`). | You can rely on the value. Do not expect an error message when a tool tries to change it. |
| Gates for cross-namespace data sources | Enable `AnyVolumeDataSource` and `CrossNamespaceVolumeDataSource` (Volume Populators and Data Sources) | `AnyVolumeDataSource` no longer exists as a gate (`pkg/features/kube_features.go`) | Set only the second one. |

## Checklist

- [ ] I can say what a namespace separates, and which extra objects are needed for real isolation.
- [ ] My workloads are not in `default`, and I name the namespace explicitly.
- [ ] Every namespace has a quota, a LimitRange, a network policy and a Pod Security label, or a reason not to.
- [ ] Only administrators can create, patch and delete namespaces.
- [ ] Pods carry the recommended labels, and I set them in the Pod template.
- [ ] Workload selectors contain only labels that will never change.
- [ ] Every Service and PodDisruptionBudget selector matches the Pods of exactly one workload.
- [ ] I know what `{}` means in each policy that I wrote.
- [ ] Destructive commands use positive selectors, and I test them with `get` first.
- [ ] Long or free-form data is in annotations, and nothing confidential is.
- [ ] I know how to find what blocks a namespace deletion, without emptying its finalizer list.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Steal a Pod.** Goal: see that labels are wiring. Run a Deployment with a Service, then relabel one Pod so that it no longer matches. Observe the number of Pods, the EndpointSlice, and the Pod's owner references. Then give the Pod its old label back, and find out which Pod disappears.
2. **Missing is different.** Goal: get a feeling for negative selectors. Create a few Pods, some with a `tier` label and some without. Predict the result of `tier!=frontend`, `tier notin (...)`, `!tier` and `tier,tier!=frontend` on paper, and then compare.
3. **Hang a namespace.** Goal: learn to read the conditions. In a new namespace, create a ConfigMap with an invented finalizer such as `example.com/never`, and delete the namespace. Observe the phase, each condition, and what happens when you try to create something. Do the same with a Pod that carries the finalizer, and compare the conditions.
4. **Cross the border.** Goal: find out what a namespace stops. With two namespaces and no policies, try from a Pod in one to reach a Service in the other, by short name and by full name. Then try to mount a Secret from the other namespace. Observe which attempts fail, and which component reports the failure.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Namespaces: `/docs/concepts/overview/working-with-objects/namespaces/`
- Share a Cluster with Namespaces: `/docs/tasks/administer-cluster/namespaces/`
- Object Names and IDs: `/docs/concepts/overview/working-with-objects/names/`
- Labels and Selectors: `/docs/concepts/overview/working-with-objects/labels/`
- Recommended Labels: `/docs/concepts/overview/working-with-objects/common-labels/`
- Annotations: `/docs/concepts/overview/working-with-objects/annotations/`
- Field Selectors: `/docs/concepts/overview/working-with-objects/field-selectors/`
- Owners and Dependents: `/docs/concepts/overview/working-with-objects/owners-dependents/`
- Finalizers: `/docs/concepts/overview/working-with-objects/finalizers/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Admission Controllers: `/docs/reference/access-authn-authz/admission-controllers/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Using RBAC Authorization: `/docs/reference/access-authn-authz/rbac/`
- Service Accounts: `/docs/concepts/security/service-accounts/`
- Multi-tenancy: `/docs/concepts/security/multi-tenancy/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Limit Ranges: `/docs/concepts/policy/limit-range/`
- Service: `/docs/concepts/services-networking/service/`
- Network Policies: `/docs/concepts/services-networking/network-policies/`
- Assigning Pods to Nodes: `/docs/concepts/scheduling-eviction/assign-pod-node/`
- Deployments: `/docs/concepts/workloads/controllers/deployment/`
- ReplicaSet: `/docs/concepts/workloads/controllers/replicaset/`
- CronJob: `/docs/concepts/workloads/controllers/cron-jobs/`
- ConfigMaps: `/docs/concepts/configuration/configmap/`
- Volume Populators and Data Sources: `/docs/concepts/storage/volume-populators-and-data-sources/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`

Enhancement proposals, the GitHub repository `kubernetes/enhancements`:

- KEP-2161: Immutable label selectors for all namespaces
- KEP-3294: Provision volumes from cross-namespace snapshots
- KEP-3766: Move ReferenceGrant to sig-auth API Group (provisional)
- KEP-5080: Ordered namespace deletion
- KEP-5311: Relaxed validation for Services names

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/controller/namespace/namespace_controller.go`, `pkg/controller/namespace/deletion/namespaced_resources_deleter.go` and `status_condition_utils.go` (namespace deletion)
- `pkg/registry/core/namespace/strategy.go` and `storage/storage.go`, `pkg/apis/core/v1/defaults.go`
- `staging/src/k8s.io/apiserver/pkg/admission/plugin/namespace/lifecycle/admission.go`
- `pkg/controlplane/controller/systemnamespaces/system_namespaces_controller.go`, `pkg/controlplane/apiserver/options/options.go`, `cmd/kube-apiserver/app/options/options.go`
- `staging/src/k8s.io/apimachinery/pkg/api/validate/content/` (`dns.go`, `kube.go`, `path.go`), `staging/src/k8s.io/apimachinery/pkg/api/validation/objectmeta.go`
- `staging/src/k8s.io/apiserver/pkg/storage/names/generate.go`
- `staging/src/k8s.io/apimachinery/pkg/labels/selector.go`, `staging/src/k8s.io/apimachinery/pkg/apis/meta/v1/helpers.go`
- `pkg/apis/core/v1/conversion.go`, `pkg/apis/batch/v1/conversion.go`, `pkg/apis/certificates/v1/conversion.go` (field selectors)
- `pkg/apis/core/validation/validation.go`, `pkg/apis/apps/validation/validation.go`, `pkg/apis/batch/validation/validation.go`, `pkg/apis/rbac/validation/validation.go`
- `pkg/controller/controller_ref_manager.go` (adoption and release), `pkg/controller/garbagecollector/graph_builder.go`
- `staging/src/k8s.io/api/policy/v1/types.go`, `staging/src/k8s.io/api/networking/v1/types.go`, `staging/src/k8s.io/api/core/v1/types.go` (meaning of empty selectors)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A team has its own namespace and nothing else was configured. Name three ways in which another team can still affect it.
2. Which Pods does `tier!=frontend` match that a careless reader might not expect? How do you exclude them?
3. You put `app.kubernetes.io/name: web` in `metadata.labels` of a Deployment. The Service with this selector has no endpoints. Why?
4. Why can you change the selector of a Service, but not the selector of a Deployment?
5. You want to record the URL of the Git commit on each Deployment. Label or annotation, and why?
6. During the deletion of a namespace, why are Pods deleted before everything else?
7. A namespace is `Terminating`, and the condition `NamespaceFinalizersRemaining` names `example.com/cleanup`. What do you look for, and what should you not do?
8. Why can a Pod not mount a Secret from another namespace, although a RoleBinding can name a ServiceAccount from another namespace?

> [!success]- Answers
> 1. Its Pods can connect to the team's Pods, because there is no NetworkPolicy. Its Pods can use up the nodes' CPU and memory, because there is no quota. Its Pods share nodes and a kernel with the team's Pods. It could also have rights in the namespace if RBAC was granted cluster-wide.
> 2. Pods that have no `tier` label at all. Require the label as well: `tier,tier!=frontend`.
> 3. That label is on the Deployment object. A Service selects Pods, and Pods get their labels from `spec.template.metadata.labels`.
> 4. A Service only reads Pods, so a new query has no lasting effect on them. A Deployment creates and owns its Pods through its ReplicaSets. With a different selector it would lose track of them and leave them running.
> 5. An annotation. A URL contains characters that label values do not allow, and nobody needs to select objects by it.
> 6. So that policies that protect the Pods, above all NetworkPolicies, stay in force until the last Pod has stopped.
> 7. Look for the controller that owns this finalizer, and get it running again so that it can finish its clean-up. Do not empty the namespace's finalizer list, because the objects inside would be left behind. Remove the object's own finalizer only if you know what the clean-up was and have done it another way.
> 8. The Secret reference would be written by someone in the Pod's namespace, and the owner of the Secret would have no say. The RoleBinding lives in the namespace that grants the access, so the owner of that namespace decides.

**Next:** [[Kubernetes/02 Workloads/_landing]]
