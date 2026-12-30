#kubernetes #ecosystem

# Kustomize

> [!abstract] What you will learn
> - What Kustomize does: it reads plain manifests and a `kustomization.yaml`, and prints changed manifests. It never talks to the cluster.
> - How bases, overlays and components combine, and when a component is the right tool.
> - The exact order of a build, down to the order of the built-in transformers, and how to use it to predict an output.
> - How patches find their target, how lists merge, and why custom resources behave differently.
> - Why generated ConfigMaps carry a hash, how references to them are rewritten, and where the rewriting stops.
> - How to copy values with replacements, inflate Helm charts, and use remote bases without losing safety or reproducibility.
> - Which version is inside kubectl v1.38, and how `kubectl apply -k` differs from the standalone program.
> - How to structure a repository, and how to find out which layer produced a wrong field.

## Summary

You have one application and three environments. The manifests are 95% the same. Copying them three times means that every fix must be made three times. Kustomize solves this without templates: the shared manifests stay valid YAML, and each environment adds a small file that says what is different.

The unit of work is a **kustomization**: a directory that contains a file named `kustomization.yaml`. The file lists resources and the changes to make to them. A **base** is a kustomization that another one refers to. An **overlay** is a kustomization that refers to a base and changes it. A build starts at one directory, reads everything it refers to, and prints a stream of finished manifests.

Five facts explain most of its behaviour:

1. **A build is a local, pure text operation.** The API server never sees a kustomization. It receives the finished objects.
2. **Each layer is finished before the next one begins.** A base is built completely, and its result becomes the input of the overlay.
3. **Inside a layer the order is fixed.** It is resources, generators, components, transformers, validators. The order of the fields in your file has no influence on it.
4. **Kustomize remembers every earlier name of an object.** That is how an overlay can refer to `web` although the output says `prod-web`, and how references are repaired after renaming.
5. **It only edits fields that it knows.** Names inside a command line, inside a ConfigMap value or inside an unknown custom resource are ordinary text to it.

This file describes Kustomize v5.8.3 (released 2026-10-08, with its libraries `api` v0.21.3 and `kyaml` v0.21.3), the latest release on 2026-12-28. kubectl v1.38.0 contains the same version.

> [!info] How outputs in this file were made
> Nothing here was run. Every output was derived by reading the v5.8.3 source, and the content hashes were computed with the algorithm in `api/hasher/hasher.go`. The calculation was checked against expected hashes in the project's own tests.

## The kustomization file

### Finding and reading it

Kustomize looks for three names in the directory: `kustomization.yaml`, `kustomization.yml` and `Kustomization`. Exactly one must exist. With none, the build fails with `unable to find one of 'kustomization.yaml', 'kustomization.yml' or 'Kustomization' in directory '...'`. With two, it fails with `Found multiple kustomization files under: ...`.

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deployment.yaml
  - service.yaml
```

`apiVersion` and `kind` may be left out, and these two values are then assumed. The type looks like a Kubernetes object, but no cluster serves it. It is a file format.

Unknown fields are an error (`invalid Kustomization: json: unknown field "..."`), so a misspelled field does not pass silently. A repeated top-level key in the kustomization file itself is not reported, which the source marks as an open task. Two `patches:` blocks in one file are therefore a trap (derived from `api/types/kustomization.go`).

### The fields by purpose

| Purpose | Fields |
|---|---|
| Input | `resources`, `components` |
| Create objects | `configMapGenerator`, `secretGenerator`, `generatorOptions`, `helmCharts`, `helmGlobals`, `generators` |
| Change objects | `patches`, `namespace`, `namePrefix`, `nameSuffix`, `labels`, `commonAnnotations`, `replicas`, `images`, `replacements`, `transformers` |
| Check objects | `validators` |
| Teach Kustomize about types | `openapi`, `crds`, `configurations` |
| Shape the output | `sortOptions`, `buildMetadata` |
| Deprecated | `bases`, `commonLabels`, `patchesStrategicMerge`, `patchesJson6902`, `vars`, `imageTags`, `helmChartInflationGenerator` |

The convenience fields, such as `namePrefix`, are short forms. Each one configures a built-in **transformer** (code that changes objects) or a built-in **generator** (code that creates them). The lists `generators`, `transformers` and `validators` accept full configurations of such plugins.

### Resources, bases and overlays

Each entry of `resources` is a path to a YAML file, a path to a directory with its own kustomization, or a URL. Entries are read depth-first and in order. A file may hold several objects separated by `---`, and a `List` object is unpacked.

Kustomize does not look at the entry to decide what it is. It first tries to read it as a file. If that fails, it tries it as a directory or a Git repository. This is why an error for a missing file often contains two messages: one for each attempt.

Two rules protect you from surprises:

- **Files must lie in or below the kustomization's own directory**, its *root*. Otherwise the build stops with `security; file '...' is not in or below '...'`. The FAQ gives the reason: you might build a kustomization from the internet, and it should not be able to read files elsewhere on your machine. The rule applies to resource files, patches and generator inputs, and symbolic links are resolved first. Directories are different: `../../base` is allowed, because a directory with its own kustomization has its own root.
- **Cycles are refused.** A kustomization cannot refer to itself or to a directory above it.

To share a single file between overlays, put it in a directory with its own kustomization and refer to the directory. The flag `--load-restrictor LoadRestrictionsNone` switches the rule off, at the price of a kustomization that can no longer be moved, and it is not available for `kubectl apply -k`.

### Components

An overlay inherits. That works for a chain such as base, then production. It fails for **optional features** that can be combined freely. Suppose you have the features "external database" and "LDAP login", and each is an overlay on the same base. An environment that wants both would list both overlays. Each brings its own complete copy of the base, and the build stops:

```text
may not add resource with an already registered id: Deployment.v1.apps/web.[noNs]
```

A **component** solves this. KEP-1802 (a KEP is a Kubernetes Enhancement Proposal, a design document) describes the idea: overlays change copies of a base in parallel, components change the same set of objects one after the other. A component has its own type:

```yaml
apiVersion: kustomize.config.k8s.io/v1alpha1
kind: Component
patches:
  - path: add-ldap.yaml
```

An overlay lists it under `components`, not under `resources`. A component in `resources`, or a normal kustomization in `components`, is an error.

The difference in the code is small. A normal child gets a new, empty accumulator (the working list of objects). A component gets the parent's accumulator, with everything the parent has loaded and generated so far. So a component can patch objects that it does not list itself. The reverse is also true: **`namePrefix`, `labels` or `namespace` in a component apply to all objects of the parent**, not only to those the component adds.

| Situation | Use |
|---|---|
| One environment is a variant of a common set | Overlay |
| A feature is switched on in some environments, in any combination | Component |
| A group of objects is complete by itself and only needs including | Plain base in `resources` |
| The same base twice, with different names or namespaces | Two overlays, combined by a third kustomization |

The API version of components is still `v1alpha1` in v5.8.3, although KEP-1802 is marked as implemented.

## How a build runs

### The order inside one kustomization

The documentation gives the order as resources, generators, transformers, validators. The code (`accumulateTarget` in `api/internal/target/kusttarget.go`) adds the place of components:

```mermaid
flowchart TB
  A["1. resources: read files, build child kustomizations completely"] --> B["2. configurations and crds: extend the field lists"]
  B --> C["3. generators: ConfigMap, Secret, Helm, then 'generators'"]
  C --> D["4. components: run on the same list, one after the other"]
  D --> E["5. built-in transformers in fixed order, then 'transformers'"]
  E --> F["6. validators"]
  F --> G{"Top of the build?"}
  G -- "no" --> H["hand the list to the parent"]
  G -- "yes" --> I["7. hash suffixes"]
  I --> J["8. repair name references"]
  J --> K["9. resolve vars, drop local-config objects"]
  K --> L["10. sort, add or remove build metadata, print"]
