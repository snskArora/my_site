#argocd #applicationset #manifests

# ApplicationSet templates and Go templates

> [!abstract] What you will learn
> - How a parameter set becomes an Application: the template, generator template overrides, rendering, the default finalizer, `templatePatch` and the forced namespace, in the order the controller applies them.
> - The two template engines, fasttemplate and Go `text/template`, how their parameters differ, and what each does with a missing parameter.
> - Which Sprig functions are available, which three were removed and why, and the extra functions `normalize`, `slugify`, `toYaml`, `fromYaml`, `fromYamlArray` and `tpl`.
> - Why only string fields can be templated, and how `templatePatch` gets around it with a strategic merge patch.
> - The traps: `<no value>` in names, numbers printed in exponent form, non-deterministic functions, `templatePatch` clearing fields, Helm eating the placeholders.
> - How to preview and debug rendering.

## The problem

Asha's team keeps one `deploy.json` per service in `https://git.example.com/shop/deploy.git`. Each file names the service, the team, the destination cluster, a list of Helm value files, and whether the service may sync automatically. A Git files generator turns every file into a parameter set ([[02 - List, Cluster and Git Generators]]). Now the parameters have to become Applications.

Three things go wrong in her first attempt. A service whose file has no `owner` field gets an Application annotated `example.com/owner: <no value>`. The list of value files cannot be templated, because `valueFiles` is a list and templates only fill strings. And the `automated` sync policy is an object that must be present for some services and absent for others, which no string placeholder can express.

This chapter explains how the ApplicationSet controller renders templates, from the source: what each engine does, which functions exist, where rendering stops, and how `templatePatch` handles the cases that string templating cannot.

## From parameter set to Application

```mermaid
flowchart TB
  P["parameter set from a generator"] --> M["merge generator template over spec.template"]
  M --> T["copy into a temporary Application"]
  T --> R["render every string field and map key"]
  R --> F["add resources finalizer if none and preserveResourcesOnDeletion is false"]
  F --> X{"templatePatch set?"}
  X -->|"yes"| TP["render patch text, strategic merge patch, restore spec.project"]
  X -->|"no"| NS["force metadata.namespace to the ApplicationSet namespace"]
  TP --> NS
  NS --> V["validate: name, unique name, project exists, destination valid"]
```

In order, from `GenerateApplications` in `applicationset/controllers/template/template.go`:

1. **Template merge.** If the generator has its own `template`, `mergeGeneratorTemplate` (`applicationset/generators/generator_spec_processor.go`) merges `spec.template` *into* it with `mergo.Merge` and no override: fields set in the generator template win, empty fields are filled from `spec.template`, and maps such as labels are merged key by key. Derived from mergo's rules: a zero value (`false`, `0`, `""`) in the generator template counts as empty, so a generator template cannot turn `prune: true` from `spec.template` into `false`.
2. **Temporary Application.** `GetTempApplication` copies the template's `metadata.name`, `namespace`, `labels`, `annotations`, `finalizers` and `spec` into an `Application`. These five are the only metadata fields a template has (`ApplicationSetTemplateMeta` in `pkg/apis/application/v1alpha1/applicationset_types.go`).
3. **Rendering.** `Render.RenderTemplateParams` in `applicationset/utils/utils.go` walks the Application with reflection (`deeplyReplace`) and renders every string it finds, plus every string map key, so label and annotation keys can be templated too. Embedded raw JSON fields, such as `spec.source.helm.valuesObject`, are decoded, walked the same way and re-encoded. Booleans, numbers and timestamps are copied unchanged.
4. **Default finalizer.** If the rendered Application has no finalizers and `spec.syncPolicy.preserveResourcesOnDeletion` is not `true`, the controller adds `resources-finalizer.argocd.argoproj.io`, so deleting the Application deletes its resources. [[06 - Controlling Resource Modification and Deletion]] explains the consequences.
5. **`templatePatch`.** If `spec.templatePatch` is set, it is rendered with the same parameters and applied as a strategic merge patch (see below). `spec.project` is then restored to its pre-patch value.
6. **Namespace.** `app.Namespace` is set to the ApplicationSet's own namespace, whatever the template or the patch said. The code comment explains why: "The app's namespace must be the same as the AppSet's namespace to preserve the appsets-in-any-namespace security boundary." [[08 - ApplicationSet Security]] covers that boundary.
7. **Validation.** `validateGeneratedApplications` in `applicationset/controllers/applicationset_controller.go` rejects an empty name, a duplicate name, a project that does not exist, and a destination that cannot be resolved, one Application at a time.

A rendering error stops that Application only: `GenerateApplications` records the first error with reason `RenderTemplateParamsError` and continues. Because `Reconcile` refuses to apply anything when generation returned an error, one bad parameter set still blocks every create, update and delete for the whole ApplicationSet until it is fixed.

## Two template engines

`spec.goTemplate` selects the engine for the whole ApplicationSet: the template, `templatePatch`, generator `values`, and the interpolation of a Matrix child ([[04 - Matrix, Merge and Post Selectors]]). The engine also changes the *shape* of the parameters that generators produce, so switching it is a migration, not a flag flip.

