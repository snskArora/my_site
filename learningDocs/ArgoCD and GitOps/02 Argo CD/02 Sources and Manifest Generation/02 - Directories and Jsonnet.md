#argocd #repo-server #manifests

# Directories and Jsonnet

> [!abstract] What you will learn
> - How a `Directory` source turns files into manifests: which files are candidates, in what order the filters run, and how YAML, JSON and Jsonnet are parsed.
> - What `recurse`, `include`, `exclude` and `disableExtensionFilter` do, and the glob semantics behind `include` and `exclude`.
> - When a non-manifest file is silently ignored, when it fails the render, and how the `+argocd:skip-file-rendering` marker changes that.
> - How the combined size limit and symlink rules protect the repo server.
> - How Jsonnet is evaluated: top-level arguments, external variables, library paths, import search order and what the output must look like.
> - How the October 2026 Jsonnet advisory changed imports, and what `jsonnet.enable: "false"` really does.
> - How to debug the common directory and Jsonnet failures.

## The problem

The simplest GitOps repository is a folder of finished YAML. No templating, no overlays: what you see in Git is what goes to the cluster. Argo CD calls this a `Directory` source, and it is also what every source falls back to when detection finds nothing else ([[01 - Application Sources and Tool Detection]]).

"Read every YAML file" sounds trivial, but real directories are messy. They contain CI configuration, Helm values files, READMEs, encrypted secrets with odd extensions, symlinks and subfolders. Some files look like manifests but are not. Some are huge. The repo server has to decide, file by file, whether to read it, whether a parse failure is an error or noise, and how much memory it is willing to spend, all on content that tenants control.

Jsonnet lives inside the same code path. Jsonnet is a data templating language: a superset of JSON with variables, functions, imports and conditionals, whose output is plain JSON. Any `.jsonnet` file in a directory source is evaluated in-process by the repo server, which makes it powerful and, as a 2026 advisory showed, a place where the boundaries matter.

## The directory pipeline

`findManifests` in `reposerver/repository/repository.go` does all the work. It runs in two passes: first it selects candidate files and checks their combined size, then it parses them.

```mermaid
flowchart TD
    W["filepath.Walk over path"] --> D{"Directory?"}
    D -->|"top level"| W
    D -->|"subdirectory and recurse false"| SKIP["Skip the whole subtree"]
    D -->|"file"| X{"Extension filter on and name not .yaml .yml .json .jsonnet?"}
    X -->|"yes"| IGN["Ignore"]
    X -->|"no"| S{"Symlink?"}
    S -->|"points outside repo"| ERR["Error: illegal filepath in symlink"]
    S -->|"target missing or not a regular file"| WARN["Ignore with warning"]
    S -->|"regular file inside repo"| E{"Matches exclude?"}
    E -->|"yes"| IGN
    E -->|"no"| I{"include set and not matched?"}
    I -->|"yes"| IGN
    I -->|"no"| M{"Contains +argocd:skip-file-rendering?"}
    M -->|"yes"| IGN
    M -->|"no"| SZ["Add size unless .jsonnet, fail if over the limit"]
    SZ --> P["Parse: Jsonnet, JSON or YAML"]
```

### Selecting candidates

`getPotentiallyValidManifests` walks the application directory with `filepath.Walk`, which visits entries in lexical order and does not follow symlinked directories. For each entry:

1. **Directories.** The top-level directory is always entered. Subdirectories are skipped entirely (`filepath.SkipDir`) unless `directory.recurse` is true.
2. **Extension filter.** Unless `disableExtensionFilter` is true, a file must match `^.*\.(yaml|yml|json|jsonnet)$` (the `manifestFile` regular expression). Everything else (`.md`, `.txt`, `.libsonnet`, `.yaml.sealed`) is ignored without a message.
3. **Symlinks.** A symlinked file is resolved with `files.ResolveInbound` against the repository root. A link that resolves outside the repository fails the whole render with `illegal filepath in symlink at "<path>"`. A link whose target is missing, or resolves to something other than a regular file, is skipped with the warning `skipping manifest file ...` in the repo-server log. A link to a regular file inside the repository is read through.
4. **Exclude, then include.** Both are glob patterns matched against the file's path relative to the application directory. A file matching `exclude` is dropped. If `include` is set, a file not matching it is dropped.
5. **Skip marker.** The file is read and, if it contains the string `+argocd:skip-file-rendering` anywhere, dropped. Usually it is written as a YAML comment, `# +argocd:skip-file-rendering`.
6. **Size.** The file's size is added to a running total, except for `.jsonnet` files. If the total exceeds the limit, the render fails with `exceeded max combined manifest file size`.