```

Steps 7 to 10 happen once, for the whole build. They have to wait until all layers are done, because each layer may still change names and contents.

### The order of the built-in transformers

| # | Field | Effect |
|---|---|---|
| 1 | `patchesStrategicMerge` (deprecated) | Patches |
| 2 | `patches` | Patches, in list order |
| 3 | `namespace` | Sets the namespace |
| 4 | `namePrefix` | Adds the prefix |
| 5 | `nameSuffix` | Adds the suffix |
| 6 | `labels`, then `commonLabels` (deprecated) | Labels |
| 7 | `commonAnnotations` | Annotations |
| 8 | `patchesJson6902` (deprecated) | JSON patches |
| 9 | `replicas` | Replica counts |
| 10 | `images` | Image names and tags |
| 11 | `replacements` | Copies values |
| 12 | `transformers` | Custom configurations, in list order |

This order is derived from `configureBuiltinTransformers` in `api/internal/target/kusttarget_configplugin.go`. What follows from it:

- **`images` wins over a patch in the same layer.** A patch that sets `web:1.6.0` and an `images` entry with `newTag: 1.5.0` give 1.5.0. The same is true for `replicas`.
- **A later layer always wins over an earlier one.** A patch in the overlay beats `images` in the base.
- **`replacements` sees prefixes and namespaces of its own layer, but not of a layer above it, and never the hash suffix.** More on this below.
- **`patches` runs before the prefix is added.** Write the name as the base has it.
- **Moving from `patchesJson6902` to `patches` moves the patch from position 8 to position 2.** If the patch touches labels, annotations or names, compare the outputs.

### How names are remembered

Before a transformer changes a name or a namespace, Kustomize writes the old values into temporary annotations such as `internal.config.kubernetes.io/previousNames`. They travel with the object through all layers and are removed at the end. An object therefore has an *original* identity, any number of intermediate ones, and a *current* one. An identity is group, version, kind, name and namespace, and a missing namespace counts as `default`.

This memory has three users: patches without a target, `replicas` and generator merges look an object up by any of its identities; selectors look at some of them; and the reference repair in step 8 translates old names into new ones.

### The order of the output

The default is called `legacy`: Namespaces first, then other kinds that many objects depend on, such as CustomResourceDefinitions, ServiceAccounts, roles, ConfigMaps, Secrets and Services, then the workloads, and webhook configurations last. Kinds that are not on the list stand between Deployments and similar kinds and the webhooks. To keep the order of the files:

```yaml
sortOptions:
  order: fifo
```

`fifo` means "first in, first out". The field is read only in the kustomization at the top of the build. The order helps `kubectl apply`, which sends objects one by one, but it is no dependency management: nothing waits until a CustomResourceDefinition is ready ([[06 - Declarative Management and Server-Side Apply]]).

## Patches

A patch changes objects that already exist in the list. The `patches` field accepts two formats, and Kustomize finds out by itself which one it has.

### Strategic merge patches

A **strategic merge patch** is a partial object. It looks like the manifest, with only the fields that change:

```yaml
patches:
  - path: resources.yaml
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: web
      spec:
        template:
          spec:
            terminationGracePeriodSeconds: 60
```

`path` names a file. `patch` holds the text inline. Exactly one of the two must be set. Maps are merged, plain values are replaced, and `null` deletes a field.

### JSON 6902 patches

A **JSON patch** (RFC 6902, an internet standard) is a list of operations on paths:

```yaml
patches:
  - target:
      group: apps
      version: v1
      kind: Deployment
      name: web
    patch: |-
      - op: test
        path: /spec/template/spec/containers/0/name
        value: web
      - op: add
        path: /spec/template/spec/containers/0/args/-
        value: --verbose
      - op: remove
        path: /spec/template/spec/nodeSelector/disktype
      - op: replace
        path: /metadata/labels/app.kubernetes.io~1version
        value: "1.5.0"
```

`-` at the end of a path means "append". A `/` inside a key is written `~1`. List elements are addressed by position only, and an operation on a path that does not exist fails the build. The `test` line stops the build when position 0 is no longer the container you meant.

| Question | Strategic merge | JSON 6902 |
|---|---|---|
| Easy to read in a review | Yes, it looks like the manifest | Less so |
| Change one element of a keyed list | Yes, by key | By position |
| Append to a list without keys (`args`, `tolerations`) | No, it replaces the list | Yes, with `/-` |
| Custom resources | Lists are replaced unless you supply a schema | Works the same everywhere |
| `target` | Optional | Required |

### How a patch finds its target

**Without `target`**, a strategic merge patch is matched by its own `apiVersion`, `kind`, `metadata.name` and namespace, against any identity that the object has had. There must be exactly one match. Otherwise the build fails with `no resource matches strategic merge patch ...`.

The namespace is part of the identity, and this explains a common puzzle. If the base sets the namespace with the `namespace:` field, the object was once without a namespace, and a patch without one still matches. If the base file itself contains `metadata.namespace: shop`, the object never had another namespace, so the patch must contain `namespace: shop` too.

**With `target`**, the patch goes to every object that matches all given fields:

```yaml
patches:
  - path: add-security-context.yaml
    target:
      kind: Deployment|StatefulSet
      labelSelector: app.kubernetes.io/part-of=shop
```

- `group`, `version`, `kind`, `name` and `namespace` are regular expressions (search patterns) that must match the whole value. `web` does not match `web-admin`, and `web.*` matches both.
- `labelSelector` and `annotationSelector` use the usual selector syntax ([[07 - Namespaces, Labels, Annotations and Selectors]]).
- The name inside a strategic merge patch is then required but ignored.
- A file with several strategic merge patches cannot be combined with `target`.

> [!warning] A target that matches nothing is silent
> With `target`, a selection of zero objects is not an error, for both patch formats (derived from `PatchTransformer.go`). A renamed Deployment in the base can therefore remove your security patch from the output without any message. Prefer patches without `target` for single objects, because they fail loudly, and check the output in your pipeline.

By default a strategic merge patch cannot change the name or kind of its object: both are only an address. `allowNameChange: true` and `allowKindChange: true` under `options` permit it. It can never change the namespace. A JSON 6902 patch has none of these limits, because it edits the paths that you give it.

### How lists merge

A strategic merge needs to know, for each list, whether its elements have a **merge key**. The idea is explained in [[06 - Declarative Management and Server-Side Apply]]. The API server reads the keys from its own types. Kustomize runs without a server, so it carries a copy of the Kubernetes OpenAPI schema (the machine-readable description of all types) in its program file. In v5.8.3 this copy is from **Kubernetes v1.21.2**.

| List | Merge key in Kustomize |
|---|---|
| `containers`, `initContainers`, `volumes`, `env`, `imagePullSecrets` of a pod | `name` |
| container `volumeMounts` | `mountPath` |
| container `ports` | `containerPort` and `protocol` |
| Service `ports` | `port` and `protocol` |
| `topologySpreadConstraints` | `topologyKey` and `whenUnsatisfiable` |
| `args`, `command`, `envFrom`, `tolerations`, Ingress `rules`, Role `rules` | None: the patch replaces the whole list |

Three consequences are easy to miss.

**Elements from the patch come first.** Kustomize puts the elements that the patch mentions at the front of the list, and the others behind them. For most lists the order has no meaning. For `env` it has: a variable that uses `$(OTHER)` must come after `OTHER`, and the Kubernetes documentation says so explicitly. If a patch touches `URL` with the value `http://$(HOST)` and leaves `HOST` alone, `URL` moves in front of `HOST`, and the container receives the literal text `$(HOST)`. List `HOST` in the patch as well, before `URL`.