| | fasttemplate (default) | Go `text/template` (`goTemplate: true`) |
|---|---|---|
| Library | [valyala/fasttemplate](https://github.com/valyala/fasttemplate) v1.2.2: plain placeholder substitution | Go's standard `text/template` with Sprig functions |
| Parameter shape | Flat string map: `path.basename`, `metadata.labels.env`, `values.size` | Nested maps with typed values: `.path.basename`, `.metadata.labels.env`, `.values.size`, lists, booleans, numbers |
| Syntax | `{{path.basename}}`; spaces inside the braces are trimmed | `{{.path.basename}}`, pipelines, `if`, `range`, functions; keys with dashes need `index`: `{{index .metadata.labels "my-label"}}` |
| Missing parameter | The placeholder is left in the output literally, for example `{{owner}}` | Prints `<no value>`, or fails rendering with `goTemplateOptions: ["missingkey=error"]` |
| Non-string parameter | Left in place literally (`Replace` only substitutes string values) | Formatted with Go's default formatting |
| Functions | None | Sprig minus three, plus six Argo CD functions |
| `templatePatch` | Applied, but only with plain substitution (derived from the code; the docs say it "only works when go templating is enabled") | Full support |

The Template docs at v3.6.3 say "ApplicationSet is using fasttemplate but will be soon deprecated in favor of Go Template". New ApplicationSets should use Go templates with `missingkey=error`.

### fasttemplate in detail

`Render.Replace` first checks whether the string contains `{{...}}` at all (`isTemplatedRegex`) and returns it untouched if not. Otherwise `fasttemplate.NewTemplate(tmpl, "{{", "}}")` splits it at the braces and a callback replaces each tag: it trims spaces, looks the tag up in the parameter map, and writes the value only if it exists and is a string. Anything else is written back as `{{tag}}`. There is no error path: a misspelt parameter produces an Application whose name or path contains literal braces, which then fails Kubernetes name validation or produces a confusing manifest error later.

### Go templates in detail

`Replace` clones a base template that was built once at start-up with the function map (`baseTemplate`), applies each entry of `goTemplateOptions` with `Template.Option`, registers `tpl`, parses the string and executes it with the parameter set as data. Errors are `failed to parse template ...` or `failed to execute go template ...`.

Each string field is its own template. A `{{range}}` in one list item cannot reach into the next; `if` cannot add or remove a field. The docs list these limits under "Limitations" in `GoTemplate.md`. `templatePatch` is the tool for anything structural.

`goTemplateOptions` is passed straight to `text/template`. The Go documentation for `Template.Option` defines only the `missingkey` option: `default` or `invalid` ("If printed, the result of the index operation is the string `<no value>`"), `zero`, and `error` ("Execution stops immediately with an error"). An unrecognised option makes `Option` panic. Derived from the code: the CRD does not validate the list, so a typo such as `missingkey=errors` panics inside the reconcile, which the controller recovers from and logs as `Recovered from panic`, without setting an ApplicationSet condition.

> [!warning] `missingkey=error` and optional fields
> With `missingkey=error`, `{{.owner}}` fails if any parameter set lacks `owner`, and that failure blocks the whole ApplicationSet. For optional fields use Sprig's `dig`, which looks up a key with a default and never fails: `{{dig "owner" "unknown" .}}`. The `GoTemplate.md` page shows the same pattern for a name suffix.

## Functions

The function map is built in `init()` in `applicationset/utils/utils.go`:

```go
var sprigFuncMap = sprig.GenericFuncMap() // a singleton for better performance
...
	// Avoid allowing the user to learn things about the environment.
	delete(sprigFuncMap, "env")
	delete(sprigFuncMap, "expandenv")
	delete(sprigFuncMap, "getHostByName")
	sprigFuncMap["normalize"] = SanitizeName
	sprigFuncMap["slugify"] = SlugifyName
	sprigFuncMap["toYaml"] = toYAML
	sprigFuncMap["fromYaml"] = fromYAML
	sprigFuncMap["fromYamlArray"] = fromYAMLArray
```

### Sprig, minus three

[Sprig](https://masterminds.github.io/sprig/) is a library of about a hundred template functions (string, list, dict, math, encoding, date and crypto helpers) that Helm also uses. The controller pins `github.com/Masterminds/sprig/v3` v3.3.0 in `go.mod`. Three functions are deleted: `env` and `expandenv`, which read the controller's environment variables, and `getHostByName`, which performs a DNS lookup from the controller. The comment states the reason: "Avoid allowing the user to learn things about the environment." Anyone who can write an ApplicationSet, or influence a parameter that ends up in a `tpl` call, could otherwise read the controller's configuration or probe the network from inside the cluster.

Everything else in Sprig's generic map stays, including the functions Sprig itself classifies as non-hermetic (not guaranteed to return the same result for the same input): `now`, `date`, `randAlphaNum`, `randAlpha`, `randNumeric`, `uuidv4` and the other date and random helpers (`nonhermeticFunctions` in Sprig's `functions.go`). Sprig offers a `HermeticTxtFuncMap` without them; the controller uses `GenericFuncMap`, so they are available.

> [!danger] Non-deterministic functions make Applications change on every reconcile
> The controller re-renders every template on every reconcile and updates the Application if the result differs from the live one ([[06 - Controlling Resource Modification and Deletion]]). A template containing `{{now}}`, `{{uuidv4}}` or `{{randAlphaNum 5}}` therefore produces a different Application every time: the Application is rewritten on every reconcile, its manifests may change, and with automated sync the workload can roll on every cycle. Derive every value from parameters.

### The six Argo CD functions

| Function | Source | What it does |
|---|---|---|
| `normalize` | `SanitizeName` in `applicationset/utils/template_functions.go` | Lower-cases, replaces every character outside `a-z`, `0-9`, `-`, `.` with `-`, truncates to 253 characters, trims `-` and `.` from both ends. Safe for Application names (a DNS subdomain). Not a guarantee for label values, which are limited to 63 characters |
| `slugify` | `SlugifyName` in `applicationset/utils/utils.go` | Runs `SanitizeName`, then [gosimple/slug](https://github.com/gosimple/slug) with a maximum length (default 50) and smart truncation (default on, does not cut a word in two). Arguments: optional length, optional smart-truncate flag, then the string. Usage from `GoTemplate.md`: `{{ cat .branch \| slugify 23 }}` |
| `toYaml` | `toYAML` in `template_functions.go` | Marshals a value to YAML with `sigs.k8s.io/yaml` and trims the trailing newline. Copied from Helm |
| `fromYaml` | `fromYAML` | Parses a YAML document into a map; returns the error instead of Helm's `Error` key |
| `fromYamlArray` | `fromYAMLArray` | Parses a YAML array into a list |
| `tpl` | `tplFun` and `withTplFunc` in `template_functions.go` | Renders a string as a template, like Helm's `tpl`. It is bound to the calling template, so it inherits the same options and functions. Recursion is limited to 3 levels (`TPL_FUNC_MAX_RECURSION_DEPTH`), and `<no value>` is removed from its output |

> [!warning] Number formatting
> Go templates print numbers with Go's default formatting. Generators that read JSON or YAML (the List generator in Go template mode, the Git files generator) decode numbers as 64-bit floats, and Go prints large floats in exponent form. Derived from those two facts: an unquoted `accountId: 123456789012` in a `deploy.json` renders as `1.23456789012e+11`. The fasttemplate path converts with `fmt.Sprintf("%v")` and has the same problem. Quote numeric identifiers in the source files, or format them explicitly (`{{printf "%.0f" .accountId}}`).

## templatePatch

String templating cannot set a list, a boolean or an object, and cannot add or remove a field. `spec.templatePatch` can. It is a string, rendered with the parameter set, then applied to the already-rendered Application.

`applyTemplatePatch` in `applicationset/controllers/template/patch.go` does this:

1. Marshals the rendered Application to JSON.
2. Converts the rendered patch from YAML to JSON (`ConvertYAMLToJSON`; text starting with `{` is taken as JSON already). A YAML error is `error while converting template to json`.
3. Checks that the patch unmarshals into an `Application`; otherwise `invalid templatePatch`.
4. Applies it with Kubernetes' `strategicpatch.StrategicMergePatch` against the `Application` type. The Application types declare no list merge keys, so following strategic merge patch rules, maps are merged recursively, lists in the patch replace the template's lists entirely, and a `null` value deletes a field.
5. Unmarshals the result and sets `Spec.Project` back to the pre-patch value. The comment: "Prevent changes to the `project` field. This helps prevent malicious template patches". The docs say the same: "The `spec.project` field is not supported in `templatePatch`."

The patch runs after the default finalizer has been added and before the namespace is forced, so derived from the order: a patch can replace `metadata.finalizers`, but cannot change `metadata.namespace`.

> [!danger] The patch is code, and parameters are its input
> A parameter rendered into `templatePatch` without escaping can inject YAML. A branch name or a file field containing a newline followed by `  syncPolicy: ...` can add fields to the Application. `Template.md` warns: "If parameters include untrustworthy user input, it may be possible to inject malicious changes into the template" and suggests "Piping input to `toJson`". `toJson` emits a quoted, escaped JSON string, which is valid YAML. Use it for every parameter in a patch that comes from a source you do not control, such as pull request titles or tenant-owned files ([[08 - ApplicationSet Security]]).

> [!warning] An empty key clears the field
> `spec:` with nothing under it is YAML `null`, and a strategic merge patch deletes fields set to `null`. A patch that renders to `spec:` followed only by a false `if` block removes the whole `spec` from the Application. The docs point to issue #17040 for this behaviour. Put conditionals inside a key that always has content, as the example below does.

## Template-mode interactions worth knowing

- **Helm renders the placeholders first.** If you install ApplicationSets with a Helm chart, Helm treats `{{...}}` as its own syntax. `Template.md` warns that for a parameter such as `{{.cluster}}` "Helm will silently replace `.cluster` with an empty string", and that an Argo CD function fails with `function "normalize" not defined`. Escape with a Helm string literal: ``'{{`{{ .cluster | normalize }}`}}-guestbook'``.
- **A templated project disables source integrity for the Git generator.** `GitGenerator.resolveSourceIntegrity` needs the project before generation to look up its source-integrity policy (signature verification). If `spec.template.spec.project` contains `{{`, it logs `Cannot enforce eventual source integrity, app project name is templated` and runs without it. `Template.md` notes: "Signature Verification does not work with the templated `project` field when using git generator."
- **The API refuses templated projects.** `Server.validateAppSet` in `server/applicationset/applicationset.go` rejects them with "the Argo CD API does not currently support creating ApplicationSets with templated `project` fields". This affects `argocd appset create` and `argocd appset generate`; `kubectl apply` of the CRD is not affected.
- **Name only from the patch.** A template may leave `metadata.name` empty and set it in `templatePatch`. If the patch renders empty, validation fails with `contains an application with no name; a name must be set in the template's metadata.name or via a templatePatch (generateName is not supported)`.

## Example

Asha's ApplicationSet renders one Application per `services/*/deploy.json`. A file looks like this:

```json
{
  "service": "checkout",
  "team": "Shop Core",
  "cluster": "prod",
  "owner": "asha@example.com",
  "valueFiles": ["values.yaml", "values-prod.yaml"],
  "autoSync": true,
  "prune": false
}
```

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: shop-services
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - git:
        repoURL: https://git.example.com/shop/deploy.git
        revision: main
        files:
          - path: services/*/deploy.json
  template:
    metadata:
      name: '{{ printf "%s-%s" .team .service | normalize }}'
      labels:
        team: '{{ .team | normalize | trunc 63 | trimSuffix "-" }}'
      annotations:
        example.com/owner: '{{ dig "owner" "unknown" . }}'
    spec:
      project: shop
      source:
        repoURL: https://git.example.com/shop/deploy.git
        targetRevision: main
        path: '{{ .path.path }}'
        helm:
          releaseName: '{{ .service | normalize }}'
      destination:
        name: '{{ .cluster }}'
        namespace: '{{ .team | normalize }}'
      syncPolicy:
        syncOptions:
          - CreateNamespace=true
  templatePatch: |
    spec:
      source:
        helm:
          valueFiles: {{ dig "valueFiles" (list "values.yaml") . | toJson }}
    {{- if dig "autoSync" false . }}
      syncPolicy:
        automated:
          prune: {{ dig "prune" false . }}
          selfHeal: true
    {{- end }}
```

For the `checkout` file above, the controller does this:

1. **Parameters.** The Git files generator in Go template mode copies the JSON keys with their types (`autoSync` is a boolean, `valueFiles` a list) and adds `path` as a map, with `path.path` set to `services/checkout` (`parseFileParams` in `applicationset/generators/repo_path_utils.go`).
2. **Rendering.** `metadata.name` becomes `shop-core-checkout`: `printf` builds `Shop Core-checkout`, and `normalize` lower-cases it and turns the space into `-`. The `team` label becomes `shop-core`. The owner annotation uses `dig`, so a file without `owner` renders `unknown` instead of failing on `missingkey=error`. `destination.name` is `prod`.
3. **Finalizer.** The template has no finalizers and no `preserveResourcesOnDeletion`, so `resources-finalizer.argocd.argoproj.io` is added.
4. **Patch.** The patch renders to a `valueFiles` list (`toJson` emits `["values.yaml","values-prod.yaml"]`, which is valid YAML) and, because `autoSync` is true, an `automated` block with `prune: false` as a real boolean. `syncPolicy` is a map, so the patch's `automated` block is merged with the template's `syncPolicy` and `syncOptions: [CreateNamespace=true]` survives. Had the patch also listed `syncOptions`, that list would have replaced the template's. The `spec:` key always has content, so the conditional can never empty it.
5. **Namespace and validation.** The Application gets `metadata.namespace: argocd`, the project `shop` must exist, and the cluster named `prod` must be registered.

A file with `"autoSync": false` produces the same Application without `automated`. A file with `"service": "Checkout"` and `"team": "shop core"` produces the same name as the first one, `shop-core-checkout`, and is rejected as a duplicate.

> [!info] Built from `docs/operator-manual/applicationset/Template.md` ("Template Patch", "Generator templates"), `GoTemplate.md` ("Fallbacks for unset parameters", "Available template functions") and `Generators-Git.md` at v3.6.3, and from `applicationset/utils/utils.go`, `template_functions.go` and `applicationset/controllers/template/` at v3.6.3. The ApplicationSet was validated against the CRD at v3.6.3 by this book's checker; the rendering walkthrough was derived from the code and not executed.

## Under the hood

Rendering, in the order the code runs for one top-level generator entry:

1. **`applicationset/generators/generator_spec_processor.go`, `Transform` and `mergeGeneratorTemplate`.** Deep-copies the generator's `template` (`GetTemplate`) and `mergo.Merge`s `spec.template` into it without override. The result travels with the parameter sets as `TransformResult.Template`.
2. **`applicationset/controllers/template/template.go`, `GenerateApplications`.** For each result, `GetTempApplication` builds the temporary Application, then for each parameter set calls `renderer.RenderTemplateParams(tmpl, spec.syncPolicy, params, spec.goTemplate, spec.goTemplateOptions)`.
3. **`applicationset/utils/utils.go`, `RenderTemplateParams`.** Returns the template unchanged for an empty parameter set. Otherwise calls `deeplyReplace`, then adds `ResourcesFinalizerName` if the result has no finalizers and `syncPolicy` is nil or `PreserveResourcesOnDeletion` is false.
4. **`deeplyReplaceWithFilter`.** A reflection walk: pointers and interfaces are unwrapped and copied, structs field by field (with special cases for `time.Time`, which is copied, and raw JSON fields from `apiextensions/v1` and `apimachinery/pkg/runtime`, which are decoded, walked and re-encoded), slices element by element, maps value by value with the key rendered too, and strings through `Replace`. Everything else is copied.
5. **`Replace`.** Go templates: `baseTemplate.Clone()`, `Option(...)` per entry, `withTplFunc`, `Parse`, `Execute`. fasttemplate: `isTemplatedRegex`, then `fasttemplate.NewTemplate(..., "{{", "}}")` and `ExecuteFuncString` with a callback that substitutes string values and writes back unknown tags.
6. **`renderTemplatePatch` and `applyTemplatePatch`** (`template.go`, `patch.go`). `Replace` on the patch text with the same engine and options, then JSON conversion, validation, `strategicpatch.StrategicMergePatch`, and restoring `Spec.Project`.
7. **Back in `GenerateApplications`.** `app.Namespace = applicationSetInfo.Namespace`, append. At the end it logs `generated N applications` (or every Application at debug level).
8. **`applicationset_controller.go`, `validateGeneratedApplications`.** Name, uniqueness, project lookup in the Argo CD namespace, destination resolution through `argoutil.GetDestinationCluster`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Application name or field contains `<no value>` | Go templates without `missingkey=error`, parameter missing | Add `goTemplateOptions: ["missingkey=error"]`; use `dig` for optional keys |
| Application name or field contains literal `{{name}}` | fasttemplate, misspelt or missing parameter, or a non-string parameter | Fix the name; check the generator's parameter list; migrate to Go templates |
| Whole ApplicationSet stuck with `RenderTemplateParamsError`, `map has no entry for key` | `missingkey=error` and one parameter set lacks a key | `dig` with a default, or fix the input file |
| `Recovered from panic` in the controller log, no condition | Unrecognised entry in `goTemplateOptions` | Use only `missingkey=default`, `invalid`, `zero` or `error` |
| Applications updated on every reconcile, automated syncs on every cycle | `now`, `uuidv4`, `randAlphaNum` or another non-deterministic function in the template | Derive values from parameters only |
| `1.23456789012e+11` where an ID was expected | Unquoted large number in JSON or YAML input, printed as a float | Quote it in the source file, or `printf "%.0f"` |
| `templatePatch` wiped the Application's `spec` | The patch rendered `spec:` with nothing under it (`null`) | Keep conditionals inside keys that always have content |
| `invalid templatePatch` or `error while converting template to json` | Rendered patch is not valid YAML, or has fields not in `Application` | Render it with `argocd appset generate`; use `toJson` for inserted values |
| Patch changed the project but the Application still has the old one | `spec.project` is restored after the patch, by design | Template `spec.template.spec.project` instead |
| Patch's `metadata.namespace` ignored | Namespace is forced to the ApplicationSet namespace | Use apps-in-any-namespace with an ApplicationSet in that namespace ([[08 - ApplicationSet Security]]) |
| Generator template cannot set `false` or `0` over `spec.template` | mergo treats zero values as empty and fills them from `spec.template` | Move the field out of `spec.template`, or use `templatePatch` |
| ApplicationSet installed with Helm renders empty names or `function "normalize" not defined` | Helm rendered the placeholders | Escape with ``{{`...`}}`` |
| `the Argo CD API does not currently support creating ApplicationSets with templated project fields` | `argocd appset create` or `generate` with `{{` in `project` | Apply with `kubectl`, or do not template the project |
| Git generator ignores signature verification | Templated project, so source integrity cannot be resolved | Use a fixed project per ApplicationSet |
| Duplicate-name validation error after `normalize` | Two inputs normalise to the same name (case or punctuation differences) | Include a unique, already-normalised field in the name |

## Debugging

- **Render without applying:** `argocd appset generate shop-services.yaml -o yaml` renders every Application, patch included, through the API server's `Generate` call, and prints the error and the controller-style log on failure (`Server.Generate` appends the captured log to the error). It does not accept templated projects.
- **Conditions:** `argocd appset get shop-services` shows `ErrorOccurred` with reason `RenderTemplateParamsError` for template and patch errors, `ApplicationValidationError` for empty or duplicate names and unknown projects, and `ApplicationGenerationFromParamsError` for generator errors.
- **Controller log** (`argocd-applicationset-controller`): `error generating application from params` with the parameters and the error, `generated N applications`, and at debug level the full Applications. The underlying messages include `failed to execute go template ...: map has no entry for key "..."`, `error replacing values in templatePatch`, `invalid templatePatch` and `error while applying templatePatch template to json`.
- **Compare with what is live:** `kubectl -n argocd get application shop-core-checkout -o yaml` shows the Application as the controller wrote it; diff it with the `generate` output to see what the controller will change on the next reconcile.
- **Inspect parameters:** temporarily set `metadata.annotations` to `'{{ toJson . }}'` in a copy of the ApplicationSet and run `argocd appset generate` on the copy. The annotation shows the exact parameter map the template sees.

## When to use each technique

| Need | Use | Avoid |
|---|---|---|
| Substitute a string | A placeholder in `spec.template` | `templatePatch` for simple strings |
| Optional parameter | `dig "key" "default" .` with `missingkey=error` | Dropping `missingkey=error` to silence errors |
| DNS-safe names from free text | `normalize`, or `slugify` for length limits | Hand-rolled `replace` chains |
| A list, boolean, number or whole object | `templatePatch` | String placeholders in non-string fields (not rendered) |
| Conditional field or block | `if` inside `templatePatch`, under a key that always has content | `if` spanning several fields in `spec.template` (each field is its own template) |
| Per-generator differences in one ApplicationSet | A generator `template`, for non-zero overrides | Generator templates to set `false` or `0` |
| Untrusted parameter values in a patch | `toJson` on every inserted value | Raw interpolation |
| Different projects per parameter set | A templated `spec.template.spec.project`, knowing the API and source-integrity limits | Setting the project in `templatePatch` (ignored) |
| Legacy ApplicationSets | Migrate to Go templates using the table in `GoTemplate.md` | Mixing syntaxes; there is no per-field engine choice |

## Sources

- `argo-cd` `docs/operator-manual/applicationset/Template.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/applicationset/Template.md
- `argo-cd` `docs/operator-manual/applicationset/GoTemplate.md` at v3.6.3: https://github.com/argoproj/argo-cd/blob/v3.6.3/docs/operator-manual/applicationset/GoTemplate.md
- `argo-cd` `docs/operator-manual/applicationset/Generators-Git.md` and `Generators-List.md` at v3.6.3
- `argo-cd` `applicationset/utils/utils.go` at v3.6.3: `init` (function map), `Render.RenderTemplateParams`, `deeplyReplaceWithFilter`, `Replace`, `isTemplatedRegex`, `ConvertYAMLToJSON`, `SlugifyName`
- `argo-cd` `applicationset/utils/template_functions.go` at v3.6.3: `SanitizeName`, `toYAML`, `fromYAML`, `fromYAMLArray`, `tplFun`, `withTplFunc`, `TPL_FUNC_MAX_RECURSION_DEPTH`
- `argo-cd` `applicationset/controllers/template/template.go` at v3.6.3: `GenerateApplications`, `renderTemplatePatch`, `GetTempApplication`
- `argo-cd` `applicationset/controllers/template/patch.go` at v3.6.3: `applyTemplatePatch`
- `argo-cd` `applicationset/generators/generator_spec_processor.go` at v3.6.3: `Transform`, `mergeGeneratorTemplate`
- `argo-cd` `applicationset/generators/repo_path_utils.go` at v3.6.3: Git files parameter building (Go template and fasttemplate branches)
- `argo-cd` `applicationset/generators/git.go` at v3.6.3: `resolveSourceIntegrity`
- `argo-cd` `applicationset/controllers/applicationset_controller.go` at v3.6.3: `Reconcile` (panic recovery), `validateGeneratedApplications`
- `argo-cd` `server/applicationset/applicationset.go` at v3.6.3: `Generate`, `validateAppSet`
- `argo-cd` `pkg/apis/application/v1alpha1/applicationset_types.go` (`ApplicationSetSpec`, `ApplicationSetTemplate`, `ApplicationSetTemplateMeta`) and `application_defaults.go` (`ResourcesFinalizerName`) at v3.6.3
- `argo-cd` `go.mod` at v3.6.3: `github.com/Masterminds/sprig/v3 v3.3.0`, `github.com/valyala/fasttemplate v1.2.2`, `dario.cat/mergo v1.0.2`
- Sprig v3.3.0 `functions.go` (`GenericFuncMap`, `HermeticTxtFuncMap`, `nonhermeticFunctions`): https://github.com/Masterminds/sprig/blob/v3.3.0/functions.go
- Sprig function documentation: https://masterminds.github.io/sprig/ (read 2026-11-30)
- Go standard library, `text/template`, `Template.Option` (the `missingkey` option): https://pkg.go.dev/text/template#Template.Option (read 2026-11-30)
- Kubernetes documentation, "Update API Objects in Place Using kubectl patch" (strategic merge patch semantics): https://kubernetes.io/docs/tasks/manage-kubernetes-objects/update-api-object-kubectl-patch/ (read 2026-11-30)

## Key takeaways

- A parameter set becomes an Application in a fixed order: generator template merge, render, default finalizer, `templatePatch`, forced namespace, validation.
- `goTemplate` changes both the engine and the shape of every generator's parameters. fasttemplate leaves unknown placeholders in place; Go templates print `<no value>` unless `missingkey=error` is set, which it should be.
- Only strings (and map keys) are rendered. Lists, booleans, objects and conditional fields need `templatePatch`, a strategic merge patch in which lists replace, maps merge and `null` deletes.
- `templatePatch` cannot change `spec.project` or `metadata.namespace`, and must escape untrusted values with `toJson`.
- Sprig is available except `env`, `expandenv` and `getHostByName`. Non-deterministic Sprig functions remain and cause constant updates. Argo CD adds `normalize`, `slugify`, `toYaml`, `fromYaml`, `fromYamlArray` and `tpl`.
- A single rendering error blocks every change for the whole ApplicationSet.
- `argocd appset generate` renders exactly what the controller will create, except for ApplicationSets with a templated project.

## Common misconceptions

- **"fasttemplate errors on a missing parameter."** It silently leaves `{{name}}` in the output.
- **"Without `missingkey=error`, missing parameters render as empty strings."** They render as the text `<no value>`.
- **"I can template `prune: '{{.prune}}'`."** Only string fields are rendered; the CRD expects a boolean. Use `templatePatch`.
- **"A `templatePatch` list is appended to the template's list."** Lists are replaced.
- **"I can route Applications to another namespace or project from the patch."** The namespace is forced to the ApplicationSet's, and the project is restored after the patch.
- **"All of Sprig's environment-dependent functions were removed."** Only `env`, `expandenv` and `getHostByName`. Time and random functions remain.
- **"A generator template overrides everything in `spec.template`."** It wins only for non-empty values; `false`, `0` and `""` are filled from `spec.template`.

## Self-check questions

1. List the steps between a parameter set and a validated Application, in order.
2. The same typo `{{.ownr}}` is in a fasttemplate ApplicationSet (as `{{ownr}}`) and in a Go template one without options. What does each produce, and what changes with `missingkey=error`?
3. Why can a template not set `spec.syncPolicy.automated` conditionally, and how does `templatePatch` do it?
4. A patch sets `spec.syncPolicy.syncOptions: [ServerSideApply=true]`, and the template has `syncOptions: [CreateNamespace=true]`. What does the Application end up with?
5. Why were `env`, `expandenv` and `getHostByName` removed, and why is `{{now}}` still dangerous?
6. A tenant controls a `title` parameter that is inserted into `templatePatch` as `description: {{ .title }}`. What can go wrong, and what is the fix?
7. Asha installs her ApplicationSet with a Helm chart and every Application is called `-guestbook`. Why?
8. A generator `template` sets `syncPolicy.automated.prune: false` to override `spec.template`'s `true`. Why does it not work?

> [!success]- Answers
> 1. Generator template merged over `spec.template` (`mergeGeneratorTemplate`), temporary Application (`GetTempApplication`), rendering of every string and map key (`RenderTemplateParams`), default `resources-finalizer.argocd.argoproj.io` if no finalizers and no `preserveResourcesOnDeletion`, `templatePatch` rendered and applied with `spec.project` restored, namespace forced to the ApplicationSet's, then `validateGeneratedApplications` (name, uniqueness, project, destination).
> 2. fasttemplate writes `{{ownr}}` back into the output literally. Go templates print `<no value>`. In both cases rendering succeeds and the bad value reaches the Application. With `missingkey=error` the Go template fails with `map has no entry for key "ownr"`, the ApplicationSet gets `RenderTemplateParamsError`, and nothing is applied until it is fixed.
> 3. Each string field is rendered independently, and only strings are rendered, so a template cannot create or remove an object such as `automated`. `templatePatch` is one template covering the whole patch text, so `{{- if .autoSync}}` can include or omit the block, and the result is applied as a strategic merge patch.
> 4. `[ServerSideApply=true]` only. The Application types declare no merge keys for lists, so the strategic merge patch replaces the list. Repeat `CreateNamespace=true` in the patch if you need both.
> 5. `env` and `expandenv` would let anyone who writes a template read the controller's environment, and `getHostByName` would let them resolve names from inside the cluster; the code comment says "Avoid allowing the user to learn things about the environment." `{{now}}` returns a different value on every render, so the Application differs from the live one on every reconcile and is updated each time, possibly triggering syncs.
> 6. A title containing a newline and indented YAML can add fields to the patch, for example a `syncPolicy` or a different `source`, within whatever the project allows. Pipe it through `toJson` (`description: {{ .title | toJson }}`), which emits an escaped, quoted string, and keep untrusted values out of patches where possible.
> 7. Helm rendered the chart first and replaced `{{.cluster}}` with an empty string, so the ApplicationSet that reached the cluster already had `-guestbook` as a literal name. Escape the placeholders as Helm string literals.
> 8. `mergeGeneratorTemplate` merges `spec.template` into the generator template with mergo and no override. mergo treats `false` as an empty value and fills it from `spec.template`, so `true` wins. Remove `prune` from `spec.template` or set it with `templatePatch`.

## Exercises

1. Read `deeplyReplaceWithFilter` in `applicationset/utils/utils.go` and list which kinds of values are rendered, which are copied, and which are decoded and re-encoded. Predict what happens to a template in `spec.source.helm.valuesObject`.
2. Take one of your fasttemplate ApplicationSets and migrate it to Go templates using the table in `GoTemplate.md`. Write down every parameter whose name changes (`path` to `.path.path`, labels to `index`).
3. Write a `templatePatch` that adds `ignoreDifferences` for HorizontalPodAutoscaler-managed replicas only when a parameter `hpa` is true. Check that a false value cannot produce an empty key.
4. Read Sprig's `nonhermeticFunctions` list in v3.3.0 `functions.go` and decide which of them, if any, could ever be safe in an ApplicationSet template.
5. Design the naming scheme for Applications generated from pull requests across 30 repositories, given that names must be unique, at most 253 characters, and readable. Decide where you would use `normalize` and where `slugify`.

## What changed in your mental model?

Before: the ApplicationSet template is a YAML file with placeholders, rendered like a Helm chart. After: it is a typed `Application` walked field by field, where only strings are rendered and each is an independent template. Structure comes from a separate strategic merge patch with its own rules (lists replace, `null` deletes) and with two fields it is not allowed to change. The engine choice changes the shape of every parameter, missing values fail silently unless told otherwise, and a single bad render freezes the whole ApplicationSet.

## Can you explain this to a teammate?

A teammate asks why their ApplicationSet created an Application named `web-<no value>` and why setting `prune: '{{.prune}}'` is rejected by `kubectl`. In two minutes, explain Go's default `missingkey` behaviour, the string-only rendering rule, and how `missingkey=error`, `dig` and `templatePatch` fix both.

## Red-team this design

> Ravi builds a self-service ApplicationSet: a Git files generator reads `tenants/*/app.yaml`, which tenants edit through merged pull requests. Each file has `name`, `repo`, `path`, `namespace`, `project` and `extraPatch`. The ApplicationSet uses Go templates without options. `spec.template.spec.project` is `'{{.project}}'`, `metadata.namespace` is `'{{.namespace}}'`, and `templatePatch` is `'{{.extraPatch}}'` so tenants can customise anything. Names are `'{{.name}}'`. The ApplicationSet is installed by a Helm chart.

What can go wrong?

> [!success]- Discussion
> - **Tenant-chosen project:** `'{{.project}}'` lets each tenant pick any AppProject that exists, including a privileged one, so project boundaries are only as strong as the review of the YAML file. A templated project also disables source integrity for the Git generator and blocks `argocd appset generate`. Use one ApplicationSet per project, or constrain the value in review and in policy ([[08 - ApplicationSet Security]]).
> - **`extraPatch` is arbitrary patch input:** tenants can change sources, destinations, sync policy and finalizers within the chosen project. `spec.project` and `metadata.namespace` are protected, nothing else is. Offer specific, typed fields and render them with `toJson`.
> - **`metadata.namespace` does nothing:** it is overwritten with the ApplicationSet's namespace, which may surprise tenants who think they are isolated by namespace.
> - **No `missingkey=error`:** a missing field renders `<no value>`, producing broken Applications instead of a clear error.
> - **Names collide:** `'{{.name}}'` is not normalised or unique across tenants. One tenant can take another's name, and the duplicate is rejected, so whichever file sorts first wins.
> - **Helm:** every placeholder is rendered by Helm first and becomes empty unless escaped, so the chart produces an ApplicationSet with blank names and paths.
> - **Blast radius:** a single tenant file that fails to render blocks creates, updates and deletes for every tenant until fixed.

## Common interview and system-design question

*"How would you let 50 teams self-serve Argo CD Applications from a monorepo, safely?"* A strong answer uses a Git files generator over per-team files with a schema, Go templates with `missingkey=error`, `dig` for optional fields, and `normalize` for names that include a team prefix to prevent collisions. It keeps the project fixed per ApplicationSet (one ApplicationSet per team or per project) rather than templated, uses `templatePatch` only for typed, whitelisted options with `toJson` escaping, and relies on the forced namespace and restored project as backstops, not as the main control. It validates every change in CI with `argocd appset generate`, and considers the blast radius of one bad file blocking everyone, perhaps by splitting into several ApplicationSets.

## What to build next

Read [[06 - Controlling Resource Modification and Deletion]] next: once the controller has rendered an Application, it has to decide whether to create, update or delete it, and which live fields to leave alone. Then convert one of your own ApplicationSets to Go templates with `missingkey=error`, preview it with `argocd appset generate`, and diff the output against the live Applications.

**Next:** [[06 - Controlling Resource Modification and Deletion]]
