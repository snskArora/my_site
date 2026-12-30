#kubernetes #fundamentals

# Declarative Management and Server-Side Apply

> [!abstract] What you will learn
> - The difference between telling Kubernetes what to do and telling it what you want, and why the second needs more machinery.
> - How client-side `kubectl apply` uses three versions of an object to decide what to change and what to delete.
> - How strategic merge patch, JSON merge patch and JSON patch treat lists, and why that decides whether your change is safe.
> - How server-side apply records an owner for every field, and what a conflict really means.
> - How to read `managedFields`, and find out who keeps changing a field.
> - How to hand a field over to a controller, such as an autoscaler, without an accidental scale-down.
> - How to move from client-side to server-side apply, and what changes when you do.
> - Why pruning can delete the wrong things, and what ApplySets improve.

## Summary

An object in Kubernetes usually has more than one writer. You write a Deployment. The API server fills in defaults. An autoscaler changes `spec.replicas`. A colleague runs `kubectl edit`. When you apply your manifest again, something must answer two questions about every field:

1. The live value differs from mine. Do I overwrite it, or did somebody else set it on purpose?
2. The field is no longer in my manifest. Should it be deleted, or was it never mine?

A manifest alone cannot answer them. Some memory of the past is needed, and the two kinds of apply keep different memories.

| | Client-side apply | Server-side apply |
|---|---|---|
| Who merges | kubectl, on your machine | The API server |
| Memory | Your last manifest, in one annotation | An owner for each field, in `metadata.managedFields` |
| Question 1, a different value | Overwrites it, by default | Refuses with a conflict if another manager owns the field |
| Question 2, a removed field | Deletes it if the last manifest had it | Deletes it if you owned it and nobody else does |
| How to ask for it | `kubectl apply` (the default in v1.38) | `kubectl apply --server-side`, or any HTTP client |
| Stage | Long-standing kubectl behaviour | Stable since v1.22 |

The main idea of this file is: **a declarative tool needs to know which fields are yours.** Client-side apply guesses it from your previous manifest. Server-side apply writes it down.

This file describes Kubernetes v1.38.0. Requests, verbs and `resourceVersion` are explained in [[04 - The Kubernetes API - Objects, Groups and Versions]], and kubectl itself in [[05 - kubectl and kubeconfig]].

## Three ways to manage objects

The documentation names three techniques.

| Technique | Example | You supply | Good for | Weak point |
|---|---|---|---|---|
| Imperative commands | `kubectl create deployment`, `kubectl scale` | An action | Learning, one-off tasks | No record of what you did or why |
| Imperative object configuration | `kubectl create -f`, `kubectl replace -f` | An action and a full object | One writer, files in version control | `replace` drops every change that is not in the file |
| Declarative object configuration | `kubectl apply -f directory/` | Only the wanted result | Several writers, directories of files | Results are harder to understand when they surprise you |

**Imperative** means that you name the operation: create this, replace that. The command fails if the operation does not fit, for example `create` when the object already exists. **Declarative** means that you describe the result, and the tool works out the operation for each object.

Declarative management fits the rest of the system. A controller compares desired with observed state and acts on the difference ([[01 - How Kubernetes Works - From kubectl apply to a Running Container]]). `apply` does the same one level higher: it compares your files with the stored desired state. That is why you can run it again and again, from a laptop or a pipeline, without checking first what exists.

> [!warning] Use one technique per object
> The documentation says that an object should be managed with only one technique. Mixing them for the same object results in undefined behaviour. In particular, `create` and `replace` do not maintain the annotation that client-side apply depends on, unless you add `--save-config`.

`kubectl replace` deserves respect. It sends the whole object with `PUT`, so any field that a controller or a colleague added to the `spec`, and that your file lacks, is lost.

## Client-side apply

### The three inputs

When the object already exists, `kubectl apply` works with three versions of it:

- **Last applied**: the manifest from your previous apply. kubectl stores it as JSON in the annotation `kubectl.kubernetes.io/last-applied-configuration` on the object itself.
- **Manifest**: the file you apply now.
- **Live**: the object as the API server returns it.

This is a **three-way merge**. The rules for a simple field are:

| In the manifest | In last applied | Result |
|---|---|---|
| Yes | Does not matter | Live is set to the manifest value |
| No | Yes | The field is cleared from live |
| No | No | The live value is kept |

The second and third rows are the point. The manifest is silent in both, but the annotation shows whether you *removed* the field or *never set* it. Two versions could not tell the difference.

```mermaid
flowchart LR
  L["Last applied (annotation)"] -->|"in last applied, not in manifest"| D["Fields to clear"]
  M["Manifest"] --> D
  M -->|"differs from live"| S["Fields to set"]
  V["Live object"] --> S
  D --> P["One PATCH request"]
  S --> P
  M -->|"new annotation value"| P
```

kubectl computes the patch, adds the new annotation, and sends one `PATCH`. If the patch is empty, it sends nothing and prints `unchanged`. If the server reports a conflict because the object changed in between, kubectl reads it again and retries, up to 5 times.

### Where client-side apply falls short

**It overwrites silently.** The first row of the table never looks at who set the live value. If a colleague changed a field that is also in your manifest, your next apply reverts it without a message. The flag `--overwrite`, true by default, controls this.

**It knows only itself.** The annotation has one slot. If two people apply different manifests to the same object, each apply compares with the *other* person's manifest and deletes what is missing from its own.

**It needs the annotation.** If the object was created in another way, kubectl prints a warning that starts with `Warning: resource ... is missing the kubectl.kubernetes.io/last-applied-configuration annotation`, and patches the annotation in. For that first apply it has no memory, so it cannot delete anything.