**Fields newer than v1.21 have no merge key.** An example is `resourceClaims` in the pod spec. The API server merges it by `name`. For Kustomize the field is unknown, so a patch replaces the whole list (derived from the embedded schema and `kyaml/yaml/schema/schema.go`).

**Switching a volume type needs an explicit `null`.** The API server can clear the old type by itself with the `retainKeys` strategy. Kustomize implements only the merge part. To turn an `emptyDir` into a claim, write `emptyDir: null` beside `persistentVolumeClaim`.

### Custom resources

For a custom resource Kustomize has no schema. It then **replaces every list in a strategic merge patch**, also a list whose elements have a `name`. If your custom resource contains a pod template and you patch only `image` of one container, the output has a container with `name` and `image`, and nothing else. A test in the project shows exactly this result.

You have three ways out:

1. Use a JSON 6902 patch. It does not need a schema.
2. Repeat the complete list in the patch.
3. Supply a schema that contains `x-kubernetes-patch-merge-key` and `x-kubernetes-patch-strategy` for the lists:

```yaml
openapi:
  path: schema.json
```

`kustomize openapi fetch` downloads the schema of the current cluster. A CustomResourceDefinition usually does not carry the two patch extensions, so you have to add them to the file. Two details, derived from `kyaml/openapi/openapi.go`: the file is used *instead of* the built-in schema for merging, so keep the definitions of built-in types in it, and only one schema is active in a build. If the top kustomization sets `openapi`, its choice wins.

### Deleting with a patch

The directive `$patch` changes what a strategic merge patch does with a map, a list element or a whole object:

| Goal | Write |
|---|---|
| Delete one field | `field: null` |
| Delete one list element | The element with its merge key and `$patch: delete` |
| Replace a map instead of merging it | `$patch: replace` inside the map |
| Replace a keyed list | An extra element `- $patch: replace` in the list |
| Delete the whole object | `$patch: delete` at the top level of the patch |

```yaml
patches:
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: web
      spec:
        template:
          spec:
            containers:
              - name: debug-sidecar
                $patch: delete
  - patch: |-
      $patch: delete
      apiVersion: policy/v1
      kind: PodDisruptionBudget
      metadata:
        name: web
```

`$patch` is the only directive that the merge code implements (`kyaml/yaml/merge2/smpdirective.go`). The others that kubectl sends, such as `$setElementOrder`, have no meaning here. The reference for the older `patchesStrategicMerge` field recommends putting all deletions for one object into a single patch.

## Names, namespaces, labels and annotations

### `namePrefix` and `nameSuffix`

Both change `metadata.name` of every object in the list, including generated ones. Three kinds are skipped: `CustomResourceDefinition`, because its name is defined by its group and plural, `APIService`, for the same reason, and `Namespace`.

Renaming alone does not make two variants independent. If `dev-web` and `prod-web` live in one namespace and both pod templates still carry only `app: web`, the Service `dev-web` selects the pods of both. Use separate namespaces, or add a label with `includeSelectors: true`.

### `namespace`

`namespace: shop-prod` sets `metadata.namespace` on all namespaced objects and overrides existing values. It also:

- renames core `v1` `Namespace` objects in the list to `shop-prod`. Two Namespace objects in one kustomization therefore collide;
- sets the namespace in the Service references of `APIService` objects and CustomResourceDefinition conversion webhooks;
- sets it on RoleBinding and ClusterRoleBinding subjects named `default`. Subjects that refer to a ServiceAccount *in the same build* are updated later, by the reference repair. Subjects from elsewhere keep their namespace.

For "all namespaced objects" Kustomize must know what is namespaced. It looks this up in its built-in schema plus a small list. A cluster-scoped kind that it does not know, such as a cluster-scoped custom resource or a newer built-in kind like `DeviceClass`, gets a `metadata.namespace` that does not belong there. The API server clears the field when it stores a cluster-scoped object (`staging/src/k8s.io/apiserver/pkg/registry/rest/meta.go`), so an apply works, but tools that compare files with the cluster may show a difference.

> [!warning] Objects from Helm charts are not touched by `namespace`
> Since v5.8.0 the value of `namespace` is passed to Helm as the release namespace, and the namespace transformer skips objects that came from a chart. A chart template that does not write `metadata.namespace` therefore produces an object without a namespace, although your kustomization sets one. `kubectl apply` then puts it into the namespace of your current context. Check the output for objects without a namespace.

### `labels`

```yaml
labels:
  - pairs:
      app.kubernetes.io/part-of: shop
  - pairs:
      environment: prod
    includeTemplates: true
  - pairs:
      variant: blue
    includeSelectors: true
```

| Setting | Where the label goes |
|---|---|
| Neither (default) | `metadata.labels` only |
| `includeTemplates: true` | Also the pod templates of workloads |
| `includeVolumeClaimTemplates: true` | Also the claim templates of a StatefulSet |
| `includeSelectors: true` | All of the above, and the selectors of workloads and Services, plus existing selectors in PodDisruptionBudgets, NetworkPolicies, and the affinity rules and spread constraints of Deployments and StatefulSets |
| `fields` | Extra paths that you name yourself |

The difference matters on a live system:

- A label on `metadata` changes nothing at run time.
- A label in the pod template changes the template, so it triggers a rollout ([[04 - ReplicaSets and Deployments]]).
- A label in a selector **cannot be added to an existing Deployment**. The selector of an `apps/v1` Deployment is immutable, and the API server rejects the update. You would have to delete and re-create the object.

> [!warning] Decide about `includeSelectors` before the first deployment
> This also explains why the older field `commonLabels` is deprecated. It always writes into selectors. Somebody adds a harmless "team" label, and the next apply fails on every Deployment. Worse, `spec.selector` of a Service is created if it is missing. A Service that has no selector on purpose, because you manage its EndpointSlices yourself, gets one (derived from the default field list in `commonlabels.go`).

### `commonAnnotations`

It adds annotations to `metadata.annotations` of every object *and* to all pod templates. There is no switch for the second part. An annotation that changes with every build, such as a commit ID, therefore restarts every workload each time.

## Images and replicas

```yaml
images:
  - name: registry.example.com/web
    newTag: "1.5.0"
  - name: postgres
    newName: registry.example.com/mirror/postgres
    digest: sha256:24a0c4b4a4c0eb97a1aabb8e29f18e917d05abfe1b7a7c07857230879ce7d3d3
replicas:
  - name: web
    count: 4
```

**`images`** looks for the image name without tag and digest, and it must match completely: `web` does not match `registry.example.com/web`. It works on `containers` and `initContainers` at any depth and in any kind except CustomResourceDefinitions, so it also reaches pod templates inside custom resources. Image volumes are covered as well. A field such as `spec.image` in a custom resource is not, unless you add its path under `images` in a `configurations` file. `newTag` replaces the tag and drops an existing digest, and `digest` replaces the digest and drops an existing tag. If both are set, both are written. An entry that matches no image is silent. Quote tags that look like numbers. `newTag: 1.10` is a number in YAML, the field expects text, and the build fails.

**`replicas`** matches by name, original or changed, and sets `spec.replicas` on a Deployment, ReplicaSet, StatefulSet or ReplicationController. An entry that matches nothing is an error. Do not set a count for a workload that a HorizontalPodAutoscaler scales. Remove `replicas` from the manifest instead, because every apply would reset the autoscaler's value ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]).

## Generated ConfigMaps and Secrets

### The generators

```yaml
configMapGenerator:
  - name: web-config
    literals:
      - LOG_LEVEL=info
      - GREETING=hello
    files:
      - nginx.conf
      - app.toml=config/app-production.toml
    envs:
      - defaults.env
secretGenerator:
  - name: web-tls
    type: kubernetes.io/tls
    files:
      - tls.crt
      - tls.key
```

- `literals`: each entry is one key and value.
- `files`: each file becomes one key. The key is the file name, or the part before `=`.
- `envs`: each `KEY=value` line of the file becomes one key.

