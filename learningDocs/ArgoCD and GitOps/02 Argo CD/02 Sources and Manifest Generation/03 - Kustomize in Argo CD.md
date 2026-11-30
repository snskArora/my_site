#argocd #repo-server #manifests

# Kustomize in Argo CD

> [!abstract] What you will learn
> - How Argo CD runs Kustomize: which binary, which command line, which working directory and which environment.
> - What the `spec.source.kustomize` overrides do, and that most of them work by running `kustomize edit` on the checked-out `kustomization.yaml`.
> - Why those overrides make an Application take the repository checkout exclusively, and what that costs in a monorepo.
> - How to register extra Kustomize versions and global build options in `argocd-cm`, including what the code does with per-version build options at v3.6.3.
> - How remote bases and `--enable-helm` work inside the repo server, and the two October 2026 advisories that changed them.
> - How to debug the common Kustomize failures.

## The problem

Kustomize is the configuration tool built into `kubectl`: you keep plain YAML in a base, and overlays describe the differences per environment as patches, name prefixes, image tags, labels and generated ConfigMaps. It is the most common layout in GitOps repositories because what is in Git stays plain YAML, readable without a template engine.

Running Kustomize inside Argo CD adds three questions that `kubectl apply -k` on a laptop never raises. Which Kustomize version runs, when Applications need different ones? How do Application-level tweaks, such as a different image tag for one environment, get applied without committing an overlay? And what happens when a kustomization pulls content from outside the repository, a remote base or a Helm chart, inside a shared server that holds every team's credentials?

This chapter answers those questions at the level an operator needs. It assumes you know Kustomize itself; the language is documented at kubectl.docs.kubernetes.io and in the `kubernetes-sigs/kustomize` repository. How the source type is detected is in [[01 - Application Sources and Tool Detection]]; how the repo server locks, caches and isolates renders is in [[04 - The Repo Server]].

## How Argo CD runs Kustomize

A source becomes a Kustomize source when it has a `kustomize` block, or when its directory holds `kustomization.yaml`, `kustomization.yml` or `Kustomization` at the top level and no plugin claims it first. `GenerateManifests` in `reposerver/repository/repository.go` then calls `kustomize.NewKustomizeApp(...).Build(...)` in `util/kustomize/kustomize.go`.

```mermaid
sequenceDiagram
    participant G as "GenerateManifests"
    participant K as "kustomize.Build"
    participant E as "kustomize edit"
    participant B as "kustomize build"
    G->>K: "source.kustomize, argocd-cm options, build env, kube version"
    alt "Application-level overrides set"
        K->>E: "edit set nameprefix, namesuffix, image, replicas, namespace"
        K->>E: "edit add label, annotation, component"
        Note over K: "patches are written straight into kustomization.yaml"
    end
    K->>B: "build PATH, optional build options, run from repo root"
    Note over B: "PATH starts with Argo CD's git and helm wrappers"
    B-->>K: "multi-document YAML on stdout"
    K-->>G: "objects, image list, commands run"
```

### The binary

The repo-server image ships one Kustomize binary at `/usr/local/bin/kustomize`, installed by `hack/installers/install-kustomize.sh` from the version pinned in `hack/tool-versions.sh`: Kustomize 5.8.3 at Argo CD v3.6.3. Applications can ask for another version (see "Kustomize versions" below), but only binaries that you add to the image or mount into the container exist.

### The command line

Without build options the command is `kustomize build <absolute application path>`. With `kustomize.buildOptions` set in `argocd-cm`, the options string is split on whitespace (`strings.Fields`, so there is no shell quoting) and appended: `kustomize build <path> <option> <option> ...` (`parseKustomizeBuildOptions`). The process runs with the repository root as its working directory (`cmd.Dir = k.repoRoot`).

If the build options contain `--enable-helm` and the detected Kustomize version is 5.3.0 or newer, Argo CD also appends `--helm-kube-version <version>` and one `--helm-api-versions <value>` per API version, so that charts inflated by Kustomize see the same cluster capabilities as Argo CD's own Helm path. The values come from `spec.source.kustomize.kubeVersion` and `spec.source.kustomize.apiVersions` if set, otherwise from the destination cluster.

### The environment

`Build` gives the `kustomize` process:

- the repo server's own environment (`os.Environ()`);
- the `ARGOCD_APP_*` build environment from [[01 - Application Sources and Tool Detection]];
- the repository credentials as Git environment variables (`k.creds.Environ()`), plus `GIT_SSL_CAINFO` when a custom CA certificate is configured for an HTTPS repository host;
- the repository's proxy settings (`proxy.UpsertEnv`);
- a `PATH` with two Argo CD wrapper directories in front, one with a `git` wrapper and one with a `helm` wrapper (both described under "Remote content" below).