**The annotation costs space, and copies your data.** All annotations of an object together may use 256 KiB (262144 bytes). A manifest near that size, such as a large CustomResourceDefinition or ConfigMap, cannot be applied client-side, because its copy does not fit. The error contains `metadata.annotations: Too long: may not be more than 262144 bytes`. For a Secret, the annotation holds a second copy of the secret values. Anyone who can read the object can read them anyway, but tools that hide only `data` may show the annotation.

**The logic lives in the client.** Every other tool that wants the same behaviour must reimplement it, and different kubectl versions can behave differently. The enhancement proposal for server-side apply (KEP-555) gives this as its reason: move apply into the control plane, where one implementation serves all clients.

### Defaults are nobody's

The API server fills in defaults when an object is created ([[04 - The Kubernetes API - Objects, Groups and Versions]]). These values appear in live, but in neither of the other two inputs, so apply leaves them alone. That is usually right. It surprises you when one field's default depended on another. The documentation therefore recommends that you write such fields explicitly, naming selectors, Pod template labels and the Deployment rollout strategy.

To clear a field that you never set, put it in the manifest with the value `null` and apply. For a defaulted field, this makes the server compute the default again.

## Patches: the language of partial change

Both kinds of apply end in an HTTP `PATCH`. The `Content-Type` header decides how the server reads the body. [[04 - The Kubernetes API - Objects, Groups and Versions]] introduces the four formats. Here we look at the part that matters for merging: **what happens to a list.**

Suppose the live Pod template has two containers, `web` and `proxy`, and you want to change the image of `web`.

**JSON merge patch** (RFC 7386, a published internet standard) is a partial object. Maps merge, `null` deletes, and a list is always replaced as a whole. This body would therefore *remove* `proxy`:

```yaml
spec:
  template:
    spec:
      containers:
        - name: web
          image: registry.example.com/web:1.5.0
```

**Strategic merge patch** is a Kubernetes extension. The same body changes `web` and keeps `proxy`, because the schema says that `containers` is merged and that its merge key is `name`. The element with `name: web` in the patch is matched to the element with `name: web` in live. Lists without such a marking are replaced, exactly as in a JSON merge patch.

**JSON patch** (RFC 6902) is a list of operations on paths. It can only address list elements by position:

```json
[
  {"op": "test", "path": "/spec/template/spec/containers/0/name", "value": "web"},
  {"op": "replace", "path": "/spec/template/spec/containers/0/image", "value": "registry.example.com/web:1.5.0"}
]
```

The `test` line makes the whole patch fail if position 0 is no longer `web`.

| Format | `kubectl patch --type` | A list in the patch | Delete a field | Custom resources |
|---|---|---|---|---|
| Strategic merge patch | `strategic` (default) | Merged by key if the schema marks it, otherwise replaced | `null` | Not supported |
| JSON merge patch | `merge` | Replaced | `null` | Supported |
| JSON patch | `json` | Edited by position | `remove` | Supported |

Client-side apply uses strategic merge patch for built-in kinds. For custom resources it falls back to a three-way JSON merge patch, so there **every list you apply replaces the live list**.

### Directives in a strategic merge patch

A strategic merge patch can carry instructions beside the data. You meet them when you read what kubectl sends:

| Directive | Meaning |
|---|---|
| `$patch: delete` | Delete this list element or map |
| `$patch: replace` | Replace this map or list instead of merging it |
| `$setElementOrder/containers` | The order in which the list elements should appear |
| `$deleteFromPrimitiveList/finalizers` | Values to remove from a list of plain values |
| `$retainKeys` | Clear every key of this map that is not listed |

The last one solves the "one of several options" problem. Changing a Deployment's strategy from `RollingUpdate` to `Recreate` must also clear `rollingUpdate`, and changing a volume from `emptyDir` to `hostPath` must also clear `emptyDir`. Fields marked with the `retainKeys` strategy in the schema support this.

## Server-side apply

### One request, with your full intent

With server-side apply, the client sends its manifest to the API server and nothing else:

```text
PATCH /apis/apps/v1/namespaces/shop/deployments/web?fieldManager=kubectl&force=false
Content-Type: application/apply-patch+yaml
```

The body is what the documentation calls a **fully specified intent**: a partial object that contains every field for which you have an opinion, and no others. There is no annotation to compute and no `GET` first. If the object does not exist, it is created. The body may be YAML or JSON, with the same media type.

"Fully specified" is a strict requirement. The server compares this request with *your previous* one. A field that you leave out this time is not "unchanged", it is "no longer mine".

### Field managers and ownership

Every write to the API has a **field manager**, a name for the workflow that makes the change. For server-side apply the client must send it as `fieldManager`. For other writes it is optional, and the server falls back to the first part of the `User-Agent` header.

The server stores the result in `metadata.managedFields`: for each manager, the set of fields that it owns. Two operations exist:

- **`Apply`**: the manager used server-side apply. It owns exactly the fields in its last request.
- **`Update`**: any other write, such as `POST`, `PUT` or another kind of `PATCH`. The manager owns the fields that its writes *changed*.

The difference is intent. An applier says "I want these fields to have these values", even where they already do. An updater only leaves a trace of what it altered.

A manager is identified by its name, the operation and the subresource together (and, for `Update`, the API version). So `kubectl` with `Apply` and `kubectl` with `Update` on the `scale` subresource are two different managers, although the same person typed both commands.

Names you will meet:

| Manager | Written by |
|---|---|
| `kubectl` with `Apply` | `kubectl apply --server-side` |
| `kubectl-client-side-apply` | Plain `kubectl apply` |
| `kubectl-edit`, `kubectl-patch`, `kubectl-set`, `kubectl-create`, `kubectl-replace`, `kubectl-rollout` | The matching kubectl command |
| `kubectl` with `Update`, subresource `scale` | `kubectl scale`, which sets no name of its own |
| `kubelet`, `kube-controller-manager` | The components, usually on `status` |
| `before-first-apply` | Fields that existed before tracking began on this object |
| `ancient-changes` | Merged entries. The server keeps at most 10 `Update` entries and combines the oldest |