A `secretGenerator` reads plaintext files. They must not be in Git. The options are described in [[08 - Secrets Management and Encryption at Rest]].

### The hash suffix, and why it triggers a rollout

The name of a generated object ends with a hash of its content, for example `web-config-758kt8k87t`. The reason is a gap in Kubernetes. A Deployment rolls out only when its pod template changes. The template contains the *name* of the ConfigMap, not its data. If you edit the data in place, running containers keep their old environment variables, and nothing restarts ([[09 - ConfigMaps, Secrets and the Downward API]]).

With the hash, the chain is complete:

1. You change a value. The content hash changes.
2. The generated object gets a new name. In the cluster this is a *new* ConfigMap beside the old one.
3. Kustomize writes the new name into the pod template.
4. The template has changed, so the Deployment controller starts a normal, gradual rollout.
5. The old ReplicaSet still refers to the old ConfigMap, so a rollback works.

The hash is the first ten characters of a SHA-256 sum over kind and data (for a Secret also the type), with some characters exchanged. Labels, annotations and the name do not count. It is computed at the very end of the build, so patches to the data are included.

The price: **old objects stay behind.** Every change leaves a ConfigMap in the cluster, and Kustomize cannot delete it. You need pruning ([[06 - Declarative Management and Server-Side Apply]]) or a GitOps tool, and it should not delete versions that you may want to roll back to.

### Options

`generatorOptions` applies to all generators of the same kustomization, and `options` to a single one:

```yaml
generatorOptions:
  labels:
    generated: "true"
  immutable: true
```

`immutable: true` fits the hash well, because the content under one name never changes. `disableNameSuffixHash: true` switches the hash off. It is needed when something outside the build must know the exact name. You then lose the rollout trigger. A global `true` for either setting cannot be turned off for a single generator.

### Changing a generated object in an overlay

`behavior` says what a generator does with an object of the same name that already exists in the list:

| `behavior` | The object exists | The object does not exist |
|---|---|---|
| `create` (default) | Error | Created |
| `merge` | Keys are combined, the overlay wins | Error |
| `replace` | All data is replaced, labels and annotations are merged | Error |

The hash after a merge follows both sides: the result has a suffix only if the existing object *and* the new generator want one. A common trap follows from this. If the base has a plain ConfigMap file under `resources`, and the overlay merges into it with a generator, the result has **no hash**, and a change does not trigger a rollout (derived from `CopyMergeMetaDataFieldsFrom` in `api/resource/resource.go`). Use a generator in the base as well.

## Name references

### How a reference is repaired

After the hash step, Kustomize goes through a list of known reference fields. An entry says, for example: "the field `spec/template/spec/volumes/configMap/name` of a Deployment names a ConfigMap." If the value in the field is an *earlier* name of an object in the build, it is replaced by the current name. Candidates must be in the same namespace, with exceptions for cluster-scoped objects and ServiceAccounts. If two candidates are left, names with the same prefixes and suffixes are preferred. If it is still unclear, the build fails with `found multiple possible referrals`.

So you always write the original name:

```yaml
envFrom:
  - configMapRef:
      name: web-config
```

If no object in the build ever had this name, the field stays as it is, without a message. This is correct for objects that somebody else manages, and it hides typing errors.

### What is covered, and what is not

| Covered by default | Not covered |
|---|---|
| ConfigMap and Secret names in Pods, Deployments, ReplicaSets, StatefulSets, DaemonSets, Jobs and CronJobs: volumes, projected volumes, `env`, `envFrom`, `imagePullSecrets` (Secrets) | Names in `args`, `command`, `env` values or inside ConfigMap data |
| Service names in Ingress backends, StatefulSet `serviceName`, webhook configurations, APIServices | Service names in Gateway API routes |
| ServiceAccount, Role, ClusterRole, PersistentVolumeClaim, StorageClass and PriorityClass names in the usual fields | Any reference in a custom resource |
| `scaleTargetRef` of a HorizontalPodAutoscaler for Deployments, ReplicaSets, StatefulSets | Targets of autoscalers that are custom resources |
| `resourceNames` in Roles for ConfigMaps and Secrets | Hostnames built from a Service name |

The complete list is `api/internal/konfig/builtinpluginconsts/namereference.go`. You can add entries. This file teaches Kustomize that an HTTPRoute refers to Services:

```yaml
# routes-config.yaml
nameReference:
  - kind: Service
    version: v1
    fieldSpecs:
      - group: gateway.networking.k8s.io
        kind: HTTPRoute
        path: spec/rules/backendRefs/name
```

```yaml
configurations:
  - routes-config.yaml
```

The path separates fields with `/`, and lists are walked through automatically. Such a file can also extend the lists for `images`, `replicas`, `namespace`, `labels` and `commonAnnotations`. Entries from a base travel up to the overlays. The `crds` field has the same purpose for references: it reads an OpenAPI definition with annotations such as `x-kubernetes-object-ref-kind`. It does not accept an ordinary CustomResourceDefinition manifest for this purpose.

## Replacements

A **replacement** copies one value into other fields. Use it for everything that the reference repair does not cover.

```yaml
replacements:
  - source:
      kind: Service
      name: web
      fieldPath: metadata.name
    targets:
      - select:
          kind: Deployment
          name: worker
        fieldPaths:
          - spec.template.spec.containers.[name=worker].env.[name=WEB_HOST].value
```

| Part | Rules |
|---|---|
| `source` | Must match exactly one object, by exact values. `fieldPath` defaults to `metadata.name` |
| `sourceValue` | A fixed text instead of a source |
| `targets[].select` | Which objects to change. The fields are regular expressions. Required |
| `targets[].reject` | Exceptions |
| `fieldPaths` | Where to write. `[name=x]` selects a list element, `*` selects all, a number selects by position. A dot inside a key is written `\.` or the key is put into brackets |
| `options.create` | Create the field if it is missing. Otherwise a missing field is an error |
| `options.delimiter`, `options.index` | Replace only one part of the text, for example one label of a hostname |

A replacement can also live in its own file, with `- path: file.yaml`. Since v5.8.0 a target path can continue *into* a JSON or YAML text: `data.config\.json.server.host` changes one value inside the JSON document stored under the key `config.json`.

> [!warning] A replacement copies the value as it is at that moment
> It runs in its own layer, before higher layers and before the hash. The project's tests show three cases: a prefix added by an overlay does not reach a value that the base has already copied, nor does a namespace from an overlay, and the copied name of a generated ConfigMap lacks the hash suffix. Put replacements into the top layer, after everything they depend on.

An object that exists only to carry values can be marked with the annotation `config.kubernetes.io/local-config: "true"`. It takes part in the build and is left out of the output. That gives you one place for values which several objects need.

### The older `vars`

`vars` is the deprecated predecessor. It defines a name, and the text `$(NAME)` in certain fields is replaced. It has one advantage: it is resolved at the end of the build, so it sees all prefixes and suffixes. Its disadvantages are the reason for its replacement. The manifests contain placeholders and are no longer valid on their own, it works only in a fixed list of fields, and the syntax is the same as the one Kubernetes uses for environment variables in `args`. `kustomize edit fix --vars` converts it. The documentation calls this experimental and warns that it can rewrite many files.

## Helm charts inside a kustomization

Kustomize can render a Helm chart (a package of templates, see [[02 - Helm]]) and treat the result like any other generated objects:

```yaml
helmCharts:
  - name: example-app
    repo: https://charts.example.com
    version: 3.1.3
    releaseName: shop
    namespace: shop
    valuesFile: values.yaml
    valuesInline:
      replicaCount: 3
    includeCRDs: true
```

What happens (`HelmChartInflationGenerator.go`):