Only after every file has passed this pass does parsing start. That ordering is deliberate: the comment on `findManifests` says it validates the directory "before loading any manifests to save memory".

### Glob semantics for include and exclude

`include` and `exclude` use `util/glob`, a cached wrapper around the `gobwas/glob` library, called without separator characters. Two consequences:

- `*` matches across `/`. With `recurse: true`, `include: '*.yaml'` matches `a.yaml` and `sub/dir/b.yaml` alike, and `exclude: 'vendor/*'` drops everything under `vendor/` at any depth below it.
- Brace alternation selects several patterns: `'{*.yml,*.yaml}'` or `'{config.json,env-usw2/*}'`. There is only one `include` and one `exclude` string per source, so braces are how you express a list.

A pattern that fails to compile is logged (`failed to compile pattern ...`) and treated as "no match". For `exclude` that means nothing is excluded; for `include` it means nothing is included, and the application renders empty.

### disableExtensionFilter

Some tools store manifests under non-standard extensions; Sealed Secrets, for example, is often used with `*.yaml.sealed`. Setting `disableExtensionFilter: true` removes step 2, so `include` and `exclude` become the only filters. The upstream page (`docs/user-guide/directory.md`, "Allowing Custom File Extensions") is explicit that you then have to list every extension you want, including the standard ones: `include: '*.yaml.sealed'` alone drops your ordinary `.yaml` files. With the filter off and neither pattern set, every file is read and counted toward the size limit, and the repo server logs a warning: `disableExtensionFilter is enabled without include or exclude; all files in the directory will be read and considered as manifests`.

With the filter off, files that do not end in `.json` or `.jsonnet` go through the YAML parser. JSON is valid YAML, so that also works for JSON content under another extension.

### Parsing YAML and JSON

`getObjsFromYAMLOrJSON` parses each non-Jsonnet candidate.

**`.json` files** must hold exactly one JSON object. A second object in the same file fails with `Found multiple objects in "<file>". Only single objects are allowed in JSON files.` A top-level JSON array is not accepted either. To ship several objects in one JSON file, wrap them in a Kubernetes `List` (below).

**Everything else** goes through the Kubernetes YAML-or-JSON decoder, document by document (`splitYAMLOrJSON`). Empty documents (`---` with nothing after it) are skipped. When a document fails to decode, the outcome depends on context:

| Situation | Result |
|---|---|
| Earlier documents in the same file decoded fine, a later one failed | Error `Failed to unmarshal "<file>": ...`; the file is clearly a manifest with a mistake in it |
| No document decoded, and the raw file contains all three strings `apiVersion:`, `kind:` and `metadata:` | Error `Failed to unmarshal ...`; it looks like a broken manifest |
| No document decoded, and one of those strings is missing | File silently ignored; treated as unrelated YAML |

A document "fails to decode" if it is not valid YAML, or if it has no `kind`: the decoder targets Kubernetes' `Unstructured` type, which rejects objects without one (`Object 'Kind' is missing`). That is why a Helm `values.yaml` or a CI file usually disappears quietly, while a Helm template (`{{ ... }}` with `apiVersion:`, `kind:` and `metadata:` in it) fails the render. It also means any YAML document that has both `apiVersion` and `kind` is accepted as an object, whatever it is. A `kustomization.yaml` found by a directory source becomes a target object of kind `Kustomization`, which the cluster does not know.

> [!warning] JSON files that are not Kubernetes objects
> For `.json` files there is one more branch. When decoding as an object fails, `getObjsFromYAMLOrJSON` tries to decode the file as an OCI image manifest (`imagev1.Manifest`) and returns `Failed to unmarshal` only if that also fails. Reading the code at v3.6.3, Go's JSON decoder ignores unknown fields, so almost any JSON object passes that second test, and the file's content is then passed on without a `kind`, to fail later in the controller rather than in the repo server. Do not rely on stray `.json` files (`package.json`, editor settings) being ignored: exclude them, or keep them out of the application directory.

### Lists

After any tool has rendered, `GenerateManifests` unpacks every object that has a top-level `items` array (`obj.IsList()` in `k8s.io/apimachinery` checks only that field, not the kind), so a `v1/List` or a `ConfigMapList` contributes its items rather than itself. A list with `items: null` is dropped (`isNullList`). Every resulting object except CustomResourceDefinitions then gets the tracking label or annotation (see [[04 - Resource Tracking]]).

## Limits and isolation

Directory sources read tenant-controlled files inside the repo server, so two protections apply.