### What an apply does, field by field

| Your request | Live object | Owner before | Result |
|---|---|---|---|
| Sets the field | Same value | Another manager | You become a co-owner. No conflict |
| Sets the field | Different value | You alone, or nobody | The value changes. You own it |
| Sets the field | Different value | Another manager | **Conflict**. Nothing is written |
| Sets the field, `force=true` | Different value | Another manager | The value changes. You are the only owner |
| Leaves it out | Any | You alone | The field is removed, or reset to its default |
| Leaves it out | Any | You and another | The value stays. You give up your share |
| Leaves it out | Any | Not you | Nothing happens |

An `Update` never conflicts over ownership. It changes the value and takes the field from its owners. The owners find out at their next apply.

```mermaid
flowchart TD
  A["Apply request: fields and manager name"] --> B["Merge the request into the live object"]
  B --> C["Remove fields you owned before, did not send now, and nobody else owns"]
  C --> D{"Does the result change a field owned by another manager?"}
  D -- "no" --> F["Fill in defaults, run admission and validation, store"]
  D -- "yes, not forced" --> E["409 Conflict, nothing stored"]
  D -- "yes, forced" --> G["Take the field from the other managers"]
  G --> F
```

### Conflicts

A conflict is an HTTP 409 with a list of fields and managers. kubectl prints the server's message, followed by advice. The first line for an autoscaled Deployment would be:

```text
Apply failed with 1 conflict: conflict with "kube-controller-manager" with subresource "scale" using apps/v1: .spec.replicas
```

It is not a malfunction. It says: "you are about to undo somebody's decision." You have three answers.

| Answer | What you do | Result |
|---|---|---|
| "My value is right" | Apply again with `--force-conflicts` | You become the only owner |
| "It is not my business" | Remove the field from your manifest | The other manager keeps it |
| "I agree, and I care" | Copy the live value into your manifest | You share ownership. A later change by either applier conflicts |

> [!warning] Do not put --force-conflicts into a pipeline without thinking
> The flag applies to every conflict in the command, not to one field. A pipeline that always forces has the overwriting behaviour of client-side apply back, including the reset of an autoscaler's `replicas`. For controllers the advice is the opposite, as explained below.

There is a second kind of 409 in Kubernetes, and the two are easily confused. An *optimistic concurrency* conflict says `the object has been modified; please apply your changes to the latest version and try again`. It means that the `resourceVersion` you sent is old, and a retry with fresh data helps. An *apply* conflict is about ownership, and a retry changes nothing.

### Lists and maps: how fine is ownership?

Server-side apply reads the structure of each type from its schema. The markers decide how small a piece one manager can own.

| Marker in the schema | Value | Who can own what |
|---|---|---|
| `x-kubernetes-list-type` | `atomic` | One unit. The whole list is replaced |
| | `set` | Each value separately. Values must be unique |
| | `map` | Each element separately, found by its keys. Fields inside an element can have different owners |
| `x-kubernetes-list-map-keys` | Field names | The keys that identify an element of a `map` list |
| `x-kubernetes-map-type` | `granular` | Each key separately. The default for maps |
| | `atomic` | One unit |

Some fields that matter in practice, from the v1.38.0 types:

| Field | Structure | Keys | Consequence |
|---|---|---|---|
| `containers`, `initContainers`, `volumes`, `env` | `map` | `name` | Managers can each own an element, or fields in it |
| container `volumeMounts` | `map` | `mountPath` | As above |
| container `ports` | `map` | `containerPort`, `protocol` | TCP and UDP on one number are two elements |
| Service `ports` | `map` | `port`, `protocol` | As above |
| `metadata.finalizers` | `set` | The value | Each controller owns its own finalizer |
| `metadata.labels`, `metadata.annotations` | granular map | The key | Each key has its own owners |
| container `args`, `command`, `envFrom` | `atomic` list | | Adding one argument means owning them all |
| Pod `tolerations` | `atomic` list | | Two managers cannot each add one |
| Ingress `rules` | `atomic` list | | One manager for all rules |
| Service `selector`, Pod `nodeSelector`, every label selector | `atomic` map | | Replaced as one unit |

Service ports show why this is better than the old scheme. Strategic merge patch supports a single merge key, and for Service ports that is `port` alone. A DNS Service with port 53 on both UDP and TCP has two elements with the same key, which client-side apply cannot tell apart. Server-side apply uses both `port` and `protocol`.

Duplicate elements are rejected in an apply request. If your manifest lists the same environment variable twice, client-side apply may have accepted it for years, and server-side apply answers with an error that contains `duplicate entries for key [name="..."]`.

**Custom resources.** Without markers in the CustomResourceDefinition, all lists are atomic and all maps are granular. The author of the type can add the markers above ([[01 - Custom Resources and CRDs]]). Changing them later without a new API version has side effects: going from `atomic` to a finer type loses ownership of the parts, so the documentation advises against it.

### What ownership does not cover

- **`status`.** In kinds with a status subresource, `status` in your manifest is ignored, and you do not come to own it. Controllers write it through the subresource, which appears in `managedFields` as `subresource: status`.
- **Identity and system fields.** `apiVersion`, `kind`, the name, the namespace, `uid`, `resourceVersion`, `generation` and similar fields are never listed.
- **Admission changes.** The API server records ownership before mutating admission runs. If a webhook changes a field in your request, no entry names the webhook. This follows from the source code, `create.go` and `patch.go` in the API server's handlers.
- **Secret `stringData`.** The documentation warns that it does not work well with server-side apply. Use `data`.