1. The build needs `--enable-helm`. Without it, it stops with `must specify --enable-helm`.
2. Kustomize runs the external program `helm` (version 3 or 4, chosen with `--helm-command`).
3. If the chart is not in the chart directory, `helm pull` downloads it. The place is `charts/<name>-<version>/<name>` when both `repo` and `version` are given. If it is already there, it is **used as found**, without a check of its version.
4. `valuesInline` is combined with the values file. `valuesMerge` is `override` (default: inline wins), `merge` (the file wins) or `replace` (inline only).
5. `helm template` renders the chart, and the objects enter the list. All transformers except `namespace` apply to them.

Limits you should know:

- **There is no Helm release.** `helm list`, `helm rollback` and `helm upgrade` know nothing about these objects.
- **Hooks become ordinary objects.** Chart hooks are jobs that Helm runs at certain moments, for example before an upgrade. In the output they are plain manifests. `skipHooks: true` leaves them out.
- **`includeCRDs` is `false` by default.** The chart's CustomResourceDefinitions are then missing.
- **Random values change with every build**, if a chart generates passwords in its templates. Each apply would then replace the password.
- **Your Helm configuration is not used.** Kustomize gives Helm a temporary configuration directory, unless `helmGlobals.configHome` names one. Repository logins stored in your own configuration directory are therefore not found.
- **The feature is deliberately small.** The documentation accepts only bug fixes, security fixes and fields that correspond to flags of `helm template`, and rules out authentication for private repositories.

**Rule of thumb:** use this for a chart that needs one or two patches which its values do not offer. If you need hooks, rollbacks or tests, use Helm itself. To test the choice, render the chart both ways and compare.

## Remote resources

An entry in `resources` or `components` can be a Git URL, and the build target itself can be one too:

```yaml
resources:
  - https://github.com/example-org/platform//bases/web?ref=6f1c0d5e9b7a4c3d2e1f0a9b8c7d6e5f4a3b2c1d
  - https://raw.example.com/example-org/tools/v1.2.0/deployment.yaml
```

`//` separates the repository from the directory inside it. The parameters are:

| Parameter | Default | Meaning |
|---|---|---|
| `ref` | The remote's default branch | A branch, a tag or a *full* commit hash |
| `timeout` | 27 s | Limit for each Git command |
| `submodules` | `true` | Also clone Git submodules |

Kustomize runs your installed `git`: it creates a temporary directory, fetches the single revision with depth 1, checks it out, and removes the directory at the end. It uses the Git credentials of the user who runs the build. Nothing is cached between builds, so the same repository in ten overlays is fetched ten times. An HTTP or HTTPS URL is first requested as a plain file.

**Reproducibility.** A branch, or no `ref` at all, means that the same commit of *your* repository gives a different output tomorrow. A tag can be moved. Only a full commit hash fixes the content. There is no lock file and no checksum, and a plain file URL is not verified in any way.

**Security.** A remote base decides what you apply to your cluster. It can add a ClusterRoleBinding as easily as a Service.

- Kustomize confines a cloned repository: its files and local bases must stay inside the clone, also when you have switched the load restrictor off. This protects the files on your machine. It does not protect your cluster.
- A remote base can refer to further remote bases, so pinning the first one does not pin the rest.
- `--enable-alpha-plugins` allows a kustomization to run programs and containers on the build machine, and `--enable-helm` runs Helm. Leave both off for content that you do not control.

**Documented** alternative: the FAQ and the list of eschewed features recommend a fork of foreign configuration, which you update with `git rebase`. **Rule of thumb:** copy a remote base into your repository, so that an update becomes a visible diff in a review. The alpha command `kustomize localize` makes such a copy and rewrites the references. It does not handle Helm and plugin fields.

## Deprecated and removed

| Deprecated | Use instead | In v5.8.3 |
|---|---|---|
| `bases` | `resources` | Warning, still works |
| `commonLabels` | `labels` with `includeSelectors: true` | Warning, still works |
| `patchesStrategicMerge` | `patches` | Warning, still works |
| `patchesJson6902` | `patches` with `target` | Warning, still works |
| `vars` | `replacements` | Warning, still works |
| `imageTags` | `images` | Warning, still works |
| `helmChartInflationGenerator` | `helmCharts`, `helmGlobals` | Converted without a warning |
| `env` in a generator | `envs` | Converted without a warning |
| Flag `--reorder` | `sortOptions` | Deprecated flag |
| Flag `--enable-managedby-label` | `buildMetadata: [managedByLabel]` | Deprecated flag |

`kustomize edit fix` rewrites a file with the new fields, builds it before and after, and tells you if the output differs. For the deprecated fields that have their own reference page, such as `bases` and `vars`, the documentation promises that they will never be removed from `v1beta1`, and that they will not be part of a future `v1`. Fields that are really gone date from v2.0.0: `imageTag` and the `commands` source of `secretGenerator`, which ran programs. They now fail as unknown fields. The release notes of v5.8.0 to v5.8.3 list no removed field.

## What Kustomize does not do

The project keeps a list of "eschewed features", things that it refuses on purpose:

| Refused | Reason given |
|---|---|
| Parameters and templates such as `${VAR}` | The source would no longer be valid YAML that you can apply as it is, and errors would be far from their cause |
| Values from environment variables or build flags | The output should depend only on what is in version control. Use `kustomize edit set image` as a separate, visible step |
| Wildcards for files | Everything that is deployed should be declared explicitly in the kustomization file |
| "Remove" fields, for example for labels | Layers that add are easier to understand than layers that remove. You still have `$patch: delete` and `null` for single cases |

It also does not do the following, which is a consequence of its design:

- It does not validate objects. A misspelled field in a Deployment passes through, and the API server complains later.
- It keeps no state, has no releases and no history. It does not know what it built yesterday, so it cannot delete anything.
- It does not wait, order by readiness or roll back.

KEP-2377 names one more non-goal: a simpler interface in front of the Kubernetes API. You write and read ordinary manifests, not another language.

## In kubectl and as its own program

### Versions

Kustomize has been part of kubectl since v1.14. Until v1.20 it stayed at the very old v2.0.3, and many blog posts still warn about this. Now it is updated regularly. `kubectl version --client` prints a line `Kustomize Version`. kubectl v1.38.0 contains **v5.8.3**.

A proposal to remove Kustomize from kubectl (KEP-4706) was **rejected** in 2024, because it is so widely used.

### What differs

| | `kustomize build` | `kubectl kustomize` | `kubectl apply -k` and other `-k` |
|---|---|---|---|
| Result | Prints YAML | Prints YAML | Sends the objects to the API server |
| Engine in v1.38 | v5.8.3 | v5.8.3, the same build command | v5.8.3, as a library with default options |
| `--enable-helm`, `--load-restrictor`, `--enable-alpha-plugins`, `--output` | Yes | Yes | No |
| `--enable-exec` for function programs | Yes | No | No |
| Order | `sortOptions`, otherwise `legacy` | The same | The same |
| `edit`, `create`, `localize`, `openapi` commands | Yes | No | No |

`-k` works with `apply`, `get`, `describe`, `diff`, `delete` and other commands that accept `-f`, but not together with `-f`. A kustomization that needs a flag cannot use it. Build first and pipe the result:

```bash
kustomize build --enable-helm overlays/prod | kubectl apply --server-side -f -
```

With `-k` and `sortOptions` in the file, a warning about the flag `--reorder` appears although you did not use it. kubectl always requests the legacy order internally, the file wins, and the message can be ignored (derived from `kustomizevisitor.go` and `kustomizer.go`).

**Rule of thumb:** pin one version of the standalone program in your pipeline and use it everywhere, also on laptops. The GitOps controller has its own version too, so compare that as well. To test an upgrade, build all overlays with both versions and compare the outputs.

For Kustomize inside Argo CD (its version, build options and overrides), see [[00 - How to Read This Book]]. For the use of `-k` with contexts and namespaces, see [[05 - kubectl and kubeconfig]].