**Combined size.** `--max-combined-directory-manifests-size` on `argocd-repo-server` (environment variable `ARGOCD_REPO_SERVER_MAX_COMBINED_DIRECTORY_MANIFESTS_SIZE`, key `reposerver.max.combined.directory.manifests.size` in `argocd-cmd-params-cm`) defaults to `10M`. It was added for CVE-2022-31016 (GHSA-jhqp-vf4w-rpwq), a denial-of-service through large manifest files. The advisory explains the reasoning: parsed manifests take much more memory than their size on disk, and the 10M default keeps one application from consuming more than about 3G even with a maliciously crafted file. The total counts every candidate after filtering, including YAML files that later turn out to be "unrelated" and are ignored. A value of 0 disables the check. `.jsonnet` files are not counted; the code comment says memory use is "jsonnet's responsibility".

**Symlinks.** Before any generation, the repo server rejects a checkout that contains a symlink pointing outside the repository, unless `--allow-oob-symlinks` is set ([[04 - The Repo Server]]). The per-file check in step 3 is a second line inside `findManifests`. Symlinks staying inside the repository are allowed and followed.

## Jsonnet

### What gets evaluated

Every candidate whose name ends in `.jsonnet` is evaluated, one file at a time, each with a fresh go-jsonnet virtual machine (`makeJsonnetVM`; Argo CD v3.6.3 pins `github.com/google/go-jsonnet` v0.22.0 in `go.mod`). Library files ending in `.libsonnet` do not match the extension filter, so they are never evaluated on their own; they are only read when a `.jsonnet` file imports them. With `recurse: true`, `.jsonnet` files in every subdirectory are evaluated, including any that ship inside vendored libraries; exclude such directories explicitly.

If `jsonnet.enable` is `"false"` in `argocd-cm`, `.jsonnet` files are skipped with no error. The check in `findManifests` is `discovery.IsManifestGenerationEnabled(v1alpha1.ApplicationSourceTypeDirectory, ...)`, because the `jsonnet.enable` key is mapped to the `Directory` type. YAML and JSON files in the same directory still render, so a directory that holds only Jsonnet renders as empty.

### Inputs: TLAs, external variables and libraries

The options live under `spec.source.directory.jsonnet` (`ApplicationSourceJsonnet` in `pkg/apis/application/v1alpha1/types.go`):

| Field | Jsonnet concept | How it is passed |
|---|---|---|
| `tlas` | Top-level arguments (TLAs): parameters of a file whose top-level value is a function | `vm.TLAVar(name, value)`, or `vm.TLACode` when `code: true` |
| `extVars` | External variables, read anywhere with `std.extVar('name')` | `vm.ExtVar`, or `vm.ExtCode` when `code: true` |
| `libs` | Extra import search directories | Added to the importer's search path |

Each entry has `name`, `value` and an optional `code` flag. Without `code`, the value is a Jsonnet string. With `code: true`, the value is parsed as Jsonnet, so `"3"` becomes the number 3 and `"{a: 1}"` an object. Before either, `makeJsonnetVM` runs `env.Envsubst` on every value, so `$ARGOCD_APP_NAMESPACE` or `${ARGOCD_APP_NAME}` expand to the build environment from [[01 - Application Sources and Tool Detection]]. The same TLAs and external variables are given to every `.jsonnet` file in the directory.

`libs` entries are resolved relative to the repository root, not the application directory (`pathutil.ResolveFileOrDirectoryPath(repoRoot, repoRoot, p)`). An absolute entry such as `/vendor` is also treated as relative to the repository root. The resolved path, after following symlinks, must stay inside the repository or the render fails.

### Import search order

The importer search path is the application directory followed by the `libs` entries, in the order given. For a relative import, Argo CD's `confinedImporter.locate` mirrors go-jsonnet's own order: first the directory of the importing file, then the search path in reverse, so the last `libs` entry is tried first and the application directory last. The first path that exists wins. This matters when two libraries provide a file with the same name.

### Import confinement (GHSA-m3vr-7329-44ww)

Before v3.6.0-rc2, v3.5.4, v3.4.10 and v3.3.15, Jsonnet imports used go-jsonnet's plain file importer, which accepts absolute paths. Advisory GHSA-m3vr-7329-44ww (CVE-2026-113672, critical, published 2026-10-07) describes the consequence: `import`, `importstr` and `importbin` could read any file the repo-server process could read, through an absolute path, a `../` traversal or a symlink, and a device file such as `/dev/zero` could exhaust memory. The file could arrive through Git or be uploaded through the local-diff endpoint (`POST /api/v1/applications/manifestsWithFiles`) by any user with `get` on a directory Application.

