#argocd #repo-server #manifests

# Application sources and tool detection

> [!abstract] What you will learn
> - What an Application source is: a repository, a revision, a location inside it, and optionally one tool block that says how to render it.
> - The three kinds of repository a source can point at (Git, Helm repository, OCI registry) and how `path`, `chart` and `targetRevision` are read for each.
> - The exact order in which the repo server decides which tool renders a source: override files, explicit tool block, plugin discovery, then file-name detection, with Directory as the fallback.
> - How `kustomize.enable`, `helm.enable` and `jsonnet.enable` in `argocd-cm` change detection, and why turning one off on a live instance can quietly empty applications.
> - How `.argocd-source.yaml` and `.argocd-source-<app>.yaml` let files in Git change tool settings, and which fields they cannot touch.
> - The build environment (`ARGOCD_APP_*` variables) every tool can read, and where `status.sourceType` comes from.
> - How to debug "wrong tool", "multiple application sources defined" and "app path does not exist".

## The problem

An Application says "deploy what is in this repository". A repository directory can hold almost anything: plain YAML, a Helm chart, a Kustomize overlay, Jsonnet programs, or files that only a custom tool understands. Before Argo CD can diff anything, the repo server has to answer two questions for every source: where exactly are the inputs, and which tool turns them into Kubernetes manifests?

Argo CD lets you answer the second question explicitly, with a tool block in the source, or leave it to detection. Detection is convenient and usually right. It also has sharp edges: it looks at file names only, it runs plugin discovery before anything else, it gives Kustomize priority over Helm, and it falls back silently to "plain directory" when nothing matches. A team that does not know these rules sees an application render the wrong objects, or none at all, with no obvious error.

This chapter covers the source as a whole and the detection logic. Each tool then gets its own chapter: [[02 - Directories and Jsonnet]], [[03 - Kustomize in Argo CD]], [[04 - Helm in Argo CD]] and [[07 - Config Management Plugins]]. OCI sources and multi-source Applications are in [[05 - OCI Sources]] and [[06 - Multiple Sources]]. How the repo server fetches, locks and caches is in [[04 - The Repo Server]].

## Anatomy of a source

`spec.source` (or each entry of `spec.sources`) is an `ApplicationSource`, defined in `pkg/apis/application/v1alpha1/types.go`. It has three groups of fields.

| Group | Fields | Meaning |
|---|---|---|
| Where | `repoURL`, `targetRevision`, `path`, `chart` | Which repository, which revision, which directory or chart inside it |
| How | `directory`, `helm`, `kustomize`, `plugin` | At most one tool block with tool-specific options |
| Identity | `ref`, `name`, `tagPrefix` | Used by multi-source Applications and tag filtering; see [[06 - Multiple Sources]] |

The "where" fields mean different things depending on the kind of repository:

| Repository kind | How Argo CD recognises it | `targetRevision` | Location inside |
|---|---|---|---|
| Git | Default for a `repoURL` without `chart` and without the `oci://` prefix | Branch, tag, commit SHA (the 40-character hash that names a commit), `HEAD` (the default when empty), or a semantic-version constraint over tags | `path`, a directory relative to the repository root |
| Helm repository | `chart` is set (`ApplicationSource.IsHelm`) | Chart version or version constraint | `chart` names the chart; `path` is not used |
| OCI registry | `repoURL` starts with `oci://` (`ApplicationSource.IsOCI`) | Tag, digest or constraint | `path` inside the extracted artifact |

OCI (Open Container Initiative) is the standard image and artifact format that container registries speak; Argo CD can pull manifests or charts packaged as OCI artifacts. Revision resolution, the turning of a branch or constraint into a fixed commit, chart version or digest, happens in the repo server before any tool runs and is covered in [[04 - The Repo Server]].

### How `path` is checked

For Git and OCI sources the repo server turns `path` into a directory with `Path` in `util/app/path/path.go`. The rules are strict:

- An absolute path is rejected (`app path is absolute`).
- A path that escapes the checkout after joining (`../../etc`) is rejected (`app path outside root`).
- The directory must exist at the resolved revision, otherwise the error is `<path>: app path does not exist`. The repo server maps this to the gRPC `InvalidArgument` code because it is a user error, not a server fault (`toUserInputStatusError` in `reposerver/repository/repository.go`). gRPC is the remote procedure call protocol Argo CD components use to talk to each other.
- It must be a directory, not a file (`app path is not a directory`).
- An empty `path` means the repository root.