The output on stdout is split into objects with `kube.SplitYAML`. `Build` also returns every image it finds in `containers` and `initContainers` anywhere in the output (`getImageParameters`), which is what the UI's parameters view lists for Kustomize Applications, and the list of commands it ran with the repository path replaced by `.`. The source hydrator stores those commands with the hydrated manifests ([[09 - The Source Hydrator]]).

## Application-level overrides

`spec.source.kustomize` (`ApplicationSourceKustomize` in `pkg/apis/application/v1alpha1/types.go`) lets an Application adjust a kustomization without a commit. `Build` applies the overrides in this fixed order, each as a separate `kustomize edit` run in the application directory, before the build:

| Field | What `Build` runs | Notes |
|---|---|---|
| `namePrefix` | `kustomize edit set nameprefix -- <value>` | |
| `nameSuffix` | `kustomize edit set namesuffix -- <value>` | |
| `images` | `kustomize edit set image <image> ...` | Each entry is env-substituted, so `${ARGOCD_APP_NAME}` works |
| `replicas` | `kustomize edit set replicas <name>=<count> ...` | `count` must be an integer, or a string holding one |
| `commonLabels` | `kustomize edit add label k:v ...` | Values env-substituted; `forceCommonLabels` adds `--force`, `labelWithoutSelector` adds `--without-selector`, `labelIncludeTemplates` adds `--include-templates` |
| `commonAnnotations` | `kustomize edit add annotation k:v ...` | Env substitution only with `commonAnnotationsEnvsubst: true`; `forceCommonAnnotations` adds `--force` |
| `namespace` | `kustomize edit set namespace -- <value>` | |
| `patches` | No `edit` command: the kustomization file is read, the patches appended to its `patches` list (or the list created), and the file written back | Logged as a comment because there is no equivalent command to run locally |
| `components` | `kustomize edit add component <path> ...` | Requires Kustomize 3.7.0 or newer; with `ignoreMissingComponents`, paths without a kustomization file are left out instead of failing |

Three more fields do not edit anything. `version` picks the binary, and `kubeVersion` and `apiVersions` feed the `--enable-helm` flags above.

Without `--force`, adding a label or annotation key that already exists in the kustomization fails the render; the upstream page (`docs/user-guide/kustomize.md`) describes `forceCommonLabels` and `forceCommonAnnotations` as the way to replace an existing entry.

### Overrides and `spec.destination.namespace`

`spec.destination.namespace` is not passed to Kustomize. The upstream page explains that it only fills in a namespace on rendered objects that have none, and that some fields it cannot reach (its example is `subjects[0].namespace` in a ClusterRoleBinding) then fail validation. `spec.source.kustomize.namespace` runs `kustomize edit set namespace`, so Kustomize's own namespace transformer sets every namespace field it knows. When both are set, the Kustomize value wins.

### The price: exclusive checkouts

The edits modify the checked-out working tree, so two renders of the same commit cannot safely share it. `ApplicationSourceKustomize.AllowsConcurrentProcessing` returns false when any of `images`, `commonLabels`, `commonAnnotations`, `namePrefix`, `nameSuffix`, `namespace`, `patches` or `components` is set in the Application spec. Such an Application takes the repository checkout exclusively in the repo server's lock, and every other render of that repository on that replica waits behind it ([[04 - The Repo Server]] explains the lock). The next render after an exclusive one runs `git clean` and a forced checkout, so the edits do not leak into later renders.

The upstream monorepo guidance (`docs/operator-manual/high_availability.md`) says there is no workaround for many Kustomize Applications with parameter overrides in one repository. If you see renders queue up on a monorepo, look for Application-level overrides first and move them into overlays in Git.

> [!tip] Overrides belong in Git when they are permanent
> Application-level overrides are useful for short-lived variations (a preview environment, a quick test of a tag) and for ApplicationSet templates that patch per cluster. A permanent difference between environments is easier to review, diff and reproduce as an overlay. Image promotion tools that write `.argocd-source-<app>.yaml` files ([[02 - Update Strategies and Write-Back Methods]]) produce `kustomize.images` overrides too, applied by the same `kustomize edit` path.

## Kustomize versions and build options

All Kustomize settings in `argocd-cm` are read by `GetKustomizeSettings` in `util/settings/settings.go` and sent with every request:

| Key | Meaning |
|---|---|
| `kustomize.buildOptions` | Options appended to every `kustomize build` |
| `kustomize.path.<version>` | Registers a binary path under the name `<version>` |
| `kustomize.version.<version>` | Same, older spelling; registering one name with both keys is an error (`found duplicate kustomize version`) |
| `kustomize.buildOptions.<version>` | Documented as build options for one registered version |
| `kustomize.enable` | `"false"` disables Kustomize; sources then render as `Directory` ([[01 - Application Sources and Tool Detection]]) |

An Application selects a registered binary with `spec.source.kustomize.version` (or `argocd app set <app> --kustomize-version <version>`). `GetKustomizeBinaryPath` looks the name up; an unknown name fails with `kustomize version <version> is not registered`. With no `version`, the bundled `kustomize` on `PATH` runs.

> [!warning] Per-version build options are parsed but not applied at v3.6.3
> `docs/user-guide/kustomize.md` documents `kustomize.buildOptions.<version>` for version-specific options, and `GetKustomizeSettings` stores them in `KustomizeVersion.BuildOptions`. But `kustomize.Build` reads only `kustomizeOptions.BuildOptions`, the global value, and no code on the build path at v3.6.3 reads the per-version field. The code wins: expect only `kustomize.buildOptions` to take effect, and verify with `argocd app manifests` before relying on a per-version option.

Two more details matter when you run several versions:

- **Version-dependent behaviour uses one cached version.** `getSemverSafe` runs `kustomize version` once per repo-server process and caches the result in a package-level variable. The component check (3.7.0), the label argument format (3.8.5) and the `--enable-helm` flags (5.3.0) all compare against that one cached value, whichever binary produced it.
- **Build options are not part of the manifest cache key.** `NewManifestKey` in `reposerver/cache/cache.go` hashes the Application's source, not the `argocd-cm` options. After changing `kustomize.buildOptions`, cached manifests stay valid until they expire (24 hours by default) unless you hard refresh. The upstream page says you may need to restart Argo CD after the change; a hard refresh of the affected Applications is the more targeted step.

## Remote content

### Remote bases and resources

A kustomization may reference a Git URL as a resource, base or component. Kustomize fetches it itself, with `git fetch --depth=1 <repository> <ref>`. Inside the repo server that fetch runs with the credentials of the Application's own repository. The upstream page (`docs/user-guide/kustomize.md`, "Private Remote Bases") is explicit: remote bases on other private repositories work only if they accept the same credentials, and an Application never gets credentials for repositories other than its own.

Remote content also breaks the assumption behind the 24-hour manifest cache, that one commit always renders the same output. A remote base pinned to a branch can change while the commit does not. Pin remote references to tags or SHAs, or accept that a hard refresh is needed to see upstream changes ([[04 - The Repo Server]]).

**The git wrapper (GHSA-9v9p-x54c-58gc).** Kustomize passes the `ref` (or `version`) query value of a remote URL to `git fetch` without a `--` separator. Advisory GHSA-9v9p-x54c-58gc (CVE-2026-113708, critical, published 2026-10-07) showed that a ref starting with `-`, such as `--upload-pack=<command>`, combined with a `file://` URL, ran a command inside the repo server. It affected Argo CD from v2.7.0 (when the bundled Kustomize moved to 5.0.1) until the fixes in v3.6.0-rc2, v3.5.4, v3.4.10 and v3.3.15. The fix, `withGitWrapper` in `util/kustomize/gitwrapper.go`, puts a small shell script named `git` first on the build's `PATH`. It passes every git subcommand except `fetch` through unchanged; it rewrites the exact shape `git fetch --depth=1 <repository> <ref>` to insert `--end-of-options` before the two positional arguments; and it refuses any other `fetch` shape with `git wrapper: unrecognized 'git fetch' invocation, refusing (see GHSA-9v9p-x54c-58gc)`. A future Kustomize that calls `git fetch` differently therefore breaks loudly instead of running unprotected.

### Helm charts through Kustomize

Kustomize can inflate Helm charts listed under `helmCharts` in a kustomization, but only when `kustomize build` gets `--enable-helm`. Argo CD has no per-Application switch for it; the upstream page offers two options, a CMP or `kustomize.buildOptions: --enable-helm` for every Kustomize Application on the instance.

**The helm wrapper (GHSA-fw5c-w8rc-j7fx).** Advisory GHSA-fw5c-w8rc-j7fx (CVE-2026-113709, critical, published 2026-10-07) showed that with `--enable-helm`, a kustomization could set `helmGlobals.configHome` to a directory in the repository, from which Helm loaded a downloader plugin and ran it inside the repo server. It affected Argo CD from v2.1.0 until the same fix releases. The fix, `withHelmWrapper` in `util/kustomize/helmwrapper.go`, puts a `helm` script first on the build's `PATH` that always overrides `HELM_DATA_HOME`, `HELM_CONFIG_HOME` and `HELM_PLUGINS` with a fixed, empty, Argo CD-owned directory before running the real `helm`. Charts from `http`, `https` and `oci` repositories still inflate; no kustomization can make Helm load a plugin.