At v3.6.3 every import goes through `confinedImporter`. `Import` first locates the candidate with `Lstat` calls only, then `validate` resolves symlinks with `files.ResolveInbound` and rejects:

- a path that resolves outside the repository root: `jsonnet import "<path>" resolves outside repository root`;
- anything that is not a regular file: `jsonnet import "<path>" is not a regular file`.

Only then is the file read. The code comment explains why validation comes first: go-jsonnet's importer reads the whole file unconditionally, so checking afterwards would let `/dev/zero` exhaust memory before the rejection ran. Imports that stay inside the repository work as before.

### What the output must be

`EvaluateFile` returns a JSON string. `findManifests` first tries to unmarshal it as an array of Kubernetes objects, then as a single object:

- an array of objects, each with `apiVersion` and `kind`: each element becomes a manifest;
- a single object with `kind`: one manifest, unpacked if it is a `List`;
- anything else fails with `Failed to unmarshal generated json "<file>": ...`.

The common surprise is an object whose fields are manifests, the shape many Jsonnet libraries produce (`{ deployment: {...}, service: {...} }`). It has no `kind` at the top, so it fails. Convert it to an array in the entry file, for example `[obj[k] for k in std.objectFields(obj)]`.

Jsonnet runs inside the repo-server process through the go-jsonnet library. The external-command timeouts described in [[04 - The Repo Server]] (`ARGOCD_EXEC_TIMEOUT`) apply to subprocesses such as `helm`, `kustomize` and `git`, not to Jsonnet evaluation.

## Example

Ravi runs the metrics stack from `git.example.com/platform/deploy.git`. The application directory holds one Jsonnet entry file, a shared library lives under `jsonnet/lib/` at the repository root, and a CI file sits next to the manifests.

```text
jsonnet/lib/
  labels.libsonnet
apps/metrics/
  main.jsonnet
  namespace.yaml
  ci-lint.yaml          # CI configuration, not a manifest
  vendor/               # vendored upstream library with example .jsonnet files
```

`main.jsonnet` takes the namespace and replica count as top-level arguments and reads one external variable:

```jsonnet
// apps/metrics/main.jsonnet
local labels = import 'labels.libsonnet';   // found through libs: jsonnet/lib

function(ns, replicas=1)
  local common = labels.common('metrics', std.extVar('team'));
  [
    {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'metrics', namespace: ns, labels: common },
      spec: {
        replicas: replicas,
        selector: { matchLabels: { app: 'metrics' } },
        template: {
          metadata: { labels: common { app: 'metrics' } },
          spec: { containers: [{ name: 'metrics', image: 'registry.example.com/metrics:1.4.2' }] },
        },
      },
    },
    {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: 'metrics', namespace: ns, labels: common },
      spec: { selector: { app: 'metrics' }, ports: [{ port: 9090 }] },
    },
  ]
```

The Application:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: metrics
  namespace: argocd
spec:
  project: platform
  source:
    repoURL: https://git.example.com/platform/deploy.git
    targetRevision: main
    path: apps/metrics
    directory:
      # Top level only, so vendor/ is never walked; exclude the CI file explicitly.
      recurse: false
      exclude: 'ci-lint.yaml'
      jsonnet:
        tlas:
          - name: ns
            value: $ARGOCD_APP_NAMESPACE
          # code: true makes "3" the number 3, not the string "3".
          - name: replicas
            value: "3"
            code: true
        extVars:
          - name: team
            value: $ARGOCD_APP_PROJECT_NAME
        # Relative to the repository root, not to apps/metrics.
        libs:
          - jsonnet/lib
  destination:
    name: prod
    namespace: monitoring