Ownership is also **not a permission**. Anyone who may patch the object can force a conflict, choose any manager name, or write with `Update`. To restrict who may change an object, use [[03 - Authorization and RBAC]]; to restrict values, use [[05 - Admission Control, Webhooks and CEL Policies]]. Server-side apply itself needs the `patch` permission, and also `create` if the object may not exist yet.

## Reading managedFields

kubectl hides `managedFields` in YAML and JSON output. Ask for it:

```bash
kubectl -n shop get deployment web -o yaml --show-managed-fields
```

An illustrative, shortened result:

```yaml
managedFields:
  - manager: kubectl
    operation: Apply
    apiVersion: apps/v1
    time: "2026-12-20T09:00:00Z"
    fieldsType: FieldsV1
    fieldsV1:
      f:spec:
        f:selector: {}
        f:template:
          f:metadata:
            f:labels:
              f:app: {}
          f:spec:
            f:containers:
              'k:{"name":"web"}':
                .: {}
                f:image: {}
                f:name: {}
  - manager: kube-controller-manager
    operation: Update
    apiVersion: apps/v1
    subresource: scale
    time: "2026-12-20T09:12:00Z"
    fieldsType: FieldsV1
    fieldsV1:
      f:spec:
        f:replicas: {}
```

The format is a tree of field names, without values:

| Element | Meaning |
|---|---|
| `f:image` | The field `image`, or the key `image` in a map |
| `k:{"name":"web"}` | The list element whose key `name` is `web` |
| `v:"example.com/cleanup"` | The value itself, in a `set` list |
| `.` | The element or map itself, not only its content |
| `{}` | End of the path. This is owned |

Read it as sentences. "`kubectl` owns the image of container `web`. The controller manager owns `spec.replicas`, set through `scale`." Notice `f:selector: {}`: it ends there because a selector is atomic.

`time` is when the manager last added, changed or removed one of its fields. It does not change when another manager takes a field away. That makes it a useful clue: the newest `Update` entry on a field often names the culprit.

> [!info] Size and cost
> `managedFields` can be a large part of an object. v1.38 adds the alpha feature gate `ManagedFieldsOptOut` (off by default), which lets clients ask the API server to leave the field out of responses. Do not strip the field to save space: without it, ownership is lost.

If the data is ever damaged, it can be reset by overwriting the list with one empty entry. The documentation discourages manual changes and describes the reset as a last resort:

```json
{"metadata": {"managedFields": [{}]}}
```

## Handing a field over

Fields change hands. The usual case is `spec.replicas`: you set it, and later a HorizontalPodAutoscaler (HPA, see [[05 - Autoscaling Pods - HPA, VPA and KEDA]]) should control it. The obvious step, deleting `replicas` from the manifest, is dangerous.

> [!warning] Removing replicas can scale your service to 1
> If you are the only owner when you remove the field, apply deletes it, and the API server fills in the default for a Deployment, which is 1. The documentation describes this for both kinds of apply.

**With server-side apply**, make sure that somebody else owns the field first:

- *Simple.* Leave `replicas` in the manifest until the HPA has changed it. Your next apply then conflicts, which proves that the HPA owns the field. Now remove it.
- *Without waiting.* Apply a tiny second manifest, which contains only `replicas`, under a temporary manager name. Two managers now own the field, so you can remove it from the main manifest. When the HPA first changes the value, the temporary manager loses its only field and disappears.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
```

```bash
kubectl apply -f web-replicas-only.yaml --server-side --field-manager=handover-to-hpa --validate=false
```

Use the *current* number of replicas in that file. If the command conflicts with the HPA's controller, the handover has already happened.

**With client-side apply**, the memory is the annotation, so edit the memory. Run `kubectl apply edit-last-applied deployment/web -n shop`, delete `spec.replicas` there, and save. Then remove it from the manifest. Both the annotation and the manifest are now silent, so the live value is kept.

The general rule for a handover between two appliers: both set the same value, so that they share the field, and then one of them stops.

## How controllers use apply

A controller that manages part of an object has the same problem as you. The older pattern is read, modify, `PUT`, and retry on a conflict. With server-side apply, a controller builds an object with only its own fields and sends it, without reading first.

The documentation gives controllers two pieces of advice that differ from advice for people:

- **Always send every field you care about.** A field that is missing in one request is given up, and possibly deleted.
- **Always force.** A controller cannot discuss a conflict. For the objects that it owns and manages, it should take its fields back.

Several built-in controllers work like this in v1.38, for example the ClusterRole aggregation controller, which applies with the manager name `clusterrole-aggregation-controller` and `Force: true`. The Go client library has typed builders for such partial objects (KEP-2155, stable since v1.21). [[02 - Programming Against the API - client-go and Friends]] and [[04 - Writing Controllers with controller-runtime]] show how to use them.

Server-side apply is not suitable when the new value depends on the current one, such as "add 1". The request has no way to say it. Use an update or a JSON patch with a `test` operation.

## Moving from client-side to server-side apply

For a single object, the move is one flag:

```bash
kubectl diff --server-side -f web.yaml
kubectl apply --server-side -f web.yaml
```

To make it your personal default, use a kuberc file ([[05 - kubectl and kubeconfig]]). In scripts, write the flag, so that the result does not depend on who runs them.

Behind the flag, two mechanisms make the switch smooth:

1. **The server avoids false conflicts.** Your fields are owned by `kubectl-client-side-apply` with `Update`. To the server this is another manager, so a changed value would conflict. If the manager name is exactly `kubectl`, the server looks at the last-applied annotation, and allows conflicts on fields that it lists and that still have the applied value.
2. **kubectl merges the old entry into the new one.** After the apply succeeds, kubectl finds the manager that wrote the annotation, moves its fields to `kubectl` with `Apply`, and applies once more. Without this step, the old entry would remain a co-owner of everything, and no field that you remove from the manifest would ever disappear.

A migration therefore costs a few extra requests, once. Later applies need only one.

Conflicts can still appear, and they are informative. If you once ran `kubectl scale`, `replicas` belongs to that command and not to client-side apply. Decide for each such field with the table in "Conflicts".

What else changes:

- Duplicate list entries are rejected.
- `--dry-run=client` is not available. Use `--dry-run=server`.
- `--force`, which deletes and creates the object again, cannot be combined with `--server-side`. It is not related to `--force-conflicts`.
- `--prune` with an allowlist is refused.
- The output says `serverside-applied`, whether or not anything changed.

**Going back.** The documentation says that you can return to plain `kubectl apply` directly, because server-side apply with the default manager keeps the annotation up to date. This needs an annotation that exists. See the table of differences below for objects that never had one.

**Custom manager names.** `--field-manager=ci` is useful to keep two sources apart. The documentation describes it as the way to opt out of the automatic migration. Read the table of differences first: kubectl still moves the ownership, and the annotation is lost.

## Pruning: deleting what left your files

`kubectl apply` creates and updates. It does not delete. If you remove `configmap.yaml` from a directory and apply the directory, the ConfigMap stays in the cluster. Nothing in the input mentions it any more.

The recommended way is explicit: `kubectl delete -f configmap.yaml` before you remove the file. The documentation prefers it because it is clear what will be deleted.

**Pruning** automates this: delete everything that was applied before and is not in the current set. The difficulty is the word "before". Where is the list of earlier objects? kubectl has two answers, and **both are alpha** in v1.38.

### Allowlist pruning (alpha since v1.5)

```bash
kubectl apply -f ./shop/ --prune -l app.kubernetes.io/part-of=shop --prune-allowlist=core/v1/ConfigMap --prune-allowlist=apps/v1/Deployment
```

There is no list, so kubectl reconstructs one. It searches the kinds on the allowlist, in each namespace that the current files touch, for objects that match the selector. An object is deleted if it has the last-applied annotation and was not part of this run.

Each part of that sentence can go wrong:

| Weakness | Result |
|---|---|
| The annotation says "applied by somebody", not "applied by this project" | With a wide selector or `--all`, it deletes objects of other teams |
| The namespaces come from the current files | If you remove the last object of a namespace, nothing there is pruned |
| The kinds come from a list | A kind that is not on it is never pruned. Custom resources are not on the default list |
| The default list contains `Namespace`, `PersistentVolume` and `PersistentVolumeClaim` | A forgotten file can delete a namespace with everything in it, or data |
| Changed flags change the search | Objects are leaked or deleted by surprise |
| Running it on a subdirectory | Everything from the other directories looks "removed" |

> [!danger] Allowlist pruning can delete a namespace or your data
> Deleting a Namespace deletes everything in it. Deleting a PersistentVolumeClaim can delete the volume behind it, depending on the reclaim policy ([[02 - Persistent Volumes, Claims and Storage Classes]]). Always set `--prune-allowlist` and a narrow selector, and look at the result of `--dry-run=server` first. Rule of thumb: do not use this mode for anything that you cannot recreate.

### ApplySets (alpha since v1.27)

An **ApplySet** stores the membership in the cluster. A parent object represents the set: by default a Secret, or a ConfigMap, or a custom resource whose definition has the label `applyset.kubernetes.io/is-parent-type`.

```bash
KUBECTL_APPLYSET=true kubectl apply -n shop -f ./shop/ --server-side --prune --applyset=configmaps/shop-set
```

1. kubectl computes the set's ID from the name, namespace, kind and group of the parent.
2. It updates the parent *first*. Annotations on it list the kinds and namespaces of the old and new members together.
3. It adds the label `applyset.kubernetes.io/part-of` with the ID to every object, and applies them.
4. It lists the recorded kinds in the recorded namespaces, with that label as the selector, and deletes what was not part of this run.
5. It reduces the annotations to the kinds and namespaces that are still in use.

The order is the safety net. If kubectl stops half way, the parent describes too much rather than too little, so the next run can still find every member.

This repairs most of the weaknesses above: membership is explicit, belongs to one set, works for custom resources, survives a changed directory layout, and also works with server-side apply. An object can be in one ApplySet only, a namespaced parent needs `--namespace`, and different directories need different set names.

It is still alpha after many releases. The documentation warns that incompatible changes may come. In practice, teams that need reliable deletion use a tool with its own inventory: [[02 - Helm]] stores releases, and GitOps controllers track what they applied ([[03 - GitOps and Progressive Delivery]], and the series that starts at [[00 - How to Read This Book]]). [[01 - Kustomize]] only builds manifests and leaves deletion to whatever applies them.

> [!info] Pruning runs only after success
> In both modes, kubectl skips pruning if any object of the run failed to apply (`apply.go`). A partly failed run leaves old objects behind. It does not delete them.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and the v1.38.0 source code. Nothing was captured from a cluster. Patches and messages are what the code would produce for these inputs, shortened where marked.

### Example 1: a three-way merge by hand

Last week you applied `web` with image `1.4.2` and `minReadySeconds: 5`. Then somebody ran `kubectl scale --replicas=5`. Now you apply a manifest with image `1.5.0`, without `minReadySeconds`. It never contained `replicas`.

| Field | Last applied | Manifest | Live | Decision |
|---|---|---|---|---|
| `spec.minReadySeconds` | 5 | absent | 5 | Clear. You removed it |
| `spec.replicas` | absent | absent | 5 | Keep. It was never yours |
| image of `web` | `1.4.2` | `1.5.0` | `1.4.2` | Set |
| `spec.revisionHistoryLimit` | absent | absent | 10 | Keep. A default |

The request is a strategic merge patch:

```json
{
  "metadata": {"annotations": {"kubectl.kubernetes.io/last-applied-configuration": "(the new manifest as JSON)"}},
  "spec": {
    "minReadySeconds": null,
    "template": {"spec": {
      "$setElementOrder/containers": [{"name": "web"}],
      "containers": [{"name": "web", "image": "registry.example.com/web:1.5.0"}]
    }}
  }
}
```

Now change one thing: suppose the manifest had always contained `replicas: 3`. The first rule of the table applies, and the patch also sets `replicas` to 3. The Deployment shrinks from 5 to 3, without a warning, because you changed an image.

### Example 2: the same story with server-side apply

| # | Request | Manager | `replicas` after | Owners of `replicas` after |
|---|---|---|---|---|
| 1 | Apply with `replicas: 3` | `kubectl`, `Apply` | 3 | `kubectl` |
| 2 | HPA writes `scale` with 6 | `kube-controller-manager`, `Update`, `scale` | 6 | `kube-controller-manager` |
| 3 | Apply with `replicas: 3` and a new image | `kubectl`, `Apply` | 6 | Unchanged. 409, and the image is not updated either |
| 4 | Apply without `replicas`, new image | `kubectl`, `Apply` | 6 | `kube-controller-manager` |

Request 3 is refused as a whole. A conflict on one field stops all the changes to that object. Other objects in the same command are still processed.

Now the dangerous order. The HPA exists, but the load is steady, and it has not needed to change 3. If you remove `replicas` at this moment:

- Owners of `replicas` before: only `kubectl`. After your request: none. The field is removed.
- The API server sets the default, 1. The Deployment goes from 3 to 1, so 2 of 3 Pods stop, 67% of the capacity.
- Later the HPA raises the number again. Until then, one Pod carries the load.

With the temporary manager `handover-to-hpa`, the owners are `kubectl` and `handover-to-hpa`. When you remove the field, one owner remains, and the value stays 3.

### Example 3: two teams, one Deployment

The application team applies `web`, with the manifest from the first file of this series, using server-side apply. A platform team wants to set only the memory limit. It applies this, with the manager name `platform`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  template:
    spec:
      containers:
        - name: web
          resources:
            limits:
              memory: 256Mi
```

