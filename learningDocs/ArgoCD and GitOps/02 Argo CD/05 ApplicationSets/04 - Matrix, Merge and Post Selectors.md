#argocd #applicationset #multi-cluster #repo-layout

# Matrix, merge and post selectors

> [!abstract] What you will learn
> - How the parameter sets of several generators are combined: side by side at the top level, as a cartesian product with the Matrix generator, or as a keyed override with the Merge generator.
> - Exactly how Matrix combines two parameter sets, which child wins a key conflict, and why the answer depends on whether `goTemplate` is on.
> - How the second Matrix child can use the first child's parameters, and when the controller runs it only once.
> - How Merge joins parameter sets on `mergeKeys`, why non-matching sets are dropped, and why duplicate keys stop the whole ApplicationSet.
> - The two-level nesting limit, how the CRD and the code enforce it, and what a third level does.
> - How post selectors filter parameter sets, where you can put them, and how they see nested Go template parameters.
> - How to debug a combination that produces the wrong set of Applications.

## The problem

Ravi runs the platform team. The add-ons repository `https://git.example.com/platform/addons.git` has one directory per add-on under `addons/`: `cert-manager`, `external-dns`, `metrics-server`, and a `sandbox` directory that people use for experiments. Every cluster registered in Argo CD with the label `addons.example.com/enabled: "true"` must get every add-on except `sandbox`. Clusters labelled `tier: critical` need three replicas instead of one.

[[02 - List, Cluster and Git Generators]] gives Ravi a Git directory generator that finds the add-ons and a Cluster generator that finds the clusters. Each alone is not enough. The Git generator knows nothing about clusters, and the Cluster generator knows nothing about add-ons. What he needs is every add-on *times* every cluster, with a per-cluster *override* for critical clusters, and a *filter* that drops `sandbox`. ApplicationSets provide exactly these three operations: the Matrix generator (product), the Merge generator (override) and post selectors (filter). This chapter explains each from the controller's source, including the rules that are easy to get wrong: which value wins a conflict, what happens to parameter sets that do not match, and how deep you can nest.

## How generators combine at the top level

An ApplicationSet's `spec.generators` is a list. The controller handles each entry on its own and concatenates the results: `GenerateApplications` in `applicationset/controllers/template/template.go` loops over `spec.generators`, calls `generators.Transform` for each entry, renders one Application per parameter set, and appends it to a single list. Two top-level generators therefore give you the *union* of their Applications, not a combination. If two parameter sets render to the same Application name, the controller's validation step (`validateGeneratedApplications` in `applicationset/controllers/applicationset_controller.go`) keeps the first and reports the second as `ApplicationSet <name> contains applications with duplicate name: <app>`.

To *combine* parameter sets, so that one Application uses values from two sources, you need a combination-type generator: Matrix or Merge.

```mermaid
flowchart LR
  subgraph TOP["spec.generators (union)"]
    G1["generator 1"] --> R1["Applications from 1"]
    G2["generator 2"] --> R2["Applications from 2"]
  end
  subgraph MX["matrix (product)"]
    A["child A: n sets"] --> P["n x m sets"]
    B["child B: m sets per A set"] --> P
  end
  subgraph MG["merge (keyed override)"]
    BASE["base: n sets"] --> J["n sets, overridden where keys match"]
    OV["overrides"] --> J
  end
```

## The Matrix generator

### The product

A Matrix generator has exactly two children in `matrix.generators`. `MatrixGenerator.GenerateParams` in `applicationset/generators/matrix.go` rejects fewer with `found less than two generators, Matrix support only two` and more with `found more than two generators, Matrix support only two`. It runs the first child, then for every parameter set `a` of the first child it runs the second child and combines `a` with every parameter set `b` that comes back. The result has one parameter set per `(a, b)` pair, in the order of the first child's sets.

If either child returns zero parameter sets, the product is empty and the Matrix generates no Applications. That is not an error, and it can delete Applications: see "Empty results delete Applications" below.

### Combining two parameter sets: the template mode decides

How `a` and `b` become one map depends on `spec.goTemplate`, because the two template modes represent parameters differently. With the default fasttemplate mode every parameter is a flat string (`path.basename`, `metadata.labels.env`). With Go templates parameters are nested maps (`.path.basename`, `.metadata.labels.env`). [[05 - ApplicationSet Templates and Go Templates]] explains the two modes.

| Mode | Code | Same key, same value | Same key, different value | Nested maps |
|---|---|---|---|---|
| fasttemplate (`goTemplate` unset or false) | `utils.CombineStringMaps(a, b)` in `applicationset/utils/map.go` | Kept once | Error: `found duplicate key <k> with different value, a: <x> ,b: <y>` | Not applicable: every value is converted to a string with `fmt.Sprintf("%v")` |
| Go template (`goTemplate: true`) | `mergo.Merge(&tmp, b, mergo.WithOverride)`, then `mergo.Merge(&tmp, a, mergo.WithOverride)` | Kept once | **The first child's value wins**, silently | Merged recursively: keys from both are kept, and the first child wins on each conflicting leaf |

The Go template rule is what makes the documented "override" pattern work: put the specific values (one file per stage) in the first child and the global defaults in the second, and the first child's values win (`docs/operator-manual/applicationset/Generators-Matrix.md`, "Overriding parameters from one child generator in another child generator"). The fasttemplate rule is why the same docs page says "The matrix generator will fail if its children produce results containing identical keys with differing values." That sentence is only true in fasttemplate mode. In Go template mode nothing fails, so two Git generators in a Matrix silently overwrite each other's `path` parameters. Use `pathParamPrefix` on one or both, as the docs recommend: with `pathParamPrefix: app` the Go template parameters move under `.app.path` (`buildPathParameters` in `applicationset/generators/repo_path_utils.go`).