> [!danger] `--enable-helm` is an instance-wide decision
> Because build options are global, enabling Helm inflation enables it for every Kustomize Application, including every tenant's. On releases without the GHSA-fw5c-w8rc-j7fx fix, the advisory's only complete workaround is not to pass `--enable-helm`. On fixed releases it is safe from that issue, but it still lets every kustomization pull charts from any reachable repository at render time, which the Application's AppProject `sourceRepos` does not govern. If only a few teams need it, a named CMP that runs `kustomize build --enable-helm` scopes the capability to them ([[07 - Config Management Plugins]]).

### Load restrictions

By default Kustomize uses the `LoadRestrictionsRootOnly` restrictor: files a kustomization references must be in or under the directory holding it (`api/types/loadrestrictions.go` and `api/krusty/options.go` in `kubernetes-sigs/kustomize` at v5.8.3). Argo CD's documentation shows `--load-restrictor LoadRestrictionsNone` as a build-options example. With that option, Kustomize's own description is that a kustomization "may specify absolute or relative paths to patch or resources files outside its own tree". Inside the repo server that includes paths outside the repository checkout. The repo server's out-of-bounds symlink check covers symlinks, not paths written in a kustomization file.

> [!warning] Treat LoadRestrictionsNone as trusted-content only
> On an instance where tenants control kustomizations, `LoadRestrictionsNone` widens what a render can read from the repo-server filesystem. Prefer restructuring the repository so shared files sit under the overlay's tree, or use components and bases, which RootOnly allows.

## Example

Asha's team keeps a base and two overlays for `billing` in `git.example.com/platform/deploy.git`:

```text
apps/billing/
  base/            # kustomization.yaml, deployment.yaml, service.yaml
  overlays/
    staging/       # kustomization.yaml: namespace, images, patches
    prod/          # kustomization.yaml: namespace, images, replicas patch
```

The production Application points at the overlay and sets no overrides, so its renders share the checkout with every other render of the same commit:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: billing-prod
  namespace: argocd
spec:
  project: payments
  source:
    repoURL: https://git.example.com/platform/deploy.git
    targetRevision: main
    path: apps/billing/overlays/prod
    # Pins the tool; no overrides, so concurrent renders of this commit are allowed.
    kustomize: {}
  destination:
    name: prod
    namespace: billing
```

For a short-lived preview, Ravi reuses the staging overlay with Application-level overrides instead of committing a new overlay. He accepts that this Application takes the checkout exclusively while it renders:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: billing-preview
  namespace: argocd
spec:
  project: payments
  source:
    repoURL: https://git.example.com/platform/deploy.git
    targetRevision: main
    path: apps/billing/overlays/staging
    kustomize:
      namePrefix: preview-
      namespace: billing-preview
      images:
        - registry.example.com/billing:1.9.0-rc.1
      commonAnnotationsEnvsubst: true
      commonAnnotations:
        example.com/argocd-app: ${ARGOCD_APP_NAME}
      patches:
        - target:
            kind: Deployment
            name: billing
          patch: |-
            - op: replace
              path: /spec/replicas
              value: 1
  destination:
    name: staging
    namespace: billing-preview
  syncPolicy:
    syncOptions:
      - CreateNamespace=true
```

Ravi also registers an older Kustomize for one legacy team, whose Applications set `kustomize.version: v5.4.3`:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-cm
  namespace: argocd
data:
  # The binary must exist in the repo-server container, for example from an init container into a shared volume.
  kustomize.path.v5.4.3: /custom-tools/kustomize_5_4_3