1. The server finds the element with the key `name: web` in the live list. It does not add a second container.
2. It sets `resources.limits.memory`. Nobody owned it, so there is no conflict.
3. `platform` now owns `resources.limits.memory`, and shares the element and its `name` with `kubectl`.
4. The Pod template changed, so a rollout starts ([[04 - ReplicaSets and Deployments]]).

If the application team later deletes the container `web` from its manifest, the element does not disappear completely. `platform` still owns the element, its name and the limit. What remains is a container without an image, and validation rejects the request. Shared ownership works well, but both sides must know about it.

The same request sent as client-side apply would look at the application team's annotation, find the image, the probe and the ports missing from the new manifest, and try to delete them.

### Example 4: what allowlist pruning asks

With the default allowlist, kubectl v1.38 searches 14 namespaced kinds and 2 cluster-scoped kinds. The number of list requests is `14 x namespaces + 2`:

| Namespaces touched | Requests |
|---|---|
| 1 | 14 x 1 + 2 = 16 |
| 2 | 14 x 2 + 2 = 30 |
| 10 | 14 x 10 + 2 = 142 |

Suppose the previous run touched `shop` and `shop-jobs`, and you now delete the only file for `shop-jobs`. The current files touch one namespace, so there are 16 requests, none of them in `shop-jobs`. The old object stays. An ApplySet has both namespaces recorded on its parent, and finds it.

## Good practice

- **Keep manifests minimal.** Rule of thumb: with server-side apply, every field in the file is a claim. Do not start from `kubectl get -o yaml`, which would make you the owner of every default. To test it, read `managedFields` and ask for each field whether you would defend it.
- **Leave out what a controller sets.** Documented for `replicas` with an autoscaler. Use the handover steps above.
- **Prefer server-side apply for new automation.** Documented: it is meant as the replacement for client-side apply, and the documentation calls the annotation a legacy mechanism. Rule of thumb: move one application at a time, and test with `kubectl diff --server-side`.
- **Give each pipeline its own stable manager name from the start.** Rule of thumb: a changed name leaves the old entry behind as a co-owner, so removed fields stay. To test it, count the `Apply` entries on an object after a pipeline change.
- **Treat conflicts as questions.** Rule of thumb: let the pipeline fail on a conflict. Force once, by hand, after you know who the other manager is.
- **Review with `kubectl diff` before you apply.** Documented: use `diff` first. It sends a dry-run request, so defaults and admission are included. Exit code 0 means no differences, 1 means differences, and more than 1 means an error. It needs the same permissions as the real change.
- **Write interdependent fields explicitly.** Documented: selectors, Pod template labels and the rollout strategy.
- **Delete explicitly, or use a tool with an inventory.** Documented: `kubectl delete -f` is recommended over `--prune`.
- **Do not edit live objects that are managed from files.** Rule of thumb: with client-side apply the change is reverted or lingers unseen. With server-side apply it creates a conflict for the next person.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A manual change disappears after the next deployment | The field is in the manifest, and client-side apply overwrites it | Change the manifest. Or remove the field from it with a proper handover |
| `Apply failed with 1 conflict: conflict with ...` | Another manager owns a field that you want to change | Read the manager's name. Then force, drop the field, or adopt the value |
| The Deployment drops to 1 replica after `replicas` was removed | You were the only owner, and the default is 1 | Set the number again. Use the handover steps |
| The replica count jumps at every deployment | `replicas` is in the manifest, and an HPA is active | Hand the field over |
| A field that you removed from the manifest stays | Another manager co-owns it, often `kubectl-client-side-apply` or an old pipeline name. Or, client-side, the annotation never had it | Read `managedFields`. Remove the other claim, or clear the field with a patch |
| Two values alternate without end | Two controllers or tools write the same field, and at least one of them forces | Decide on one owner, and configure the other to leave the field alone |
| `metadata.annotations: Too long: may not be more than 262144 bytes` | The manifest does not fit into the last-applied annotation | Use `--server-side` |
| `duplicate entries for key ...` | The manifest repeats a list key, such as an environment variable | Remove the duplicate |
| Containers vanished after a patch | A JSON merge patch replaced the whole list | Use a strategic merge patch or server-side apply |
| 415 on `kubectl patch` for a custom resource | Strategic merge patch is not supported there | Use `--type merge` or `--type json` |
| `spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy ...` | The type became `Recreate`, but the defaulted `rollingUpdate` is still there | See below |
| Error about an immutable field | The field cannot change after creation | Create a new object. `--force` deletes the old one first, with downtime |
| `--prune` deleted something unrelated | The selector or allowlist was too wide | Restore from version control. Narrow both, or stop using it |
| Objects stay after their files were removed | `apply` does not delete, or pruning could not see them | `kubectl delete`, or a tool with an inventory |