## Worked examples

> [!info] These examples are illustrative
> They were derived by hand from the v5.8.3 source, as described at the top. Nothing was run.

### Example 1: a base and an overlay, step by step

```text
web/
  base/
    kustomization.yaml
    deployment.yaml
    service.yaml
  overlays/prod/
    kustomization.yaml
    memory.yaml
```

`base/deployment.yaml` and `base/service.yaml`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 2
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
          envFrom:
            - configMapRef:
                name: web-config
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
---
apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  selector:
    app: web
  ports:
    - port: 80
      targetPort: 8080
```

`base/kustomization.yaml`:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deployment.yaml
  - service.yaml
configMapGenerator:
  - name: web-config
    literals:
      - LOG_LEVEL=info
      - GREETING=hello
```

`overlays/prod/kustomization.yaml`:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base
namespace: shop-prod
namePrefix: prod-
labels:
  - pairs:
      environment: prod
    includeTemplates: true
images:
  - name: registry.example.com/web
    newTag: "1.5.0"
replicas:
  - name: web
    count: 4
configMapGenerator:
  - name: web-config
    behavior: merge
    literals:
      - LOG_LEVEL=warn
patches:
  - path: memory.yaml
```

`overlays/prod/memory.yaml`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  template:
    spec:
      containers:
        - name: web
          resources:
            requests:
              memory: 256Mi
```

The build of `overlays/prod`:

| Step | Layer | What happens | State |
|---|---|---|---|
| 1 | base | Reads two files | Deployment `web`, Service `web` |
| 2 | base | The generator adds a ConfigMap and marks it "needs a hash" | + ConfigMap `web-config` with `info`, `hello` |
| 3 | base | No transformers. The list goes to the overlay | 3 objects |
| 4 | prod | The generator finds `web-config` and merges | `LOG_LEVEL: warn`, `GREETING: hello` |
| 5 | prod | `patches`: the Deployment `web` is found, the container is matched by `name` | Memory 256Mi, CPU stays 100m |
| 6 | prod | `namespace` | All three in `shop-prod` |
| 7 | prod | `namePrefix`. The old names are remembered | `prod-web`, `prod-web`, `prod-web-config` |
| 8 | prod | `labels` | On all objects and in the pod template, not in selectors |
| 9 | prod | `replicas`: `web` is found by its earlier name | 4 |
| 10 | prod | `images` | `registry.example.com/web:1.5.0` |
| 11 | top | Hash of the final data | `prod-web-config-bg9h65b2f2` |
| 12 | top | Reference repair: `web-config` in `envFrom` is an earlier name of the ConfigMap | The new name is written |
| 13 | top | Legacy order | ConfigMap, Service, Deployment |

The output. Fields are sorted alphabetically, because the printer goes through JSON:

```yaml
apiVersion: v1
data:
  GREETING: hello
  LOG_LEVEL: warn
kind: ConfigMap
metadata:
  labels:
    environment: prod
  name: prod-web-config-bg9h65b2f2
  namespace: shop-prod
---
apiVersion: v1
kind: Service
metadata:
  labels:
    environment: prod
  name: prod-web
  namespace: shop-prod
spec:
  ports:
  - port: 80
    targetPort: 8080
  selector:
    app: web
---
apiVersion: apps/v1
kind: Deployment
metadata:
  labels:
    environment: prod
  name: prod-web
  namespace: shop-prod
spec:
  replicas: 4
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
        environment: prod
    spec:
      containers:
      - envFrom:
        - configMapRef:
            name: prod-web-config-bg9h65b2f2
        image: registry.example.com/web:1.5.0
        name: web
        resources:
          requests:
            cpu: 100m
            memory: 256Mi
```

There is no Namespace object `shop-prod` in the output. The field `namespace` does not create one.

### Example 2: one changed value

You change `LOG_LEVEL=warn` to `LOG_LEVEL=debug` in the overlay and apply again.

| Data | Suffix |
|---|---|
| `GREETING=hello`, `LOG_LEVEL=info` | `758kt8k87t` |
| `GREETING=hello`, `LOG_LEVEL=warn` | `bg9h65b2f2` |
| `GREETING=hello`, `LOG_LEVEL=debug` | `k675bbfg64` |

1. The build prints a ConfigMap `prod-web-config-k675bbfg64`, and the Deployment refers to it.
2. `kubectl apply -k` creates this ConfigMap. The API server knows no object with this name, so it is a create, not an update.
3. It then patches the Deployment. ConfigMaps come before Deployments in the output, so the ConfigMap exists before the first new pod starts.
4. The pod template has changed. The Deployment controller creates a new ReplicaSet and rolls out gradually.
5. `prod-web-config-bg9h65b2f2` stays in the cluster. `kubectl rollout undo` would bring back the old template, which refers to it.

If you revert the change in Git, the build prints `bg9h65b2f2` again. The same content always gives the same name.

### Example 3: a hostname from two values

A Deployment `worker` in the overlay needs the full DNS name of the Service. The manifest contains a placeholder with the right shape:

```yaml
env:
  - name: WEB_HOST
    value: SERVICE.NAMESPACE.svc.cluster.local
```

In the overlay of example 1, with `worker.yaml` added to `resources`:

```yaml
replacements:
  - source:
      kind: Service
      name: web
      fieldPath: metadata.name
    targets:
      - select:
          kind: Deployment
          name: worker
        fieldPaths:
          - spec.template.spec.containers.[name=worker].env.[name=WEB_HOST].value
        options:
          delimiter: "."
          index: 0
  - source:
      kind: Service
      name: web
      fieldPath: metadata.namespace
    targets:
      - select:
          kind: Deployment
          name: worker
        fieldPaths:
          - spec.template.spec.containers.[name=worker].env.[name=WEB_HOST].value
        options:
          delimiter: "."
          index: 1
```

1. `namespace` and `namePrefix` have already run. The Service is `prod-web` in `shop-prod`, and it is still found under its earlier name `web`.
2. The first replacement splits the value at the dots into `SERVICE`, `NAMESPACE`, `svc`, `cluster`, `local`, and writes `prod-web` to position 0.
3. The second one writes `shop-prod` to position 1.
4. Result: `prod-web.shop-prod.svc.cluster.local`.

Now move both replacements into the base. The first copies `web`, because the prefix does not exist yet. The second fails, because the Service has no namespace yet: ``fieldPath `metadata.namespace` is missing for replacement source``. The first kind of error is the dangerous one, because the build succeeds.

### Example 4: two optional features

```yaml
# components/tls/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1alpha1
kind: Component
patches:
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: web
      spec:
        template:
          spec:
            containers:
              - name: web
                volumeMounts:
                  - name: tls
                    mountPath: /etc/tls
                    readOnly: true
            volumes:
              - name: tls
                secret:
                  secretName: web-tls
```

```yaml
# overlays/staging/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base
components:
  - ../../components/tls
  - ../../components/metrics
namePrefix: staging-
```

The base is loaded first. Then `tls` patches the Deployment `web`, and `metrics` patches the result. Only then does the overlay add its prefix, so both components can use the name `web`. Because the volume list is merged by `name`, the two components can each add a volume without knowing about the other.

## Repository layouts

The layouts below are my summary, and the advice is a **Rule of thumb** in each case. To test a layout, ask: how many files does a new environment need, and can a reviewer see from a diff which environments change?

| Layout | Shape | Good for | Weak point |
|---|---|---|---|
| Base and overlays in the application repository | `deploy/base`, `deploy/overlays/{dev,staging,prod}` | One team, one application | A change to the base reaches all environments at once |
| Base, overlays and components | Adds `deploy/components/*` | Optional features | The order of components matters if they touch the same field |
| Separate configuration repository | One directory for each application, then the environments | GitOps, separate access rights | Code and configuration change in two commits |
| Remote base with a pinned version in each overlay | `resources: [https://...?ref=<commit>]` | Shared platform bases, promotion of the base itself | Network needed for the build, updates must be made in each overlay |
| One branch for each environment | The same files on branches | Rarely a good idea | Branches drift apart, and merges move unwanted changes |