```

> [!info] Built from
> `docs/user-guide/kustomize.md` and `docs/operator-manual/argocd-cm.yaml` at v3.6.3, checked against `kustomize.Build`, `GetKustomizeSettings`, `GetKustomizeBinaryPath` and `AllowsConcurrentProcessing`. Both Applications were validated against the v3.6.3 Application CRD. Adding binaries to the repo server is described in `docs/operator-manual/custom_tools.md`.

For `billing-preview`, `Build` runs, in order: `edit set nameprefix -- preview-`, `edit set image registry.example.com/billing:1.9.0-rc.1`, `edit add annotation example.com/argocd-app:billing-preview`, `edit set namespace -- billing-preview`, then appends the JSON 6902 patch to the overlay's `patches` list, then `kustomize build`. JSON 6902 is RFC 6902 JSON Patch, a list of operations such as `replace` at a path.

## Under the hood

In the order the code runs (all in `argo-cd` at v3.6.3 unless noted):

1. **`reposerver/repository/repository.go`, `GenerateManifest`.** Computes `allowConcurrent` from `ApplicationSource.AllowsConcurrentProcessing`, which delegates to `ApplicationSourceKustomize.AllowsConcurrentProcessing` in `pkg/apis/application/v1alpha1/types.go`, and passes it to the repository lock.
2. **`GenerateManifests`, case `Kustomize`.** Resolves the binary with `settings.GetKustomizeBinaryPath(q.KustomizeOptions, *q.ApplicationSource)`, normalises the cluster version with `parseKubeVersion(q.ApplicationSource.GetKubeVersionOrDefault(q.KubeVersion))`, builds the app with `kustomize.NewKustomizeApp(repoRoot, appPath, q.Repo.GetGitCreds(gitCredsStore), repoURL, kustomizeBinary, q.Repo.Proxy, q.Repo.NoProxy)` and calls `Build` with `BuildOpts{KubeVersion, APIVersions}`.
3. **`util/kustomize/kustomize.go`, `Build`.** Assembles the environment (OS, build env, Git credentials, optional `GIT_SSL_CAINFO`), then runs the overrides in the order of the table, each through `executil.Run` with the application directory as working directory. `patches` uses `findKustomizeFile` and rewrites the file with `sigs.k8s.io/yaml`. `components` checks the version through `getSemverSafe` and, with `ignoreMissingComponents`, checks each component for a kustomization file through `os.OpenRoot` on the repository root.
4. **The build.** `parseKustomizeBuildOptions` (when build options are set) or plain `build <path>`; `proxy.UpsertEnv`; `withGitWrapper` and `withHelmWrapper` prepend their directories to `PATH` (each installed once per process into a temporary directory by `installGitWrapperDir` and `installHelmWrapperDir`); working directory is the repository root; `executil.Run` applies the repo server's exec timeout.
5. **Output.** `kube.SplitYAML` (from `gitops-engine/pkg/utils/kube`) splits stdout into objects; `getImageParameters` collects images; commands are redacted. Back in `GenerateManifests`, lists are unpacked and tracking metadata is added.
6. **`GetAppDetails`.** `populateKustomizeAppDetails` runs the same `Build`, with the same overrides and build options but without the cluster-version flags (`buildOpts` is nil), only to return the image list for the UI's parameters view.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `kustomize version v5.4.3 is not registered` | `spec.source.kustomize.version` names a version with no `kustomize.path.<version>` key | Register it in `argocd-cm`; make sure the binary exists in the container |
| `kustomize components require kustomize v3.7.0 and above` | The cached Kustomize version is older than 3.7.0 | Use a newer binary; remember the version check is cached per process |
| Render fails when adding a label or annotation | The key already exists in the kustomization and `--force` was not requested | Set `forceCommonLabels` or `forceCommonAnnotations`, or remove the key from Git |
| `kustomization file not found in the path` | `patches` set but the directory has no kustomization file | Point `path` at the overlay directory |
| Renders of one monorepo queue; `argocd_repo_pending_request_total` stays high | Applications with Kustomize overrides take the checkout exclusively | Move overrides into overlays in Git |
| Upstream change in a remote base not visible | Same commit, so the manifest cache answers; or the base is pinned to a branch | Pin remote refs to tags or SHAs; hard refresh |
| Remote base fetch fails with authentication errors | The base is on a repository that does not accept the Application repository's credentials | Use the same credentials, vendor the base, or make it public |
| `git wrapper: unrecognized 'git fetch' invocation, refusing (see GHSA-9v9p-x54c-58gc)` | A Kustomize binary calls `git fetch` in a shape the wrapper does not know | Use the bundled Kustomize or one that fetches remote bases the same way |
| Kustomize errors that `helmCharts` needs Helm to be enabled | `--enable-helm` missing from `kustomize.buildOptions` | Add it globally, or use a CMP for the Applications that need it |
| Charts inflated by Kustomize render for the wrong Kubernetes version | Cached Kustomize version older than 5.3.0, so no `--helm-kube-version` is passed | Use Kustomize 5.3.0 or newer |
| Changed `kustomize.buildOptions` have no effect | Cached manifests do not depend on build options; or the option was set per version | Hard refresh; use the global `kustomize.buildOptions` key |
| `ClusterRoleBinding ... subjects[0].namespace: Required value` | Relying on `spec.destination.namespace` for fields only Kustomize's transformer sets | Set `spec.source.kustomize.namespace` or `namespace:` in the overlay |

## Debugging

- **Render it.** `argocd app manifests <app> --source git` runs exactly what the controller runs. Compare with `kustomize build` locally using the same binary version and the same build options.
- **Reproduce overrides locally.** The overrides are ordinary `kustomize edit` commands; run them in a scratch copy of the overlay in the order of the table above. Patches must be copied into the kustomization by hand.
- **Check the effective source.** `argocd app get <app> -o yaml` shows `spec.source.kustomize`; also look for `.argocd-source*.yaml` files in the overlay, which can add `kustomize` overrides ([[01 - Application Sources and Tool Detection]]).
- **Check registered versions and options.** Read the `kustomize.*` keys in `argocd-cm`. `argocd admin settings validate` prints a one-line summary for the `kustomize` group: the global build options (or `default options`) and the number of registered versions (`validatorsByGroup` in `cmd/argocd/commands/admin/settings.go`).
- **Lock contention.** `argocd_repo_pending_request_total{repo=...}` on the repo-server metrics port (8084) rising for one repository, together with Applications that set overrides, points at exclusive checkouts ([[04 - The Repo Server]]).
- **Repo-server logs.** `Failed to parse kustomize version: ...` means version-dependent behaviour fell back to assuming v99.99.99. `git not found on PATH; kustomize remote-base argument-injection guard not installed` and `helm not found on PATH; kustomize helm-plugin-loading guard not installed` appear when a custom image lacks those binaries. With `ignoreMissingComponents`, each component logs `Adding component '<path>' to kustomization.yaml` or `Ignoring component '<path>': ...`.

## When to use Kustomize, and which features

| Situation | Choice | Why |
|---|---|---|
| Plain YAML with per-environment differences | Kustomize overlays in Git, no Application overrides | Reviewable, reproducible, renders concurrently |
| One-off or short-lived variants | Application-level `kustomize` overrides | No commit needed; accept exclusive checkouts |
| Per-cluster tweaks generated by an ApplicationSet | Inline `kustomize.patches` in the template | One template for every cluster; consider the locking cost on large fleets |
| Applications need different Kustomize versions | `kustomize.path.<version>` plus `kustomize.version` | Explicit per Application; binaries must be added to the image |
| A few teams need `helmCharts` | Named CMP running `kustomize build --enable-helm` | Scopes the capability instead of enabling it for everyone |
| Everyone needs `helmCharts` and the instance runs a fixed release | `kustomize.buildOptions: --enable-helm` | Simple; know that chart sources are not governed by `sourceRepos` |
| Shared files outside an overlay's tree | Restructure into bases or components | Keeps the default `LoadRestrictionsRootOnly` |
| Parameterised packages for others to install | Helm ([[04 - Helm in Argo CD]]) | Values and chart versioning fit that job better |

## Sources

- `argo-cd` `util/kustomize/kustomize.go`, `NewKustomizeApp`, `Build`, `parseKustomizeBuildOptions`, `isHelmEnabled`, `getSemverSafe`, `mapToEditAddArgs`, `findKustomizeFile`, `getImageParameters`, `KustomizationNames`, at v3.6.3
- `argo-cd` `util/kustomize/gitwrapper.go`, `gitWrapperScriptTmpl`, `installGitWrapperDir`, `withGitWrapper`, at v3.6.3
- `argo-cd` `util/kustomize/helmwrapper.go`, `helmWrapperScriptTmpl`, `installHelmWrapperDir`, `withHelmWrapper`, at v3.6.3
- `argo-cd` `reposerver/repository/repository.go`, `GenerateManifest`, `GenerateManifests`, `parseKubeVersion`, `populateKustomizeAppDetails`, at v3.6.3
- `argo-cd` `reposerver/cache/cache.go`, `NewManifestKey`, `appSourceKeyJSON`, at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go`, `ApplicationSourceKustomize`, `ApplicationSourceKustomize.AllowsConcurrentProcessing`, `KustomizeReplica.GetIntCount`, `KustomizeOptions`, `KustomizeVersion`, at v3.6.3
- `argo-cd` `util/settings/settings.go`, `GetKustomizeSettings`, `addKustomizeVersion`, `GetKustomizeBinaryPath`, `KustomizeVersionNotRegisteredError`, at v3.6.3
- `argo-cd` `hack/tool-versions.sh` (`KUSTOMIZE_VERSION=5.8.3`), `hack/installers/install-kustomize.sh`, `Dockerfile`, at v3.6.3
- `argo-cd` `docs/user-guide/kustomize.md`, `docs/operator-manual/argocd-cm.yaml`, `docs/operator-manual/high_availability.md`, `docs/operator-manual/custom_tools.md`, at v3.6.3
- `kubernetes-sigs/kustomize` `api/types/loadrestrictions.go` and `api/krusty/options.go` (`MakeDefaultOptions`), at `kustomize/v5.8.3`
- GitHub security advisory GHSA-9v9p-x54c-58gc (CVE-2026-113708), "A Kustomize remote ref can run commands in the repo-server", https://github.com/argoproj/argo-cd/security/advisories/GHSA-9v9p-x54c-58gc (read 2026-11-30)
- GitHub security advisory GHSA-fw5c-w8rc-j7fx (CVE-2026-113709), "A Kustomize Helm config home can run commands in the repo-server", https://github.com/argoproj/argo-cd/security/advisories/GHSA-fw5c-w8rc-j7fx (read 2026-11-30)
- RFC 6902, JavaScript Object Notation (JSON) Patch