```

What the repo server does: the walk sees `ci-lint.yaml` (excluded), `main.jsonnet` and `namespace.yaml`, and skips `vendor/` because `recurse` is false. `main.jsonnet` is evaluated with `ns="monitoring"`, `replicas=3` and `team="platform"`; `import 'labels.libsonnet'` is not found next to `main.jsonnet`, so the importer tries `jsonnet/lib` and finds it there. The output array yields a Deployment and a Service, and `namespace.yaml` adds the Namespace. If Ravi later sets `recurse: true`, he must also add `vendor/*` to `exclude`, written as `'{ci-lint.yaml,vendor/*}'`, or the vendored example files are evaluated too.

> [!info] Built from
> `docs/user-guide/directory.md` and `docs/user-guide/jsonnet.md` at v3.6.3, checked against `findManifests`, `getPotentiallyValidManifestFile`, `makeJsonnetVM` and `confinedImporter` in `reposerver/repository/repository.go`. The Application was validated against the v3.6.3 Application CRD. The Jsonnet program is illustrative and was not evaluated.

## Under the hood

In the order the code runs (all in `argo-cd` at v3.6.3):

1. **`reposerver/repository/repository.go`, `GenerateManifests`.** After `GetAppSourceType` returns `Directory`, it takes `q.ApplicationSource.Directory` (or an empty `ApplicationSourceDirectory` if the block is absent) and calls `findManifests(logCtx, appPath, repoRoot, env, *directory, q.EnabledSourceTypes, maxCombinedManifestQuantity)`. The size limit comes from the repo-server flag, passed down from `runManifestGenAsync`.
2. **`findManifests`.** Calls `getPotentiallyValidManifests` first. On error it logs `failed to get potentially valid manifests: ...` and returns it wrapped.
3. **`getPotentiallyValidManifests`.** Warns if `disableExtensionFilter` is set without `include` or `exclude`, then runs `filepath.Walk`, calling `getPotentiallyValidManifestFile` for each file, logging any returned warning, accumulating sizes for non-Jsonnet files and returning `ErrExceededMaxCombinedManifestFileSize` when the limit is exceeded.
4. **`getPotentiallyValidManifestFile`.** Applies, in order: the `manifestFile` regular expression (unless disabled), symlink resolution with `files.ResolveInbound`, the regular-file check, `exclude`, `include`, and the `skipFileRenderingMarker` check after reading the file.
5. **Back in `findManifests`, per candidate.** For `.jsonnet`: checks `jsonnet.enable` through `IsManifestGenerationEnabled`, builds a VM with `makeJsonnetVM`, calls `vm.EvaluateFile`, and unmarshals the result as `[]*unstructured.Unstructured` or, failing that, a single `unstructured.Unstructured`. Errors carry the gRPC `FailedPrecondition` code. For other files: `getObjsFromYAMLOrJSON`.
6. **`makeJsonnetVM`.** Runs `env.Envsubst` over TLA and external-variable values, registers them as string or code, builds the search path `[appPath] + libs` (each lib through `pathutil.ResolveFileOrDirectoryPath`), and installs `confinedImporter{FileImporter: &jsonnet.FileImporter{JPaths: jpaths}, repoRoot: repoRoot}`.
7. **`confinedImporter.Import`.** `locate` finds the candidate with `os.Lstat` in the order importing directory, then search path reversed; `validate` resolves it inside `repoRoot` and requires a regular file; only then does it call `FileImporter.Import`.
8. **`getObjsFromYAMLOrJSON` and `splitYAMLOrJSON`.** Open the file as UTF-8 (`utfutil.OpenFile`); `.json` goes through `json.NewDecoder` with the single-object rule and the OCI-manifest fallback; everything else through `kubeyaml.NewYAMLOrJSONDecoder` with the "looks like a manifest" heuristic on failure.
9. **Back in `GenerateManifests`.** Unpacks lists, drops null lists, sets tracking metadata on every non-CRD object, and marshals to JSON.

The same `findManifests` path serves `GenerateManifestWithFiles`, the endpoint behind `argocd app diff --local` with server-side generation, which renders files streamed from the CLI instead of a checkout.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `Failed to unmarshal "values.yaml": ...` or similar on a non-manifest file | The file has `apiVersion:`, `kind:` and `metadata:` somewhere but is not a valid object (Helm template, documentation snippet) | `exclude` it, or add `# +argocd:skip-file-rendering` |
| A `Kustomization` object appears in the diff and sync fails on an unknown kind | `recurse: true` over a tree that contains Kustomize overlays, or Kustomize disabled | Point separate Applications at the overlays; exclude `kustomization.yaml` |
| Application renders nothing, no error | `include` too narrow or a pattern that does not compile; files under a non-standard extension; subfolders without `recurse` | Check the patterns against paths relative to `path`; set `recurse` or `disableExtensionFilter` as needed |
| `exceeded max combined manifest file size` | Candidate files exceed `reposerver.max.combined.directory.manifests.size` (default 10M), including ignored non-manifest YAML | Exclude large non-manifest files; raise the limit deliberately |
| `invalid manifest file ...: illegal filepath in symlink at ...` | A symlinked file resolves outside the repository | Replace the symlink with a copy or a link inside the repository |
| `Found multiple objects in "x.json". Only single objects are allowed in JSON files.` | Several JSON objects in one `.json` file | Split the file, use YAML, or wrap them in a `List` |
| `Failed to evaluate jsonnet "main.jsonnet": ... couldn't open import ...` | Library not on the search path; `libs` written relative to `path` instead of the repository root | Write `libs` relative to the repository root |
| `jsonnet import "..." resolves outside repository root` | An import uses an absolute path, `../` beyond the repository, or a symlink out of it | Vendor the library into the repository and add it to `libs` |
| `Failed to unmarshal generated json "main.jsonnet": ...` | Output is an object of objects, or elements lack `kind` | Return an array of objects, or one object |
| Jsonnet manifests vanished after a settings change | `jsonnet.enable: "false"` skips `.jsonnet` files without error | Re-enable, or move the program to a CMP |
| A TLA arrives as the string `"3"` instead of the number 3 | `code` not set | Set `code: true` for non-string values |
| `${KUBE_VERSION}` in a TLA expands to nothing | Not part of the Jsonnet build environment | Pass the value explicitly |

## Debugging

- **Render it.** `argocd app manifests <app> --source git` shows the rendered objects or the exact error string from the tables above.
- **Check the effective options.** `argocd app get <app> -o yaml` shows `spec.source.directory`; remember that `.argocd-source*.yaml` files in the directory can add or change it.
- **Repo-server warnings.** `skipping manifest file "<path>": ...` for missing or non-regular symlink targets; `disableExtensionFilter is enabled without include or exclude; ...`; `failed to compile pattern <pattern> due to error ...` for broken globs. Errors from the candidate pass are logged as `failed to get potentially valid manifests: ...` with the application field set.
- **Test patterns locally.** Patterns are matched against the path relative to `spec.source.path`, and `*` crosses directory boundaries. List the files in the directory at the target revision and check each against `include` and `exclude` by hand.
- **Test Jsonnet locally.** Evaluate with the `jsonnet` command, passing `--tla-str`, `--tla-code`, `--ext-str`, `--ext-code` and `-J <lib>` flags that mirror the Application, with `-J` paths relative to the repository root. The go-jsonnet and C++ implementations accept the same language, but Argo CD's import confinement is stricter than either command-line tool.
- **Set options from the CLI.** `argocd app set <app>` takes `--directory-recurse`, `--directory-include`, `--directory-exclude`, `--directory-disable-extension-filter`, `--jsonnet-tla-str`, `--jsonnet-tla-code`, `--jsonnet-ext-var-str`, `--jsonnet-ext-var-code` and `--jsonnet-libs` (flags defined in `cmd/util/app.go`).

## When to use a directory source or Jsonnet

| Situation | Choice | Why |
|---|---|---|
| Manifests are finished YAML, perhaps rendered by CI or the source hydrator | Directory | No tool runs; what is in Git is what is applied |
| Several variants that differ in a few fields | Kustomize ([[03 - Kustomize in Argo CD]]) | Overlays are easier to review than copies |
| Packaging for others to install with values | Helm ([[04 - Helm in Argo CD]]) | Chart ecosystem, versioned releases |
| Heavy computation, generated lists, shared logic across many apps, and a team that knows Jsonnet | Jsonnet in a directory source | A real language with functions and imports, evaluated in-process with no extra binary |
| Jsonnet with a dependency manager such as jsonnet-bundler, or Tanka | Vendor dependencies into the repository, or use a CMP ([[07 - Config Management Plugins]]) | Argo CD does not fetch Jsonnet dependencies; imports must resolve inside the repository |
| Files under unusual extensions in one directory | Directory with `disableExtensionFilter` and an explicit `include` | Filters stay explicit |
| Instance that does not use Jsonnet | `jsonnet.enable: "false"` | Removes a code path that has had a critical advisory |

## Sources

- `argo-cd` `reposerver/repository/repository.go`, `findManifests`, `getPotentiallyValidManifests`, `getPotentiallyValidManifestFile`, `getObjsFromYAMLOrJSON`, `splitYAMLOrJSON`, `makeJsonnetVM`, `confinedImporter` (`Import`, `locate`, `validate`), `isNullList`, `GenerateManifests`, constants `manifestFile` and `skipFileRenderingMarker`, `ErrExceededMaxCombinedManifestFileSize`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `ApplicationSourceDirectory`, `ApplicationSourceJsonnet`, `JsonnetVar`, `Env.Envsubst`, at v3.6.3
- `argo-cd` `util/glob/glob.go`, `Match`, at v3.6.3
- `argo-cd` `util/io/files/util.go`, `ResolveInbound`, and `util/io/path/resolved.go`, `ResolveFileOrDirectoryPath`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `sourceTypeToEnableGenerationKey`, at v3.6.3
- `argo-cd` `cmd/argocd-repo-server/commands/argocd_repo_server.go`, flag `--max-combined-directory-manifests-size`, at v3.6.3
- `argo-cd` `cmd/util/app.go`, directory and Jsonnet flags, at v3.6.3
- `argo-cd` `go.mod` (`github.com/google/go-jsonnet v0.22.0`, `github.com/gobwas/glob v1.0.0`, `k8s.io/apimachinery v0.37.0`), at v3.6.3
- `argo-cd` `docs/user-guide/directory.md`, `docs/user-guide/jsonnet.md`, `docs/user-guide/tool_detection.md`, at v3.6.3
- `kubernetes/apimachinery` `pkg/apis/meta/v1/unstructured/helpers.go`, `unstructuredJSONScheme.Decode` (missing-kind error), at v0.37.0
- GitHub security advisory GHSA-m3vr-7329-44ww (CVE-2026-113672), "A Jsonnet import can read files from the repo-server", https://github.com/argoproj/argo-cd/security/advisories/GHSA-m3vr-7329-44ww (read 2026-11-30)
- GitHub security advisory GHSA-jhqp-vf4w-rpwq (CVE-2022-31016), "DoS through large directory app manifest files", https://github.com/argoproj/argo-cd/security/advisories/GHSA-jhqp-vf4w-rpwq (read 2026-11-30)
- Jsonnet language: https://jsonnet.org (top-level arguments, external variables, imports)

## Key takeaways

- A directory source walks `path` (top level only unless `recurse`), filters by extension, symlink rules, `exclude`, `include` and the skip marker, checks the combined size, and only then parses.
- `include` and `exclude` are single glob strings matched against paths relative to `path`; `*` crosses `/`; braces express lists.
- Non-manifest YAML is ignored only if it does not look like a manifest; anything with `apiVersion` and `kind` becomes an object, including `kustomization.yaml`.
- `.json` files hold one object; use YAML or a `List` for several.
- Jsonnet is evaluated per `.jsonnet` file, in-process, with TLAs, external variables (both env-substituted) and `libs` relative to the repository root.
- Since the October 2026 fix, Jsonnet imports must resolve to regular files inside the repository.
- Output must be an array of objects or one object; an object of objects fails.
- `jsonnet.enable: "false"` skips Jsonnet files silently; it does not fail renders.

## Common misconceptions

- **"A directory source reads every YAML file in the tree."** Only the top level, unless `recurse: true`.
- **"`include: '*.yaml'` only matches files at the top."** `*` matches across directory separators.
- **"Non-manifest YAML files are always ignored."** Only if they fail to decode and do not contain all of `apiVersion:`, `kind:` and `metadata:`; otherwise they fail the render, or are applied if they decode.
- **"`libs` are relative to the application path."** They are relative to the repository root.
- **"Jsonnet `.libsonnet` files are rendered too."** They are only read through imports.
- **"Disabling Jsonnet makes Jsonnet applications fail."** They render without their Jsonnet output.

## Self-check questions

1. In which order are the extension filter, `exclude`, `include` and the skip marker applied?
2. A directory source with `recurse: true` contains `charts/app/templates/deploy.yaml` with Helm template syntax. What happens and why?
3. Why does a `values.yaml` usually not break a directory source, and when does it?
4. An Application sets `libs: [vendor]` and `path: apps/x`. Where does Argo CD look for `vendor`?
5. Two libraries in `libs: [lib/a, lib/b]` both contain `util.libsonnet`. Which one does `import 'util.libsonnet'` get, assuming no such file next to the importing file?
6. What does the repo server do with a Jsonnet program whose output is `{ deploy: {...}, svc: {...} }`?
7. Name two checks the confined importer performs, and why it performs them before reading the file.
8. Why can a directory source fail the size limit even when most of its large files are not manifests?

> [!success]- Answers
> 1. Extension filter first (unless disabled), then symlink resolution, then `exclude`, then `include`, then the skip marker (which requires reading the file), then the size accounting.
> 2. The file is a candidate (recursion, `.yaml` extension). Template syntax makes it fail to decode, and it contains `apiVersion:`, `kind:` and `metadata:`, so the render fails with `Failed to unmarshal`. Exclude `charts/*`, or render the chart with a Helm source.
> 3. It fails to decode as an object (no `kind`) and usually does not contain all three of `apiVersion:`, `kind:` and `metadata:`, so it is treated as unrelated YAML. It breaks the render when it contains all three strings, for example embedded example manifests in comments or values.
> 4. At `<repository root>/vendor`, not `apps/x/vendor`. `libs` are resolved relative to the repository root.
> 5. `lib/b/util.libsonnet`. After the importing file's directory, the search path is tried in reverse: `lib/b`, `lib/a`, then the application directory.
> 6. It fails with `Failed to unmarshal generated json`. The value is neither an array of objects nor a single object with a `kind`. Return `[obj[k] for k in std.objectFields(obj)]` instead.
> 7. That the import, after symlink resolution, is inside the repository root, and that it is a regular file. They run before reading because go-jsonnet's file importer reads the whole file unconditionally, so a device such as `/dev/zero` would exhaust memory before a later check could reject it.
> 8. The size is summed over all candidates after filtering and before parsing. Large YAML files that are later ignored as unrelated still count. Exclude them so they are not candidates.

## Exercises

1. Read `getPotentiallyValidManifestFile` and write down, for each of these files, whether it becomes a candidate with default options: `README.md`, `deploy.yaml`, `secret.yaml.sealed`, `lib.libsonnet`, `link.yaml` (a symlink to `../shared/cm.yaml` inside the repository), `out.yaml` (a symlink to `/etc/hosts`).
2. Design `include` and `exclude` for a repository where manifests are `*.yaml` at any depth, except `ci/` and `docs/`, and Sealed Secrets use `*.yaml.sealed`. Decide whether you need `disableExtensionFilter`.
3. Take a Jsonnet library that returns an object of manifests and write the smallest `main.jsonnet` that turns it into a list Argo CD accepts.
4. Your platform team wants to offer Jsonnet with jsonnet-bundler dependencies. Compare vendoring into Git against a CMP, considering import confinement, review, and what runs where.

## What changed in your mental model?

Before: a directory source "applies the YAML in a folder". After: it is a filter pipeline with a heuristic at the end. Which files count depends on recursion, an extension filter, glob patterns that cross directories, symlink rules, a skip marker and a size budget, and whether a bad file is noise or an error depends on three magic strings. Jsonnet is not a separate tool but a branch of that pipeline, evaluated in-process and now confined to the repository. Knowing the pipeline lets you predict exactly which objects a directory will produce.

## Can you explain this to a teammate?

A teammate turned on `recurse: true` to pick up a new subfolder, and now the application fails with `Failed to unmarshal "charts/redis/templates/statefulset.yaml"`. Explain in two minutes why turning on recursion did this, and the two ways to fix it.

## Red-team this design

> A shared Argo CD instance lets tenants create directory Applications pointed at their own repositories. To make life easy, the platform team sets `disableExtensionFilter: true` with no `include` or `exclude` in the ApplicationSet template, raises `reposerver.max.combined.directory.manifests.size` to `0` to stop "size errors", keeps Jsonnet enabled because one team uses it, and enables `--allow-oob-symlinks` because a tenant's monorepo uses symlinks to a shared folder outside the application path.

What can go wrong?

> [!success]- Discussion
> - **Extension filter off, no patterns:** every file in every tenant directory is read and parsed as YAML. Anything with `apiVersion` and `kind` becomes a target object; anything that looks like a manifest but is broken fails the render.
> - **Size limit 0:** the protection added for CVE-2022-31016 is gone. One tenant with large files can push repo-server memory over its limit and stall rendering for everyone.
> - **`--allow-oob-symlinks`:** the instance-wide symlink check is off. The per-file directory check and Jsonnet's confinement still apply, but other paths that read repository files (for example parameter override files, the subject of GHSA-v9xr-fwqf-mgq4) lose their protection. Links to a shared folder inside the repository never needed this flag.
> - **Jsonnet for everyone because one team uses it:** every tenant gets an in-process language evaluator. Make sure the instance runs a release with the GHSA-m3vr-7329-44ww fix, and consider a dedicated instance or a CMP for the one team.
> - **Better design:** keep the extension filter, give templates explicit `include`/`exclude`, keep the size limit (raise it per need, not to 0), leave `--allow-oob-symlinks` off, and disable Jsonnet unless it is needed.

## Common interview and system-design question

*"Argo CD can deploy a plain folder of YAML. What are the edge cases?"* A strong answer covers recursion being off by default, the extension filter, `include`/`exclude` globs matched against relative paths with `*` crossing directories, the heuristic that decides whether an unparsable file is an error, JSON's one-object rule, `List` unpacking, the size limit and the symlink checks. For Jsonnet it explains TLAs versus external variables, `code: true`, `libs` relative to the repository root, import search order and confinement, and the required output shape. Strong candidates note that disabling Jsonnet skips files silently and that `kustomization.yaml` in a directory source becomes an object.

## What to build next

Do exercise 2 against one of your own repositories: writing the patterns forces you to apply the filter order and the glob semantics. Then read [[03 - Kustomize in Argo CD]], the tool most directory layouts eventually grow into.

**Next:** [[03 - Kustomize in Argo CD]]