Promotion deserves a decision of its own. In the common layout an image tag moves from overlay to overlay in small commits, which is easy to control. A change to the *base* goes everywhere at once. Ways to handle this: put the change into the `dev` overlay or a component first and move it to the base when it is proven, or pin the base by version. [[03 - GitOps and Progressive Delivery]] covers promotion.

## Good practice

- **Documented:** keep patches small, each with one purpose. They are easier to review and to combine.
- **Documented:** use generators for ConfigMaps, so that a change of content triggers a rollout. Editing a live ConfigMap in place does not restart its users.
- **Documented:** prefer `labels` over `commonLabels`, `patches` over the two older fields, and `replacements` over `vars`.
- **Documented:** set images with `kustomize edit set image` in the pipeline and commit the result, so that Git shows what runs.
- **Rule of thumb:** render every overlay for every pull request, and show the difference of the *output*. A one-line change in a base can affect twenty overlays, and nobody sees that in the source. Test it with a deliberate change to a base.
- **Rule of thumb:** validate the output, not the source, against the API schema and your policies. Kustomize does not do it. Test it with a misspelled field.
- **Rule of thumb:** keep at most three layers. With each further layer it takes longer to find where a value comes from. Test it by asking a colleague to find one.
- **Rule of thumb:** make each base buildable alone, so that you can debug it alone.
- **Rule of thumb:** choose either prefixes or namespaces to separate environments, not both. A prefix lengthens every name and breaks the references that Kustomize does not know.
- **Rule of thumb:** pin remote bases with a full commit hash, or copy them into your repository.
- **Rule of thumb:** when a base needs more than a handful of patches to become useful, it is the wrong base. Change it, or split it.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `may not add resource with an already registered id: ...` | Two entries bring the same object, often two overlays with the same base | Turn optional parts into components, or give the copies different names or namespaces |
| `no resource matches strategic merge patch "..."` | Wrong name, kind or `apiVersion`, or a namespace written in the base file is missing in the patch | Build the base alone and copy the identity from its output |
| The patch has no effect, no error | The `target` matches nothing, or a later transformer sets the same field | Check the selector: the pattern must match the whole name. Check `images` and `replicas` |
| `must specify a target for JSON patch ...` | A JSON 6902 patch without `target` | Add `target` |
| A container in a custom resource lost its fields after a patch | No schema, so the list was replaced | JSON 6902 patch, full list, or `openapi.path` |
| A container receives the text `$(HOST)` | A patch moved the variable in front of the one it uses | List both variables in the patch, in the right order |
| The apply fails: `spec.selector` is immutable | A label was added with `includeSelectors` or `commonLabels` | Remove it from the selectors, or re-create the Deployment in a planned window |
| A changed ConfigMap does not restart the pods | No hash: `disableNameSuffixHash`, or a plain ConfigMap in the base | Use a generator in the base, with the hash |
| New pods do not start, and their events say that a ConfigMap was not found | The reference was not rewritten: a typing error, another namespace, or a field that Kustomize does not know | Compare the names in the output. Add a `nameReference` entry |
| `found multiple possible referrals` | One old name fits several objects in the namespace | Give the objects different original names |
| A value from `replacements` lacks the prefix or hash | The replacement ran in a lower layer, or before the hash | Move it to the top layer. For ConfigMap names use a real reference field |
| `security; file '...' is not in or below '...'` | A file outside the root | Put the file into its own kustomization and list that directory |
| `must specify --enable-helm` | `helmCharts` with `kubectl apply -k`, or a missing flag | Build with the flag and pipe the result |
| Objects of a chart land in the wrong namespace | The templates do not set a namespace, and `namespace:` skips them | Patch the namespace with a JSON 6902 `add` on `/metadata/namespace`, and check the output |
| `external plugins disabled; unable to load external plugin '...'` | A custom generator or transformer without the alpha flag | Avoid it, or enable plugins in a controlled environment only |
| The output changed although Git did not | A remote base without a commit hash, another Kustomize version, or a chart with random values | Pin all three |
| Hundreds of old ConfigMaps | Hashed names without pruning | Prune with a retention that covers your rollbacks |

## Debugging

### Look at the output first

Almost every question is answered by the rendered text. Work from the bottom to the top:

```bash
kustomize build base
kustomize build overlays/prod
kustomize build overlays/prod -o rendered/
kubectl diff -k overlays/prod
```

If the base is right and the overlay is wrong, the fault is in one file. If `rendered/` exists as a directory, `-o` writes one file for each object, which is convenient for a comparison of two versions. `kubectl diff` compares with the cluster and also shows what the API server would add.

To find the responsible field in the overlay, use the transformer table above: remove entries from the end, starting with `replacements`, then `images`, and build again.

### Ask Kustomize where an object comes from

```yaml
buildMetadata:
  - originAnnotations
  - transformerAnnotations
```

`originAnnotations` adds `config.kubernetes.io/origin` with the file, or with the repository and revision for a remote object. `transformerAnnotations` adds `alpha.config.kubernetes.io/transformations` with the list of transformers and the kustomization file in which each one was configured. A transformer that ran is listed even if it did not change this object. The setting is read from the top kustomization. Use it for debugging, and remove it afterwards.

### Questions that lead to the cause

1. **Is it the version?** Run `kustomize version` and `kubectl version --client`, and look up the version of your GitOps tool.
2. **Is the object there at all?** If not, look for `$patch: delete` and for the `local-config` annotation.
3. **Which name did I use?** The original name always works in a patch without `target`, in `replicas` and in references.
4. **Is a reference unknown?** Search the output for the old name: `kustomize build overlays/prod | grep -n web-config`. A hit without a suffix is a field that was not rewritten.
5. **Is it Kustomize or the cluster?** If the output is right, continue with `kubectl apply --server-side --dry-run=server` and the object's events ([[04 - Troubleshooting Workloads]]).

### Where the docs and the code differ

| Topic | What the docs say | What v5.8.3 does | What it means for you |
|---|---|---|---|
| Namespace of chart objects | "Adds namespace to all resources" (Kustomize reference, `namespace`) | Objects from `helmCharts` are skipped (`NamespaceTransformer.go`) | Check charts whose templates set no namespace |
| Charts from OCI registries (registries for container images that also store charts) | Support "will not" be added (reference, `helmCharts`) | A `repo` that begins with `oci://` is pulled (`HelmChartInflationGenerator.go`), and there is a test for it | It works, but the documentation makes no promise |
| Absolute paths to directories | Allowed in `resources` (reference, `resources`) | Refused: `new root '...' cannot be absolute` (`api/internal/loader/fileloader.go`) | Use relative paths |
| Lists in custom resources | A schema is needed for a merge key "other than `name`" or to merge a list (reference, `patches`). This can be read as if `name` worked without one | Without a schema every list is replaced (`kyaml/yaml/schema/schema.go`) | Patching one container of a custom resource loses its other fields |
| Earlier names in a patch target | A patch can use "any of its previous names or kinds" (reference, `patches`) | True without `target`. With `target`, only the original and the current name and only the current kind count (`Select` in `api/resmap/reswrangler.go`) | With `target`, do not use a name from a middle layer |
| `openapi.version` | Example with `v1.20.4` (reference, `openapi`) | Only `v1.21.2` is built in. Others fail with `the specified OpenAPI version is not built in` | Omit the field |
| `local-config` annotation | Value `"true"` (concepts, Local Configuration) | Every value except `"false"` removes the object (`api/resource/factory.go`) | Do not use other values |
| Load restrictor flag | `--load_restrictions none` (glossary) | `--load-restrictor LoadRestrictionsNone` | The FAQ has the current form |
| Example hashes | `example-configmap-1-8mbdf7882g`, and further down `...-g4hk9g2ff8` for the same content (kubernetes.io, Kustomize page) | The name is not part of the hash, so the content gives `g4hk9g2ff8`. By my calculation the first value results when the name is included | Do not compare your output with the examples on that page |
| Feature list | `bases`, `commonLabels`, `patchesStrategicMerge`, `patchesJson6902` and `vars` appear without a note, and `labels` has the type `map[string]string` (same page) | All five print a deprecation warning, and `labels` is a list (`api/types/kustomization.go`) | Follow the Kustomize reference for new files |