## Key takeaways

- Argo CD runs the bundled Kustomize 5.8.3 (or a registered binary) as `kustomize build <path> [global build options]` from the repository root, with Git credentials, the build environment and Argo CD's `git` and `helm` wrappers on `PATH`.
- Most `spec.source.kustomize` fields are applied by `kustomize edit` on the checked-out kustomization; `patches` are written into the file directly.
- Those overrides make renders take the repository checkout exclusively; in monorepos, put permanent differences into overlays.
- `kustomize.path.<version>` registers binaries; only the global `kustomize.buildOptions` is applied by the build code at v3.6.3.
- Build options are not in the manifest cache key; hard refresh after changing them.
- Remote bases use the Application repository's credentials and are guarded by the git wrapper since the GHSA-9v9p-x54c-58gc fix; `--enable-helm` is global and guarded by the helm wrapper since the GHSA-fw5c-w8rc-j7fx fix.
- `LoadRestrictionsNone` lets kustomizations reference files outside their tree; keep it for trusted content.

## Common misconceptions

- **"Application-level Kustomize overrides are passed as flags to `kustomize build`."** They are `kustomize edit` runs that modify the checked-out kustomization before the build.
- **"`spec.destination.namespace` is passed to Kustomize."** It only fills in missing namespaces after rendering; `spec.source.kustomize.namespace` is the Kustomize-level setting.
- **"`--enable-helm` can be turned on for one Application."** Build options are instance-wide; per-Application scoping needs a CMP.
- **"Remote bases can use any credentials Argo CD knows."** Only the Application repository's own credentials.
- **"Changing build options re-renders everything."** Cached manifests are keyed on the source, not on build options.
- **"Overrides are free."** They serialise renders of the whole repository on each repo-server replica.