> [!warning] A silent overwrite is worse than an error
> In Go template mode a key that both children produce (for example `name`, `server`, `path`, `values`) is overwritten without a message. If the second child's value is the one you meant to use in the template, every generated Application quietly uses the first child's value instead. Prefer distinct keys, `pathParamPrefix`, or a template that reads the key you mean.

### Using the first child's parameters in the second

The second child is interpolated with each parameter set of the first before it runs. `MatrixGenerator.getParams` passes `a` to `Transform`, which calls `InterpolateGenerator` and `Render.RenderGeneratorParams` in `applicationset/utils/utils.go`. Every string field of the second child's spec is rendered as a template with `a` as the data: repository URLs, paths, label selector values, list elements, plugin input. The documented example uses a Git files generator first and a Cluster generator second, whose selector is `kubernetes.io/environment: '{{.path.basename}}'`, so each config file is paired only with the clusters of its environment.

Three rules follow from the code:

- **Order matters.** Only the second child is interpolated. The first child is called with no parameters, so a placeholder in the first child that refers to the second is never filled. A circular dependency is impossible to express.
- **Generator `values` are resolved in two passes.** Cluster, Git and other generators with a `values` map add those values to their own parameters. During Matrix interpolation `RenderGeneratorParams` resolves each value with `missingkey=error` forced on; if a value refers to a key the first child did not produce, the value is left untouched (`isMissingKeyError`) so the second child can fill it later from its own parameters. A value can therefore mix both: `'{{.path.basename}}-{{.name}}'` in a Cluster generator's `values` gets `path.basename` from the first child and `name` from the cluster.
- **A spec without placeholders runs once.** If the second child's spec, serialized to JSON, contains no `{{`, the parameters cannot change it. `specUsesTemplates` detects this, the child runs once, and every iteration gets a deep copy of the result (`deepCopyParams`) so that one combination cannot modify another. A second child that does use placeholders runs once per parameter set of the first child, which for a Git or SCM generator means one call to the repo server or the provider API per set.

### Templates inside a Matrix

A Matrix entry can carry its own `template` that overrides `spec.template` like any generator template ([[05 - ApplicationSet Templates and Go Templates]] covers the merge rule). Templates on the *children* are ignored: `getParams` calls `Transform` with an empty base template and returns only the parameters (`t[0].Params`), so a child's `template` never reaches rendering. The docs list this as a restriction.

### One generator per child entry

Each entry in `matrix.generators` must set exactly one generator type. If an entry sets two (for example `list` and `git`), `GetRelevantGenerators` finds two and `getParams` fails with `found more than one generator in matrix.Generators`. The CRD accepts such an entry; only the controller rejects it. At the top level the same mistake is not an error: `GenerateApplications` renders every generator the entry contains.

## The Merge generator

### A keyed override, not a join

A Merge generator takes two or more children and a list of `mergeKeys`. The first child is the *base*. For each later child, every base parameter set whose merge-key values equal those of one of the child's sets is overridden by that set. In the words of `docs/operator-manual/applicationset/Generators-Merge.md`: "Non-matching parameter sets are discarded. Override precedence is bottom-to-top."

```mermaid
flowchart TB
  B["base child: staging, prod"] --> K1["index by merge keys"]
  O1["child 2: staging only"] --> K2["index by merge keys"]
  O2["child 3: prod only"] --> K3["index by merge keys"]
  K1 --> M1["override base sets that match child 2"]
  K2 --> M1
  M1 --> M2["override base sets that match child 3"]
  K3 --> M2
  M2 --> OUT["output: exactly the base sets, some overridden"]
```

Read precisely, `MergeGenerator.GenerateParams` in `applicationset/generators/merge.go` gives you these rules:

1. **The output has exactly the base child's parameter sets.** A set that appears only in a later child is dropped. A Merge never adds Applications; it only changes the values of Applications the base already produces. If you need "all clusters from either list", use two top-level generators or a Matrix, not a Merge.
2. **Later children win.** Children are applied in order, so child 3 overrides what child 2 set.
3. **Merge keys must be unique inside every child.** `getParamSetsByMergeKey` builds a JSON string of the merge-key values for each set. If two sets of the same child produce the same string, it fails with `the parameters from a generator were not unique by the given mergeKeys, Merge requires all param sets to be unique. Duplicate key was {...}`. This applies to the base and to every override child.
4. **A missing key counts as `null`.** A set without a merge key gets `null` for it. Two such sets in one child collide and fail rule 3; a base set with `null` matches an override set with `null`.
5. **At least two children and at least one key.** Otherwise `found less than two generators, Merge requires two or more` or `no merge keys were specified, Merge requires at least one`.
6. **Children are not interpolated with each other.** Merge passes an empty parameter map to every child, so `{{...}}` placeholders in a Merge child are not filled from another child. Placeholders inside a child's own `values` still work, because each generator fills those from its own parameters.

### Override depth and the Go template trap