## Checklist

- [ ] Every overlay builds without warnings about deprecated fields.
- [ ] The pipeline renders all overlays and shows the difference of the output in each review.
- [ ] The rendered output is validated against the API schema and your policies.
- [ ] One pinned Kustomize version is used in the pipeline, on laptops and by the GitOps tool.
- [ ] Patches with a `target` are checked for an effect.
- [ ] No new label uses `includeSelectors` on workloads that already run.
- [ ] ConfigMaps come from generators, with the hash, and old ones are pruned with a retention period.
- [ ] No plaintext Secret inputs are in Git.
- [ ] Custom resources are patched with JSON 6902 or with a schema.
- [ ] References in custom resources have `nameReference` entries if names change.
- [ ] Replacements are in the top layer.
- [ ] Remote bases use a full commit hash or are copied into the repository.
- [ ] Every namespaced object in the output has the expected namespace, also those from charts.

## Try it yourself

The first two exercises need only the program and a text editor. The last two need a throwaway cluster that you can afford to break.

1. Goal: predict an output. Write a base with a Deployment and an overlay that sets the same image in a patch and in `images`. Write down the result before you build. Then move `images` into the base and predict again.
2. Goal: see where the reference repair stops. Generate a ConfigMap and mention its name in a volume, in a container argument and in an annotation. Observe which of the three names change.
3. Goal: watch the hash at work. Change one value of a generated ConfigMap, apply, and observe the ReplicaSets and the list of ConfigMaps. Then undo the rollout and observe which ConfigMap the pods use.
4. Goal: feel the selector problem. Deploy an application, then add a label with `includeSelectors: true` and apply again. Observe which objects are updated and which are refused.

## Sources

**Kubernetes documentation and source (v1.38)**

- Declarative Management of Kubernetes Objects Using Kustomize: `/docs/tasks/manage-kubernetes-objects/kustomization/`
- Define Dependent Environment Variables: `/docs/tasks/inject-data-application/define-interdependent-environment-variables/`
- Deployments (immutable selector): `/docs/concepts/workloads/controllers/deployment/`
- Well-Known Labels, Annotations and Taints (`config.kubernetes.io/local-config`): `/docs/reference/labels-annotations-taints/`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `staging/src/k8s.io/kubectl/go.mod`, `staging/src/k8s.io/kubectl/pkg/cmd/kustomize/kustomize.go`, `staging/src/k8s.io/kubectl/pkg/cmd/version/version.go`, `staging/src/k8s.io/cli-runtime/pkg/resource/kustomizevisitor.go`, `staging/src/k8s.io/apiserver/pkg/registry/rest/meta.go`, `staging/src/k8s.io/api/core/v1/types.go`

**KEPs**

- KEP-1802: Kustomize Components
- KEP-2377: Kustomize
- KEP-2386: Kustomize Subcommand Integration
- KEP-4706: Deprecate and remove kustomize from kubectl (rejected)

**Kustomize: the GitHub repository `kubernetes-sigs/kustomize` at tag kustomize/v5.8.3**

- Documentation under `site/content/en/docs/`: Concepts (Kustomization File, Local Configuration), Reference (the pages for each field of the Kustomization file, Glossary, Versioning Policy, CLI), Tasks (Labels and Annotations, Namespaces and Names, Build Metadata). Also `site/content/en/contribute/features/eschewedfeatures.md` and `site/content/en/faq/_index.md`
- Examples: `examples/remoteBuild.md`, `examples/components.md`, `examples/configGeneration.md`, `examples/customOpenAPIschema.md`, `examples/chart.md`, and `README.md` for the versions in kubectl
- Types: `api/types/` (`kustomization.go`, `labels.go`, `image.go`, `replacement.go`, `selector.go`, `generatoroptions.go`, `helmchartargs.go`)
- Build: `api/krusty/kustomizer.go`, `api/internal/target/kusttarget.go`, `api/internal/target/kusttarget_configplugin.go`, `api/internal/accumulator/`
- Built-in plugins and filters: `api/internal/builtins/`, `api/filters/`, and the default field lists in `api/internal/konfig/builtinpluginconsts/`
- Objects and hashes: `api/resmap/reswrangler.go`, `api/resource/resource.go`, `api/hasher/hasher.go`
- Merging: `kyaml/yaml/merge2/`, `kyaml/yaml/walk/`, `kyaml/openapi/openapi.go` and the embedded schema in `kyaml/openapi/kubernetesapi/data/`
- Loading: `api/internal/loader/`, `api/internal/git/`
- Tests used to confirm behaviour: `api/krusty/component_test.go`, `multiplepatch_test.go`, `openapicustomschema_test.go`, `replacementtransformer_test.go`, `generatormergeandreplace_test.go`, `transformerannotation_test.go`
- Release notes of v5.7.0 and v5.8.0 to v5.8.3 on GitHub (read 2026-12-28)

## Self-check questions

1. A base sets `images` to tag 1.4.2. The overlay has a patch with tag 1.6.0 and an `images` entry with 1.5.0. Which tag is in the output, and why?
2. Two features are written as overlays on the same base. An environment needs both. What happens, and what is the fix?
3. Why does a change of a generated ConfigMap restart the pods, while an edit of a plain ConfigMap does not?
4. A patch for a custom resource changes only the image of one container, and the container's ports disappear. Why? Name two fixes.
5. You add a team label to all objects. Which setting is safe for running Deployments, and which one makes the apply fail?
6. The base contains a ConfigMap as a plain file. The overlay merges a value into it with `configMapGenerator`. Does the name get a hash?
7. A replacement in the base copies the name of a Service into an environment variable. The overlay sets `namePrefix: prod-`. Which value does the container see?
8. A kustomization with `helmCharts` builds with `kustomize build --enable-helm`, but `kubectl apply -k` refuses it. What do you do?

> [!success]- Answers
> 1. 1.5.0. The base is finished first, so its value is only the input of the overlay. In the overlay, `patches` runs before `images`, so `images` has the last word.
> 2. Each overlay brings a full copy of the base, and the build stops with `may not add resource with an already registered id`. Turn the features into components. They run one after the other on the same list of objects.
> 3. The hash of the content is part of the name, and the name is part of the pod template. A changed template starts a rollout. With a plain ConfigMap the template stays the same.
> 4. Kustomize has no schema for the type, so it does not know a merge key and replaces the whole list. Use a JSON 6902 patch, repeat the full list, or supply a schema with `openapi.path`.
> 5. `labels` without further settings changes only metadata. `includeSelectors: true` changes the immutable selector, and the API server refuses the update. `includeTemplates: true` is accepted but starts a rollout.
> 6. No. The suffix is added only if both the existing object and the generator want it, and a plain file does not. Use a generator in the base too.
> 7. The name without the prefix. The value was copied when the base was built, and it is ordinary text afterwards. The replacement belongs in the overlay.
> 8. `-k` uses the default options and has no flag for Helm. Build with the flag and pipe the output into `kubectl apply -f -`.

**Next:** [[02 - Helm]]