For a chart from a Helm repository, the extracted chart directory is the application directory, and `path` plays no part.

## The four tools and their types

There are exactly four source types, the constants of `ApplicationSourceType` in `types.go`:

| Type | Renders with | Tool block |
|---|---|---|
| `Directory` | Built-in reader for `.yaml`, `.yml`, `.json`, plus the built-in Jsonnet evaluator for `.jsonnet` | `directory` |
| `Kustomize` | The `kustomize` binary bundled in the repo-server image | `kustomize` |
| `Helm` | The `helm` binary (`helm template`) | `helm` |
| `Plugin` | A Config Management Plugin (CMP), a sidecar container next to the repo server that runs any tool you configure | `plugin` |

Jsonnet is not a separate type. Jsonnet files are evaluated inside `Directory` applications, which is why its options live under `directory.jsonnet` and why the switch that disables it is checked against the `Directory` type (more below). OCI is not a type either: an OCI artifact is unpacked and then detected like any other directory.

The detected type ends up on the Application as `status.sourceType` (and `status.sourceTypes`, one per source, for multi-source Applications). The repo server returns it in `ManifestResponse.SourceType`, and the controller copies it into status in `controller/state.go` and `controller/appcontroller.go`.

## How detection works

Detection runs inside the repo server every time it needs to know the tool: in `GenerateManifests` (rendering), in `GetAppDetails` (the parameters the UI shows) and, in a reduced form, in `ListApps` (the path suggestions in the UI's "new app" form). The entry point is `GetAppSourceType` in `reposerver/repository/repository.go`.

```mermaid
flowchart TD
    A["GetAppSourceType"] --> B["Merge .argocd-source.yaml then .argocd-source-APP.yaml into the source"]
    B --> C{"How many tool blocks are set?"}
    C -->|"two or more"| E["Error: multiple application sources defined"]
    C -->|"exactly one"| D{"Is that tool enabled in argocd-cm?"}
    D -->|"yes"| T1["Use that tool"]
    D -->|"no"| DIR1["Use Directory"]
    C -->|"none"| P{"Does a CMP sidecar with discovery rules claim the directory?"}
    P -->|"yes"| PL["Use Plugin"]
    P -->|"no"| F{"Which file names are at the top of path?"}
    F -->|"kustomization.yaml, kustomization.yml or Kustomization"| K["Use Kustomize"]
    F -->|"a name ending in Chart.yaml, and no kustomization file"| H["Use Helm"]
    F -->|"neither"| DIR2["Use Directory"]
```

### Step 1: override files from the repository

`mergeSourceParameters` reads up to two files from the application directory and merges them into a copy of the source with JSON Merge Patch (RFC 7386, the standard where a patch object's fields replace the target's, `null` deletes a field, and arrays are replaced whole rather than merged):

1. `.argocd-source.yaml`
2. `.argocd-source-<app>.yaml`, where `<app>` is the application's instance name: `name` for an Application in the control-plane namespace, or `<namespace>_<name>` for one in another namespace (`Application.InstanceName`).

After merging, `repoURL`, `path`, `chart` and `targetRevision` are restored from the original source, so the files can change tool settings but not where the source points. They can, however, add a tool block. That makes them part of detection: a `kustomize:` key in `.argocd-source.yaml` turns a directory into an explicit Kustomize source.

These files exist so that tools can write overrides back to Git instead of to the Application object. The Argo CD Image Updater's Git write-back method uses this mechanism ([[02 - Update Strategies and Write-Back Methods]]). The upstream page is `docs/user-guide/parameters.md`, "Store Overrides In Git".

> [!warning] Anyone who can push to the path can change tool settings
> The override files are read from the checked-out commit. Whoever can push to that directory can change Helm values, Kustomize images or plugin parameters without touching the Application, and without the change being visible in the Application spec. If Application-level parameters are reviewed but the repository is not, this is a gap. A symlinked override file that points outside the repository is caught by the repo server's out-of-bounds symlink check (GHSA-v9xr-fwqf-mgq4, fixed in v2.5.0); setting `--allow-oob-symlinks` removes that protection.

### Step 2: an explicit tool block

`ApplicationSource.ExplicitType` in `types.go` counts the tool blocks that are not nil, in the order Kustomize, Helm, Directory, Plugin. None means "detect". More than one returns `multiple application sources defined: Kustomize,Directory` (the names in that order). Exactly one wins outright, with one exception: if that tool is disabled in `argocd-cm`, `GetAppSourceType` logs `Manifest generation is disabled for '<type>'. Assuming plain YAML manifest.` at debug level and returns `Directory`.

An empty block counts. `kustomize: {}` or `directory: {}` is "not nil", so it selects the tool even with no options set. The API server also calls `ExplicitType` when an Application is created or updated (`validateRepo` in `util/argo/argo.go`), so a spec with two blocks is rejected with `error verifying source type: multiple application sources defined: ...`. Override files are not part of that check, so a conflict introduced by `.argocd-source.yaml` only shows up at render time.

### Step 3: plugin discovery

With no explicit block, `discovery.AppType` in `util/app/discovery/discovery.go` calls `Discover`, and the first thing `Discover` does is ask the plugins. `DetectConfigManagementPlugin` lists the Unix sockets in the plugin socket directory, and for each socket `cmpSupports`:

- connects to the sidecar and asks for its configuration;
- skips the plugin if it has no `discover` rules;
- otherwise tars the repository checkout (minus the configured tar exclusions) and streams it to the sidecar (`matchRepositoryCMP` and `cmp.SendRepoStream`), which evaluates its discovery rules against the application directory and answers yes or no.

The first plugin that answers yes makes the source a `Plugin` source. If there are no sockets, or none matches, detection moves on. Plugin discovery therefore beats file-name detection: a plugin whose discovery rule matches `kustomization.yaml` takes over every Kustomize directory that has no explicit block. How discovery rules are written is in [[07 - Config Management Plugins]].

### Step 4: file names

If no plugin claims the directory, `Discover` walks the application directory with `filepath.Walk` and records a type per subdirectory:

- a file whose name ends with `Chart.yaml` marks its directory `Helm` (the check is `strings.HasSuffix(base, "Chart.yaml")`);
- a file named exactly `kustomization.yaml`, `kustomization.yml` or `Kustomization` (`kustomize.KustomizationNames` in `util/kustomize/kustomize.go`) marks its directory `Kustomize`.

`AppType` then looks only at the entry for the top of `path` (key `.`). Files in subdirectories do not influence the result: a chart in `path/chart/` does not make `path` a Helm application. If the top level has neither, the result is `Directory`.

When the top level has both a `Chart.yaml` and a kustomization file, the later match overwrites the earlier one. `filepath.Walk` visits names in lexical order, so `Chart.yaml` is seen before `kustomization.yaml` and the result is `Kustomize`. The upstream documentation (`docs/user-guide/tool_detection.md`) lists Helm before Kustomize but does not say what happens when both are present; the code decides it.

Each tool counts only if it is enabled. A disabled Helm or Kustomize is simply not recorded, so the directory falls through to `Directory`.

> [!tip] Explicit tool blocks are cheaper as well as clearer
> Detection walks the whole application directory tree on every render that is not a cache hit, and if any CMP sidecar has discovery rules it tars and streams the whole repository checkout to each such sidecar until one answers. An explicit `kustomize: {}`, `helm: {}` or `directory: {}` skips both. For an Application whose `path` is the root of a large monorepo, that is a real saving.

## Disabling built-in tools

Three keys in `argocd-cm` switch the built-in tools off (`sourceTypeToEnableGenerationKey` and `GetEnabledSourceTypes` in `util/settings/settings.go`):

| Key | Type it controls | Effect when `"false"` |
|---|---|---|
| `kustomize.enable` | `Kustomize` | Kustomize sources render as `Directory` |
| `helm.enable` | `Helm` | Helm sources render as `Directory` |
| `jsonnet.enable` | `Directory` | `.jsonnet` files in directory sources are skipped; YAML and JSON still render |

All three default to enabled when the key is missing or empty. `Plugin` cannot be disabled: `GetEnabledSourceTypes` always sets it to true. The controller and the API server read these settings and send them to the repo server in every request as `EnabledSourceTypes`.

The upstream docs recommend disabling unused tools as a hardening measure, because vulnerabilities are sometimes specific to one tool (`docs/user-guide/tool_detection.md`, "Disable built-in tools"). The October 2026 advisories prove the point: the Jsonnet file-read advisory (GHSA-m3vr-7329-44ww) lists `jsonnet.enable: "false"` as its workaround.

> [!danger] Disabling a tool that is in use changes what applications render
> "Render as Directory" is not an error. A Helm chart rendered as a plain directory usually yields no objects at all (the templates are in `templates/`, which a non-recursive directory source does not read). A Kustomize overlay rendered as a directory yields whatever YAML sits at its top level: patch fragments and the `kustomization.yaml` itself, parsed as an object of kind `Kustomization`. An Application with automated sync and pruning then deletes everything that is no longer rendered. Before disabling a tool, list the Applications whose `status.sourceType` is that tool.

## The build environment

Every tool can see a small set of variables describing the Application. `newEnv` in `reposerver/repository/repository.go` builds them:

| Variable | Value |
|---|---|
| `ARGOCD_APP_NAME` | Application instance name (`<namespace>_<name>` outside the control-plane namespace) |
| `ARGOCD_APP_NAMESPACE` | `spec.destination.namespace` |
| `ARGOCD_APP_PROJECT_NAME` | The AppProject |
| `ARGOCD_APP_REVISION` | The resolved revision (commit SHA, chart version or digest) |
| `ARGOCD_APP_REVISION_SHORT`, `ARGOCD_APP_REVISION_SHORT_8` | First 7 and 8 characters of it |
| `ARGOCD_APP_SOURCE_REPO_URL`, `ARGOCD_APP_SOURCE_PATH`, `ARGOCD_APP_SOURCE_TARGET_REVISION` | The source's `repoURL`, `path` and unresolved `targetRevision` |

How each tool uses them differs. Jsonnet substitutes `$VAR` and `${VAR}` in TLA and external variable values ([[02 - Directories and Jsonnet]]). Kustomize substitutes them in `images`, `commonLabels` and, when `commonAnnotationsEnvsubst` is true, `commonAnnotations`, and also passes them into the `kustomize` process environment ([[03 - Kustomize in Argo CD]]). Helm substitutes them in parameters and value file paths ([[04 - Helm in Argo CD]]). Plugins receive them as environment variables ([[07 - Config Management Plugins]]). Substitution uses `Env.Envsubst`, which looks only at this list: an unknown variable becomes an empty string, and `$$` produces a literal `$`.

`docs/user-guide/build-environment.md` also lists `KUBE_VERSION` and `KUBE_API_VERSIONS`. In the code at v3.6.3 those two are added only for plugins (`getPluginEnvs`); `newEnv` does not include them, so `${KUBE_VERSION}` in a Jsonnet TLA or a Kustomize image expands to an empty string. Helm and Kustomize receive the cluster version through flags instead.

> [!warning] The revision variables defeat path-based cache reuse
> Manifests that embed `ARGOCD_APP_REVISION` change on every commit. Combined with the `argocd.argoproj.io/manifest-generate-paths` annotation, which moves cached manifests to a new commit without re-rendering, they keep the old SHA. See [[04 - The Repo Server]].

## Example

Ravi's platform repository at `git.example.com/platform/deploy.git` holds three kinds of application:

```text
apps/
  billing/              # kustomization.yaml + base manifests
  ledger/               # Chart.yaml, values.yaml, templates/
  legacy-cron/          # plain YAML files
    .argocd-source-legacy-cron.yaml
```

Asha's `billing` Application relies on detection; `ledger` names its tool explicitly so that a stray `kustomization.yaml` committed next to the chart cannot change how it renders.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: billing
  namespace: argocd
spec:
  project: payments
  source:
    repoURL: https://git.example.com/platform/deploy.git
    targetRevision: main
    # No tool block: a CMP may claim it first, otherwise kustomization.yaml makes it Kustomize.
    path: apps/billing
  destination:
    name: prod
    namespace: billing
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: ledger
  namespace: argocd
spec:
  project: payments
  source:
    repoURL: https://git.example.com/platform/deploy.git
    targetRevision: main
    path: apps/ledger
    # An empty block is enough to pin the tool and skip detection.
    helm: {}
  destination:
    name: prod
    namespace: ledger
```

The `legacy-cron` directory contains plain YAML and one helper file that is not a manifest. Instead of editing the Application, the team commits an override file. Because the Application lives in the `argocd` namespace, its instance name is just `legacy-cron`:

```yaml
# not-validated: .argocd-source-legacy-cron.yaml is merged into spec.source, it is not a Kubernetes object
directory:
  exclude: 'ci-config.yaml'
```

The merge adds a `directory` block, so the source becomes an explicit `Directory` source with an exclude pattern. If the Application already had `kustomize: {}`, the merged source would carry two blocks and every render would fail with `multiple application sources defined: Kustomize,Directory`.

Finally, the instance does not use Jsonnet, so Ravi disables it:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
data:
  # Jsonnet files in directory applications are skipped from now on.
  jsonnet.enable: "false"
```

> [!info] Built from
> `docs/user-guide/tool_detection.md`, `docs/user-guide/parameters.md` ("Store Overrides In Git") and `docs/operator-manual/argocd-cm.yaml`, checked against `GetAppSourceType`, `mergeSourceParameters` and `discovery.Discover` at v3.6.3. Both Applications were validated against the v3.6.3 Application CRD.

## Under the hood

The detection path, in the order the code runs (all in `argo-cd` at v3.6.3):

1. **`controller/state.go`, `GetRepoObjs`.** Builds the `ManifestRequest` for each source, including `EnabledSourceTypes` from `settingsMgr.GetEnabledSourceTypes()` and `AppName` from `app.InstanceName(...)`. The API server builds the same request in `server/application/application.go` and in `verifyGenerateManifests` in `util/argo/argo.go`.
2. **`reposerver/repository/repository.go`, `runRepoOperation`.** Resolves the revision, checks out or extracts the source, and resolves the application directory with `apppathutil.Path` (Git and OCI) or uses the extracted chart directory (Helm repository).
3. **`GenerateManifests`.** Builds the environment with `newEnv`, then calls `GetAppSourceType(ctx, q.ApplicationSource, appPath, repoRoot, q.AppName, q.EnabledSourceTypes, ...)`. The source is a deep copy made in `runManifestGenAsync`, so merged overrides never leak back into the request or the cache key.
4. **`GetAppSourceType`.** Calls `mergeSourceParameters`, then `source.ExplicitType()`. For an explicit type it checks `discovery.IsManifestGenerationEnabled` and returns either that type or `Directory`. Otherwise it calls `discovery.AppType`.
5. **`util/app/discovery/discovery.go`, `AppType` and `Discover`.** `Discover` calls `DetectConfigManagementPlugin(ctx, appPath, repoPath, "", env, tarExcludedGlobs)`; on success it closes the connection and returns `{".": "Plugin"}`. Otherwise it walks `appPath`, filling a map of relative directory to type. `AppType` returns the `.` entry, or `"Directory"`.
6. **Back in `GenerateManifests`.** A `switch` on the type calls `helmTemplate`, `kustomize.Build`, `runConfigManagementPluginSidecars` or `findManifests`. For `Plugin`, `runConfigManagementPluginSidecars` calls `DetectConfigManagementPlugin` again, this time with the plugin name from `spec.source.plugin.name` if one is set: a named plugin is used even if it has no discovery rules, while an unnamed `plugin: {}` goes through discovery.
7. **Response.** The type is returned as `ManifestResponse.SourceType`; `GetAppDetails` returns it as `RepoAppDetailsResponse.Type` together with tool-specific details (Helm values files and parameters, Kustomize images, plugin parameters).

`ListApps`, behind `GET /api/v1/repositories/{repo}/apps`, calls `discovery.Discover` on the repository root and returns the whole map, every directory with a recognised tool. That is the only caller that uses entries other than `.`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `error getting app source type: multiple application sources defined: Kustomize,Directory` | Two tool blocks after merging; often one in the Application and one from `.argocd-source*.yaml` | Remove one; check the override files in the application directory |
| Application create or update rejected with `error verifying source type: ...` | Two tool blocks in the spec itself | Keep one block |
| `apps/x: app path does not exist` | `path` wrong, or missing at that revision (branch not merged yet) | Fix `path` or `targetRevision`; `argocd app manifests` shows the error directly |
| `app path is absolute` or `app path outside root` | Leading `/` or `..` that escapes the repository | Use a path relative to the repository root |
| `status.sourceType` is `Plugin` but the team expected Kustomize | A CMP's discovery rule matches the directory and runs before file-name detection | Add an explicit `kustomize: {}` block, or narrow the plugin's discovery rule |
| Kustomize renders a directory that also has a `Chart.yaml` | Both files at the top level; the kustomization match wins | Add `helm: {}` if Helm was intended, or split the directories |
| `status.sourceType` is `Directory` and few or no resources render | No recognised file at the top of `path` (chart one level down), or the tool is disabled in `argocd-cm` | Point `path` at the directory that holds `Chart.yaml` or `kustomization.yaml`; check `helm.enable` and `kustomize.enable` |
| Resources pruned right after an `argocd-cm` change | A tool was disabled, sources fell back to `Directory`, auto-sync pruned what no longer rendered | Re-enable the tool; audit `status.sourceType` before disabling |
| `${KUBE_VERSION}` expands to nothing in a Jsonnet or Kustomize value | Only plugins get `KUBE_VERSION` and `KUBE_API_VERSIONS` | Use `ARGOCD_APP_*` variables, or pass the version through the tool's own option |
| Helm values changed in Git but the Application spec shows the old ones | The value came from `.argocd-source*.yaml`, which the spec does not show | Look in the application directory for override files |

## Debugging

- **See the detected tool.** `argocd app get <app> -o yaml` shows `status.sourceType` (or `status.sourceTypes`). The UI shows it in the application details.
- **Render without syncing.** `argocd app manifests <app> --source git` asks the repo server to render the target revision and prints the result, or the generation error with the detection message in it.
- **Look for override files.** List `.argocd-source.yaml` and `.argocd-source-<instance name>.yaml` in the application directory at the revision being rendered. Remember the instance name includes the namespace for Applications outside the control-plane namespace.
- **Check which tools are enabled.** Read `kustomize.enable`, `helm.enable` and `jsonnet.enable` in `argocd-cm`. A missing key means enabled.
- **Disabled-tool fallback.** With repo-server debug logging (`--loglevel debug`), an explicit but disabled tool logs `Manifest generation is disabled for '<type>'. Assuming plain YAML manifest.`
- **Plugin discovery.** Repo-server logs show `could not find plugin supporting the given repository` when a named or unnamed `plugin` block finds no sidecar, and per-socket errors such as `error dialing to cmp-server for plugin ...`. Plugin-side logs are in the sidecar container; see [[07 - Config Management Plugins]].
- **Tracing.** With OpenTelemetry tracing enabled, the `reposerver.GenerateManifests` span carries the attribute `argocd.app.source_type`.

## When to use explicit tool blocks or detection

| Situation | Choice | Why |
|---|---|---|
| Small repository, one tool per directory, no CMP sidecars | Detection | Less to write; the rules are predictable |
| Any CMP with discovery rules is installed | Explicit blocks for built-in tools | Discovery runs first and may claim directories |
| `path` is a large tree or the repository root | Explicit block | Skips the directory walk and plugin probing on every render |
| A directory could contain both a chart and a kustomization | Explicit block | The detection tie-break is a side effect of walk order |
| Applications generated by an ApplicationSet across many directories | Explicit block in the template if all directories use one tool; detection if they are mixed | One template can then serve every directory |
| Overrides should be written by automation | `.argocd-source*.yaml` files | Changes go through Git; keep tool blocks consistent with what the files add |
| Hardening an instance | Disable unused tools in `argocd-cm` | Smaller attack surface, after checking `status.sourceType` across all Applications |

## Sources

- `argo-cd` `reposerver/repository/repository.go`, `GetAppSourceType`, `mergeSourceParameters`, `GenerateManifests`, `newEnv`, `getPluginEnvs`, `GetAppDetails`, `ListApps`, `runRepoOperation`, `toUserInputStatusError`, `runConfigManagementPluginSidecars`, at v3.6.3
- `argo-cd` `util/app/discovery/discovery.go`, `IsManifestGenerationEnabled`, `Discover`, `AppType`, `DetectConfigManagementPlugin`, `cmpSupports`, `matchRepositoryCMP`, at v3.6.3
- `argo-cd` `util/app/path/path.go`, `Path`, at v3.6.3
- `argo-cd` `util/kustomize/kustomize.go`, `KustomizationNames`, `IsKustomization`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `ApplicationSource`, `ApplicationSourceType`, `ExplicitType`, `IsHelm`, `IsOCI`, `Env.Envsubst`, `Application.InstanceName`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `sourceTypeToEnableGenerationKey`, `GetEnabledSourceTypes`, at v3.6.3
- `argo-cd` `util/argo/argo.go`, `validateRepo`, `verifyGenerateManifests`, at v3.6.3
- `argo-cd` `controller/state.go`, `GetRepoObjs`, and `controller/appcontroller.go` (status `SourceType`), at v3.6.3
- `argo-cd` `docs/user-guide/tool_detection.md`, `docs/user-guide/application_sources.md`, `docs/user-guide/parameters.md`, `docs/user-guide/build-environment.md`, `docs/operator-manual/argocd-cm.yaml`, at v3.6.3
- GitHub security advisory GHSA-v9xr-fwqf-mgq4, "Parameter override files can follow symlinks out of the repository", https://github.com/argoproj/argo-cd/security/advisories/GHSA-v9xr-fwqf-mgq4 (read 2026-11-30)
- GitHub security advisory GHSA-m3vr-7329-44ww (CVE-2026-113672), "A Jsonnet import can read files from the repo-server", https://github.com/argoproj/argo-cd/security/advisories/GHSA-m3vr-7329-44ww (read 2026-11-30)
- RFC 7386, JSON Merge Patch

## Key takeaways

- A source is "where" (`repoURL`, `targetRevision`, `path` or `chart`) plus at most one "how" block (`directory`, `helm`, `kustomize`, `plugin`).
- Detection order: merge `.argocd-source*.yaml`, then an explicit block wins, then CMP discovery, then file names at the top of `path`, then `Directory`.
- Kustomize beats Helm when both files are present; only the top level of `path` counts; plugin discovery beats both.
- An empty tool block is a valid way to pin the tool and skip detection.
- Disabling a built-in tool makes its sources render as `Directory`, silently, which can empty applications and trigger pruning.
- Override files in Git can change tool settings and even add a tool block, but never `repoURL`, `path`, `chart` or `targetRevision`.
- All tools see the `ARGOCD_APP_*` build environment; `KUBE_VERSION` and `KUBE_API_VERSIONS` reach plugins only.

## Common misconceptions

- **"Detection looks for the tool anywhere under `path`."** Only the top level counts. Subdirectories are walked but ignored for the result.
- **"If both `Chart.yaml` and `kustomization.yaml` exist, Helm wins because the docs list it first."** Kustomize wins; the walk sees `kustomization.yaml` last and overwrites the Helm entry.
- **"Jsonnet is its own source type."** It is evaluated inside `Directory` sources, and `jsonnet.enable` is checked against the `Directory` type.
- **"Disabling Helm makes Helm applications fail loudly."** They render as plain directories, usually with no objects.
- **"`.argocd-source.yaml` can redirect an Application to another repository or path."** Those four fields are restored after the merge.
- **"A plugin is only used when the Application names it."** An unnamed plugin with discovery rules can claim any source that has no explicit tool block.

## Self-check questions

1. List the four steps `GetAppSourceType` goes through, in order.
2. An Application has `kustomize: {}` and its directory contains `.argocd-source.yaml` with a `helm:` key. What happens, and where does the error appear?
3. A directory contains `Chart.yaml`, `kustomization.yaml` and `values.yaml`, and no tool block is set. No CMP is installed. Which tool runs, and why?
4. Ravi sets `helm.enable: "false"`. What does an Application with `helm: {}` render now? What about one with no tool block pointing at a chart directory?
5. Why can a CMP sidecar change how a plain Kustomize Application renders even though nobody edited the Application?
6. Which variables can a Kustomize `images` entry reference, and what does `${KUBE_VERSION}` expand to there?
7. Why does the API server's create-time validation not catch a tool conflict introduced by an override file?

> [!success]- Answers
> 1. Merge `.argocd-source.yaml` and `.argocd-source-<app>.yaml` into the source; check for an explicit tool block (error on more than one, Directory if the single one is disabled); ask CMP sidecars with discovery rules; detect by file names at the top of `path`, falling back to Directory.
> 2. After the merge the source has two blocks, so `ExplicitType` returns `multiple application sources defined: Kustomize,Helm`. It appears at render time, as a comparison error on the Application (`error getting app source type: ...`), not at create time.
> 3. Kustomize. `filepath.Walk` visits `Chart.yaml` before `kustomization.yaml`, both are recorded for key `.`, and the later Kustomize entry overwrites Helm.
> 4. Both render as `Directory`. The explicit one returns Directory because the tool is disabled; the detected one never records Helm, so detection falls through. In both cases the chart's templates in `templates/` are not read by a non-recursive directory source, so typically nothing renders.
> 5. Plugin discovery runs before file-name detection. A plugin whose discovery rule matches files in that directory claims it unless the Application has an explicit `kustomize` block.
> 6. The `ARGOCD_APP_*` variables from `newEnv`: name, namespace, project, revision (full and short), repo URL, path and target revision. `${KUBE_VERSION}` is not in that list, so it expands to an empty string.
> 7. `validateRepo` calls `ExplicitType` on the spec as submitted. Override files live in the repository and are merged only inside the repo server during rendering.

## Exercises

1. Read `Discover` in `util/app/discovery/discovery.go`. Predict the type returned for a directory whose top level holds only `MyChart.yaml`. Then predict it for one that holds `Kustomization` and `MyChart.yaml`. Explain both from the walk order.
2. Write the `.argocd-source-<app>.yaml` that an image-promotion tool would commit to bump one Kustomize image for an Application named `orders` in namespace `team-a` (not the control-plane namespace). What file name must it have?
3. Your instance has 400 Applications. Design a read-only audit that tells you whether disabling `helm.enable` is safe. Which field do you read, and what else could still invoke Helm (hint: Kustomize build options)?
4. Sketch an ApplicationSet template for a repository where every directory under `apps/` is a Kustomize overlay, and decide whether to put `kustomize: {}` in the template. Justify the choice against the detection rules.

## What changed in your mental model?

Before: Argo CD "knows" whether a directory is Helm or Kustomize. After: it guesses from a few file names at one directory level, after letting plugins and override files have their say, and it falls back to plain YAML without complaint. The guess is usually right, but it is a guess. Pinning the tool with an explicit block turns it into a decision, makes renders cheaper, and removes a class of surprises when someone adds a file or installs a plugin.

## Can you explain this to a teammate?

A teammate added a CMP sidecar for SOPS-encrypted secrets with a discovery rule that matches any directory containing `*.yaml`. The next morning half the Kustomize Applications show `Plugin` as their source type. Explain in two minutes why, and what the two possible fixes are.

## Red-team this design

> A platform team relies entirely on detection: no Application has a tool block. Tenants can push to their own directories in a shared monorepo. To reduce risk the team disables Helm in `argocd-cm` because "nobody should use Helm", enables automated sync with pruning everywhere, and installs a general-purpose CMP whose discovery rule matches `*.yaml` so tenants can opt into templating. Image promotion is done by a bot that writes `.argocd-source.yaml` files.

What can go wrong?

> [!success]- Discussion
> - **Disabling Helm without an audit:** any tenant directory that held a chart now renders as `Directory`, typically empty, and auto-prune deletes its resources.
> - **Broad CMP discovery:** a rule matching `*.yaml` claims almost every directory, including Kustomize overlays, because discovery runs before file-name detection. Rendering semantics change for everyone at once, and every render that misses the cache streams the repository to the sidecar.
> - **No tool blocks:** every render walks directories and probes the plugin; a tenant committing a `kustomization.yaml` or `Chart.yaml` changes the tool of their own Application without any spec change.
> - **Override files as the promotion channel:** tenants with push access can edit `.argocd-source.yaml` too, changing values, images or adding a tool block. Reviews of Application specs do not see it.
> - **Better design:** explicit tool blocks set by the platform (ApplicationSet templates), a CMP with a narrow discovery rule or none (selected by name), an audit of `status.sourceType` before disabling tools, prune enabled only where accidental emptying is guarded (for example with sync windows or `Prune=false` on critical resources), and repository protections on the override files the bot writes.

## Common interview and system-design question

*"How does Argo CD know how to render a repository directory?"* A strong answer walks the order in `GetAppSourceType`: repository override files merged first, an explicit tool block wins (with the disabled-tool fallback to Directory), then CMP discovery, then file names at the top of `path` with Kustomize beating Helm, then plain directory. It points out that detection is name-based and silent, recommends explicit blocks for anything non-trivial, and mentions the operational trap of disabling a tool on a live instance. Strong candidates add that override files can change rendering without touching the Application, and that the build environment is limited to the `ARGOCD_APP_*` variables.

## What to build next

Do exercise 3: an audit of `status.sourceType` across all Applications is the prerequisite for every tool-hardening decision. Then read [[02 - Directories and Jsonnet]], which opens up the `Directory` type that detection falls back to.

**Next:** [[02 - Directories and Jsonnet]]