> [!info] Switching to Recreate with server-side apply
> This is a derivation from the source code, not documented behaviour. `retainKeys` belongs to strategic merge patch, and server-side apply has no equivalent. The defaulted `rollingUpdate` has no owner, so your request does not remove it, and validation rejects the combination. One way out is a single JSON patch that removes `/spec/strategy/rollingUpdate` and sets `/spec/strategy/type` to `Recreate`. Apply the manifest afterwards: the value already matches, so you become a co-owner without a conflict. Test it with `--dry-run=server`.

## Debugging

### Who changed my field?

1. **List the managers.** This prints one line for each entry:

   ```bash
   kubectl -n shop get deployment web -o jsonpath='{range .metadata.managedFields[*]}{.manager}{"\t"}{.operation}{"\t"}{.subresource}{"\t"}{.time}{"\n"}{end}'
   ```

2. **Find the field.** Print the YAML with `--show-managed-fields`, and search for `f:` and the field name.
3. **Interpret the operation.** `Apply` means that the manager will claim the field again next time. `Update` means that it changed the field at least once. A controller will probably do so again.
4. **Watch it happen.** `kubectl get deployment web -n shop -o yaml --show-managed-fields -w` prints every new version. Compare the times.
5. **Find the identity.** A manager name is only what the client called itself. For the authenticated user, you need the audit log ([[03 - Events, Audit Logs and Tracing]]).

If a value changes and no entry explains it, think of a mutating webhook or policy, which is not recorded.

### Why did apply do that?

For client-side apply, look at the three inputs:

```bash
kubectl -n shop apply view-last-applied deployment/web
kubectl -n shop get deployment web -o yaml
kubectl -n shop diff -f web.yaml
```

Then use the merge table for the one field that surprised you. `kubectl apply -v=8` also shows the patch that is sent. Do not use it with Secrets in shared logs.

```mermaid
flowchart TD
  A["A field has an unexpected value"] --> B{"Is it in my manifest?"}
  B -- "yes" --> C{"Does live match the manifest?"}
  C -- "yes" --> C1["The manifest is wrong, or another tool relies on it"]
  C -- "no" --> D["Somebody wrote after you: newest entry in managedFields"]
  B -- "no" --> E{"Does any manager own it?"}
  E -- "no" --> E1["A default, or changed by admission"]
  E -- "yes, me" --> E2["Ownership of an earlier manifest: apply again, check the manager name"]
  E -- "yes, another" --> E3["That manager decides. Change it there"]
```

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Changing a Deployment to `Recreate` with client-side apply | "Declarative Management of Kubernetes Objects Using Configuration Files" shows the merge failing, because the defaulted `rollingUpdate` stays | The field has the `retainKeys` strategy, so kubectl's patch clears `rollingUpdate` (`strategicpatch/patch.go`). The test script `test/cmd/apply.sh` checks this case | It works client-side. Follow the page's advice anyway and write the strategy explicitly. Server-side apply does have the problem |
| Opting out of the migration to server-side apply | "Server-Side Apply" says that a non-default `--field-manager` opts out | It opts out of the server's conflict exemption. kubectl still moves the fields of client-side apply to your manager after a successful apply (`apply.go`, `migrateToSSAIfNecessary`). It does not preserve the annotation then | With a custom name, expect conflicts at the first apply. Afterwards the last-applied annotation is gone |
| Returning to client-side apply | The same page says that this works because the annotation is kept up to date | The server updates the annotation only if it exists already (`lastappliedupdater.go`). An object *created* with server-side apply has none | The first client-side apply prints the missing-annotation warning, and does not delete fields that you removed in the same step |
| Setting `managedFields` to an empty list | The same page says that this does not reset the field | An empty list in a `PUT` does reset it (`fieldmanager.go`, `isResetManagedFields`, and the test `TestClearManagedFieldsWithUpdateEmptyList`) | A client that sends `managedFields: []` erases the ownership. Leave the field out |
| Value of `applyset.kubernetes.io/contains-group-kinds` | The labels and annotations reference shows resource names, such as `deployments.apps` | kubectl writes kinds, such as `Deployment.apps` (`applyset.go`) | Relevant only if you write tools that read the annotation |

> [!warning] A custom field manager name removes your way back
> Changing `--field-manager` while you migrate drops the last-applied annotation. Plain `kubectl apply` then has no memory of your earlier fields, and allowlist pruning no longer sees the object. Migrate with the default name first if you may need to return.