## Self-check questions

1. In what order does `Build` apply `images`, `namespace`, `namePrefix` and `patches`, and how is `patches` applied differently?
2. Why does setting `kustomize.images` on one Application slow down other Applications in the same repository?
3. An Application sets `kustomize.version: v4.5.7` and `kustomize.buildOptions.v4.5.7: --load-restrictor LoadRestrictionsNone` is in `argocd-cm`. Does the option apply at v3.6.3?
4. What two things does Argo CD put in front of the real binaries on the build's `PATH`, and which advisory does each answer?
5. Why does a change to a remote base on `main` sometimes not appear for hours?
6. When does Argo CD pass `--helm-kube-version` to `kustomize build`?
7. A ClusterRoleBinding fails with `subjects[0].namespace: Required value`. Which field fixes it and why?

> [!success]- Answers
> 1. `namePrefix` first, then `images`, then (after replicas, labels and annotations) `namespace`, then `patches`, then components. `patches` has no `kustomize edit` command, so `Build` reads the kustomization file, appends the patches to its `patches` list and writes the file back.
> 2. `images` makes `AllowsConcurrentProcessing` return false, so the render takes the repository checkout exclusively. Every other render of that repository on the same repo-server replica waits until it finishes.
> 3. No. `GetKustomizeSettings` stores it in `KustomizeVersion.BuildOptions`, but `Build` only reads the global `kustomizeOptions.BuildOptions`. Only `kustomize.buildOptions` applies.
> 4. A `git` wrapper that inserts `--end-of-options` into Kustomize's remote-base `git fetch` and refuses unknown fetch shapes (GHSA-9v9p-x54c-58gc), and a `helm` wrapper that forces empty, Argo CD-owned Helm config, data and plugin directories (GHSA-fw5c-w8rc-j7fx).
> 5. The Application's commit did not change, so the manifest cache key did not change, and the cached manifests (24 hours by default) are returned. Kustomize never runs, so it never fetches the new remote content. Pin refs, or hard refresh.
> 6. When the global build options contain `--enable-helm` and the cached Kustomize version is 5.3.0 or newer; the value comes from `kustomize.kubeVersion` or the destination cluster.
> 7. `spec.source.kustomize.namespace` (or `namespace:` in the overlay). It runs Kustomize's namespace transformer, which knows to set subject namespaces; `spec.destination.namespace` only fills in a namespace on objects that lack one.