In fasttemplate mode the override is `maps.Copy(baseParamSet, overrideParamSet)`: each flat key of the override replaces the same key in the base. In Go template mode it is `mergo.Merge(&base, override, mergo.WithOverride)`, which merges nested maps key by key, so an override `values: {kafka: 'false'}` from a Cluster generator replaces `values.kafka` and keeps `values.redis` from the base.

Merge keys are looked up as top-level keys only: `paramSet[mergeKey]`. In fasttemplate mode that is fine, because parameters are flat and `values.selector` is a real key. In Go template mode the same parameter lives at `paramSet["values"]["selector"]`, so `mergeKeys: [values.selector]` reads `null` for every set and rule 3 fails as soon as a child has two sets. The docs state the restriction: "Merging on nested values while using `goTemplate: true` is currently not supported". With Go templates, merge on a top-level key such as `server` or `name`.

> [!warning] A documented example that does not do what it says in Go template mode
> The first example in `Generators-Merge.md` at v3.6.3 sets `goTemplate: true` and overrides Redis with a List element `values.redis: 'true'`. In Go template mode the List generator passes elements through unchanged (`ListGenerator.GenerateParams` in `applicationset/generators/list.go`), so this adds a top-level key literally named `values.redis`, while the template reads `{{.values.redis}}` from the Cluster generator's nested `values` map. Derived from the code: the production cluster keeps `redis: 'false'`. In fasttemplate mode both the Cluster generator and the List generator produce the flat string key `values.redis`, so the override works there (with the template rewritten in fasttemplate syntax, `{{values.redis}}`). Override nested values with a generator that produces the same nesting, as the second Cluster generator in that example does.

### Output order is not stable

The merged sets are collected by iterating a Go map, so their order changes between reconciles. The controller sorts Applications by name before creating or updating them, so this rarely matters. It does matter for duplicate names: derived from `validateGeneratedApplications`, which keeps the first Application with a given name, a Merge whose template does not include a merge key can keep a different duplicate on each reconcile. Always put the merge key, or something unique per base set, into `metadata.name`.

## Nesting: two levels and no more

A Matrix or Merge can contain another Matrix or Merge, but that inner one may only contain plain generators. The limit exists because CRDs cannot describe recursive types (the comment on `ApplicationSetTerminalGenerator` in `pkg/apis/application/v1alpha1/applicationset_types.go` links the controller-tools issue). It is enforced twice:

- **In the types.** A child entry (`ApplicationSetNestedGenerator`) stores `matrix` and `merge` as raw JSON. `ToNestedMatrixGenerator` and `ToNestedMergeGenerator` decode that JSON into `NestedMatrixGenerator` and `NestedMergeGenerator`, whose children are `ApplicationSetTerminalGenerator`: a type with no `matrix` or `merge` field. Nested combinations also have no `template` field.
- **In the generator registry.** `GetGenerators` in `applicationset/generators/utils.go` gives the top-level Matrix and Merge a registry that includes Matrix and Merge, but the nested ones get only the terminal generators.

A third level is not rejected with a clear message. Derived from the code: `json.Unmarshal` ignores the unknown `matrix` or `merge` key inside a terminal entry, so the entry decodes as empty, `Transform` finds no generator in it, and the parent fails with `child generator generated no parameters`. If you see that error on a deeply nested ApplicationSet, count the levels.

The old `spec.applyNestedSelectors` field is deprecated and ignored: its comment in `applicationset_types.go` says "This field is ignored, and the behavior is always enabled." Selectors on nested children always apply.

## Post selectors

### What they filter

Every generator entry, at any level, accepts a `selector`: a Kubernetes label selector with `matchLabels` and `matchExpressions` (the same format Deployments use to select Pods). It filters the parameter sets the generator produced, treating each parameter set as if it were a set of labels. The docs call it the Post Selector (`docs/operator-manual/applicationset/Generators-Post-Selector.md`).

`Transform` in `applicationset/generators/generator_spec_processor.go` applies it right after the generator returns:

1. The selector is converted with `utils.LabelSelectorAsSelector` from `applicationset/utils/selector.go`. This is a copy of the Kubernetes function with one difference, stated in the code comment: "we do not have any restrictions on label values", so values may contain `:` and `/` and can match cluster URLs. Keys are still validated as Kubernetes qualified names (an optional DNS-subdomain prefix and `/`, then a name of at most 63 characters). An invalid selector fails with `error parsing label selector`.
2. Each parameter set is flattened with `flattenParameters`: nested maps become dotted keys (`path.basename`, `metadata.labels.environment`) and every value is formatted as a string. `normalizeMapForFlatten` first converts `map[string]string` values (such as the Cluster generator's labels and annotations in Go template mode) so that their individual keys appear in the flat form. Without it, a selector on `metadata.labels.environment` could not match in Go template mode.
3. Sets that do not match are dropped. The original, unflattened set is kept for those that match.

The supported operators are `In`, `NotIn`, `Exists` and `DoesNotExist` (any other operator fails with `"<op>" is not a valid pod selector operator`). As in Kubernetes, `NotIn` matches a set that does not have the key at all, and all requirements must match (they are ANDed).

### Where to put the selector

The same selector gives different results depending on where it sits:

| Placement | Filters | Use it to |
|---|---|---|
| On a top-level plain generator | That generator's sets | Drop some list elements, clusters or directories |
| On a Matrix or Merge child | That child's sets, before they are combined | Drop `sandbox` before the product, so it is never paired with any cluster. In a Matrix, a selector on the first child also stops the second child from being called for the dropped sets |
| On the Matrix or Merge entry itself | The combined sets, after the product or merge | Filter on a combination of keys from both children, for example drop `external-dns` only on clusters with `tier: critical` |
| On a child of a nested combination | That innermost child's sets | Same as above, one level down |

Filtering before the product is cheaper: in a Matrix every dropped first-child set is one fewer interpolation and possibly one fewer call to Git or a provider API.

> [!tip] Filter in the generator when you can
> A Cluster generator's own `selector` selects cluster Secrets by their real labels, and the Git generator's `exclude: true` path entries skip directories. Both are evaluated by the generator itself. The post selector is for everything a generator cannot filter natively, and for filtering on combined parameters.

## Empty results delete Applications

A generator that returns no parameter sets is not an error. If a typo in a Git path, a selector that matches nothing, or a label removed from every cluster makes a Matrix child return zero sets, the product is empty, the ApplicationSet desires zero Applications, and with the default `sync` policy the controller deletes every Application it previously generated. An *error* (for example the repo server being unreachable) is different: `Reconcile` stops after `GenerateApplications` fails and neither creates, updates nor deletes anything. [[06 - Controlling Resource Modification and Deletion]] covers the policies that protect against unwanted deletion.

## Example

Ravi's ApplicationSet deploys every add-on directory except `sandbox` to every enabled cluster. A Merge inside the Matrix gives every cluster one replica and info logging, and overrides the replica count for critical clusters. It uses Go templates with `missingkey=error`, so a missing parameter fails rendering instead of producing an empty string.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: platform-addons
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - matrix:
        generators:
          - git:
              repoURL: https://git.example.com/platform/addons.git
              revision: main
              directories:
                - path: addons/*
            selector:
              matchExpressions:
                - key: path.basename
                  operator: NotIn
                  values: ["sandbox"]
          - merge:
              mergeKeys:
                - server
              generators:
                - clusters:
                    selector:
                      matchLabels:
                        addons.example.com/enabled: "true"
                    values:
                      replicas: "1"
                      logLevel: info
                - clusters:
                    selector:
                      matchLabels:
                        addons.example.com/enabled: "true"
                        tier: critical
                    values:
                      replicas: "3"
  template:
    metadata:
      name: '{{.path.basename}}-{{.name}}'
      labels:
        addon: '{{.path.basename}}'
    spec:
      project: platform
      source:
        repoURL: https://git.example.com/platform/addons.git
        targetRevision: main
        path: '{{.path.path}}'
        helm:
          parameters:
            - name: replicaCount
              value: '{{.values.replicas}}'
            - name: logLevel
              value: '{{.values.logLevel}}'
      destination:
        server: '{{.server}}'
        namespace: '{{.path.basename}}'
      syncPolicy:
        automated:
          prune: true
          selfHeal: true
        syncOptions:
          - CreateNamespace=true
```

With three enabled clusters, `in-cluster`, `staging` and `prod`, where only `prod` has `tier: critical`, the controller works through it like this:

1. **First child.** The Git generator finds `addons/cert-manager`, `addons/external-dns`, `addons/metrics-server` and `addons/sandbox`. The child's post selector flattens each set (`path.basename: sandbox`) and drops `sandbox`. Three sets remain.
2. **Second child, once.** The Merge child's spec contains no `{{`, so `specUsesTemplates` returns false and the Merge runs once. Its base Cluster generator returns three sets, each with `values: {replicas: "1", logLevel: info}`. The override returns one set for `prod` with `values: {replicas: "3"}`. Both are keyed by `server`; `prod` matches, and the Go template merge replaces `values.replicas` and keeps `values.logLevel`. The output is three sets.
3. **Product.** Each of the three add-on sets is combined with a deep copy of the three cluster sets. No key appears in both children (`path` comes only from Git; `name`, `server`, `metadata`, `values`, `project` and `nameNormalized` only from the clusters), so nothing is overwritten. Nine sets.
4. **Render and apply.** Nine Applications, from `cert-manager-in-cluster` to `metrics-server-prod`. The three `prod` Applications get `replicaCount=3`.

If someone later adds a fourth child to `matrix.generators`, nothing is generated and the ApplicationSet shows `ErrorOccurred` with `found more than two generators, Matrix support only two`, while the nine existing Applications stay untouched.

> [!info] Built from `docs/operator-manual/applicationset/Generators-Matrix.md`, `Generators-Merge.md` and `Generators-Post-Selector.md`, and from `applicationset/generators/matrix.go`, `merge.go` and `generator_spec_processor.go` at v3.6.3. The ApplicationSet was validated against the CRD at v3.6.3 by this book's checker; the walkthrough was derived from the code and not executed.

## Under the hood

The path from `spec.generators` to parameter sets, in the order the code runs:

1. **`applicationset/generators/utils.go`, `GetGenerators`.** Builds three registries at controller start: terminal generators (List, Clusters, Git, SCMProvider, ClusterDecisionResource, PullRequest, Plugin, Oci), nested generators (terminal plus a Matrix and a Merge that only know the terminal ones), and top-level generators (terminal plus a Matrix and a Merge that know the nested ones). The registry is how the two-level limit is enforced at run time.
2. **`applicationset/controllers/template/template.go`, `GenerateApplications`.** For each top-level entry, calls `Transform(entry, generators, spec.template, appSet, map[string]any{}, client)`. The empty map means top-level generators are never interpolated. On error it records the first error with reason `ApplicationGenerationFromParamsError` and moves on to the next entry; `Reconcile` then refuses to apply anything.
3. **`applicationset/generators/generator_spec_processor.go`, `Transform`.** Parses the entry's selector with `utils.LabelSelectorAsSelector` (a nil selector yields a match-nothing selector, but the filter is only applied when a selector is set). `GetRelevantGenerators` uses reflection to find every non-nil generator field except `Selector`. For each one: `mergeGeneratorTemplate` merges the generator's own template over the base template; if `genParams` is non-empty, `InterpolateGenerator` renders the generator spec with them; `GenerateParams` produces the sets; `flattenParameters` and `selector.Matches` filter them. Errors are logged as `error generating params` and the first is returned.
4. **`applicationset/generators/matrix.go`, `MatrixGenerator.GenerateParams`.** Checks for exactly two children. `getParams(child0, nil)` runs the first child through `Transform` with an empty template. `nestedGeneratorSpec` and `specUsesTemplates` decide whether the second child can be reused. For each first-child set it gets the second child's sets (reused copies or a fresh `getParams(child1, a)`), then combines with `mergo` (Go templates, first child wins) or `CombineStringMaps` (fasttemplate, conflicts are errors).
5. **`MatrixGenerator.getParams`.** Converts a child entry to a full `ApplicationSetGenerator` (`nestedGeneratorSpec`, which decodes nested Matrix and Merge JSON with `getMatrixGenerator` and `getMergeGenerator`), calls `Transform`, and requires exactly one result: zero results is `child generator generated no parameters`, more than one is `ErrMoreThenOneInnerGenerators`.
6. **`applicationset/generators/merge.go`, `MergeGenerator.GenerateParams`.** `getParamSetsForAllGenerators` runs every child through `Transform` with an empty parameter map. `getParamSetsByMergeKey` indexes the base and each override child by the JSON of their merge-key values, failing on duplicates. Matching base sets are overridden with `mergo.Merge(..., mergo.WithOverride)` or `maps.Copy`. The output is built by ranging over the base map.
7. **`applicationset/utils/utils.go`, `Render.RenderGeneratorParams`.** Used for Matrix interpolation. Walks every field of the generator spec with `deeplyReplaceWithFilter` and renders each string. A filter intercepts `Values` maps on generator types that have one (`getFilteredGeneratorTypes`) and resolves them with `missingkey=error`, keeping the original text on a missing-key error.
8. **`GetRequeueAfter` on Matrix and Merge.** Returns the minimum requeue interval of all children, ignoring children that have none. The controller then takes the minimum across all top-level entries (`getMinRequeueAfter`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `ErrorOccurred`: `found more than two generators, Matrix support only two` | A third child in `matrix.generators` | Nest: make one child a Matrix of two |
| `ErrorOccurred`: `found duplicate key <k> with different value` | fasttemplate mode, both Matrix children produce `<k>` with different values (typically two Git generators and `path`) | `pathParamPrefix`, distinct keys, or Go templates if you want first-child-wins |
| Applications use the wrong `server`, `name` or `path` value, no error | Go template mode, both Matrix children produce the key, the first child wins silently | Rename keys, use `pathParamPrefix`, or swap the children |
| `child generator generated no parameters` | A child entry with no generator set, typically a third nesting level that was silently dropped during decoding | Flatten to two levels |
| `found more than one generator in matrix.Generators` | One child entry sets two generator types | One generator per list item |
| `Merge requires all param sets to be unique. Duplicate key was {...}` | Two sets in one Merge child share the merge-key values, or the key is missing from several sets, or a nested merge key in Go template mode reads `null` for all | Choose a key that is unique per set and top-level; in Go template mode do not use dotted merge keys |
| Override has no effect | Override sets do not match any base set on the merge keys (different `server` spelling, trailing slash), or the override writes a flat `values.x` key in Go template mode | Compare the key values exactly; produce the same nesting as the base |
| Applications missing that one override child produces | Merge only keeps base sets | Add them to the base generator, or use a top-level generator or Matrix |
| Second child ignores `{{.key}}` from the first | The consumer is the first child, or the parameter is spelled differently (Go template `.path.basename` vs fasttemplate `path.basename`) | Put the consumer second; match the template mode's syntax |
| Selector drops everything in Go template mode | Selector key does not match the flattened name (for example `labels.env` instead of `metadata.labels.env`), or the value is compared as a string (`"true"`, not `true`) | Inspect the parameters with `argocd appset generate` and use the flattened key |
| `error parsing label selector` | Selector key is not a qualified name (for example a part longer than 63 characters, or an invalid prefix), or `In`/`NotIn` has no values | Shorten or rename the key; supply values |
| All Applications deleted after a repo change | A child started returning zero sets (path typo, selector, missing label), the product became empty, policy `sync` deleted the rest | Fix the input; protect with `create-update` or `preserveResourcesOnDeletion` ([[06 - Controlling Resource Modification and Deletion]]) |
| Duplicate-name error on a different Application each reconcile | Merge output order is random and the template name does not include a unique key | Put the merge key into `metadata.name` |
| Heavy load on the repo server or an SCM API | The second Matrix child uses placeholders, so it runs once per first-child set | Move the fan-out generator first, or remove placeholders so it can run once |

## Debugging

- **Preview the result without applying it.** `argocd appset generate platform-addons.yaml -o yaml` sends the ApplicationSet to the API server's `Generate` call, which runs the same generators and renders the Applications without creating anything (`NewApplicationSetGenerateCommand` in `cmd/argocd/commands/applicationset.go`, `Server.Generate` in `server/applicationset/applicationset.go`). It requires the same RBAC as creating the ApplicationSet, and it refuses an ApplicationSet whose `spec.template.spec.project` is templated (`validateAppSet`). `argocd appset create --dry-run` gives a similar preview. Change one child at a time and compare the output.
- **Read the conditions.** `argocd appset get platform-addons` prints the conditions table; `kubectl -n argocd get applicationset platform-addons -o jsonpath='{.status.conditions}'` shows them raw. Generator and combination errors appear as `ErrorOccurred` with reason `ApplicationGenerationFromParamsError` and `ParametersGenerated` set to `False`. Rendering errors use `RenderTemplateParamsError`. Duplicate names and missing projects use `ApplicationValidationError`. Success is `ResourcesUpToDate` with "All applications have been generated successfully".
- **Controller log lines** (in `argocd-applicationset-controller`): `error generating params` with the generator and error (from `Transform`), `error interpolating params for generator`, `error flattening params`, `error generating application from params` (from `GenerateApplications`), `unable to generate applications: ...` (from `Reconcile`), and `generated N applications` per top-level entry. At debug level the controller logs every generated Application (`apps from generator: ...`).
- **Count before and after a selector.** Temporarily remove a post selector and run `argocd appset generate` again. If the count does not change, the selector key is wrong.
- **Requeue timing.** The controller logs `end reconcile in ...` with the `requeueAfter` field, which is the minimum of all children's intervals.

## When to use each combination

| Goal | Use | Avoid |
|---|---|---|
| Two independent sets of Applications | Two top-level generators | A Matrix (it multiplies them) |
| Every item of A on every item of B | Matrix | A list that enumerates the product by hand |
| Pair each item of A with a subset of B derived from A | Matrix with a placeholder in the second child | Post selectors on the product (they run after the expensive fan-out) |
| Defaults for all, overrides for some | Merge with the defaults as base, keyed by a top-level unique key | Matrix with two lists (conflicting keys error or silently override) |
| Product plus overrides | Matrix with a Merge child (the example) | Three nesting levels |
| Drop a few items | The generator's native filter, else a post selector on that child | A selector on the combined result when a child-level one would do |
| Filter on keys from both sides | Post selector on the Matrix or Merge entry | Two ApplicationSets that overlap |
| Values that are not strings, lists of value files, conditional sync policies | `templatePatch` ([[05 - ApplicationSet Templates and Go Templates]]) | Encoding structure into Merge overrides |

## Sources

- `argo-cd` `docs/operator-manual/applicationset/Generators.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Generators-Matrix.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/applicationset/Generators-Matrix.md
- `argo-cd` `docs/operator-manual/applicationset/Generators-Merge.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/applicationset/Generators-Merge.md
- `argo-cd` `docs/operator-manual/applicationset/Generators-Post-Selector.md` at v3.6.3
- `argo-cd` `docs/operator-manual/applicationset/Template.md` at v3.6.3, "Generator templates"
- `argo-cd` `applicationset/generators/matrix.go` at v3.6.3: `MatrixGenerator.GenerateParams`, `getParams`, `nestedGeneratorSpec`, `specUsesTemplates`, `deepCopyParams`, `GetRequeueAfter`, `getMatrixGenerator`, `GetTemplate`
- `argo-cd` `applicationset/generators/merge.go` at v3.6.3: `MergeGenerator.GenerateParams`, `getParamSetsForAllGenerators`, `getParamSetsByMergeKey`, `getParams`, `getMergeGenerator`
- `argo-cd` `applicationset/generators/generator_spec_processor.go` at v3.6.3: `Transform`, `GetRelevantGenerators`, `flattenParameters`, `normalizeMapForFlatten`, `mergeGeneratorTemplate`, `InterpolateGenerator`
- `argo-cd` `applicationset/generators/utils.go` at v3.6.3: `GetGenerators`
- `argo-cd` `applicationset/generators/list.go`, `cluster.go` (`getClusterParameters`), `value_interpolation.go` (`appendTemplatedValues`) and `repo_path_utils.go` (`buildPathParameters`) at v3.6.3
- `argo-cd` `applicationset/utils/map.go` at v3.6.3: `CombineStringMaps`
- `argo-cd` `applicationset/utils/selector.go` at v3.6.3: `LabelSelectorAsSelector`, `newRequirement`, `Requirement.Matches`
- `argo-cd` `applicationset/utils/utils.go` at v3.6.3: `RenderGeneratorParams`, `isMissingKeyError`, `getFilteredGeneratorTypes`
- `argo-cd` `applicationset/controllers/template/template.go` at v3.6.3: `GenerateApplications`
- `argo-cd` `applicationset/controllers/applicationset_controller.go` at v3.6.3: `Reconcile`, `validateGeneratedApplications`, `getMinRequeueAfter`
- `argo-cd` `pkg/apis/application/v1alpha1/applicationset_types.go` at v3.6.3: `ApplicationSetGenerator`, `ApplicationSetNestedGenerator`, `ApplicationSetTerminalGenerator`, `NestedMatrixGenerator`, `NestedMergeGenerator`, `ToNestedMatrixGenerator`, `ToNestedMergeGenerator`, `ApplyNestedSelectors`, condition and reason constants
- `argo-cd` `cmd/argocd/commands/applicationset.go` (`generate`, `create --dry-run`) and `server/applicationset/applicationset.go` (`Generate`) at v3.6.3
- mergo v1.0.2 (the version in `argo-cd` `go.mod` at v3.6.3), `merge.go`, `deepMerge`: https://github.com/darccio/mergo/blob/v1.0.2/merge.go
- Kubernetes documentation, "Labels and Selectors": https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/#label-selectors (read 2026-11-30)

## Key takeaways

- Top-level generators are a union. Matrix is a product of exactly two children. Merge is a keyed override of a base child. Post selectors filter.
- In a Matrix with Go templates, the first child wins every key conflict silently and nested maps are merged. With fasttemplate, any conflicting key is an error.
- Only the second Matrix child can use the first child's parameters. If its spec has no `{{`, it runs once and is copied; otherwise it runs once per first-child set.
- Merge output is exactly the base child's sets. Non-matching override sets are dropped, merge keys must be unique in every child, and in Go template mode they must be top-level keys.
- Nesting stops at two levels. A third level is silently dropped and surfaces as `child generator generated no parameters`. Child templates inside combinations are ignored.
- Post selectors see flattened parameters (`metadata.labels.env`), accept any value but validate keys, and filter differently depending on whether they sit on a child or on the combination.
- An empty result deletes Applications under the default policy; an error changes nothing.
- `argocd appset generate` previews exactly what the controller will generate.

## Common misconceptions

- **"Merge is a full outer join of all children."** It keeps only the base child's sets. Override children can change values but never add Applications.
- **"Matrix always fails on conflicting keys."** Only in fasttemplate mode. With Go templates the first child silently wins.
- **"Later children override earlier ones in a Matrix, like in Merge."** The opposite: in a Matrix with Go templates the first child wins; in a Merge the later child wins.
- **"I can nest combinations as deep as I like."** Two levels. The CRD types have no field for a third, and the decoder drops it without a specific error.
- **"`applyNestedSelectors: true` is needed for selectors on nested children."** The field is deprecated and ignored; nested selectors always apply.
- **"A post selector is the same as the Cluster generator's selector."** The Cluster generator's selector matches cluster Secret labels before parameters exist. The post selector matches generated parameters afterwards, including keys that are not labels at all.
- **"If a generator finds nothing, the ApplicationSet errors."** It succeeds with zero Applications, and the default policy deletes the previous ones.

## Self-check questions

1. With `goTemplate: true`, the first Matrix child produces `{env: staging, replicas: "2"}` and the second produces `{env: staging, replicas: "1", region: eu}`. What parameter set results? What happens in fasttemplate mode?
2. Why can the second Matrix child reference `{{.path.basename}}` from the first child, but not the other way round?
3. A Merge has a base Cluster generator returning `staging` and `prod`, and an override List with elements for `prod` and `dev`. How many parameter sets does it output, and what happens to `dev`?
4. Ravi uses `mergeKeys: [values.region]` with `goTemplate: true` and gets `Merge requires all param sets to be unique`. Explain why.
5. What does the controller do with a Matrix inside a Merge inside a Matrix?
6. A post selector `metadata.labels.tier In [critical]` drops every set in Go template mode on one ApplicationSet, but works on another. Name two possible reasons.
7. When does the controller run the second Matrix child only once, and why must it then copy the result?
8. A Git path typo makes the first Matrix child return nothing. Compare the outcome with the repo server being unreachable.

> [!success]- Answers
> 1. `tmp` starts as the second child's set and the first child's set is merged over it with override, so the result is `{env: staging, replicas: "2", region: eu}`: the first child wins `replicas`. In fasttemplate mode `CombineStringMaps` finds `replicas` with values `2` and `1` and fails with `found duplicate key replicas with different value`, so the ApplicationSet generates nothing and reports `ErrorOccurred`.
> 2. `MatrixGenerator.GenerateParams` calls `getParams` for the first child with `nil` parameters and for the second child with each set of the first. Only `Transform` calls that receive non-empty parameters run `InterpolateGenerator`, so only the second child is rendered.
> 3. Two: the base sets `staging` and `prod`, with `prod` overridden by the List's values. `dev` exists only in an override child and is dropped, because Merge outputs only base sets.
> 4. In Go template mode the Cluster generator puts values under a nested `values` map. `getParamSetsByMergeKey` reads `paramSet["values.region"]`, a top-level key that does not exist, so every set's key is `{"values.region":null}`. The second set in the base collides with the first, which is the uniqueness error. Merge on a top-level key instead.
> 5. It cannot express it. The innermost Matrix sits in a terminal entry, which has no `matrix` field, so `json.Unmarshal` drops it, the entry decodes as empty, and the middle combination fails with `child generator generated no parameters`. The ApplicationSet reports `ErrorOccurred` and nothing is applied.
> 6. The key is wrong for the template mode or the cluster: for example the cluster Secret has no `tier` label (so `In` fails), or the label is `Tier` (keys are case-sensitive). Another reason is that the parameter is nested differently, for example under a `pathParamPrefix` or a `values` map, so the flattened key is not `metadata.labels.tier`. Running `argocd appset generate` without the selector shows the real keys.
> 7. When the second child's spec, serialized to JSON, contains no `{{`. The output cannot depend on the first child, so one call suffices. The Go template merge writes into the maps it is given (`mergo` merges nested maps in place), so each iteration needs its own deep copy or one combination would change another.
> 8. A typo returns zero sets without an error: the product is empty, the ApplicationSet desires nothing, and with the `sync` policy every previously generated Application is deleted. An unreachable repo server is an error: `GenerateApplications` returns it, `Reconcile` sets `ErrorOccurred` and requeues after 3 minutes without creating, updating or deleting anything.

## Exercises

1. Read `MatrixGenerator.GenerateParams` in `applicationset/generators/matrix.go` and write down, for an ApplicationSet whose first child returns 20 sets and whose second child is a Cluster generator selecting `env: '{{.env}}'`, how many times the Cluster generator runs. Then remove the placeholder and count again.
2. Predict the output of the first example in `Generators-Merge.md` in Go template mode and in fasttemplate mode, set by set. Then rewrite the List element so the Go template version overrides Redis for production.
3. Design an ApplicationSet that deploys every service in `services/*/config.json` to the clusters named in each file's `clusters` field, with a per-environment default from a second source. Decide where each selector goes and whether you need a Matrix, a Merge or both. Keep it within two levels.
4. Read `flattenParameters` and `normalizeMapForFlatten` in `generator_spec_processor.go`. List the flattened keys for one Cluster generator parameter set in Go template mode for a cluster with labels `env: prod` and `tier: critical`, and write a selector that matches it.
5. On your own cluster, if you have one, run `argocd appset generate` on the chapter's example with and without the `sandbox` selector and compare the counts.

## What changed in your mental model?

Before: generators can be stacked, and a Merge or a Matrix somehow "combines" them. After: combinations are three precise operations. Top-level entries are a union. A Matrix is an ordered product in which only the second child sees the first, and in which the template mode decides whether a conflict is an error or a silent first-child win. A Merge is a keyed override that never adds sets and needs unique, top-level keys. Selectors filter flattened parameters at the level where you place them. Nesting has a hard limit of two, and an empty result is treated as a request to delete.

## Can you explain this to a teammate?

Asha wants to deploy her service to every cluster, with more replicas in `prod`, and proposes a Matrix of a Cluster generator and a List containing `{name: prod, replicas: "3"}`. In two minutes, explain why this pairs the single List element with every cluster, so every cluster gets three replicas instead of only `prod`; why in Go template mode the cluster's `name` silently wins over the List's `name: prod` while in fasttemplate mode the conflict is an error; and what the Merge-based version keyed on `name` looks like.

## Red-team this design

> Ravi's colleague writes a single ApplicationSet for all tenants. It has `goTemplate: true`. The top-level generator is a Matrix: first a Git files generator over `tenants/*/tenant.yaml` (each file sets `name`, `server` and `namespace` for one tenant), second a Merge keyed on `values.tier` combining a Cluster generator and a List of tier defaults. Inside the Merge, the List is itself a Matrix of two Lists, to build every tier and region pair. The template name is `'{{.namespace}}'`. The sync policy is the default, and tenants can add files to `tenants/` through pull requests that a bot merges after a schema check.

What can go wrong?

> [!success]- Discussion
> - **Key collisions:** both the tenant files and the Cluster generator produce `name` and `server`. With Go templates the first child (the tenant file) wins silently, so a tenant who writes any `server` in their file chooses the destination cluster for their Applications. Project destinations must block this ([[08 - ApplicationSet Security]]), and the keys should be renamed.
> - **Nested merge key:** `values.tier` is a nested key in Go template mode, so every set's key is `null` and the Merge fails on uniqueness. Nothing is generated.
> - **Three levels:** Matrix, then Merge, then Matrix of Lists. The innermost Matrix is dropped during decoding, and the Merge fails with `child generator generated no parameters`.
> - **Duplicate names:** `'{{.namespace}}'` is not unique across the product, so most Applications are rejected as duplicates. Include tenant and cluster in the name.
> - **Deletion on empty results:** if a bad merge or a moved directory makes the tenant generator return nothing, the default `sync` policy deletes every tenant's Applications. Use `create-update` or `preserveResourcesOnDeletion`, and restrict who can change the generator inputs ([[06 - Controlling Resource Modification and Deletion]]).
> - **Tenant-controlled input:** tenant files feed parameters into a shared template. A schema check that does not constrain `server`, `namespace` and anything used in `templatePatch` lets one tenant affect others. The threat model in [[06 - Threat Model - ApplicationSets with SCM Generators]] covers this class of attack.

## Common interview and system-design question

*"You have 40 clusters in four environments and 25 add-ons. Some add-ons are environment-specific, and some clusters need overrides. Design the ApplicationSets."* A strong answer separates the dimensions: a Matrix of a Git directory or files generator (add-ons, with per-add-on metadata) and a Cluster generator (clusters selected by labels), with the environment pairing done by a placeholder in the second child so the product is not computed and then filtered. Overrides go into a Merge keyed by a unique top-level key such as `server`, with defaults in the base. It names the conflict rules (first child wins in Go template mode, later child wins in Merge), keeps nesting at two levels, puts selectors on children for cost, and guards against empty results with a non-deleting policy and RBAC on the inputs. It previews changes with `argocd appset generate` in CI, and may split by environment into several ApplicationSets to limit the blast radius.

## What to build next

Read [[05 - ApplicationSet Templates and Go Templates]] next: every parameter set from this chapter ends up in a template, and the template mode decides which syntax, functions and patching you can use. Then write the add-on ApplicationSet for your own fleet, run `argocd appset generate` on it, and compare the output with what you expected before you apply it.

**Next:** [[05 - ApplicationSet Templates and Go Templates]]