## Checklist

- [ ] Every object has one main source, and I know which one.
- [ ] My manifests contain only fields that I want to decide.
- [ ] No manifest sets `replicas` for a workload with an autoscaler.
- [ ] I know which kind of apply each pipeline uses, and under which manager name.
- [ ] Pipelines do not force conflicts by default.
- [ ] `kubectl diff` runs before every apply to production.
- [ ] I can find the owner of a field in `managedFields`.
- [ ] I know how deleted files become deleted objects in my setup.
- [ ] Nobody uses `--prune` with the default allowlist.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **See the memory.** Goal: predict a three-way merge. Create a Deployment with client-side apply, change two fields in different ways with imperative commands, and remove a third field from the manifest. Write down your prediction for each field, then apply. Observe the annotation before and after.
2. **Cause and resolve a conflict.** Goal: use all three answers. Apply an object with server-side apply under two different manager names, with different values for one field. Resolve the conflict in each of the three ways. Observe how `managedFields` changes each time.
3. **Lose the replicas, then save them.** Goal: understand the handover. Remove `replicas` from a server-side applied Deployment of 3, first directly and then with a temporary manager. Observe the replica count and the owners in both cases.
4. **Atomic or not.** Goal: feel the difference between list types. Let two managers each add one element to `env`, and then each add one to `tolerations`. Observe which attempt works, and explain it from the schema.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Server-Side Apply: `/docs/reference/using-api/server-side-apply/`
- Kubernetes Object Management: `/docs/concepts/overview/working-with-objects/object-management/`
- Declarative Management of Kubernetes Objects Using Configuration Files: `/docs/tasks/manage-kubernetes-objects/declarative-config/`
- Imperative Management of Kubernetes Objects Using Configuration Files: `/docs/tasks/manage-kubernetes-objects/imperative-config/`
- Update API Objects in Place Using kubectl patch: `/docs/tasks/manage-kubernetes-objects/update-api-object-kubectl-patch/`
- Kubernetes API Concepts (patch formats, dry-run): `/docs/reference/using-api/api-concepts/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Horizontal Pod Autoscaling (removing `replicas`): `/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`
- Secrets (note on `stringData`): `/docs/concepts/configuration/secret/`
- Kubectl user preferences (kuberc): `/docs/reference/kubectl/kuberc/`

Enhancement proposals, the GitHub repository `kubernetes/enhancements`:

- KEP-555, Server-side apply (stable in v1.22)
- KEP-2155, Client-go Apply (stable in v1.21)
- KEP-3659, kubectl apply prune with ApplySets (alpha in v1.27)

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/kubectl/pkg/cmd/apply/` (`apply.go`, `patcher.go`, `prune.go`, `applyset.go`, `applyset_pruner.go`), `staging/src/k8s.io/kubectl/pkg/util/prune/prune.go`, `staging/src/k8s.io/kubectl/pkg/cmd/diff/diff.go`
- `staging/src/k8s.io/client-go/util/csaupgrade/upgrade.go` (migration of managed fields)
- `staging/src/k8s.io/apimachinery/pkg/util/strategicpatch/patch.go`
- `staging/src/k8s.io/apimachinery/pkg/util/managedfields/internal/` (field managers, conflicts, last-applied handling) and `scalehandler.go` one level above
- `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/patch.go` and `create.go`
- `staging/src/k8s.io/api/core/v1/types.go`, `staging/src/k8s.io/api/apps/v1/types.go`, `staging/src/k8s.io/apimachinery/pkg/apis/meta/v1/types.go` (list and map markers)
- `vendor/sigs.k8s.io/structured-merge-diff/v7/` (merge algorithm, v7.0.1)
- `pkg/controller/clusterroleaggregation/clusterroleaggregation_controller.go`, `pkg/apis/apps/validation/validation.go`
- `test/cmd/apply.sh`, `test/integration/apiserver/apply/apply_test.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. Why does client-side apply need three versions of an object? What would go wrong with only the manifest and the live object?
2. You apply a manifest with one container as a JSON merge patch to a Deployment with two. What happens, and why is a strategic merge patch different?
3. With server-side apply, two managers own the same field with the same value. One of them removes it from its manifest. What happens to the value?
4. What is the difference between `Apply` and `Update` in `managedFields`?
5. You run `kubectl scale`, and then `kubectl apply --server-side` with another `replicas` value. Both are kubectl. Why is there a conflict?
6. Why should a controller force conflicts, while a pipeline usually should not?
7. You delete the only manifest for the namespace `shop-jobs` and run an allowlist prune. Why does the object survive?
8. A tool reports that `tolerations` conflicts, although it adds a different toleration than the other manager. Why?

> [!success]- Answers
> 1. The last applied version shows whether a field that is missing from the manifest was removed by you or never set by you. With two versions, kubectl would either never delete anything, or delete defaults and other writers' fields.
> 2. The list is replaced, so the second container is removed. A strategic merge patch reads the merge key `name` from the schema, and merges the matching element only.
> 3. The value stays. The other manager still owns the field, and the first one has only given up its share.
> 4. `Apply` marks a server-side apply request: the manager owns everything it sent. `Update` marks any other write: the manager owns what it changed.
> 5. A manager is identified by name, operation and subresource. `kubectl scale` is recorded as `Update` on `scale`, and server-side apply as `Apply`. They are two managers.
> 6. A controller is responsible for its fields and cannot ask anybody. A conflict in a pipeline is information for a person: somebody else has made a decision about this field.
> 7. kubectl searches only the namespaces that the current files touch. `shop-jobs` is no longer one of them.
> 8. `tolerations` is an atomic list. It has a single owner as a whole, so any different content is a change to the other manager's field.

**Next:** [[07 - Namespaces, Labels, Annotations and Selectors]]