## Exercises

1. Read `Build` in `util/kustomize/kustomize.go` and write down the exact command sequence for an Application that sets `nameSuffix`, `replicas`, `commonLabels` with `labelWithoutSelector: true`, and `components` with `ignoreMissingComponents: true` where one component directory does not exist.
2. Take one of your overlays and an Application with three overrides. Reproduce the render locally by running the same `kustomize edit` commands in a scratch copy, then compare with `argocd app manifests`.
3. Design how you would give one team `helmCharts` support on a shared instance without setting `--enable-helm` globally. Sketch the CMP configuration and the Application spec.
4. A monorepo has 300 Kustomize Applications, 40 of which use `kustomize.images` set by an image updater. Estimate the effect on render concurrency and propose a migration.

## What changed in your mental model?

Before: Argo CD "runs kustomize build". After: it runs a sequence of `kustomize edit` commands that mutate a shared checkout, then a build with instance-wide options, a cached notion of the binary's version, and wrapper scripts that stand between Kustomize and the `git` and `helm` it calls. That explains why overrides slow monorepos, why build-option changes need a hard refresh, and why remote content and `--enable-helm` are platform decisions rather than per-team choices.

## Can you explain this to a teammate?

A teammate wants to add `kustomize.commonLabels: {team: payments}` to all 200 Applications through the ApplicationSet template "because it is just a label". Explain in two minutes what that does to rendering in the repo server and suggest an alternative.

## Red-team this design

> A multi-tenant instance sets `kustomize.buildOptions: --enable-helm --load-restrictor LoadRestrictionsNone` so that every team can inflate charts and share files across directories. Tenants use remote bases on `main` of an internal platform repository. Every Application template adds `kustomize.commonLabels` and `kustomize.images` from the ApplicationSet. The repo server runs a custom image with an older Kustomize registered as the default binary to "avoid surprises", and nobody has upgraded Argo CD since v3.5.2.

What can go wrong?

> [!success]- Discussion
> - **v3.5.2 is unpatched:** both GHSA-9v9p-x54c-58gc and GHSA-fw5c-w8rc-j7fx (fixed in v3.5.4) let a kustomization run commands in the repo server, and `--enable-helm` is set for everyone. Upgrade first.
> - **`LoadRestrictionsNone` for tenants:** kustomizations can reference files outside their own tree, which inside the repo server means outside the repository. Keep the default restrictor and restructure shared files into bases or components.
> - **`--enable-helm` globally:** every tenant can pull charts from any reachable repository at render time, outside AppProject `sourceRepos` control.
> - **Remote bases on `main`:** renders are not reproducible per commit, and the 24-hour cache hides upstream changes until a hard refresh, so environments drift silently.
> - **Overrides on every Application:** `commonLabels` and `images` force exclusive checkouts, so the monorepo renders one Application at a time per replica.
> - **Custom older default binary:** version-gated behaviour (components, label format, `--helm-kube-version`) follows the cached version, and a binary that fetches remote bases differently trips the git wrapper.
> - **Better design:** a patched release, default load restrictions, `--enable-helm` only through a named CMP for teams that need it, remote bases pinned to tags, labels and image tags in overlays or written to Git, and the bundled Kustomize unless an Application explicitly selects another version.

## Common interview and system-design question

*"How would you run Kustomize for many teams in one Argo CD?"* A strong answer explains that Argo CD shells out to a bundled Kustomize with instance-wide build options, that Application-level overrides are `kustomize edit` runs on a shared checkout and serialise renders, and that overlays in Git scale better. It covers version pinning with `kustomize.path.<version>`, remote bases inheriting only the Application repository's credentials, the cache implications of unpinned remote content, and the risk of instance-wide `--enable-helm` and `LoadRestrictionsNone`. Strong candidates mention the 2026 advisories and the wrapper scripts that fixed them.

## What to build next

Do exercise 1: predicting the command sequence from the code is the fastest way to be able to reproduce any Argo CD Kustomize render by hand. Then read [[04 - Helm in Argo CD]], the other tool most Applications use.

**Next:** [[04 - Helm in Argo CD]]
